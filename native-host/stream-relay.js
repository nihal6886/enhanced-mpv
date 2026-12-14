"use strict";

const { Readable } = require("node:stream");
const { createRelayWindow } = require("./relay-window");
const http = require("http");
const https = require("https");
const { URL } = require("url");
const crypto = require("crypto");
const os = require("os");
const { pipeline } = require("node:stream/promises");
const { isSafeUrl, isSafePlanUrl, redirectTarget, redirectHeaders } = require("./sanitizer");

const RELAY_TIMEOUT_MS = 3000;
const MAX_RELAYS = 10;
const TOKEN_BYTES = 16;

// RAM Segment Ring - LRU Prefetch Cache
const TOTAL_RAM_BYTES = os.totalmem();
const PREFETCH_CACHE_MAX_BYTES = TOTAL_RAM_BYTES < 4 * 1024 ** 3 ? 4 * 1024 * 1024
  : TOTAL_RAM_BYTES < 8 * 1024 ** 3 ? 8 * 1024 * 1024 : 32 * 1024 * 1024;
const PREFETCH_CACHE_TTL_MS = 60 * 1000; // 60 seconds
const PREFETCH_MAX_SEGMENTS = 2; // Segments #0 and #1

const prefetchCache = new Map(); // key -> { data: Buffer, timestamp: number, size: number }
let prefetchCacheSize = 0;
const prefetchInFlight = new Set();
const prefetchMetrics = { hits: 0, misses: 0, hitBytes: 0, firstByteSamples: 0, firstByteTotalMs: 0 };

function recordRelayFirstByte(hit, elapsedMs, bytes = 0) {
  if (hit) {
    prefetchMetrics.hits += 1;
    prefetchMetrics.hitBytes += bytes;
  } else {
    prefetchMetrics.misses += 1;
  }
  prefetchMetrics.firstByteSamples += 1;
  prefetchMetrics.firstByteTotalMs += elapsedMs;
}

function resourceCacheKey(url, headers) {
  const pairs = Object.entries(headers || {}).sort(([a], [b]) => a.localeCompare(b));
  const scope = pairs.length ? crypto.createHash("sha256").update(JSON.stringify(pairs)).digest("hex") + ":" : "";
  return "resource:" + scope + url;
}

function evictPrefetchCache(targetBytes) {
  const entries = [...prefetchCache.entries()];
  entries.sort((a, b) => a[1].timestamp - b[1].timestamp);
  for (const [key, entry] of entries) {
    if (prefetchCacheSize <= targetBytes) break;
    prefetchCacheSize -= entry.size;
    prefetchCache.delete(key);
  }
}

function addToPrefetchCache(key, data) {
  const size = data.length;
  if (size > PREFETCH_CACHE_MAX_BYTES) return;
  const previous = prefetchCache.get(key);
  if (previous) {
    prefetchCacheSize -= previous.size;
    prefetchCache.delete(key);
  }
  while (prefetchCacheSize + size > PREFETCH_CACHE_MAX_BYTES) {
    evictPrefetchCache(prefetchCacheSize - size);
  }
  prefetchCache.set(key, { data, timestamp: Date.now(), size });
  prefetchCacheSize += size;
  if (!prefetchCleanupTimer) {
    prefetchCleanupTimer = setInterval(cleanupPrefetchCache, 30000);
    prefetchCleanupTimer.unref();
  }
}

function getFromPrefetchCache(key) {
  const entry = prefetchCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.timestamp > PREFETCH_CACHE_TTL_MS) {
    prefetchCacheSize -= entry.size;
    prefetchCache.delete(key);
    return null;
  }
  entry.timestamp = Date.now(); // LRU touch
  return entry.data;
}

function cleanupPrefetchCache() {
  const now = Date.now();
  for (const [key, entry] of prefetchCache.entries()) {
    if (now - entry.timestamp > PREFETCH_CACHE_TTL_MS) {
      prefetchCacheSize -= entry.size;
      prefetchCache.delete(key);
    }
  }
  if (!prefetchCache.size) {
    clearInterval(prefetchCleanupTimer);
    prefetchCleanupTimer = null;
  }
}

let prefetchCleanupTimer;

// Fetch and cache master playlist, variant playlist, init segment, and first 2 segments
async function prefetchSingleStreamSegments(masterUrl, headers) {
  const cacheKey = resourceCacheKey(masterUrl, headers);
  if (prefetchInFlight.has(cacheKey)) return;
  prefetchInFlight.add(cacheKey);
  try {
    const media = await resolvePlaylist(masterUrl, headers);
    if (!media.body) return;
    const text = media.body.toString("utf8");
    if (/#EXT-X-BYTERANGE:/.test(text)) return;
    const urls = media.parsed.segments.slice(0, PREFETCH_MAX_SEGMENTS);
    const map = text.split("\n").find((line) => line.startsWith("#EXT-X-MAP:"));
    if (map) {
      const attrs = parseAttributes(map.slice("#EXT-X-MAP:".length));
      if (attrs.URI && !attrs.BYTERANGE) urls.unshift(new URL(attrs.URI, media.url).href);
    }
    await Promise.all([...new Set(urls)].filter((url) => safeChild(media.url, url)).map(async (url) => {
      const sent = redirectHeaders(media.sent, media.url, url);
      const key = resourceCacheKey(url, sent);
      if (getFromPrefetchCache(key)) return;
      const result = await fetchWithHeaders(url, sent, RELAY_TIMEOUT_MS, 0, { limit: PREFETCH_CACHE_MAX_BYTES });
      if (result.statusCode !== 200) return;
      const disguised = detectDisguisedMediaOffset(result.body);
      addToPrefetchCache(key, result.body.subarray(disguised?.offset || 0));
    }));
  } catch {
    // Silently ignore prefetch failures
  } finally {
    prefetchInFlight.delete(cacheKey);
  }
}

async function prefetchStreamSegments(videoUrl, videoHeaders, audioUrl, audioHeaders) {
  const tasks = [prefetchSingleStreamSegments(videoUrl, videoHeaders)];
  if (audioUrl && /\.m3u8(?:$|[?#])/i.test(audioUrl)) {
    tasks.push(prefetchSingleStreamSegments(audioUrl, audioHeaders || videoHeaders));
  }
  await Promise.all(tasks);
}

// Serve prefetched data from cache if available
function serveFromPrefetchCache(key, res) {
  const data = getFromPrefetchCache(key);
  // Rebase raw prefetched playlists against their effective URL on the live read.
  if (!data || /^#EXTM3U(?:\s|$)/.test(hlsPrefix(data))) return false;

  const url = key.startsWith("resource:") ? key.slice("resource:".length) : "";
  const contentType = /\.m3u8(?:$|[?#])/i.test(url) ? "application/vnd.apple.mpegurl"
    : /\.mpd(?:$|[?#])/i.test(url) ? "application/dash+xml"
      : /\.mp4(?:$|[?#])/i.test(url) ? "video/mp4" : "video/mp2t";
  res.setHeader("Content-Type", contentType);
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Cache-Control", "no-store");
  res.writeHead(200);
  res.end(data);
  return true;
}

function upstreamHeaders(headers) {
  return {
    ...(headers || {}),
    "Accept": "*/*",
    "Accept-Encoding": "identity",
  };
}

const activeRelays = new Map();

// Shared keep-alive connection pools so video and audio .ts chunks reuse TCP
// connections instead of serializing on TLS handshakes (head-of-line blocking).
const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 32, maxFreeSockets: 8, keepAliveMsecs: 10000 });
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 32, maxFreeSockets: 8, keepAliveMsecs: 10000 });
function relayAgent(url) {
  return url.startsWith("https:") ? httpsAgent : httpAgent;
}

function generateToken() {
  return crypto.randomBytes(TOKEN_BYTES).toString("hex");
}

function parseAttributes(value) {
  const attrs = {};
  const re = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/g;
  let match;
  while ((match = re.exec(String(value || "")))) {
    attrs[match[1]] = match[2].replace(/^"|"$/g, "");
  }
  return attrs;
}

function variantInfo(attrs, url) {
  const resolution = /^(\d+)x(\d+)$/.exec(attrs.RESOLUTION || "") || [];
  const bandwidth = parseInt(attrs.BANDWIDTH || "0", 10) || 0;
  const width = parseInt(resolution[1] || "0", 10) || 0;
  const height = parseInt(resolution[2] || "0", 10) || 0;
  return {
    url,
    bandwidth,
    width,
    height,
    resolution: width && height ? `${width}x${height}` : "",
    codecs: attrs.CODECS || "",
    audio: attrs.AUDIO || "",
    frameRate: Number(attrs["FRAME-RATE"] || 0) || 0,
    label: height ? `${height}p` : bandwidth ? `${Math.round(bandwidth / 1000)}k` : "Auto",
  };
}

function parseM3U8(content, baseUrl) {
  const lines = String(content || "").replace(/\r\n?/g, "\n").split("\n");
  const segments = [];
  const variants = [];
  const renditions = [];
  let bandwidth = 0;
  let variantUrl = null;
  let isMaster = false;
  let pendingAttrs = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line.startsWith("#EXT-X-MEDIA:")) {
      const attrs = parseAttributes(line.slice("#EXT-X-MEDIA:".length));
      if (attrs.URI) {
        try {
          renditions.push({ ...attrs, url: new URL(attrs.URI, baseUrl).toString() });
        } catch {
          // skip invalid rendition URL
        }
      }
    } else if (line.startsWith("#EXT-X-STREAM-INF:")) {
      isMaster = true;
      pendingAttrs = parseAttributes(line.slice("#EXT-X-STREAM-INF:".length));
      const bwMatch = line.match(/BANDWIDTH=(\d+)/);
      if (bwMatch) bandwidth = parseInt(bwMatch[1], 10);
    } else if (line && !line.startsWith("#") && pendingAttrs) {
      try {
        const url = new URL(line, baseUrl).toString();
        const variant = variantInfo(pendingAttrs, url);
        variants.push(variant);
        if (!variantUrl || variant.bandwidth >= bandwidth) {
          variantUrl = url;
          bandwidth = variant.bandwidth || bandwidth;
        }
      } catch {
        // skip invalid variant URL
      }
      pendingAttrs = null;
    } else if (line.startsWith("#EXTINF:")) {
      const nextLine = lines[i + 1]?.trim();
      if (nextLine && !nextLine.startsWith("#")) {
        try {
          segments.push(new URL(nextLine, baseUrl).toString());
        } catch {
          // skip invalid segment URL
        }
      }
    }
  }

  variants.sort((a, b) => (b.bandwidth - a.bandwidth) || (b.height - a.height));

  return { isMaster, bandwidth, variantUrl, variants, renditions, segments, baseUrl };
}

async function fetchWithHeaders(url, headers, timeoutMs = RELAY_TIMEOUT_MS, redirects = 0, options = {}) {
  return new Promise((resolve, reject) => {
    if (!isSafeUrl(url)) {
      reject(new Error("unsafe URL"));
      return;
    }
    const lib = url.startsWith("https:") ? https : http;
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    const req = lib.get(url, { headers: upstreamHeaders(headers), timeout: timeoutMs, signal: options.signal, agent: relayAgent(url) }, (res) => {
      res.setTimeout(timeoutMs, () => {
        res.destroy();
        fail(new Error("upstream response timeout"));
      });
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        let next;
        try {
          next = redirectTarget(url, res.headers.location, redirects);
        } catch {
          fail(new Error("unsafe redirect"));
          return;
        }
        fetchWithHeaders(next, redirectHeaders(headers, url, next), timeoutMs, redirects + 1, options).then(resolve, fail);
        return;
      }
      const chunks = [];
      let bytes = 0;
      res.on("data", (c) => {
        bytes += c.length;
        if (bytes > options.limit) res.destroy(new Error("prefetch limit"));
        else chunks.push(c);
      });
      res.on("end", () => {
        if (settled) return;
        settled = true;
        resolve({
          url, statusCode: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks),
        });
      });
      res.on("error", fail);
    });
    req.on("timeout", () => {
      req.destroy();
      fail(new Error("timeout"));
    });
    req.on("error", fail);
  });
}

// Follow only a bounded chain of validated HLS children. Each hop inherits
// the headers of its immediate parent, including drops at origin changes.
function safeChild(parent, child) {
  return isSafeUrl(child) && isSafePlanUrl(child, { allowLoopback: new URL(parent).origin === new URL(child).origin });
}

async function resolvePlaylist(url, headers, audio = false, depth = 0) {
  if (depth > 3) throw new Error("playlist nesting limit");
  const response = await fetchWithHeaders(url, headers, RELAY_TIMEOUT_MS, 0, { limit: MAX_RELAY_PLAYLIST_BYTES });
  if (![200, 206].includes(response.statusCode)) throw new Error("Manifest fetch failed: " + response.statusCode);
  const base = response.url;
  const sent = redirectHeaders(headers, url, base);
  const parsed = parseM3U8(response.body.toString("utf8"), base);
  if (parsed.isMaster) {
    const rendition = audio && parsed.renditions.find((r) => String(r.TYPE).toUpperCase() === "AUDIO");
    const variant = audio && parsed.variants.find((v) => /mp4a|aac|ac-3|ec-3/i.test(v.codecs));
    const child = rendition?.url || variant?.url || parsed.variants[0]?.url;
    if (!safeChild(base, child)) throw new Error("invalid playlist child");
    return resolvePlaylist(child, redirectHeaders(sent, base, child), audio, depth + 1);
  }
  return { url: base, parsed, headers: response.headers, sent,
    body: response.statusCode === 200 ? response.body : null };
}

async function resolveManifest(url, headers) {
  const media = await resolvePlaylist(url, headers);
  return { url: media.url, headers: media.headers, segments: media.parsed.segments.filter((u) => safeChild(media.url, u)) };
}

async function verifySegment(url, headers) {
  return new Promise((resolve) => {
    if (!isSafeUrl(url)) {
      resolve(false);
      return;
    }
    const lib = url.startsWith("https:") ? https : http;
    const req = lib.request(url, { method: "HEAD", headers, timeout: 5000, agent: relayAgent(url) }, (res) => {
      resolve(res.statusCode === 200 || res.statusCode === 206);
    });
    req.on("timeout", () => { req.destroy(); resolve(false); });
    req.on("error", () => resolve(false));
    req.end();
  });
}

async function verifyFirstSegment(segments, headers) {
  for (const seg of segments) {
    const ok = await verifySegment(seg, headers);
    if (ok) return seg;
  }
  return null;
}

// Fetch many segments with a bounded concurrency cap so parallel video and
// audio .ts chunks arrive without head-of-line blocking on shared relays.
async function fetchSegmentsConcurrently(urls, headers, options = {}) {
  if (!urls.length) return [];
  const concurrency = Math.max(1, Number(options.concurrency) || 8);
  const results = new Array(urls.length);
  let idx = 0;
  let running = 0;
  let done = 0;
  return new Promise((resolve) => {
    const schedule = () => {
      while (running < concurrency && idx < urls.length) {
        const i = idx++;
        running++;
        fetchWithHeaders(urls[i], headers).then(
          (res) => {
            results[i] = { ok: true, res };
            if (typeof options.onResult === "function") options.onResult(results[i], i);
          },
          (err) => {
            results[i] = { ok: false, err };
            if (typeof options.onResult === "function") options.onResult(results[i], i);
          }
        ).finally(() => {
          running--;
          done++;
          if (done >= urls.length) resolve(results);
          else schedule();
        });
      }
    };
    schedule();
  });
}

const PLAYLIST_CT_RE = /mpegurl|x-mpegurl|vnd\.apple\.mpegurl/i;
const RELAY_IDLE_MS = 10 * 60 * 1000;
const MAX_REDIRECTS = 5;

// Server-side ad insertion splices its own segments into the live playlist and
// brackets them with SCTE-35 cue tags or an ad DATERANGE. Handing those to mpv
// means the ad plays and the live edge drifts by the pod whole duration, so the
// pod segments are dropped before any URI is rewritten. Content is never
// touched, and the skip is bounded by an EXTINF-derived budget so a pod with no
// closing CUE-IN (or no DISCONTINUITY) cannot swallow real content.
function stripSsaiAdPods(text) {
  const lines = String(text || "").replace(/\r\n?/g, "\n").split("\n");
  const out = [];
  let inCueAd = false;
  let inDateRangeAd = false;
  let adBudgetSec = 0;
  let dropNextUri = false;
  // True once this pod has actually lost a segment. Only then may a
  // discontinuity close it, so a gap before the first ad segment cannot end a
  // pod that has not started yet.
  let skippedInAd = false;
  const parseBudget = (line, re) => {
    const m = re.exec(line);
    const val = m ? Number(m[1]) : 60;
    return Number.isFinite(val) && val > 0 ? Math.min(val, 120) : 60;
  };
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();
    if (/^#EXT-X-CUE-OUT(?::|$)/i.test(trimmed)) {
      inCueAd = true;
      adBudgetSec = parseBudget(trimmed, /^#EXT-X-CUE-OUT:(\d+(?:\.\d+)?)/i);
      dropNextUri = false;
      skippedInAd = false;
      continue;
    }
    if (/^#EXT-X-CUE-IN(?::|$)/i.test(trimmed)) {
      inCueAd = false;
      adBudgetSec = 0;
      dropNextUri = false;
      skippedInAd = false;
      continue;
    }
    if (/^#EXT-X-CUE-OUT-CONT(?::|$)/i.test(trimmed)) {
      inCueAd = true;
      if (adBudgetSec <= 0) adBudgetSec = 60;
      continue;
    }
    if (/^#EXT-X-DATERANGE:/i.test(trimmed) &&
        /(?:twitch-stitched-ad|SCTE35-OUT=|CLASS="[^"]*ad[^"]*"|ID="[^"]*ad[^"]*")/i.test(trimmed)) {
      inDateRangeAd = true;
      adBudgetSec = parseBudget(trimmed, /DURATION=(\d+(?:\.\d+)?)/i);
      dropNextUri = false;
      skippedInAd = false;
      continue;
    }
    // Most stitchers mark the return to content with a discontinuity, so a pod
    // that already lost a segment ends there even when CUE-IN never arrives.
    if ((inDateRangeAd || (inCueAd && skippedInAd)) && /^#EXT-X-DISCONTINUITY$/i.test(trimmed)) {
      inCueAd = false;
      inDateRangeAd = false;
      adBudgetSec = 0;
      dropNextUri = false;
      skippedInAd = false;
      continue;
    }
    if (inCueAd || inDateRangeAd) {
      // A pod that runs to the end of a VOD-style playlist must not swallow the
      // terminator, or mpv treats the playlist as live forever.
      if (/^#EXT-X-ENDLIST$/i.test(trimmed)) {
        inCueAd = false;
        inDateRangeAd = false;
        adBudgetSec = 0;
        dropNextUri = false;
        skippedInAd = false;
        out.push(line);
        continue;
      }
      const extinf = /^#EXTINF:(\d+(?:\.\d+)?)/i.exec(trimmed);
      if (extinf) {
        adBudgetSec -= Number(extinf[1]) || 0;
        dropNextUri = true;
        continue;
      }
      if (dropNextUri && trimmed && !trimmed.startsWith("#")) {
        dropNextUri = false;
        skippedInAd = true;
        if (adBudgetSec <= 0) {
          inCueAd = false;
          inDateRangeAd = false;
          adBudgetSec = 0;
          skippedInAd = false;
        }
        continue;
      }
      continue;
    }
    out.push(line);
  }
  return out.join("\n");
}

function rewriteManifestUrls(text, base, manifestBaseUrl, preserveTimeline = false) {
  // CRLF playlists would otherwise never match the line-anchored patterns.
  text = String(text).replace(/\r\n?/g, "\n");
  // Drop SSAI ad-pod segments before any URI is rewritten: a rewritten ad
  // segment would otherwise survive as a playable relay URL.
  if (!preserveTimeline) text = stripSsaiAdPods(text);
  // URI lines (segments, variant playlists): absolute or relative, resolved
  // against the playlist URL and routed through the relay.
  text = text.replace(/^([^#\s][^\s]*)$/gm, (match) => {
    if (match.startsWith(base)) return match;
    if (!/^https?:\/\//i.test(match) && /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(match)) return match; // data:, skd:, etc.
    try {
      const absoluteUrl = new URL(match, manifestBaseUrl).toString();
      return base + encodeURIComponent(absoluteUrl);
    } catch {
      return match;
    }
  });

  // Rewrite quoted URI="..." attributes inside #EXT-X-MEDIA (audio/subtitle
  // renditions), #EXT-X-KEY (AES-128 decryption keys), #EXT-X-MAP (fMP4 init
  // segments), #EXT-X-I-FRAME-STREAM-INF (iframe playlists), and
  // #EXT-X-SESSION-KEY (session keys) so every rendition/key/init segment/iframe
  // resolves against the playlist base URL and carries the tab's session
  // headers. Non-HTTP key schemes (skd:, data:) and already-relayed URIs are
  // left untouched.
  text = text.replace(/(URI=")([^"]+)(")/g, (match, prefix, uri, suffix) => {
    if (uri.startsWith(base)) return match;
    if (!/^https?:\/\//i.test(uri) && /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(uri)) return match;
    try {
      const absoluteUrl = new URL(uri, manifestBaseUrl).toString();
      return prefix + base + encodeURIComponent(absoluteUrl) + suffix;
    } catch {
      return match;
    }
  });

  return text;
}

// Open an upstream response (following safe redirects) without buffering, so
// large segments stream straight to mpv and Range requests keep working.
function openUpstream(url, headers, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (!isSafeUrl(url)) {
      reject(new Error("unsafe URL"));
      return;
    }
    const lib = url.startsWith("https:") ? https : http;
    const req = lib.get(url, { headers: upstreamHeaders(headers), timeout: RELAY_TIMEOUT_MS, agent: relayAgent(url) }, (res) => {
      res.setTimeout(RELAY_TIMEOUT_MS, () => res.destroy(new Error("upstream response timeout")));
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        if (redirects >= MAX_REDIRECTS) {
          reject(new Error("too many redirects"));
          return;
        }
        let next;
        try {
          next = redirectTarget(url, res.headers.location, redirects);
        } catch {
          reject(new Error("unsafe redirect"));
          return;
        }
        openUpstream(next, redirectHeaders(headers, url, next), redirects + 1).then(resolve, reject);
        return;
      }
      resolve({ res, finalUrl: url });
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
  });
}

function detectDisguisedMediaOffset(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  const isPng = buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47 &&
    buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a;
  const isJpeg = buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  const isGif = buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x38;
  const isBmp = buffer[0] === 0x42 && buffer[1] === 0x4d;
  if (!isPng && !isJpeg && !isGif && !isBmp) return null;

  const limit = Math.min(buffer.length - 1, 2048);
  for (let i = 4; i <= limit; i += 1) {
    if (buffer[i] === 0x47 && (i + 188 >= buffer.length || buffer[i + 188] === 0x47)) {
      return { offset: i, contentType: "video/mp2t" };
    }
    if (i + 8 <= buffer.length) {
      const box = buffer.subarray(i + 4, i + 8).toString("ascii");
      if ((box === "ftyp" || box === "styp" || box === "moof" || box === "sidx") && buffer.readUInt32BE(i) >= 8) {
        return { offset: i, contentType: "video/mp4" };
      }
    }
  }
  return null;
}

// Only a complete HLS header line selects playlist rewriting. CDNs may use
// the same URL suffix and Content-Type for both playlists and media.
const RELAY_HEADER_BYTES = 256;
const MAX_RELAY_PLAYLIST_BYTES = 8 * 1024 * 1024;

function hlsPrefix(bytes) {
  return bytes.subarray(0, RELAY_HEADER_BYTES).toString("utf8").trimStart();
}

async function sendRelayBody(upstream, res, base, finalUrl, fallbackType, entry) {
  const { headers, statusCode } = upstream;
  res.once("close", () => upstream.destroy());
  if (res.destroyed) { upstream.destroy(); return; }
  const chunks = upstream[Symbol.asyncIterator]();
  let prefix = Buffer.alloc(0);
  let end = false;
  while (prefix.length < RELAY_HEADER_BYTES) {
    const next = await chunks.next();
    if (next.done) { end = true; break; }
    prefix = prefix.length ? Buffer.concat([prefix, next.value]) : next.value;
    // Preserve the existing 12-byte image-wrapper probe and wait across
    // fragmented HLS markers, including the optional UTF-8 BOM.
    const head = hlsPrefix(prefix);
    if (prefix.length >= 12 && head && !"#EXTM3U".startsWith(head) && !/^#EXTM3U[ \t]*$/.test(head)) break;
  }

  // A partial HTTP response must keep its byte coordinates.
  const range = /^bytes 0-(\d+)\/(\d+)$/i.exec(headers["content-range"] || "");
  const whole = statusCode === 200 || (range && Number(range[1]) + 1 === Number(range[2]));
  if (whole && /^#EXTM3U[ \t]*(?:\r|\n)/.test(hlsPrefix(prefix))) {
    const parts = [prefix];
    let size = prefix.length;
    while (!end && size <= MAX_RELAY_PLAYLIST_BYTES) {
      const next = await chunks.next();
      if (next.done) break;
      size += next.value.length;
      parts.push(next.value);
    }
    if (size > MAX_RELAY_PLAYLIST_BYTES) {
      upstream.destroy();
      throw new Error("playlist exceeds relay limit");
    }
    const text = Buffer.concat(parts).toString("utf8");
    if (entry?.manifestUrl === finalUrl) entry.window?.observe(text);
    sendPlaylist(res, rewriteManifestUrls(text, base, finalUrl, entry?.preserveTimeline));
    return;
  }

  const disguised = whole && detectDisguisedMediaOffset(prefix);
  const type = headers["content-type"];
  res.setHeader("Content-Type", disguised?.contentType || (PLAYLIST_CT_RE.test(type) ? fallbackType : type) || fallbackType);
  res.setHeader("Access-Control-Allow-Origin", "*");
  if (!disguised) {
    for (const name of ["content-length", "content-range", "accept-ranges"]) {
      if (headers[name]) res.setHeader(name, headers[name]);
    }
  }
  res.writeHead(disguised ? 200 : statusCode);
  await pipeline(async function* () {
    yield prefix.subarray(disguised?.offset || 0);
    if (!end) yield* chunks;
  }, res);
}

function sendPlaylist(res, text) {
  res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Cache-Control", "no-store");
  res.writeHead(200);
  res.end(text);
}

// Proxy one resource. Nested playlists (variant / rendition playlists reached
// from a master) are rewritten too, so their segments, keys, and init
// segments also go through the authenticated relay.
async function relayResource(req, res, resourceUrl, headers, base, entry, masterUrl) {
  const relayStartedAt = Date.now();
  // Check only a prefetch made with this same request identity.
  if (masterUrl) {
    const cacheKey = resourceCacheKey(resourceUrl, headers);
    const cachedEntry = prefetchCache.get(cacheKey);
    if (!req.headers.range && serveFromPrefetchCache(cacheKey, res)) {
      recordRelayFirstByte(true, Date.now() - relayStartedAt, cachedEntry ? cachedEntry.data.length : 0);
      return;
    }
  }

  const upstreamHeaders = { ...headers };
  if (req.headers.range) upstreamHeaders.Range = req.headers.range;
  const fullRead = !req.headers.range || req.headers.range === "bytes=0-";
  const requestUrl = entry.window.replacement(resourceUrl);
  const prefetched = fullRead && requestUrl === resourceUrl && await entry.window.take(resourceUrl);
  let opened;
  if (prefetched) {
    const stream = Readable.from([prefetched]);
    stream.statusCode = 200;
    stream.headers = { "content-length": prefetched.length,
      "content-type": /\.(?:mp4|m4s)(?:$|[?#])/i.test(resourceUrl) ? "video/mp4" : "video/mp2t" };
    opened = { res: stream, finalUrl: resourceUrl };
  } else {
    try {
      opened = await openUpstream(requestUrl, upstreamHeaders);
    } catch (error) {
      // Only replay an interrupted known-repeatable full read before any
      // bytes are forwarded; partial-range and unknown reads never retry.
      if (!masterUrl || !fullRead || res.destroyed || !["ECONNRESET", "ETIMEDOUT"].includes(error.code)) throw error;
      opened = await openUpstream(requestUrl, upstreamHeaders);
    }
    if (masterUrl && [401, 403, 410].includes(opened.res.statusCode)) {
      opened.res.resume();
      const renewal = await entry.window?.renewChecked?.({
        url: resourceUrl, status: opened.res.statusCode,
        generation: typeof entry.window?.generationNow === "function"
          ? entry.window.generationNow() : undefined,
        range: req.headers.range || null, bytesSent: 0,
      }) || { url: null, code: "INDEX_MISS" };
      try { entry.onRenewal?.(renewal.code); } catch { /* reporting never blocks recovery */ }
      if (renewal.url && renewal.url !== requestUrl && !res.destroyed) {
        opened = await openUpstream(renewal.url, upstreamHeaders);
      }
    }
  }
  const { res: upstream, finalUrl } = opened;
  if (masterUrl) {
    let recorded = false;
    const record = () => {
      if (recorded) return;
      recorded = true;
      recordRelayFirstByte(false, Date.now() - relayStartedAt);
    };
    upstream.once("data", record);
    upstream.once("end", record);
  }
  if (upstream.statusCode !== 200 && upstream.statusCode !== 206) {
    upstream.resume();
    res.writeHead(502);
    res.end("Segment fetch failed");
    return;
  }
  await sendRelayBody(upstream, res, base, finalUrl, masterUrl ? "video/mp2t" : "application/octet-stream", entry);
}

// True when a per-request header set cannot be reproduced by the global CLI
// flags mpv was started with. Cookie/Authorization are never promoted, and any
// header whose value differs from the promoted value (a rung-specific Referer
// or Origin, or a custom header) only survives through a local relay.
const NEVER_PROMOTED_HEADERS = new Set(["cookie", "authorization"]);
const BENIGN_UNPROMOTED_HEADERS = new Set(["accept", "accept-language"]);
function needsHeaderRelay(headers, promotedValues = {}) {
  if (!headers) return false;
  const entries = Array.isArray(headers)
    ? headers.map((line) => {
      const text = String(line || "");
      const split = text.indexOf(":");
      return split === -1 ? [text, ""] : [text.slice(0, split), text.slice(split + 1)];
    })
    : Object.entries(headers);
  const promoted = promotedValues && typeof promotedValues === "object" ? promotedValues : {};
  for (const [rawName, rawValue] of entries) {
    const name = String(rawName || "").trim().toLowerCase();
    if (!name || BENIGN_UNPROMOTED_HEADERS.has(name)) continue;
    const value = String(rawValue == null ? "" : rawValue).trim();
    if (!value) continue;
    if (NEVER_PROMOTED_HEADERS.has(name)) return true;
    if (promoted[name] !== value) return true;
  }
  return false;
}

// One localhost relay server per playlist. `key` is the activeRelays entry,
// `prefix` the URL path below the token (e.g. "video" for sub-relays).
function createPlaylistRelay(manifestUrl, headers, token, prefix, key, options = {}) {
  return new Promise((resolve, reject) => {
    const entry = { manifestUrl, headers, createdAt: Date.now(), lastAccess: Date.now(),
      preserveTimeline: options.preserveTimeline === true,
      onRenewal: typeof options.onRenewal === "function" ? options.onRenewal : null };
    let initial = options.initial;
    if (!initial?.startsWith("#EXTM3U") || initial.length > 65536) initial = null;
    entry.window = createRelayWindow(manifestUrl, initial || "", (url, limit, signal) =>
      fetchWithHeaders(url, headers, RELAY_TIMEOUT_MS, 0, { limit, signal }), Date.now,
    options.allowLoopback === true, {
      targetSec: options.targetSec || 0,
      // Legacy relays keep the old first-segment warm; V2 callers pass an
      // explicit canWarm gate (held click + independently reusable target).
      canWarm: typeof options.canWarm === "function" ? options.canWarm : () => true,
      signal: options.signal || null,
    });
    const server = http.createServer(async (req, res) => {
      entry.lastAccess = Date.now();
      if (entry.owner) entry.owner.lastAccess = entry.lastAccess;
      const reqUrl = new URL(req.url, "http://127.0.0.1");
      const pathParts = reqUrl.pathname.split("/").filter(Boolean);
      if (pathParts[0] !== token) {
        res.writeHead(403);
        res.end("Invalid token");
        return;
      }
      let resource = pathParts.slice(1).join("/");
      if (prefix && resource.startsWith(prefix + "/")) resource = resource.slice(prefix.length + 1);
      else if (prefix && resource === prefix) resource = "";
      const base = `http://127.0.0.1:${server.address().port}/${token}/${prefix ? prefix + "/" : ""}`;
      try {
        if (resource === "index.m3u8" || resource === "") {
          if (initial && Date.now() - entry.createdAt < 3000 && req.method === "GET") {
            sendPlaylist(res, rewriteManifestUrls(initial, base, manifestUrl, entry.preserveTimeline));
            initial = null;
            return;
          }
          initial = null;
          await relayResource(req, res, manifestUrl, headers, base, entry);
          return;
        }
        const resourceUrl = decodeURIComponent(resource);
        const sameOrigin = isSafeUrl(resourceUrl) && new URL(resourceUrl).origin === new URL(manifestUrl).origin;
        if (!isSafePlanUrl(resourceUrl, { allowLoopback: sameOrigin })) {
          res.writeHead(400);
          res.end("Invalid segment URL");
          return;
        }
        const childHeaders = redirectHeaders(headers, manifestUrl, resourceUrl);
        await relayResource(req, res, resourceUrl, childHeaders, base, entry, manifestUrl);
      } catch {
        if (!res.headersSent) {
          res.writeHead(502);
          res.end("Relay fetch error");
        } else {
          res.destroy();
        }
      }
    });

    server.on("error", (error) => { entry.window.close(); reject(error); });
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      const relayUrl = `http://127.0.0.1:${port}/${token}/${prefix ? prefix + "/" : ""}index.m3u8`;
      entry.server = server;
      activeRelays.set(key, entry);
      server.unref();
      scheduleCleanup();
      resolve({ relayUrl, port, token: key });
    });
  });
}

function createRelayServer(manifestUrl, headers, token, options) {
  return createPlaylistRelay(manifestUrl, headers, token, "", token, options);
}

function createSubRelay(manifestUrl, headers, token, subPath, body) {
  return createPlaylistRelay(manifestUrl, headers, token, subPath, token + "-" + subPath, { initial: body?.toString("utf8") });
}

let cleanupTimer = null;
function scheduleCleanup() {
  if (cleanupTimer) return;
  cleanupTimer = setInterval(cleanupOldRelays, 60000);
  cleanupTimer.unref();
}

// Close relays that mpv has not touched for RELAY_IDLE_MS (a playing stream
// keeps requesting segments/playlists, so active playback is never cut), then
// cap the number of live relays by evicting the least recently used.
function cleanupOldRelays() {
  const now = Date.now();
  const lastSeen = (relay) => relay.lastAccess || relay.createdAt;
  for (const [token, relay] of [...activeRelays.entries()]) {
    if (relay.isSubRelay) continue;
    if (now - lastSeen(relay) > RELAY_IDLE_MS) stopRelay(token);
  }
  const owners = [...activeRelays.entries()].filter(([, r]) => !r.isSubRelay);
  while (owners.length > MAX_RELAYS) {
    owners.sort((a, b) => lastSeen(a[1]) - lastSeen(b[1]));
    stopRelay(owners.shift()[0]);
  }
}

async function startMasterRelay(videoUrl, videoHeaders, audioUrl, audioHeaders, meta = {}) {
  const masterToken = generateToken();
  const videoToken = generateToken();
  const audioToken = generateToken();

  // Resolve both renditions concurrently before opening the two listeners.
  const [video, audio] = await Promise.all([
    resolvePlaylist(videoUrl, videoHeaders).catch(() => null),
    resolvePlaylist(audioUrl, audioHeaders, true).catch(() => null),
  ]);
  const videoMediaUrl = video?.url || videoUrl;
  const videoMeta = video?.parsed?.variants?.[0] || {};
  const audioMediaUrl = audio?.url || audioUrl;
  const sockets = await Promise.allSettled([
    createSubRelay(videoMediaUrl, video?.sent || videoHeaders, videoToken, "video", video?.body),
    createSubRelay(audioMediaUrl, audio?.sent || audioHeaders, audioToken, "audio", audio?.body),
  ]);
  const failed = sockets.find((item) => item.status === "rejected");
  if (failed) {
    for (const item of sockets) if (item.status === "fulfilled") stopRelay(item.value.token);
    throw failed.reason;
  }
  const [videoSub, audioSub] = sockets.map((item) => item.value);
  const { relayUrl: videoRelayUrl, port: videoPort } = videoSub;
  const { relayUrl: audioRelayUrl, port: audioPort } = audioSub;

  // Create master relay that serves the synthesized master manifest
  return new Promise((resolve, reject) => {
    const entry = {
      videoUrl: videoMediaUrl,
      videoHeaders,
      audioUrl: audioMediaUrl,
      audioHeaders,
      videoToken,
      audioToken,
      videoPort,
      audioPort,
      createdAt: Date.now(),
      lastAccess: Date.now(),
    };
    // Segment traffic on either sub-relay keeps the whole pair alive.
    for (const key of [videoSub.token, audioSub.token]) {
      const sub = activeRelays.get(key);
      if (sub) {
        sub.isSubRelay = true;
        sub.owner = entry;
      }
    }
    const server = http.createServer((req, res) => {
      entry.lastAccess = Date.now();
      const reqUrl = new URL(req.url, "http://127.0.0.1");
      const pathParts = reqUrl.pathname.split("/").filter(Boolean);

      if (pathParts[0] !== masterToken) {
        res.writeHead(403);
        res.end("Invalid token");
        return;
      }

      const resource = pathParts.slice(1).join("/");
      if (resource === "master.m3u8" || resource === "") {
        const info = { ...meta, ...videoMeta };
        const bandwidth = Math.max(1, Number(info.bandwidth) || 8000000);
        const width = Number(info.width) || 0;
        const height = Number(info.height) || 0;
        const resolution = width && height ? `,RESOLUTION=${width}x${height}` : "";
        const codecs = info.codecs ? `,CODECS="${String(info.codecs).replace(/"/g, "")}"` : "";
        const frameRate = Number(info.frameRate) > 0 ? `,FRAME-RATE=${Number(info.frameRate).toFixed(3)}` : "";
        const audioCodecs = info.audioCodecs ? `,CODECS="${String(info.audioCodecs).replace(/"/g, "")}"` : "";
        const masterManifest = [
          "#EXTM3U",
          "#EXT-X-VERSION:4",
          "#EXT-X-INDEPENDENT-SEGMENTS",
          `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="Default",DEFAULT=YES,AUTOSELECT=YES${audioCodecs},URI="${audioRelayUrl}"`,
          `#EXT-X-STREAM-INF:BANDWIDTH=${bandwidth}${resolution}${codecs}${frameRate},AUDIO="audio"`,
          videoRelayUrl,
          "",
        ].join("\n");
        sendPlaylist(res, masterManifest);
        return;
      }

      res.writeHead(404);
      res.end("Not found");
    });

    server.on("error", (err) => {
      stopRelay(videoSub.token);
      stopRelay(audioSub.token);
      reject(err);
    });
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      const masterRelayUrl = `http://127.0.0.1:${port}/${masterToken}/master.m3u8`;
      entry.server = server;
      activeRelays.set(masterToken, entry);
      server.unref();
      scheduleCleanup();
      resolve({ masterRelayUrl, port, token: masterToken, videoRelayUrl, audioRelayUrl });
    });
  });
}

async function startRelay(manifestUrl, headers, options) {
  const token = generateToken();
  const { relayUrl } = await createRelayServer(manifestUrl, headers, token, options);
  return relayUrl;
}

// Relay one audio file and hand back both the local URL mpv/mpv's audio-add
// should request and the relay token the caller must stop when the player exits.
async function startAudioRelay(audioUrl, headers) {
  const token = generateToken();
  const { relayUrl } = await createRelayServer(audioUrl, headers, token);
  return { relayUrl, token };
}

function stopRelay(token) {
  const entry = activeRelays.get(token);
  if (!entry) return;
  activeRelays.delete(token);
  if (entry.videoToken) stopRelay(entry.videoToken + "-video");
  if (entry.audioToken) stopRelay(entry.audioToken + "-audio");
  entry.window?.close();
  entry.server.close();
  entry.server.closeAllConnections?.();
  if (!activeRelays.size) {
    clearInterval(cleanupTimer);
    cleanupTimer = null;
  }
}

function getRelayInfo(token) {
  return activeRelays.get(token);
}

// Get cache statistics for PipelineState
function getPrefetchCacheStats() {
  let totalBytes = 0;
  let segmentCount = 0;
  for (const entry of prefetchCache.values()) {
    totalBytes += entry.size;
    segmentCount++;
  }
  return {
    bytesPrefetched: totalBytes,
    segmentsCached: segmentCount,
    cacheHitRate: prefetchMetrics.hits + prefetchMetrics.misses > 0
      ? prefetchMetrics.hits / (prefetchMetrics.hits + prefetchMetrics.misses) : 0,
    cacheHits: prefetchMetrics.hits,
    cacheMisses: prefetchMetrics.misses,
    cacheHitBytes: prefetchMetrics.hitBytes,
    relayFirstByteAvgMs: prefetchMetrics.firstByteSamples
      ? prefetchMetrics.firstByteTotalMs / prefetchMetrics.firstByteSamples : null,
    relayFirstByteSamples: prefetchMetrics.firstByteSamples,
    totalRamBytes: TOTAL_RAM_BYTES,
    activeRelays: activeRelays.size,
    maxBytes: PREFETCH_CACHE_MAX_BYTES,
    ttlMs: PREFETCH_CACHE_TTL_MS,
  };
}

const { startMseStreamRelay } = require("./mse-relay");

module.exports = {
  startRelay,
  sendRelayBody,
  startAudioRelay,
  detectDisguisedMediaOffset,
  needsHeaderRelay,
  startMasterRelay,
  startMseStreamRelay,
  stopRelay,
  getRelayInfo,
  resolveManifest,
  verifyFirstSegment,
  fetchSegmentsConcurrently,
  parseM3U8,
  fetchWithHeaders,
  cleanupOldRelays,
  rewriteManifestUrls,
  stripSsaiAdPods,
  activeRelays,
  prefetchStreamSegments,
  prefetchCache,
  getFromPrefetchCache,
  getPrefetchCacheStats,
};
