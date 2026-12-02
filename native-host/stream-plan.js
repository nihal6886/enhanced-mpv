"use strict";
const { isSafeUrl, probeHeaderMap, ytdlSupported } = require("./sanitizer");

const PROBE_TIMEOUT_MS = 1500;
const RACE_BUDGET_MS = 400;
const SCORE_GRACE_MS = 300;
const MAX_CANDIDATES = 3;
const MAX_LADDER_RUNGS = 3;
const PROBE_RANGE_BYTES = 1024;      // first attempt: Range bytes=0-1023
const PROBE_READ_CAP = 4096;         // never buffer more than 4 KB per probe
const MEDIA_PLAYLIST_CAP = 65536;    // media playlists can be large; 1 KB truncates them
const RETRY_STATUSES = new Set([400, 403, 405, 416, 501]); // Range/HEAD blocked -> plain GET

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
function compareStrings(a, b) { return a < b ? -1 : a > b ? 1 : 0; }

// The probe must send exactly what the launcher will send. Kept as a thin
// wrapper so a bare map and an {headers} entry behave identically.
function headerMap(headers) {
  if (Array.isArray(headers)) {
    const map = {};
    for (const header of headers) if (header && header.name) map[header.name] = header.value;
    return probeHeaderMap({ headers: map });
  }
  return probeHeaderMap({ headers: headers || {} });
}

function urlPath(value) {
  let path = String(value || "").split(/[?#]/)[0];
  try {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(path)) path = new URL(path).pathname;
  } catch { /* keep the raw path */ }
  return path.toLowerCase();
}

// fMP4/DASH init boxes carry only ftyp/moov. They are never a standalone
// stream, so drop them before they take one of the three probe slots.
const INIT_SEGMENT_RE = /(?:^|[/_.-])init[-_.]?\d*\.(?:mp4|m4s|cmfv|cmfa)$/i;
function isInitSegmentUrl(value) { return INIT_SEGMENT_RE.test(urlPath(value)); }

// Playlist probes must be plain GETs. Ranged playlist requests are rejected by
// proxies such as hls.shegu.net/m3u8_proxy, which then looks like a dead stream
// and leaves the plan with primary: null. Byte ranges stay on media files only.
const MANIFEST_EXT_RE = /\.(?:m3u8|mpd)$/i;
function isManifestUrl(value) { return MANIFEST_EXT_RE.test(urlPath(value)); }

// Tokenized proxy manifests (FebBox / hls.shegu.net style) sign the URL for the
// page's own player. Probing one can rotate or spend the signature before mpv
// asks for it, which surfaced as a 403 on a URL that had just probed 206.
const SIGNED_QUERY_RE = /^(?:key\d+|sign|signature|token|expires?|expiry|hdnts|policy|sig|auth|auth_key|hash)$/i;
function isSignedManifestUrl(value) {
  if (!/\.m3u8$/i.test(urlPath(value))) return false;
  try {
    const parsed = new URL(String(value));
    for (const name of parsed.searchParams.keys()) {
      if (SIGNED_QUERY_RE.test(name)) return true;
    }
  } catch { /* not a parseable URL */ }
  return false;
}

// A signed manifest is only safe to hand straight to mpv when the capture also
// carries the browser's own credentials; without them the request cannot be
// reproduced and a probe is still the only way to learn the stream is playable.
function hasCapturedBrowserHeaders(candidate) {
  const map = headerMap(candidate && candidate.headers);
  const names = new Set(Object.keys(map).map((name) => name.toLowerCase()));
  return names.has("origin") && names.has("referer") && names.has("user-agent");
}

// Origin/Referer/User-Agent are exactly what backfillStreamHeaders synthesizes
// when a capture carried no webRequest headers, so those three alone cannot
// prove the browser ever requested the manifest. Requiring at least one real
// captured header keeps a never-answered, backfilled candidate from being
// promoted blind: that is the shape that reached mpv and came back 403.
const BACKFILLED_ONLY_HEADERS = new Set(["origin", "referer", "user-agent"]);

function hasRealCapturedHeaders(candidate) {
  const raw = candidate && candidate.headers;
  if (!raw || typeof raw !== "object") return false;
  return Object.keys(raw).some((name) => !BACKFILLED_ONLY_HEADERS.has(String(name).toLowerCase()));
}

function isSignedManifestCandidate(candidate) {
  return Boolean(candidate && isSignedManifestUrl(candidate.url) &&
    hasCapturedBrowserHeaders(candidate) && hasRealCapturedHeaders(candidate));
}

const FRAGMENT_EXT_RE = /\.(?:ts|m4s|cmfv|cmfa|cmft)$/i;
const NUMBERED_SEGMENT_RE = /(?:^|[/_.-])(?:seg|segment|chunk|frag|fragment|slice|media|part|audio)[-_]?\d+\.(?:mp4|m4v|m4a|mov|ts|m4s|aac|cmfv|cmfa|mp3|webm|mkv)$/i;
const PROGRESSIVE_EXT_RE = /\.(?:mp4|m4v|mov|webm|mkv|aac|m4a|mp3)$/i;
function isSegmentUrl(value) {
  const path = urlPath(value);
  return FRAGMENT_EXT_RE.test(path) || NUMBERED_SEGMENT_RE.test(path);
}
function isSegmentCandidate(candidate) {
  const item = candidate || {};
  const evidence = item.evidence || {};
  if (item.kind === "segment" || item.isSegment === true || evidence.segment === true) return true;
  const path = urlPath(item.url);
  if (FRAGMENT_EXT_RE.test(path)) return true;
  if (!NUMBERED_SEGMENT_RE.test(path)) return false;
  const strongPlaying = item.playing === true || evidence.playing === true || evidence.nowPlaying === true;
  return !(strongPlaying && PROGRESSIVE_EXT_RE.test(path));
}

function totalBytes(headers) {
  const get = (name) => (headers && typeof headers.get === "function" ? headers.get(name) : null);
  const range = String(get("content-range") || "").match(/\/(\d+)\s*$/);
  if (range) return Number(range[1]);
  const length = Number(get("content-length"));
  return Number.isFinite(length) && length > 0 ? length : null;
}

// Minimal ISO-BMFF top-level box walk over the probe. Handles size==0 (to EOF)
// and size==1 (64-bit largesize, common for mdat). A truncated moov is
// inconclusive; a complete ftyp/moov with no mdat/moof is an initialization box.
function mp4Boxes(body) {
  const bytes = Buffer.isBuffer(body) ? body : Buffer.from(body || "");
  const found = { ftyp: false, moov: false, mdat: false, styp: false, moof: false, sidx: false, truncated: "" };
  let offset = 0;
  while (offset + 8 <= bytes.length) {
    const size = bytes.readUInt32BE(offset);
    const type = bytes.subarray(offset + 4, offset + 8).toString("ascii");
    if (!/^[\x20-\x7e]{4}$/.test(type)) break;
    if (type === "ftyp" || type === "moov" || type === "mdat" || type === "styp" || type === "moof" || type === "sidx") found[type] = true;
    if (size === 1) { found.truncated = type; break; } // 64-bit box continues past the probe
    if (size === 0) break;                             // box runs to EOF; type already recorded
    if (size < 8) break;
    if (size > bytes.length - offset) { found.truncated = type; break; }
    offset += size;
  }
  return found;
}

function initOnlyBody(body, responseHeaders) {
  const boxes = mp4Boxes(body);
  if (boxes.mdat || boxes.moof) return false;
  if (!boxes.ftyp && !boxes.moov) return false;
  if (boxes.truncated === "ftyp" || boxes.truncated === "moov") return false;
  const total = totalBytes(responseHeaders);
  if (Number.isFinite(total) && total > 65536) return false;
  return true;
}

// fMP4 media/index segments (styp/moof/sidx, no moov) are not standalone streams.
function isFragmentBody(body) {
  const boxes = mp4Boxes(body);
  if (boxes.moov) return false;
  return Boolean(boxes.moof || (boxes.styp && !boxes.ftyp) || (boxes.sidx && !boxes.ftyp));
}

function parseAttributeList(raw) {
  const out = {};
  const re = /([A-Z0-9-]+)=(?:"([^"]*)"|([^,]*))(?:,|$)/gi;
  let match;
  while ((match = re.exec(String(raw || "")))) out[match[1].toUpperCase()] = match[2] === undefined ? match[3] : match[2];
  return out;
}

function absoluteUrl(value, baseUrl) {
  const raw = String(value == null ? "" : value).trim();
  if (!raw) return null; // an empty URI must never resolve to the playlist itself
  try {
    const url = new URL(raw, baseUrl).toString();
    return isSafeUrl(url) ? url : null;
  } catch {
    return null;
  }
}

// Never forward captured Cookie/Authorization to a different origin after a
// redirect or when pairing audio/subtitle renditions hosted elsewhere.
function headersForUrl(headers, fromUrl, toUrl) {
  const map = headers && typeof headers === "object" ? headers : {};
  let sameOrigin = true;
  try { sameOrigin = new URL(fromUrl).origin === new URL(toUrl).origin; } catch { sameOrigin = true; }
  if (sameOrigin) return { ...map };
  const out = {};
  for (const [key, value] of Object.entries(map)) {
    if (/^(cookie|authorization)$/i.test(key)) continue;
    out[key] = value;
  }
  return out;
}

const DRM_KEYFORMAT_RE = /streamingkeydelivery|widevine|playready|edef8ba9|9a04f079/i;
function drmInHls(text) {
  for (const line of String(text || "").split(/\r?\n/)) {
    if (!/^#EXT-X-(?:SESSION-)?KEY:/i.test(line)) continue;
    const attrs = parseAttributeList(line.slice(line.indexOf(":") + 1));
    const method = String(attrs.METHOD || "").toUpperCase();
    const keyFormat = String(attrs.KEYFORMAT || "identity").toLowerCase();
    if (DRM_KEYFORMAT_RE.test(keyFormat)) return true;
    if ((method === "SAMPLE-AES" || method === "SAMPLE-AES-CTR") && keyFormat !== "identity") return true;
  }
  return false;
}

function drmInDash(text) {
  const value = String(text || "").toLowerCase();
  return /contentprotection/.test(value) && /(widevine|playready|edef8ba9|9a04f079)/.test(value);
}

// meta.truncated marks a probe-capped body: duration is then a lower bound and
// live/VOD is unknown unless ENDLIST/PLAYLIST-TYPE already settled it.
function parseHls(text, baseUrl, meta = {}) {
  const lines = String(text || "").split(/\r?\n/).map((line) => line.trim());
  const variants = [];
  const groups = { audio: [], subtitles: [] };
  let duration = 0;
  let discontinuities = 0;
  let segmentCount = 0;
  let targetDuration = 0;
  let playlistType = "";
  let endlist = false;
  let isMaster = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^#EXT-X-STREAM-INF:/i.test(line)) {
      isMaster = true;
      const attrs = parseAttributeList(line.slice(line.indexOf(":") + 1));
      // Bounded lookahead: the URI is the next non-empty, non-tag line. Never
      // steal a later variant's URI when this one has none.
      let next = null;
      for (let j = i + 1; j < lines.length; j += 1) {
        const candidateLine = lines[j];
        if (!candidateLine) continue;
        if (/^#EXT/i.test(candidateLine)) break;
        if (candidateLine.startsWith("#")) continue;
        next = candidateLine;
        break;
      }
      const resolution = String(attrs.RESOLUTION || "").match(/^(\d+)x(\d+)$/i);
      const url = next ? absoluteUrl(next, baseUrl) : null;
      if (url) variants.push({
        url,
        bandwidth: Number(attrs.BANDWIDTH) || 0,
        averageBandwidth: Number(attrs["AVERAGE-BANDWIDTH"]) || 0,
        width: resolution ? Number(resolution[1]) : 0,
        height: resolution ? Number(resolution[2]) : 0,
        codecs: attrs.CODECS || "",
        audioGroup: attrs.AUDIO || "",
        subtitlesGroup: attrs.SUBTITLES || "",
      });
      continue;
    }
    if (/^#EXT-X-MEDIA:/i.test(line)) {
      const attrs = parseAttributeList(line.slice(line.indexOf(":") + 1));
      const type = String(attrs.TYPE || "").toLowerCase();
      if (type === "audio" || type === "subtitles") groups[type].push({
        groupId: attrs["GROUP-ID"] || "",
        language: attrs.LANGUAGE || "",
        name: attrs.NAME || "",
        default: String(attrs.DEFAULT || "").toUpperCase() === "YES",
        channels: attrs.CHANNELS || "",
        url: attrs.URI ? absoluteUrl(attrs.URI, baseUrl) : null,
      });
      continue;
    }
    if (/^#EXTINF:/i.test(line)) { duration += Number.parseFloat(line.slice(8)) || 0; segmentCount += 1; }
    if (/^#EXT-X-DISCONTINUITY(?![\w-])/i.test(line)) discontinuities += 1;
    if (/^#EXT-X-ENDLIST/i.test(line)) endlist = true;
    if (/^#EXT-X-PLAYLIST-TYPE:/i.test(line)) playlistType = line.slice(line.indexOf(":") + 1).trim().toUpperCase();
    if (/^#EXT-X-TARGETDURATION:/i.test(line)) targetDuration = Number(line.slice(line.indexOf(":") + 1)) || 0;
  }
  const truncated = Boolean(meta.truncated) && !endlist;
  // Masters have no ENDLIST: their live state is UNKNOWN, not live.
  const live = isMaster ? null : (endlist || playlistType === "VOD" ? false : (truncated ? null : true));
  return {
    kind: isMaster ? "hls-master" : "hls-media",
    variants,
    groups,
    duration,
    discontinuities,
    live,
    drm: drmInHls(text),
    playlistType,
    targetDuration,
    segmentCount,
    truncated,
    complete: !truncated,
  };
}

function classifyBody(body, contentType) {
  const bytes = Buffer.isBuffer(body) ? body : Buffer.from(body || "");
  const text = bytes.toString("utf8");
  const type = String(contentType || "").toLowerCase();
  const head = text.replace(/^\uFEFF/, "").trimStart();
  const looksHtml = /^(?:<!doctype\s+html|<html[\s>])/i.test(head);
  if (/^#EXTM3U/i.test(head)) return "hls";
  if (!looksHtml && /<MPD[\s/>]/i.test(text.slice(0, 1024))) return "dash";
  if (bytes.length >= 8) {
    const boxType = bytes.subarray(4, 8).toString("ascii");
    if (boxType === "ftyp" || boxType === "styp" || boxType === "moof" || boxType === "sidx") return "mp4";
  }
  if (bytes.length >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) return "webm";
  if (looksHtml || type.includes("text/html")) return null;
  if (type.includes("mpegurl")) return "hls";
  if (type.includes("dash+xml")) return "dash";
  if (type.includes("video/mp4") || type.includes("audio/mp4")) return "mp4";
  if (type.includes("webm") || type.includes("matroska")) return "webm";
  return null;
}

// Read at most `maxBytes` from the response, then cancel the stream. Servers
// that ignore Range must never make the probe buffer the whole file.
async function readProbeBody(response, maxBytes) {
  const cap = Math.max(1, Number(maxBytes) || PROBE_READ_CAP);
  if (response.body && typeof response.body.getReader === "function") {
    const reader = response.body.getReader();
    const chunks = [];
    let size = 0;
    let truncated = false;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || !value.length) continue;
        chunks.push(Buffer.from(value));
        size += value.length;
        if (size >= cap) { truncated = true; break; }
      }
    } finally {
      try { await reader.cancel(); } catch { /* already closed */ }
    }
    let buffer = Buffer.concat(chunks);
    if (buffer.length > cap) buffer = buffer.subarray(0, cap);
    return { buffer, truncated };
  }
  // No stream API (mocks / older runtimes): fall back to a full read.
  const full = Buffer.from(await response.arrayBuffer());
  if (full.length > cap) return { buffer: full.subarray(0, cap), truncated: true };
  return { buffer: full, truncated: false };
}

async function probeCandidate(candidate, options = {}) {
  const startedAt = Date.now();
  const timeoutMs = Math.min(PROBE_TIMEOUT_MS, Math.max(1, Number(options.timeoutMs) || PROBE_TIMEOUT_MS));
  const deadline = startedAt + timeoutMs; // ONE 1500 ms ceiling across both attempts
  const url = candidate && candidate.url;
  const fail = (reason, extra = {}) => ({ candidate, ok: false, reason, elapsedMs: Date.now() - startedAt, completedAt: Date.now(), ...extra });
  if (!isSafeUrl(url)) return fail("unsafe URL");
  if (isInitSegmentUrl(url)) return fail("init segment");
  if (isSegmentCandidate(candidate)) return fail("media segment");
  const fetchImpl = options.fetch || globalThis.fetch;
  const baseHeaders = headerMap(candidate.headers);
  let lastStatus = 0;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const remaining = deadline - Date.now();
    if (attempt > 0 && remaining < 50) break;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(1, remaining));
    try {
      const headers = { ...baseHeaders };
      if (attempt === 0 && !isManifestUrl(url)) headers.Range = `bytes=0-${PROBE_RANGE_BYTES - 1}`;
      const response = await fetchImpl(url, { method: "GET", headers, signal: controller.signal });
      const ttfbMs = Date.now() - startedAt;
      lastStatus = response.status;
      if (attempt === 0 && RETRY_STATUSES.has(response.status)) {
        // Range/HEAD blocked: degrade to a plain GET, abort after the first 4 KB.
        try { if (response.body && typeof response.body.cancel === "function") await response.body.cancel(); } catch { /* ignore */ }
        continue;
      }
      const { buffer, truncated } = await readProbeBody(response, PROBE_READ_CAP);
      const effectiveUrl = response.url || url; // resolve relative URIs against the FINAL URL
      const kind = classifyBody(buffer, response.headers && response.headers.get("content-type"));
      const parsed = kind === "hls" ? parseHls(buffer, effectiveUrl, { truncated }) : null;
      const drm = kind === "dash" ? drmInDash(buffer) : Boolean(parsed && parsed.drm);
      const initOnly = kind === "mp4" && initOnlyBody(buffer, response.headers);
      const fragment = kind === "mp4" && isFragmentBody(buffer);
      const ok = (response.status === 200 || response.status === 206) && Boolean(kind) && !drm && !initOnly && !fragment;
      return {
        candidate,
        ok,
        reason: initOnly ? "init segment (no mdat)" : fragment ? "media segment (moof)" : drm ? "DRM protected" : ok ? "playable" : "not playable",
        status: response.status,
        kind: parsed ? parsed.kind : kind,
        parsed,
        headers: headersForUrl(baseHeaders, url, effectiveUrl),
        effectiveUrl,
        ttfbMs,
        elapsedMs: Date.now() - startedAt,
        completedAt: Date.now(),
      };
    } catch (error) {
      return fail(error && error.name === "AbortError" ? "probe timeout" : "probe failed");
    } finally {
      clearTimeout(timer);
    }
  }
  return fail("not playable", { status: lastStatus || undefined });
}

async function probeRace(candidates, options = {}) {
  const selected = (Array.isArray(candidates) ? candidates : [])
    .filter((item) => item && item.url && !isInitSegmentUrl(item.url) && !isSegmentCandidate(item))
    .slice(0, MAX_CANDIDATES);
  const startedAt = Date.now();
  const probe = options.probe || ((candidate) => probeCandidate(candidate, options));
  const results = [];
  const tasks = selected.map((candidate) =>
    Promise.resolve()
      .then(() => probe(candidate))
      .then((result) => {
        results.push({ ...result, candidate: (result && result.candidate) || candidate, completedAt: (result && result.completedAt) || Date.now() });
      })
      .catch(() => {
        // A rejecting probe must never reject the race (unhandled rejection).
        results.push({ candidate, ok: false, reason: "probe failed", elapsedMs: Date.now() - startedAt, completedAt: Date.now() });
      })
  );
  const allDone = Promise.all(tasks);
  const budget = Number.isFinite(Number(options.raceBudgetMs)) ? Number(options.raceBudgetMs) : RACE_BUDGET_MS;
  await Promise.race([allDone, sleep(Math.max(1, budget))]);
  const valid = results.filter((result) => result.ok).sort((a, b) =>
    a.completedAt - b.completedAt ||
    (Number(b.candidate.staticScore) || 0) - (Number(a.candidate.staticScore) || 0) ||
    compareStrings(String(a.candidate.url), String(b.candidate.url))
  );
  if (valid.length === 0) return { winner: null, results, elapsedMs: Date.now() - startedAt };
  const first = valid[0];
  const grace = Number.isFinite(Number(options.scoreGraceMs)) ? Number(options.scoreGraceMs) : SCORE_GRACE_MS;
  const graceEnd = first.completedAt + grace;
  const contenders = valid.filter((result) => result.completedAt <= graceEnd);
  const winner = contenders.reduce((best, result) => {
    const score = Number(result.candidate.staticScore) || 0;
    const bestScore = Number(best.candidate.staticScore) || 0;
    return score > bestScore + 15 ? result : best;
  }, first);
  return { winner, results, elapsedMs: Date.now() - startedAt };
}

// Dolby Vision profile 5 renders wrong without libplacebo; prefer a compatible
// rung, but fail forward to it when it is the only variant.
const UNSUPPORTED_CODECS_RE = /(?:^|[,\s])(?:dvhe|dvh1)\.0?5(?:[.,\s]|$)/i;
function pickVariant(variants, currentHeight, maxHeight) {
  const list = Array.isArray(variants) ? variants.filter((variant) => variant && variant.url) : [];
  const supported = list.filter((variant) => !UNSUPPORTED_CODECS_RE.test(String(variant.codecs || "")));
  const pool = supported.length ? supported : list;
  const target = Number(currentHeight);
  const cap = Number(maxHeight);
  const capped = Number.isFinite(cap) && cap > 0 ? pool.filter((variant) => !variant.height || variant.height <= cap) : pool;
  const choices = capped.length ? capped : pool;
  if (!Number.isFinite(target) || target <= 0 || choices.length === 0) return null;
  return choices.slice().sort((a, b) =>
    Math.abs((a.height || 0) - target) - Math.abs((b.height || 0) - target) ||
    (b.bandwidth || 0) - (a.bandwidth || 0) ||
    compareStrings(String(a.url), String(b.url))
  )[0];
}

async function readHlsMedia(url, headers, options = {}) {
  const deadline = Date.now() + PROBE_TIMEOUT_MS;
  const fetchImpl = options.fetch || globalThis.fetch;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const remaining = deadline - Date.now();
    if (attempt > 0 && remaining < 50) return null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(1, remaining));
    try {
      const requestHeaders = { ...headers };
      if (attempt === 0 && !isManifestUrl(url)) requestHeaders.Range = `bytes=0-${MEDIA_PLAYLIST_CAP - 1}`;
      const response = await fetchImpl(url, { method: "GET", headers: requestHeaders, signal: controller.signal });
      if (attempt === 0 && RETRY_STATUSES.has(response.status)) {
        try { if (response.body && typeof response.body.cancel === "function") await response.body.cancel(); } catch { /* ignore */ }
        continue;
      }
      if (response.status !== 200 && response.status !== 206) return null;
      const { buffer, truncated } = await readProbeBody(response, MEDIA_PLAYLIST_CAP);
      if (classifyBody(buffer, response.headers && response.headers.get("content-type")) !== "hls") return null;
      return parseHls(buffer, response.url || url, { truncated });
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

function pickAudioRendition(groups, variant, prefs = {}, intent = {}) {
  const renditions = groups && Array.isArray(groups.audio) ? groups.audio.filter((item) => item && item.url) : [];
  if (renditions.length === 0) return null;
  const groupId = variant && variant.audioGroup;
  const inGroup = groupId ? renditions.filter((item) => item.groupId === groupId) : renditions;
  const pool = inGroup.length ? inGroup : renditions;
  const norm = (value) => String(value || "").toLowerCase();
  const wanted = norm(prefs.audioLang || intent.audioLang || (intent.nowPlaying && intent.nowPlaying.audioLang));
  if (wanted) {
    const match = pool.find((item) => {
      const language = norm(item.language);
      return language === wanted || language.startsWith(wanted + "-") || wanted.startsWith(language + "-");
    });
    if (match) return match;
  }
  return pool.find((item) => item.default) || pool[0];
}

async function planEntry(result, intent, prefs, options) {
  // A warm-cache result already carries the variant metadata the probe would
  // have found. Replaying it here (rather than in a second planner) keeps warm
  // and cold clicks on the same entry shape and ladder.
  if (result.prepared === true) {
    const preparedTime = Number(intent.currentTime);
    // A warm result has no parsed manifest, so the split audio sibling comes
    // from the captured candidates. Dropping it made a cache-warm FebBox launch
    // play video with no sound while the cold click had audio.
    const preparedAudio = splitAudioFor(result, intent, []);
    return {
      url: result.candidate.url,
      sourceUrl: result.candidate.url,
      kind: result.kind || "stream",
      headers: result.headers || {},
      start: result.live || !(preparedTime > 0) ? null : preparedTime,
      subs: intentSubs(intent, result.candidate.url, result.headers || {}),
      audioFiles: preparedAudio ? [preparedAudio] : [],
      effectiveUrl: result.effectiveUrl || result.candidate.url,
      hlsBitrate: result.hlsBitrate || 0,
    };
  }
  const parsed = result.parsed;
  const baseUrl = result.effectiveUrl || result.candidate.url;
  const currentHeight = intent.currentHeight ||
    (intent.nowPlaying && (intent.nowPlaying.height || intent.nowPlaying.videoHeight));
  const variant = parsed && parsed.kind === "hls-master" ? pickVariant(parsed.variants, currentHeight, prefs.maxHeight) : null;
  const url = variant ? variant.url : result.candidate.url;
  const media = variant ? await readHlsMedia(url, result.headers, options) : parsed;
  if (media && media.drm) return null; // master was clean but the variant is encrypted
  const live = media ? media.live : null;
  const pageLive = intent.live === true ||
    (intent.nowPlaying && (intent.nowPlaying.isLive === true || intent.nowPlaying.live === true));
  const currentTime = Number(intent.currentTime);
  const start = live === true || pageLive ? null : (Number.isFinite(currentTime) && currentTime > 0 ? currentTime : null);

  const audio = parsed && parsed.kind === "hls-master" ? pickAudioRendition(parsed.groups, variant, prefs, intent) : null;
  const audioFiles = audio ? [{
    url: audio.url,
    language: audio.language || "",
    name: audio.name || "",
    headers: headersForUrl(result.headers, baseUrl, audio.url),
  }] : [];

  const subs = [];
  const subGroup = variant && variant.subtitlesGroup;
  const subRenditions = parsed && parsed.groups && Array.isArray(parsed.groups.subtitles) ? parsed.groups.subtitles : [];
  for (const sub of subRenditions) {
    if (!sub || !sub.url) continue;
    if (subGroup && sub.groupId !== subGroup) continue;
    subs.push({ url: sub.url, language: sub.language || "", name: sub.name || "", headers: headersForUrl(result.headers, baseUrl, sub.url) });
  }
  subs.push(...intentSubs(intent, baseUrl, result.headers));

  return {
    url,
    sourceUrl: result.candidate.url,
    kind: variant ? "hls-media" : result.kind,
    headers: result.headers,
    start,
    parsed: media,
    audioFiles,
    subs,
    effectiveUrl: baseUrl,
  };
}

function previewGate(result, intent) {
  const pageDuration = Number(intent.duration || (intent.nowPlaying && intent.nowPlaying.duration));
  const parsed = result && result.parsed;
  const streamDuration = Number(parsed && parsed.duration);
  // A probe-capped playlist has a lower-bound duration: never gate on it.
  if (parsed && parsed.truncated && !parsed.complete) return "";
  if (pageDuration > 60 && streamDuration > 0 && streamDuration < pageDuration * 0.2) return "short preview";
  if (pageDuration > 60 && streamDuration > 0 && streamDuration <= 15) return "short preview";
  return "";
}

const KIND_LADDER_RANK = { "hls-master": 0, "hls-media": 1, dash: 2, mp4: 3, webm: 4 };
function ladderKey(result) {
  const raw = String((result && result.effectiveUrl) || (result && result.candidate && result.candidate.url) || "");
  try {
    const url = new URL(raw);
    return `${url.protocol.toLowerCase()}//${url.host.toLowerCase()}${url.pathname}${url.search}`;
  } catch { return raw.toLowerCase(); }
}
// Distinct rungs: winner first, then score-ordered alternates (alternate CDN /
// DASH / progressive), deduped by normalized URL, capped at three.
function orderLadder(winner, playable) {
  const rest = (Array.isArray(playable) ? playable : []).filter((result) => result && result !== winner);
  rest.sort((a, b) =>
    (Number(b.candidate.staticScore) || 0) - (Number(a.candidate.staticScore) || 0) ||
    (KIND_LADDER_RANK[a.kind] ?? 5) - (KIND_LADDER_RANK[b.kind] ?? 5) ||
    a.completedAt - b.completedAt ||
    compareStrings(String(a.candidate.url), String(b.candidate.url))
  );
  const ordered = [];
  const seen = new Set();
  for (const result of [winner, ...rest]) {
    if (!result) continue;
    // A split audio playlist is paired onto the video entry; it must never
    // become a video rung of its own (mpv would try to play audio as video).
    if (String((result.candidate && result.candidate.kind) || "").toLowerCase() === "hls-audio-only") continue;
    const key = ladderKey(result);
    if (seen.has(key)) continue;
    seen.add(key);
    ordered.push(result);
    if (ordered.length >= MAX_LADDER_RUNGS) break;
  }
  return ordered;
}

// FebBox-style sites capture video and audio as two separate HLS playlists.
// The video is the top candidate; its audio sibling is probed in the same race
// but classified hls-audio-only, so attach it to the chosen entry explicitly.
// Page-reported subtitle/caption tracks, valid for cold and warm entries alike.
function intentSubs(intent, baseUrl, headers) {
  const tracks = Array.isArray(intent.tracks) ? intent.tracks
    : Array.isArray(intent.subtitles) ? intent.subtitles
      : Array.isArray(intent.subs) ? intent.subs : [];
  const subs = [];
  for (const track of tracks) {
    if (!track) continue;
    if (track.kind && !/^(subtitles|captions)$/i.test(String(track.kind))) continue;
    const trackUrl = absoluteUrl(track.url || track.src, intent.pageUrl || baseUrl);
    if (!trackUrl || !/\.(?:vtt|srt|ass)(?:$|[?#])/i.test(trackUrl)) continue;
    subs.push({ url: trackUrl, language: track.language || track.srclang || "", name: track.label || "", headers });
  }
  return subs;
}

function splitAudioFor(winner, intent, raceResults) {
  if (!winner || !winner.candidate ||
      String(winner.candidate.kind || "").toLowerCase() !== "hls-video-only") return null;
  const results = Array.isArray(raceResults) ? raceResults : [];
  const probed = results.find((result) => result && result.ok && result.candidate &&
    String(result.candidate.kind || "").toLowerCase() === "hls-audio-only");
  if (probed) {
    const url = probed.effectiveUrl || probed.candidate.url;
    return {
      url,
      language: probed.candidate.language || "",
      name: probed.candidate.name || "",
      headers: headersForUrl(probed.headers || {}, probed.candidate.url, url),
    };
  }
  const captured = ((intent && intent.candidates) || []).find((candidate) => candidate &&
    String(candidate.kind || "").toLowerCase() === "hls-audio-only" &&
    candidate.url && isSafeUrl(candidate.url));
  if (!captured) return null;
  return {
    url: captured.url,
    language: captured.language || "",
    name: captured.name || "",
    headers: headerMap(captured.headers),
  };
}

// Proxy quirks can fail every probe even though the top captured manifest is
// playable. Allow the highest-scored captured HLS manifest (>= 1000) through
// with its captured headers rather than returning primary: null.
function fallbackManifestResult(intent) {
  const candidates = (intent && Array.isArray(intent.candidates)) ? intent.candidates : [];
  const top = candidates.filter((candidate) => {
    if (!candidate || !candidate.url || !isSafeUrl(candidate.url)) return false;
    if (!/^hls-(?:master|media|video-only)$/i.test(String(candidate.kind || ""))) return false;
    return (Number(candidate.staticScore) || 0) >= 1000;
  }).sort((a, b) => (Number(b.staticScore) || 0) - (Number(a.staticScore) || 0))[0];
  if (!top) return null;
  return {
    candidate: top,
    ok: true,
    reason: "unverified manifest fallback",
    kind: /master/i.test(String(top.kind)) ? "hls-master" : "hls-media",
    parsed: null,
    headers: headerMap(top.headers),
    effectiveUrl: top.url,
    status: 200,
    completedAt: Date.now(),
    elapsedMs: 0,
  };
}

// A page rung behind every capturable ladder: a signed manifest can be dead by
// the time mpv opens it, and only the page itself can mint a new signature. It
// is always the last rung, never the primary, and yt-dlp-unsupported hosts
// (FebBox-style shares) never get one. pageRung=false is the user's opt-out.
function pushPageRung(entries, intent, primary) {
  const pageUrl = String(intent.pageUrl || "");
  if (!pageUrl || !ytdlSupported(pageUrl) || !isSafeUrl(pageUrl)) return;
  if (entries.length >= MAX_LADDER_RUNGS) return;
  if (entries.some((entry) => entry.url === pageUrl)) return;
  entries.push({
    url: pageUrl,
    sourceUrl: pageUrl,
    kind: "page",
    // yt-dlp resolves the page, but the CDN requests it makes still want the
    // page's Referer/Origin/UA, so the primary's captured map is inherited.
    headers: primary.headers,
    start: primary.start,
    subs: [],
    audioFiles: [],
    effectiveUrl: pageUrl,
  });
}

// A signed manifest that already carries the browser's Origin/Referer/UA is
// promoted exactly like the no-winner fallback: no HTTP request, mpv becomes the
// first client to touch the token. The paired audio still comes from the
// captured candidates, so a FebBox video-only manifest keeps its sound.
function signedManifestResult(candidate) {
  return {
    candidate,
    ok: true,
    reason: "signed manifest (probe skipped)",
    kind: /master/i.test(String(candidate.kind)) ? "hls-master" : "hls-media",
    parsed: null,
    headers: headerMap(candidate.headers),
    effectiveUrl: candidate.url,
    status: 200,
    completedAt: Date.now(),
    elapsedMs: 0,
    probeSkipped: true,
  };
}

async function buildPlan(intent = {}, prefs = {}, options = {}) {
  // Prepared results (fresh prepare-cache entries) replace the probe race; they
  // are not a separate plan. Everything below builds the ladder identically.
  const prepared = Array.isArray(options.prepared) ? options.prepared.filter(Boolean) : [];
  const candidates = Array.isArray(intent.candidates) ? intent.candidates : [];
  const skipProbe = prepared.length === 0 && isSignedManifestCandidate(candidates[0]);
  const race = prepared.length
    ? { results: prepared.slice(), winner: prepared[0] }
    : skipProbe
      ? { results: [signedManifestResult(candidates[0])], winner: null, elapsedMs: 0 }
      : await probeRace(intent.candidates, options);
  const playable = race.results.filter((result) => result.ok && !previewGate(result, intent));
  let winner = race.winner && !previewGate(race.winner, intent) ? race.winner : orderLadder(null, playable)[0];
  if (!winner && !race.results.some((result) => result.reason === "DRM protected" || previewGate(result, intent))) {
    const fallbackResult = fallbackManifestResult(intent);
    if (fallbackResult) {
      race.results.push(fallbackResult);
      playable.push(fallbackResult);
      winner = fallbackResult;
    }
  }
  let entryDrm = false;
  let entryPreview = false;
  const failPlan = (extraReason) => {
    const drm = extraReason === "DRM protected" || race.results.some((result) => result.reason === "DRM protected");
    const preview = extraReason === "short preview" || race.results.some((result) => previewGate(result, intent));
    return {
      primary: null, fallbacks: [], mpvOptions: {}, subs: [], audioFiles: [],
      reasons: [drm ? "DRM protected" : preview ? "short preview" : "No playable stream"],
      probes: race.results,
    };
  };
  if (!winner) return failPlan();
  const ordered = orderLadder(winner, playable);
  const settled = await Promise.all(ordered.map((result) => planEntry(result, intent, prefs, options)));
  const entries = [];
  const seenEntryUrls = new Set();
  for (const entry of settled) {
    if (!entry) { entryDrm = true; continue; }              // DRM found in the resolved media playlist
    if (previewGate(entry, intent)) { entryPreview = true; continue; } // variant resolved to a preview
    const key = ladderKey({ effectiveUrl: entry.url });
    if (seenEntryUrls.has(key)) continue;                   // two masters -> same media playlist
    seenEntryUrls.add(key);
    entries.push(entry);
  }
  if (entries.length === 0) return failPlan(entryDrm ? "DRM protected" : entryPreview ? "short preview" : undefined);
  // A picked HLS variant hides the original master URL (both share effectiveUrl
  // with the probe result). Keep that raw manifest as a rung behind the variant:
  // mpv's own demuxer can often play it when the direct variant fails.
  const primary = entries[0];
  const splitAudio = splitAudioFor(winner, intent, race.results);
  if (splitAudio && !(primary.audioFiles || []).some((audio) => audio && audio.url === splitAudio.url)) {
    primary.audioFiles = [...(primary.audioFiles || []), splitAudio];
  }
  // The capture can also carry the paired audio directly on the video
  // candidate (audioUrl), without the audio playlist ever appearing as its own
  // candidate. Use it rather than planning a silent video.
  if (!(primary.audioFiles || []).length) {
    const pairedAudio = winner && winner.candidate && winner.candidate.audioUrl;
    if (pairedAudio && isSafeUrl(pairedAudio)) {
      const audioHeaders = winner.candidate.audioHeaders &&
        Object.keys(winner.candidate.audioHeaders).length
        ? winner.candidate.audioHeaders : winner.candidate.headers;
      primary.audioFiles = [{
        url: pairedAudio,
        language: "",
        name: "",
        headers: headerMap(audioHeaders),
      }];
    }
  }
  if (primary.kind === "hls-media" && primary.sourceUrl && primary.sourceUrl !== primary.url &&
      !entries.some((entry) => entry.url === primary.sourceUrl)) {
    entries.splice(1, 0, {
      url: primary.sourceUrl,
      sourceUrl: primary.sourceUrl,
      kind: "hls-master",
      headers: primary.headers,
      start: primary.start,
      subs: [],
      audioFiles: [],
      effectiveUrl: primary.sourceUrl,
    });
    if (entries.length > MAX_LADDER_RUNGS) entries.length = MAX_LADDER_RUNGS;
  }
  // FebBox-style split sites capture one video playlist plus one audio
  // playlist; the video-only winner has no alternate CDN rung, so a single
  // transient CDN error ended the ladder with fallbackCount 0. Keep the raw
  // captured candidate as a retry rung, and the page URL behind it when mpv's
  // ytdl_hook can resolve that host.
  if (String((winner && winner.candidate && winner.candidate.kind) || "").toLowerCase() === "hls-video-only" &&
      primary.kind !== "hls-master") {
    const rawUrl = String(primary.sourceUrl || (winner.candidate && winner.candidate.url) || "");
    // A media-playlist entry resolves to the captured URL itself; pushing it
    // again only duplicated rung 0 (log: rungs=0:403,1:-) and burned a second
    // request on the same dead signature.
    if (entries.length < MAX_LADDER_RUNGS && rawUrl && isSafeUrl(rawUrl) && rawUrl !== primary.url) {
      entries.push({
        url: rawUrl,
        sourceUrl: rawUrl,
        kind: primary.kind,
        headers: primary.headers,
        start: primary.start,
        subs: [],
        audioFiles: [],
        effectiveUrl: rawUrl,
      });
    }
    pushPageRung(entries, intent, primary);
  }
  // The same last rung for a variant+master capture: the master shares the
  // variant's signature, so one dead token exhausts both manifests.
  if (options.pageRung !== false) pushPageRung(entries, intent, primary);
  return {
    primary: entries[0],
    fallbacks: entries.slice(1),
    mpvOptions: { headers: entries[0].headers, start: entries[0].start, hlsBitrate: entries[0].hlsBitrate || 0 },
    subs: entries[0].subs || [],
    audioFiles: entries[0].audioFiles || [],
    reasons: [],
    probes: race.results,
  };
}

module.exports = {
  PROBE_TIMEOUT_MS,
  RACE_BUDGET_MS,
  SCORE_GRACE_MS,
  headerMap,
  isInitSegmentUrl,
  isManifestUrl,
  isSignedManifestUrl,
  isSignedManifestCandidate,
  isSegmentUrl,
  mp4Boxes,
  initOnlyBody,
  parseAttributeList,
  parseHls,
  drmInHls,
  drmInDash,
  classifyBody,
  probeCandidate,
  probeRace,
  pickVariant,
  previewGate,
  readHlsMedia,
  buildPlan,
  headersForUrl,
  pickAudioRendition,
  orderLadder,
  splitAudioFor,
  fallbackManifestResult,
};