"use strict";
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { isSafeUrl, isSafePlanUrl, redirectTarget, redirectHeaders, launchHeaders, ytdlSupported } = require("./sanitizer");
const { synthesizedMasterPath: safeSynthesizedMasterPath } = require("./protocol");
const { armForEntry, hostnameForPlan } = require("./origin-strategy");
const { detectDisguisedMediaOffset } = require("./stream-relay");
const { hasBrowserCues } = require("./vtt-converter");
const { mediaDisplayTitle } = require("./mpv-launcher");
const taxonomy = require("../browser-extension/shared/player-taxonomy.js");

const PROBE_TIMEOUT_MS = 1500;
// Verified-Primary Contract: one request may never block a launch longer than
// this. Early abort usually settles the losers far sooner.
const VERIFY_TIMEOUT_MS = 1000;
const RACE_BUDGET_MS = 400;
const SCORE_GRACE_MS = 300;
// A split-audio probe is verified for pairing only, so it gets its own
// cancellation window after the race winner is known: the audio result must
// still reach splitAudioFor, but a slow audio CDN may not block the launch.
const AUDIO_PAIR_GRACE_MS = 400;
const MAX_CANDIDATES = 3;
const MAX_LADDER_RUNGS = 3;
const PROBE_RANGE_BYTES = 1024;      // first attempt: Range bytes=0-1023
const PROBE_READ_CAP = 4096;         // never buffer more than 4 KB per probe
const MEDIA_PLAYLIST_CAP = 65536;    // media playlists can be large; 1 KB truncates them
const RETRY_STATUSES = new Set([400, 403, 405, 416, 501]); // Range/HEAD blocked -> plain GET
// 2 KB is enough for detectDisguisedMediaOffset's fake-image scan, so a signed
// segment proves both liveness and a PNG/JPEG/GIF/BMP header in one request.
const VERIFY_SEGMENT_RANGE = "bytes=0-2047";
const SYNTHESIZED_MASTER_TTL_MS = 30000;

// A race-budget deadline is not in-flight work: abortLosers() cancels the
// probes when it fires, so the deadline must not keep the host alive on its own.
function sleepUnref(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, Math.max(0, ms));
    if (timer.unref) timer.unref();
  });
}
function compareStrings(a, b) { return a < b ? -1 : a > b ? 1 : 0; }

// One request's own 1000 ms ceiling, linked to the race's shared controller so
// the first verified candidate can cancel every slower loser still in flight.
// The timer is live in-flight work: it keeps Node alive until release() clears
// it in the probe's finally block. Unref'ing it let a pending probe time out
// only after the test runner had already declared the event loop empty.
function linkedAbort(timeoutMs, externalSignal) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1, timeoutMs));
  const onAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort();
    else externalSignal.addEventListener("abort", onAbort);
  }
  return {
    signal: controller.signal,
    release() {
      clearTimeout(timer);
      if (externalSignal) externalSignal.removeEventListener("abort", onAbort);
    },
  };
}

// The probe must send exactly what the launcher will send. Kept as a thin
// wrapper so a bare map and an {headers} entry behave identically. Going
// through launchHeaders (not a hand-rolled copy) means the probe sees the same
// canonical, deduplicated, denied-header-filtered map mpv receives.
function headerMap(headers) {
  let entry = { headers: headers || {} };
  if (Array.isArray(headers)) {
    const map = {};
    // Match launchHeaders/sanitizer.js: a blank value is not a header. Sending
    // "Cookie: \"\"" makes some CDNs return 400 where mpv's own request succeeds.
    for (const header of headers) {
      if (header && header.name && header.value) map[header.name] = header.value;
    }
    entry = { headers: map };
  }
  const out = {};
  for (const item of launchHeaders(entry).map.values()) out[item.name] = item.value;
  return out;
}

// Fill a generated entry from the winning candidate without letting a stale or
// partial entry map hide the request headers mpv needs. Own values win; the
// fallback only supplies names the entry is missing (case-insensitively).
function mergeRequestHeaders(own, inherited) {
  const out = headerMap(inherited);
  for (const [name, value] of Object.entries(headerMap(own))) {
    for (const key of Object.keys(out)) {
      if (key.toLowerCase() === name.toLowerCase()) delete out[key];
    }
    out[name] = value;
  }
  return out;
}

// A caller may hand synthesizeMaster an entry that lost its header map (for
// example a warm prepare result). Recover the map from the captured candidate
// that produced the playlist, never from an unrelated candidate.
function headerFallbackForEntry(entry, intent) {
  const wanted = new Set([entry && entry.url, entry && entry.sourceUrl, entry && entry.effectiveUrl]
    .filter((value) => typeof value === "string" && value));
  if (!wanted.size) return {};
  const candidates = intent && Array.isArray(intent.candidates) ? intent.candidates : [];
  const match = candidates.find((candidate) => candidate && wanted.has(candidate.url));
  return (match && match.headers) || {};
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
const SIGNED_QUERY_RE = /^(?:key\d*|sign|signature|token|expires?|expiry|hdnts|policy|sig|auth|auth_key|hash)$/i;
function hasSignedQuery(value) {
  try {
    const parsed = new URL(String(value));
    for (const name of parsed.searchParams.keys()) {
      if (SIGNED_QUERY_RE.test(name)) return true;
    }
  } catch { /* not a parseable URL */ }
  return false;
}
function isSignedManifestUrl(value) {
  if (!/\.m3u8$/i.test(urlPath(value))) return false;
  return hasSignedQuery(value);
}

// An extensionless proxy manifest (hls.shegu.net/m3u8_proxy/<id>/video) carries
// the same KEY*/sign/expires query parameters without a .m3u8 path. A captured
// HLS candidate with one of those parameters must take the segment-only path
// too, or a plain manifest probe spends the playlist token.
function isSignedManifestCandidateUrl(candidate) {
  const url = candidate && candidate.url;
  if (!url) return false;
  if (isSignedManifestUrl(url)) return true;
  const kind = String((candidate && candidate.kind) || "").toLowerCase();
  return kind.startsWith("hls-") && hasSignedQuery(url);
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
  return Boolean(candidate && isSignedManifestCandidateUrl(candidate) &&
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
  if (Number.isFinite(total) && total > PROBE_READ_CAP) return false;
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

// SSAI playlists carry ad-pod segments inline, so the only place to drop them
// is the relay's manifest rewrite. Flagging the playlist here is what routes an
// otherwise direct-to-mpv primary through that rewrite.
function hasSsaiAdMarkers(text) {
  return /(?:^|\n)#EXT-X-CUE-OUT(?:-CONT)?(?::|\b)|#EXT-X-DATERANGE:[^\n]*(?:twitch-stitched-ad|SCTE35-OUT=|CLASS="[^"]*ad[^"]*")/i
    .test(String(text || ""));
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
  const urlPolicy = { allowLoopback: meta.allowLoopback === true };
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
      const resolved = next ? absoluteUrl(next, baseUrl) : null;
      const url = resolved && isSafePlanUrl(resolved, urlPolicy) ? resolved : null;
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
      if (type === "audio" || type === "subtitles") {
        const resolved = attrs.URI ? absoluteUrl(attrs.URI, baseUrl) : null;
        groups[type].push({
          groupId: attrs["GROUP-ID"] || "",
          language: attrs.LANGUAGE || "",
          name: attrs.NAME || "",
          default: String(attrs.DEFAULT || "").toUpperCase() === "YES",
          channels: attrs.CHANNELS || "",
          url: resolved && isSafePlanUrl(resolved, urlPolicy) ? resolved : null,
        });
      }
      continue;
    }
    if (/^#EXTINF:/i.test(line)) { duration += Number.parseFloat(line.slice(8)) || 0; segmentCount += 1; }
    if (/^#EXT-X-DISCONTINUITY(?![\w-])/i.test(line)) discontinuities += 1;
    if (/^#EXT-X-ENDLIST/i.test(line)) endlist = true;
    if (/^#EXT-X-PLAYLIST-TYPE:/i.test(line)) playlistType = line.slice(line.indexOf(":") + 1).trim().toUpperCase();
    if (/^#EXT-X-TARGETDURATION:/i.test(line)) targetDuration = Number(line.slice(line.indexOf(":") + 1)) || 0;
  }
  // CUE-OUT / SCTE35 pods: a playlist that is almost entirely ad time is an ad
  // pod, not the feature. Mid-roll pods stay metrics, never gates.
  const adPods = taxonomy.hlsAdPods(text);
  const truncated = Boolean(meta.truncated) && !endlist;
  // Masters have no ENDLIST: their live state is UNKNOWN, not live.
  const live = isMaster ? null : (endlist || playlistType === "VOD" ? false : (truncated ? null : true));
  return {
    kind: isMaster ? "hls-master" : "hls-media",
    variants,
    groups,
    duration,
    discontinuities,
    cueOutDuration: adPods.cueOutDuration,
    hasCueOut: adPods.hasCueOut,
    live,
    drm: drmInHls(text),
    playlistType,
    targetDuration,
    segmentCount,
    truncated,
    complete: !truncated,
  };
}

// The first real media URI in a media playlist: the first non-tag line after
// #EXTINF. #EXT-X-MAP init segments are deliberately skipped because a ranged
// init box proves nothing about whether the media segment can be fetched.
function firstMediaSegmentUrl(text, baseUrl, options = {}) {
  const urlPolicy = { allowLoopback: options.allowLoopback === true };
  const lines = String(text || "").split(/\r?\n/).map((line) => line.trim());
  let afterExtinf = false;
  for (const line of lines) {
    if (!line) continue;
    if (/^#EXTINF:/i.test(line)) { afterExtinf = true; continue; }
    if (line.startsWith("#")) continue;
    const resolved = absoluteUrl(line, baseUrl);
    if (afterExtinf) return resolved && isSafePlanUrl(resolved, urlPolicy) ? resolved : null;
    // A malformed playlist without EXTINF: accept the first plain URI that is
    // not an init segment, so verification never fails only on formatting.
    if (resolved && !isInitSegmentUrl(resolved) && isSafePlanUrl(resolved, urlPolicy)) return resolved;
  }
  return null;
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
  const disguised = detectDisguisedMediaOffset(bytes);
  if (disguised) return disguised.contentType === "video/mp2t" ? "mpegts" : "mp4";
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

async function fetchPlanUrl(fetchImpl, url, init, options) {
  let headers = init.headers;
  for (let hops = 0; ; hops++) {
    const response = await fetchImpl(url, { ...init, headers, redirect: "manual" });
    if (![301, 302, 303, 307, 308].includes(response.status)) return { response, headers };
    await response.body?.cancel?.();
    const next = redirectTarget(url, response.headers.get("location"), hops, options);
    headers = redirectHeaders(headers, url, next);
    url = next;
  }
}

async function probeCandidate(candidate, options = {}) {
  const startedAt = Date.now();
  const timeoutMs = Math.min(PROBE_TIMEOUT_MS, Math.max(1, Number(options.timeoutMs) || PROBE_TIMEOUT_MS));
  const deadline = startedAt + timeoutMs; // ONE ceiling across both attempts
  const url = candidate && candidate.url;
  const fail = (reason, extra = {}) => ({ candidate, ok: false, reason, elapsedMs: Date.now() - startedAt, completedAt: Date.now(), ...extra });
  if (!isSafePlanUrl(url, { allowLoopback: options.allowLoopback === true })) return fail("unsafe URL");
  if (isInitSegmentUrl(url)) return fail("init segment");
  if (isSegmentCandidate(candidate)) return fail("media segment");
  const fetchImpl = options.fetch || globalThis.fetch;
  const baseHeaders = headerMap(candidate.headers);
  const manifestRequest = isManifestUrl(url);
  let lastStatus = 0;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const remaining = deadline - Date.now();
    if (attempt > 0 && remaining < 50) break;
    const link = linkedAbort(Math.max(1, remaining), options.signal);
    try {
      const headers = { ...baseHeaders };
      if (attempt === 0 && !manifestRequest) headers.Range = `bytes=0-${PROBE_RANGE_BYTES - 1}`;
      const { response, headers: sentHeaders } = await fetchPlanUrl(fetchImpl, url, { method: "GET", headers, signal: link.signal }, options);
      const ttfbMs = Date.now() - startedAt;
      if (response.url && !isSafePlanUrl(response.url, { allowLoopback: options.allowLoopback === true })) {
        try { if (response.body && typeof response.body.cancel === "function") await response.body.cancel(); } catch { /* ignore */ }
        return fail("unsafe redirect");
      }
      lastStatus = response.status;
      if (attempt === 0 && RETRY_STATUSES.has(response.status)) {
        // Range/HEAD blocked: degrade to a plain GET, abort after the first 4 KB.
        try { if (response.body && typeof response.body.cancel === "function") await response.body.cancel(); } catch { /* ignore */ }
        continue;
      }
      // A playlist must be read whole (synthesis reuses this exact body); a
      // media file is capped so a Range-ignoring server cannot stream it all.
      const readCap = manifestRequest ? MEDIA_PLAYLIST_CAP : PROBE_READ_CAP;
      const { buffer, truncated } = await readProbeBody(response, readCap);
      const effectiveUrl = response.url || url; // resolve relative URIs against the FINAL URL
      const disguisedSegment = Boolean(detectDisguisedMediaOffset(buffer));
      const kind = classifyBody(buffer, response.headers && response.headers.get("content-type"));
      const parsed = kind === "hls"
        ? parseHls(buffer, effectiveUrl, { truncated, allowLoopback: options.allowLoopback === true })
        : null;
      const manifestText = kind === "hls" || kind === "dash" ? buffer.toString("utf8") : "";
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
        manifestText,
        headers: headersForUrl(headerMap(sentHeaders), url, effectiveUrl),
        effectiveUrl,
        ...(disguisedSegment ? { disguisedSegment: true } : {}),
        ...(hasSsaiAdMarkers(manifestText) ? { ssaiAds: true } : {}),
        ttfbMs,
        elapsedMs: Date.now() - startedAt,
        completedAt: Date.now(),
      };
    } catch (error) {
      const aborted = Boolean(options.signal && options.signal.aborted);
      return fail(aborted ? "probe aborted" : error && error.name === "AbortError" ? "probe timeout" : "probe failed");
    } finally {
      link.release();
    }
  }
  return fail("not playable", { status: lastStatus || undefined });
}

// Read one manifest (or variant) with the launch headers and the 1200 ms
// per-request ceiling. The body is returned so synthesis can reuse it instead
// of asking the CDN for the same playlist a second time.
async function fetchPlaylistText(url, headers, options = {}) {
  const fetchImpl = options.fetchImpl || options.fetch || globalThis.fetch;
  const allowLoopback = options.allowLoopback === true;
  if (!isSafePlanUrl(url, { allowLoopback })) return { ok: false, status: 403 };
  const link = linkedAbort(options.timeoutMs || VERIFY_TIMEOUT_MS, options.signal);
  try {
    const { response, headers: sentHeaders } = await fetchPlanUrl(fetchImpl, url, { method: "GET", headers, signal: link.signal }, options);
    if (response.url && !isSafePlanUrl(response.url, { allowLoopback })) {
      try { if (response.body && typeof response.body.cancel === "function") await response.body.cancel(); } catch { /* ignore */ }
      return { ok: false, status: 403 };
    }
    if (response.status !== 200 && response.status !== 206) {
      try { if (response.body && typeof response.body.cancel === "function") await response.body.cancel(); } catch { /* ignore */ }
      return { ok: false, status: response.status };
    }
    const { buffer, truncated } = await readProbeBody(response, MEDIA_PLAYLIST_CAP);
    return {
      ok: true,
      status: response.status,
      buffer,
      truncated,
      effectiveUrl: response.url || url,
      headers: headersForUrl(sentHeaders, url, response.url || url),
    };
  } finally {
    link.release();
  }
}

// Signed manifests are verified without spending the playlist token twice:
// fetch the playlist text once, then prove the first media segment answers
// with a 2 KB ranged read (enough to detect a fake-image header). The fetched
// text travels back to buildPlan so synthesizeMaster never re-requests it.
async function verifySignedCandidate(candidate, options = {}) {
  const startedAt = Date.now();
  const timeoutMs = Math.min(VERIFY_TIMEOUT_MS, Math.max(1, Number(options.timeoutMs) || VERIFY_TIMEOUT_MS));
  const baseHeaders = headerMap(candidate && candidate.headers);
  const fail = (reason, extra = {}) => ({
    candidate, ok: false, reason, signed: true,
    elapsedMs: Date.now() - startedAt, completedAt: Date.now(), ...extra,
  });
  const url = candidate && candidate.url;
  if (!isSafePlanUrl(url, { allowLoopback: options.allowLoopback === true })) return fail("unsafe URL");
  try {
    const manifest = await fetchPlaylistText(url, baseHeaders, { ...options, timeoutMs });
    if (!manifest.ok) return fail("not playable", { status: manifest.status || undefined });
    const effectiveUrl = manifest.effectiveUrl;
    const manifestText = manifest.buffer.toString("utf8");
    if (!/^#EXTM3U/i.test(manifestText.replace(/^\uFEFF/, "").trimStart())) {
      return fail("not playable", { status: manifest.status });
    }
    const parsed = parseHls(manifestText, effectiveUrl, {
      truncated: manifest.truncated,
      allowLoopback: options.allowLoopback === true,
    });
    if (parsed.drm) {
      return fail("DRM protected", { status: manifest.status, kind: parsed.kind, parsed, manifestText, effectiveUrl });
    }

    // A signed master cannot expose the segment itself; fetch its first media
    // variant once, then use that playlist's first segment for the ranged check.
    let mediaUrl = effectiveUrl;
    let mediaHeaders = manifest.headers;
    let mediaText = manifestText;
    let mediaParsed = parsed;
    let fetchedVariant = null;
    if (parsed.kind === "hls-master") {
      // Verify the variant planEntry will launch (same pickVariant inputs), so the
      // segment check proves the stream that plays and planEntry can reuse the
      // fetched body. Without a hint (or a pick) the first variant is checked.
      const hint = options.variantHint || {};
      const variant = pickVariant(parsed.variants, hint.currentHeight, hint.maxHeight) || parsed.variants[0];
      if (!variant || !variant.url) {
        return fail("media segment missing", { status: manifest.status, kind: parsed.kind, parsed, manifestText, effectiveUrl });
      }
      const variantBody = await fetchPlaylistText(variant.url, headersForUrl(manifest.headers, effectiveUrl, variant.url), { ...options, timeoutMs });
      if (!variantBody.ok) {
        return fail("not playable", { status: variantBody.status || undefined, kind: parsed.kind, parsed, manifestText, effectiveUrl });
      }
      mediaUrl = variantBody.effectiveUrl;
      mediaHeaders = variantBody.headers;
      mediaText = variantBody.buffer.toString("utf8");
      mediaParsed = parseHls(mediaText, mediaUrl, {
        truncated: variantBody.truncated,
        allowLoopback: options.allowLoopback === true,
      });
      if (mediaParsed.drm) {
        return fail("DRM protected", { status: manifest.status, kind: parsed.kind, parsed, manifestText, effectiveUrl });
      }
      // planEntry must reuse this parsed body: fetching the signed variant a
      // second time would spend its token after the ranged segment check.
      fetchedVariant = { url: variant.url, parsed: mediaParsed, effectiveUrl: mediaUrl, text: mediaText };
    }

    const segmentUrl = firstMediaSegmentUrl(mediaText, mediaUrl, options);
    if (!segmentUrl) {
      return fail("media segment missing", { status: manifest.status, kind: parsed.kind, parsed, manifestText, effectiveUrl });
    }
    const segmentHeaders = {
      ...headersForUrl(mediaHeaders, mediaUrl, segmentUrl),
      Range: VERIFY_SEGMENT_RANGE,
    };
    const segment = await fetchPlaylistText(segmentUrl, segmentHeaders, { ...options, timeoutMs });
    if (!segment.ok) {
      return fail("not playable", { status: segment.status || undefined, kind: parsed.kind, parsed, manifestText, effectiveUrl });
    }
    // Some CDNs answer a missing object with HTML + 200. A one-byte fetch that
    // comes back as an HTML document is not a verified media segment.
    const head = segment.buffer.toString("utf8").replace(/^\uFEFF/, "").trimStart().toLowerCase();
    if (head.startsWith("<!doctype html") || head.startsWith("<html")) {
      return fail("not playable", { status: segment.status, kind: parsed.kind, parsed, manifestText, effectiveUrl });
    }
    const disguisedSegment = Boolean(detectDisguisedMediaOffset(segment.buffer));
    return {
      candidate,
      ok: true,
      reason: "playable (segment verified)",
      status: manifest.status,
      segmentStatus: segment.status,
      kind: parsed.kind,
      parsed,
      manifestText,
      mediaManifestText: mediaText,
      fetchedVariant,
      headers: manifest.headers,
      effectiveUrl,
      signed: true,
      segmentVerified: true,
      ...(disguisedSegment ? { disguisedSegment: true } : {}),
      ...(hasSsaiAdMarkers(manifestText + "\n" + mediaText) ? { ssaiAds: true } : {}),
      elapsedMs: Date.now() - startedAt,
      completedAt: Date.now(),
    };
  } catch (error) {
    const aborted = Boolean(options.signal && options.signal.aborted);
    return fail(aborted ? "probe aborted" : error && error.name === "AbortError" ? "probe timeout" : "probe failed");
  }
}

// Phase 2 zero-probe handoff: the page already downloaded the manifest, so the
// planner parses that text instead of spending a request on the same file.
function manifestResultFromBody(candidate, options = {}) {
  const body = candidate && typeof candidate.manifestBody === "string" ? candidate.manifestBody : "";
  const url = candidate && candidate.url;
  const allowLoopback = options.allowLoopback === true;
  if (!body || !isSafePlanUrl(url, { allowLoopback })) return null;
  const trimmed = body.replace(/^\uFEFF/, "").trimStart();
  const startedAt = Date.now();
  if (/^#EXTM3U/i.test(trimmed)) {
    const parsed = parseHls(body, url, { allowLoopback });
    if (parsed.drm) {
      return {
        candidate,
        ok: false,
        reason: "DRM protected",
        status: 200,
        kind: parsed.kind,
        parsed,
        manifestText: body,
        effectiveUrl: url,
        fromBrowserCache: true,
        elapsedMs: Date.now() - startedAt,
        completedAt: Date.now(),
      };
    }
    return {
      candidate,
      ok: true,
      reason: "browser manifest (probe skipped)",
      status: 200,
      kind: parsed.kind,
      parsed,
      manifestText: body,
      headers: headerMap(candidate.headers),
      effectiveUrl: url,
      fromBrowserCache: true,
      ...(hasSsaiAdMarkers(body) ? { ssaiAds: true } : {}),
      elapsedMs: Date.now() - startedAt,
      completedAt: Date.now(),
    };
  }
  if (/^<MPD\b/i.test(trimmed)) {
    const drm = /<ContentProtection\b/i.test(body);
    if (drm) {
      return {
        candidate,
        ok: false,
        reason: "DRM protected",
        status: 200,
        kind: "dash",
        manifestText: body,
        effectiveUrl: url,
        fromBrowserCache: true,
        elapsedMs: Date.now() - startedAt,
        completedAt: Date.now(),
      };
    }
    return {
      candidate,
      ok: true,
      reason: "browser manifest (probe skipped)",
      status: 200,
      kind: "dash",
      manifestText: body,
      headers: headerMap(candidate.headers),
      effectiveUrl: url,
      fromBrowserCache: true,
      elapsedMs: Date.now() - startedAt,
      completedAt: Date.now(),
    };
  }
  return null;
}

// The Verified-Primary Contract entry point: signed manifests get the
// segment-only check; every other URL keeps the existing manifest/media probe.
async function verifyCandidate(candidate, options = {}) {
  if (typeof options.probe === "function") {
    const result = await options.probe(candidate);
    return { candidate, ...result, completedAt: (result && result.completedAt) || Date.now() };
  }
  const fromBody = manifestResultFromBody(candidate, options);
  if (fromBody) return fromBody;
  if (isSignedManifestCandidateUrl(candidate)) return verifySignedCandidate(candidate, options);
  return probeCandidate(candidate, {
    ...options,
    timeoutMs: Math.min(VERIFY_TIMEOUT_MS, Math.max(1, Number(options.timeoutMs) || VERIFY_TIMEOUT_MS)),
  });
}

const MAX_AUDIO_PROBE_CANDIDATES = 2;

function selectVerifyCandidates(candidates) {
  const selected = [];
  const seen = new Set();
  let videoCount = 0;
  let audioCount = 0;
  for (const candidate of (Array.isArray(candidates) ? candidates : [])) {
    if (!candidate || !candidate.url) continue;
    if (isInitSegmentUrl(candidate.url) || isSegmentCandidate(candidate)) continue;
    const key = ladderKey({ effectiveUrl: candidate.url });
    if (seen.has(key)) continue;
    if (isAudioOnlyCandidate(candidate)) {
      if (audioCount >= MAX_AUDIO_PROBE_CANDIDATES) continue;
      seen.add(key);
      audioCount += 1;
      selected.push(candidate);
    } else {
      if (videoCount >= MAX_CANDIDATES) continue;
      seen.add(key);
      videoCount += 1;
      selected.push(candidate);
    }
    if (videoCount >= MAX_CANDIDATES && audioCount >= MAX_AUDIO_PROBE_CANDIDATES) break;
  }
  return selected;
}

// Split audio is not always an HLS rendition: a DASH capture can carry a plain
// "audio" track (.m4a / audio-only .mp4) that needs the same pairing treatment.
function isAudioOnlyResult(result) {
  const kind = String((result && ((result.candidate && result.candidate.kind) || result.kind)) || "").toLowerCase();
  return kind === "hls-audio-only" || kind === "audio";
}

// Runs the top three distinct candidates at once. The first success starts the
// score-grace window; when it closes the shared AbortController cancels every
// slower loser. A rejecting probe can never reject the race.
async function verifyCandidates(candidates, options = {}) {
  const selected = selectVerifyCandidates(candidates);
  const startedAt = Date.now();
  const controller = new AbortController();
  // Split-audio candidates get a second controller: the winner's abort must not
  // cancel the pairing probe, or the aborted result looks like a failed probe
  // and splitAudioFor drops the audio track of a perfectly good video rung.
  const audioController = new AbortController();
  const audioGraceMs = Number.isFinite(Number(options.audioGraceMs))
    ? Math.max(0, Number(options.audioGraceMs)) : AUDIO_PAIR_GRACE_MS;
  const results = [];
  let aborted = false;
  let loserTimer = null;
  let audioTimer = null;
  const pending = new Set(selected.map((_, idx) => idx));
  const pendingAudio = () => {
    for (const idx of pending) {
      if (isAudioOnlyResult(selected[idx])) return true;
    }
    return false;
  };
  const abortAudio = () => {
    try { audioController.abort(); } catch { /* already aborted */ }
  };
  const abortLosers = () => {
    if (aborted) return;
    aborted = true;
    try { controller.abort(); } catch { /* already aborted */ }
    if (!pendingAudio()) return;
    if (audioGraceMs === 0 || (bestVerified && bestVerified.candidate && bestVerified.candidate.audioUrl && !options.preferredAudioLang)) {
      abortAudio();
      return;
    }
    audioTimer = setTimeout(abortAudio, audioGraceMs);
  };
  let bestVerified = null;
  const pickBetter = (a, b) => {
    if (!a) return b;
    const scoreA = Number(a.candidate && a.candidate.staticScore) || 0;
    const scoreB = Number(b.candidate && b.candidate.staticScore) || 0;
    return scoreB > scoreA + 15 ? b : a;
  };
  const hasHigherPendingCandidate = (winnerResult) => {
    const winnerScore = Number(winnerResult && winnerResult.candidate && winnerResult.candidate.staticScore) || 0;
    for (const idx of pending) {
      const candidate = selected[idx];
      if (!candidate || isAudioOnlyResult(candidate)) continue;
      if ((Number(candidate.staticScore) || 0) > winnerScore) return true;
    }
    return false;
  };
  const noteResult = (idx, result) => {
    pending.delete(idx);
    // Split audio probes are verified for pairing only and must never abort
    // a slower video candidate or steal the race winner slot.
    if (result && result.ok && !isAudioOnlyResult(result)) {
      bestVerified = pickBetter(bestVerified, result);
    }
    if (!bestVerified || aborted) return;
    const grace = Number.isFinite(Number(options.scoreGraceMs))
      ? Math.max(0, Number(options.scoreGraceMs)) : SCORE_GRACE_MS;
    // Independent split playlists can be the entire ladder. Give a second
    // video its existing score grace to finish verifying before cancelling.
    const waitingForMirror = bestVerified.candidate?.kind === "hls-video-only" &&
      !results.some((other) => other !== bestVerified && other.ok && !isAudioOnlyResult(other)) &&
      [...pending].some((index) => selected[index].kind === "hls-video-only");
    if (grace === 0 || (!waitingForMirror && !hasHigherPendingCandidate(bestVerified))) {
      if (loserTimer) {
        clearTimeout(loserTimer);
        loserTimer = null;
      }
      abortLosers();
      return;
    }
    if (!loserTimer) {
      // The grace window is still pending work; it is always cleared below.
      loserTimer = setTimeout(abortLosers, grace);
    }
  };
  const tasks = selected.map((candidate, idx) => {
    const signal = isAudioOnlyResult(candidate) ? audioController.signal : controller.signal;
    return Promise.resolve()
      .then(() => verifyCandidate(candidate, { ...options, signal }))
      .then((result) => {
        const normalized = {
          ...result,
          candidate: (result && result.candidate) || candidate,
          completedAt: (result && result.completedAt) || Date.now(),
        };
        results.push(normalized);
        noteResult(idx, normalized);
        return normalized;
      })
      .catch(() => {
        // A rejecting probe must never reject the race (unhandled rejection).
        const failed = { candidate, ok: false, reason: "probe failed", elapsedMs: Date.now() - startedAt, completedAt: Date.now() };
        results.push(failed);
        noteResult(idx, failed);
        return failed;
      });
  });
  const allDone = Promise.allSettled(tasks);
  const budget = Number(options.raceBudgetMs);
  if (Number.isFinite(budget) && budget > 0) {
    // Legacy prepare-path ceiling. Production waits for allSettled because the
    // aborted losers settle immediately after the grace window.
    await Promise.race([allDone, sleepUnref(Math.max(1, budget)).then(() => abortLosers())]);
  } else {
    await allDone;
  }
  if (loserTimer) clearTimeout(loserTimer);
  if (audioTimer) clearTimeout(audioTimer);
  // Release any audio probe that outlived the race so no timer keeps it live.
  abortAudio();
  const valid = results.filter((result) => result.ok && !isAudioOnlyResult(result)).sort((a, b) =>
    a.completedAt - b.completedAt ||
    (Number(b.candidate.staticScore) || 0) - (Number(a.candidate.staticScore) || 0) ||
    compareStrings(String(a.candidate.url), String(b.candidate.url))
  );
  if (valid.length === 0) return { winner: null, results, elapsedMs: Date.now() - startedAt };
  const first = valid[0];
  const grace = Number.isFinite(Number(options.scoreGraceMs))
    ? Math.max(0, Number(options.scoreGraceMs)) : SCORE_GRACE_MS;
  const graceEnd = first.completedAt + grace;
  const contenders = valid.filter((result) => result.completedAt <= graceEnd);
  const winner = contenders.reduce((best, result) => {
    const score = Number(result.candidate.staticScore) || 0;
    const bestScore = Number(best.candidate.staticScore) || 0;
    return score > bestScore + 15 ? result : best;
  }, first);
  return { winner, results, elapsedMs: Date.now() - startedAt };
}

// Backwards-compatible name used by prepare-cache and the existing tests.
async function probeRace(candidates, options = {}) {
  return verifyCandidates(candidates, options);
}

// Dolby Vision profile 5 renders wrong without libplacebo; prefer a compatible
// rung, but fail forward to it when it is the only variant.
const UNSUPPORTED_CODECS_RE = /(?:^|[,\s])(?:dvhe|dvh1)\.0?5(?:[.,\s]|$)/i;
// Page height the player is showing now: the one input pickVariant needs that
// both the verifier and planEntry must read identically.
function intentCurrentHeight(intent) {
  return intent.currentHeight ||
    (intent.nowPlaying && (intent.nowPlaying.height || intent.nowPlaying.videoHeight));
}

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

async function readHlsMediaEvidence(url, headers, options, deadline = Date.now() + PROBE_TIMEOUT_MS) {
  const allowLoopback = options.allowLoopback === true;
  if (!isSafePlanUrl(url, { allowLoopback })) return null;
  const fetchImpl = options.fetch || globalThis.fetch;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const remaining = deadline - Date.now();
    if (remaining <= 0 || (attempt > 0 && remaining < 50)) return null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(1, remaining));
    try {
      const requestHeaders = { ...headers };
      if (attempt === 0 && !isManifestUrl(url)) requestHeaders.Range = `bytes=0-${MEDIA_PLAYLIST_CAP - 1}`;
      const { response } = await fetchPlanUrl(fetchImpl, url, { method: "GET", headers: requestHeaders, signal: controller.signal }, options);
      if (response.url && !isSafePlanUrl(response.url, { allowLoopback })) {
        try { if (response.body && typeof response.body.cancel === "function") await response.body.cancel(); } catch { /* ignore */ }
        return null;
      }
      if (attempt === 0 && RETRY_STATUSES.has(response.status)) {
        try { if (response.body && typeof response.body.cancel === "function") await response.body.cancel(); } catch { /* ignore */ }
        continue;
      }
      if (response.status !== 200 && response.status !== 206) return null;
      const { buffer, truncated } = await readProbeBody(response, MEDIA_PLAYLIST_CAP);
      if (classifyBody(buffer, response.headers && response.headers.get("content-type")) !== "hls") return null;
      const effectiveUrl = response.url || url;
      const text = buffer.toString("utf8");
      const parsedMedia = parseHls(text, effectiveUrl, { truncated, allowLoopback });
      // A master's ad pod and disguised-segment evidence only exist in the
      // variant playlist, which this fetch just read. Carry both onto the parsed
      // media so planEntry can preserve them for an hls-master launch.
      return {
        parsed: variantWithFlags(parsedMedia, text, buffer),
        reusable: reusableVariant(parsedMedia) && Boolean(firstMediaSegmentUrl(text, effectiveUrl, options)),
      };
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

async function readHlsMedia(url, headers, options = {}) {
  return (await readHlsMediaEvidence(url, headers, options))?.parsed ?? null;
}

function reusableVariant(parsed) {
  return parsed?.kind === "hls-media" && parsed.complete && !parsed.drm;
}

function variantWithFlags(parsed, text, buffer = Buffer.from(text)) {
  return {
    ...parsed,
    ...(detectDisguisedMediaOffset(buffer) ? { disguisedSegment: true } : {}),
    ...(hasSsaiAdMarkers(text) ? { ssaiAds: true } : {}),
  };
}

function selectedVariant(result, intent, prefs) {
  return result.parsed?.kind === "hls-master"
    ? pickVariant(result.parsed.variants, intentCurrentHeight(intent), prefs.maxHeight)
    : null;
}

function variantReadKey(variant, effectiveMasterUrl, headers) {
  const base = new URL(".", effectiveMasterUrl);
  const headerPairs = Object.entries(headers || {}).map(([name, value]) => [name.toLowerCase(), value]);
  headerPairs.sort(([a], [b]) => compareStrings(a, b));
  // Use the resolved media URI and the master's effective directory after
  // redirects. The parsed evidence keeps the variant response's own URL base.
  return JSON.stringify([variant, base.href, headerPairs]);
}

async function readPlanVariant(variant, baseUrl, headers, intent, options, variantReads) {
  const key = variantReadKey(variant, baseUrl, headers);
  if (variantReads.verified.has(key)) return variantReads.verified.get(key);
  const deadline = Date.now() + PROBE_TIMEOUT_MS;
  const read = () => readHlsMediaEvidence(variant.url, headers, options, deadline);
  const pending = variantReads.pending.get(key);
  if (pending) {
    const evidence = await pending;
    // Failed, unsafe, DRM, or incomplete bodies do not replace another rung's
    // own read. A later request may still get a usable playlist.
    if (evidence?.reusable && !previewGate(evidence, intent)) return evidence.parsed;
    return (await read())?.parsed ?? null;
  }
  const request = read();
  variantReads.pending.set(key, request);
  try {
    return (await request)?.parsed ?? null;
  } finally {
    variantReads.pending.delete(key);
  }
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

async function planEntry(result, intent, prefs, options, variantReads) {
  // A warm-cache result already carries the variant metadata the probe would
  // have found. Replaying it here (rather than in a second planner) keeps warm
  // and cold clicks on the same entry shape and ladder.
  if (result.prepared === true) {
    const preparedTime = Number(intent.currentTime);
    // The prepare cache deliberately stores no header values, so a warm result
    // may arrive with result.headers empty. Fall back to the candidate that was
    // just captured; otherwise the synthesized primary would lose the trio
    // globalHeaderArgs promotes onto mpv's CLI.
    const preparedHeaders = mergeRequestHeaders(
      result.headers,
      result.candidate && result.candidate.headers,
    );
    // A warm result has no parsed manifest, so the split audio sibling comes
    // from the captured candidates. Dropping it made a cache-warm FebBox launch
    // play video with no sound while the cold click had audio.
    let preparedAudio = splitAudioFor(result, intent, intent.candidates || []);
    // Cold-path parity: the capture may carry the pair directly on the video
    // candidate without the audio ever appearing as its own candidate.
    if (!preparedAudio && result.candidate && result.candidate.audioUrl &&
        isSafeUrl(String(result.candidate.audioUrl))) {
      const headers = Object.keys(result.candidate.audioHeaders || {}).length
        ? result.candidate.audioHeaders
        : result.candidate.headers;
      preparedAudio = {
        url: String(result.candidate.audioUrl),
        language: "",
        name: "",
        headers: headerMap(headers),
      };
    }
    const preparedSubs = intentSubs(intent, result.candidate.url, preparedHeaders, options);
    const title = mediaDisplayTitle(result.candidate.title) || mediaDisplayTitle(intent.title);
    // The prepare worker may have already written the synthesized master into
    // os.tmpdir(). Use that file instead of re-fetching or re-writing it; the
    // verified raw playlist is added as the first fallback by buildPlan.
    const preparedSynthesized = options.verifiedPrimary !== false && result.synthesizedLocalPath
      ? safeSynthesizedMasterPath(result.synthesizedLocalPath) : "";
    if (preparedSynthesized) {
      const embeddedAudioUrls = (result.synthesizedMaster && Array.isArray(result.synthesizedMaster.audioUrls) && result.synthesizedMaster.audioUrls.length > 0)
        ? result.synthesizedMaster.audioUrls
        : [];
      const embeddedAudio = Boolean(result.synthesizedMaster && result.synthesizedMaster.embeddedAudio === true);
      return {
        url: preparedSynthesized,
        localPath: preparedSynthesized,
        sourceUrl: result.candidate.url,
        ...(title ? { title } : {}),
        kind: "hls-synthesized",
        headers: preparedHeaders,
        start: result.live || !(preparedTime > 0) ? null : preparedTime,
        subs: preparedSubs,
        audioFiles: preparedAudio ? [preparedAudio] : [],
        embeddedAudioUrls,
        embeddedAudio,
        effectiveUrl: result.effectiveUrl || result.candidate.url,
        hlsBitrate: result.hlsBitrate || 0,
        ...(result.disguisedSegment === true ? { disguisedSegment: true } : {}),
        ...(result.ssaiAds === true ? { ssaiAds: true } : {}),
      };
    }
    return {
      url: result.candidate.url,
      sourceUrl: result.candidate.url,
      ...(title ? { title } : {}),
      kind: result.kind || "stream",
      headers: preparedHeaders,
      start: result.live || !(preparedTime > 0) ? null : preparedTime,
      subs: preparedSubs,
      audioFiles: preparedAudio ? [preparedAudio] : [],
      effectiveUrl: result.effectiveUrl || result.candidate.url,
      hlsBitrate: result.hlsBitrate || 0,
      ...(result.disguisedSegment === true ? { disguisedSegment: true } : {}),
      ...(result.ssaiAds === true ? { ssaiAds: true } : {}),
    };
  }
  const parsed = result.parsed;
  const baseUrl = result.effectiveUrl || result.candidate.url;
  const currentHeight = intentCurrentHeight(intent);
  const variant = selectedVariant(result, intent, prefs);
  const url = variant ? variant.url : result.candidate.url;
  // A signed master's variant was already fetched (and its first segment
  // checked) by verifyCandidate; reusing that body keeps the token single-use.
  const fetchedVariant = variant && result.fetchedVariant && result.fetchedVariant.url === variant.url
    ? result.fetchedVariant : null;
  const variantHeaders = variant ? headersForUrl(result.headers, baseUrl, variant.url) : result.headers;
  const media = fetchedVariant
    ? fetchedVariant.parsed
    : variant ? await readPlanVariant(variant, baseUrl, variantHeaders, intent, options, variantReads) : parsed;
  if (media && media.drm) return null; // master was clean but the variant is encrypted
  // Warm parity: a master launched as-is (no picked variant) must still honor
  // the user's height cap, or mpv's default hls-bitrate=max plays the top rung.
  // Lazy require: prepare-cache requires this module, so a top-level require
  // would be a cycle.
  const capBitrate = !variant && parsed && parsed.kind === "hls-master" && Number(prefs.maxHeight) > 0
    ? require("./prepare-cache").hlsBitrateCap(parsed.variants, currentHeight, prefs.maxHeight) : 0;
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
  subs.push(...intentSubs(intent, baseUrl, result.headers, options));
  const title = mediaDisplayTitle(result.candidate.title) || mediaDisplayTitle(intent.title);

  return {
    ...(title ? { title } : {}),
    url,
    sourceUrl: result.candidate.url,
    kind: variant ? "hls-media" : result.kind,
    headers: variantHeaders,
    start,
    parsed: media,
    ...(capBitrate > 0 ? { hlsBitrate: capBitrate } : {}),
    audioFiles,
    subs,
    effectiveUrl: baseUrl,
    ...(result.disguisedSegment === true || (media && media.disguisedSegment === true)
      ? { disguisedSegment: true } : {}),
    ...(result.ssaiAds === true || (media && media.ssaiAds === true) ? { ssaiAds: true } : {}),
  };
}

function previewGate(result, intent) {
  const pageDuration = Number(intent.duration || (intent.nowPlaying && intent.nowPlaying.duration));
  const parsed = result && result.parsed;
  const streamDuration = Number(parsed && parsed.duration);
  // A probe-capped playlist has a lower-bound duration: never gate on it.
  if (parsed && parsed.truncated && !parsed.complete) return "";
  const cueOutDuration = Number(parsed && parsed.cueOutDuration) || 0;
  if (streamDuration > 0 && cueOutDuration > 0 && cueOutDuration / streamDuration >= 0.85) return "ad pod";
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
function intentSubs(intent, baseUrl, headers, options) {
  const tracks = Array.isArray(intent.tracks) ? intent.tracks
    : Array.isArray(intent.subtitles) ? intent.subtitles
      : Array.isArray(intent.subs) ? intent.subs : [];
  const subs = [];
  for (const track of tracks) {
    if (!track) continue;
    if (track.kind && !/^(subtitles|captions|vtt|srt|ass|ssa|dfxp|ttml)$/i.test(String(track.kind))) continue;
    if (hasBrowserCues(track)) {
      subs.push({ ...track, headers: {} });
      continue;
    }
    const trackUrl = absoluteUrl(track.url || track.src, intent.pageUrl || baseUrl);
    if (!trackUrl || !isSafePlanUrl(trackUrl, options) || /(?:thumbs?|storyboard|sprite|\.bif)(?:[/.?#]|$)/i.test(trackUrl)) continue;
    const label = track.label || track.name || "";
    subs.push({ url: trackUrl, language: track.language || track.srclang || "", name: label, label,
      ...(track.selected === true ? { selected: true } : {}),
      headers: { ...headersForUrl(headers, baseUrl, trackUrl), ...headerMap(track.headers) } });
  }
  return subs;
}

function failedProbeUrls(raceResults) {
  const failed = new Set();
  for (const result of (Array.isArray(raceResults) ? raceResults : [])) {
    if (!result || result.ok) continue;
    // "probe aborted" is the race cancelling a loser, not evidence that the URL
    // is unplayable. Recording it would drop a split-audio sibling that never
    // got to answer.
    if (result.reason === "probe aborted") continue;
    const candidateUrl = result.candidate && result.candidate.url;
    if (candidateUrl) failed.add(String(candidateUrl));
    if (result.effectiveUrl) failed.add(String(result.effectiveUrl));
  }
  return failed;
}

function isAudioOnlyCandidate(candidate) {
  const kind = String((candidate && candidate.kind) || "").toLowerCase();
  return kind === "hls-audio-only" || kind === "audio";
}

function sameOriginHost(a, b) {
  try {
    return Boolean(a && b) && new URL(a).host === new URL(b).host;
  } catch {
    return false;
  }
}

function pathDirectories(rawUrl) {
  try {
    const pathname = new URL(rawUrl).pathname;
    const parts = pathname.split("/").filter(Boolean);
    return pathname.endsWith("/") ? parts : parts.slice(0, -1);
  } catch {
    return [];
  }
}

// A sibling audio playlist usually lives under the same directory path as the
// video, while an unrelated root-level audio URL shares none of those
// directories. Compare the leading directory segments and normalize by the
// longer path so nested sibling variants still rank above strangers.
function pathPrefixScore(url, winnerUrl) {
  const left = pathDirectories(url);
  const right = pathDirectories(winnerUrl);
  const longest = Math.max(left.length, right.length);
  if (!longest) return 0;
  let shared = 0;
  while (shared < left.length && shared < right.length && left[shared] === right[shared]) {
    shared += 1;
  }
  return (shared / longest) * 15;
}

function queryKeys(rawUrl) {
  try {
    return new Set(new URL(rawUrl).searchParams.keys());
  } catch {
    return new Set();
  }
}

// Query parameter names are a generic signature of a stream family: paired
// renditions normally repeat the same names even when their values differ.
// Jaccard similarity rewards overlap and penalizes unrelated parameter sets.
function queryKeyScore(url, winnerUrl) {
  const left = queryKeys(url);
  const right = queryKeys(winnerUrl);
  const union = new Set([...left, ...right]);
  if (!union.size) return 0;
  let shared = 0;
  for (const key of left) {
    if (right.has(key)) shared += 1;
  }
  return (shared / union.size) * 10;
}

// Two audio candidates can both be playable (a DASH audio adaptation and the
// page's own .m4a). Prefer the one on the winner's host and path, the track the
// page is playing, and a matching query-key shape before falling back to the
// first candidate.
function audioPairScore(url, language, winnerUrl, wantedLanguage) {
  let score = 0;
  if (sameOriginHost(url, winnerUrl)) score += 20;
  score += pathPrefixScore(url, winnerUrl);
  score += queryKeyScore(url, winnerUrl);
  const languageKey = String(language || "").toLowerCase().split(/[-_]/)[0];
  const wantedKey = String(wantedLanguage || "").toLowerCase().split(/[-_]/)[0];
  if (languageKey && wantedKey && languageKey === wantedKey) score += 10;
  return score;
}

function wantedAudioLanguage(intent) {
  if (!intent) return "";
  return String(intent.audioLang ||
    (intent.selectedAudioTrack && intent.selectedAudioTrack.language) ||
    (intent.nowPlaying && intent.nowPlaying.audioLang) || "");
}

function splitAudioFor(winner, intent, raceResults, options = {}) {
  if (!winner || !winner.candidate) return null;
  const winnerKind = String(winner.candidate.kind || "").toLowerCase();
  const winnerAudioUrl = winner.candidate.audioUrl;
  const winnerHasAudio = Boolean(winnerAudioUrl && isSafeUrl(String(winnerAudioUrl)));
  // Any split video winner (HLS video-only/media, DASH, progressive MP4/WebM,
  // extensionless stream, or a video-only master without parsed audio groups)
  // can pair with an audio sibling; only a verified muxed master or a page
  // ytdl rung does not need split audio pairing.
  const parsed = winner.parsed || null;
  const masterHasAudioGroups = Boolean(parsed && parsed.kind === "hls-master" &&
    parsed.groups && Array.isArray(parsed.groups.audio) && parsed.groups.audio.length > 0);
  const isVerifiedMuxedMaster = winnerKind === "hls-master" && masterHasAudioGroups && !winnerHasAudio;
  const isPageRung = winnerKind === "page" || winnerKind === "ytdlp";
  const winnerCanPair = !isVerifiedMuxedMaster && !isPageRung;
  if (!winnerCanPair) return null;
  const results = Array.isArray(raceResults) ? raceResults : [];
  const failed = failedProbeUrls(results);
  // A verified winner that saw its audio sibling fail a probe should not pair
  // it: the sibling really is broken. An UNVERIFIED fallback winner proved
  // nothing at all, so its own 500 is as transient as the sibling's — pair the
  // captured audio and let the player's supervisor fail a silent rung over
  // instead of launching video with no sound.
  const allowFailed = options.allowFailedProbeAudio === true;
  const wantedLanguage = wantedAudioLanguage(intent);
  const winnerUrl = winner.effectiveUrl || winner.candidate.url || "";
  const probed = results
    .filter((result) => result && result.ok && result.candidate && isAudioOnlyResult(result))
    .map((result) => ({
      result,
      url: result.effectiveUrl || result.candidate.url,
      language: result.candidate.language || "",
    }))
    .sort((a, b) => audioPairScore(b.url, b.language, winnerUrl, wantedLanguage) -
      audioPairScore(a.url, a.language, winnerUrl, wantedLanguage))[0];
  if (probed) {
    return {
      url: probed.url,
      language: probed.language,
      name: probed.result.candidate.name || "",
      headers: headersForUrl(probed.result.headers || {}, probed.result.candidate.url, probed.url),
    };
  }
  const captured = ((intent && intent.candidates) || [])
    .filter((candidate) => candidate && isAudioOnlyCandidate(candidate) &&
      candidate.url && isSafeUrl(candidate.url) && (allowFailed || !failed.has(String(candidate.url))))
    .sort((a, b) => audioPairScore(b.url, b.language, winnerUrl, wantedLanguage) -
      audioPairScore(a.url, a.language, winnerUrl, wantedLanguage))[0];
  if (captured) {
    return {
      url: captured.url,
      language: captured.language || "",
      name: captured.name || "",
      headers: headerMap(captured.headers),
    };
  }
  // The video candidate may carry its pair directly (FebBox-style capture where
  // the audio playlist never became its own candidate). Same-origin headers are
  // kept; cross-origin ones are already sanitized by headerMap/headersForUrl.
  if (winnerHasAudio) {
    const audioUrl = String(winnerAudioUrl);
    if (allowFailed || !failed.has(audioUrl)) {
      const audioHeaders = winner.candidate.audioHeaders &&
        Object.keys(winner.candidate.audioHeaders).length
        ? winner.candidate.audioHeaders
        : winner.candidate.headers;
      return {
        url: audioUrl,
        language: "",
        name: "",
        headers: headerMap(audioHeaders),
      };
    }
  }
  return null;
}

function hlsAttribute(value, fallback = "") {
  const clean = String(value == null ? "" : value)
    .replace(/[\r\n]/g, " ")
    .replace(/"/g, "'")
    .replace(/,/g, " ")
    .trim()
    .slice(0, 120);
  return clean || fallback;
}

function synthesizedRenditions(items, baseUrl, kinds) {
  const out = [];
  const seen = new Set();
  for (const item of (Array.isArray(items) ? items : [])) {
    if (!item || !item.url) continue;
    if (kinds && !kinds.test(String(item.url).split(/[?#]/)[0])) continue;
    const url = absoluteUrl(item.url, baseUrl);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    out.push({
      url,
      language: hlsAttribute(item.language, ""),
      name: hlsAttribute(item.name || item.label, ""),
      headers: item.headers || {},
    });
  }
  return out;
}

// #EXT-X-MEDIA:TYPE=SUBTITLES only accepts an HLS subtitle playlist URI.
// Raw .vtt/.srt/.ass files written there are invalid for FFmpeg/mpv, so keep
// them as sidecars for the host's sub-add pass instead.
function sidecarSubtitles(items, baseUrl) {
  const sidecars = new Map();
  for (const item of items || []) {
    const url = hasBrowserCues(item) ? item.url : absoluteUrl(item?.url, baseUrl);
    if (url && !/\.m3u8$/i.test(url.split(/[?#]/)[0])) sidecars.set(url, { ...item, url });
  }
  return [...sidecars.values()];
}

function synthesizedMasterPath() {
  return path.join(os.tmpdir(), "enhanced-mpv-" + crypto.randomBytes(8).toString("hex") + ".m3u8");
}

function scheduleSynthesizedMasterCleanup(localPath, ttlMs) {
  const ttl = Number(ttlMs);
  if (!Number.isFinite(ttl) || ttl <= 0) return;
  const timer = setTimeout(() => {
    try { fs.unlinkSync(localPath); } catch { /* already gone */ }
  }, ttl);
  if (typeof timer.unref === "function") timer.unref();
}

// The prepare worker writes a master and exits before its own TTL timer can
// fire (the timer is unref'd so it never delays the worker). Sweep files older
// than the TTL when a worker or host starts, so a hover that is never clicked
// cannot leave signed playlists in the OS temp dir forever.
function sweepSynthesizedMasters(options = {}) {
  const dir = options.dir || os.tmpdir();
  const ttl = Number(options.synthesizedMasterTtlMs);
  const ttlMs = Number.isFinite(ttl) && ttl > 0 ? ttl : SYNTHESIZED_MASTER_TTL_MS;
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  let names;
  try { names = fs.readdirSync(dir); } catch { return 0; }
  let removed = 0;
  for (const name of names) {
    if (!/^enhanced-mpv-[A-Za-z0-9_-]+\.m3u8$/.test(name)) continue;
    const localPath = safeSynthesizedMasterPath(path.join(dir, name));
    if (!localPath) continue;
    try {
      if (now - fs.statSync(localPath).mtimeMs < ttlMs) continue;
      fs.unlinkSync(localPath);
      removed += 1;
    } catch { /* already gone */ }
  }
  return removed;
}

// No real master playlist exists, but the capture carries a video media
// playlist plus split audio / WebVTT subtitle tracks. HLS has no other way to
// bind those renditions to one stream, so write a small master into the OS temp
// dir. `manifestText` is the body verifyCandidate already fetched: writing the
// local file never makes a second HTTP request. Returns null (and leaves the
// ladder untouched) when a real master is present or there is nothing to pair.
function synthesizeMaster(entry, intent = {}, options = {}) {
  if (!entry || !entry.url || !isSafeUrl(entry.url)) return null;
  const entryKind = String(entry.kind || "").toLowerCase();
  if (entryKind === "hls-master" || entryKind === "hls-synthesized") return null;
  if (!/^hls-(?:media|video-only)$/.test(entryKind)) return null;
  const manifestText = String(options.manifestText || entry.manifestText || "");
  // A variant picked out of a real master already has one; never wrap it.
  if (manifestText && /^#EXT-X-STREAM-INF:/im.test(manifestText)) return null;
  if (entry.sourceUrl && entry.sourceUrl !== entry.url) return null;

  const baseUrl = entry.effectiveUrl || entry.sourceUrl || entry.url;
  const audio = synthesizedRenditions(entry.audioFiles, baseUrl);
  // Page <track> URLs are relative to the page, HLS rendition URLs to the
  // manifest; buildPlan already resolves both, this keeps direct callers safe.
  const subBase = intent.pageUrl || baseUrl;
  const subtitleRenditions = synthesizedRenditions(entry.subs, subBase, /\.m3u8$/i);
  const sidecars = sidecarSubtitles(entry.subs, subBase);
  if (!audio.length && !subtitleRenditions.length) return null;
  const videoUri = absoluteUrl(entry.url, baseUrl);
  if (!videoUri) return null;

  const lines = ["#EXTM3U", "#EXT-X-VERSION:3", "#EXT-X-INDEPENDENT-SEGMENTS"];
  audio.forEach((item, index) => {
    const attrs = [
      "TYPE=AUDIO",
      'GROUP-ID="aud"',
      'NAME="' + hlsAttribute(item.name, item.language || (index === 0 ? "Default" : "Audio " + (index + 1))) + '"',
    ];
    if (item.language) attrs.push('LANGUAGE="' + item.language + '"');
    attrs.push("DEFAULT=" + (index === 0 ? "YES" : "NO"), "AUTOSELECT=YES", 'URI="' + item.url + '"');
    lines.push("#EXT-X-MEDIA:" + attrs.join(","));
  });
  subtitleRenditions.forEach((item, index) => {
    const attrs = [
      "TYPE=SUBTITLES",
      'GROUP-ID="subs"',
      'NAME="' + hlsAttribute(item.name, item.language || "Subtitles " + (index + 1)) + '"',
    ];
    if (item.language) attrs.push('LANGUAGE="' + item.language + '"');
    attrs.push("DEFAULT=" + (index === 0 ? "YES" : "NO"), "AUTOSELECT=YES", 'URI="' + item.url + '"');
    lines.push("#EXT-X-MEDIA:" + attrs.join(","));
  });
  const bandwidth = Math.max(1, Math.round(
    Number(entry.bandwidth) ||
    Number(intent.bandwidth) ||
    Number(intent.nowPlaying && intent.nowPlaying.bandwidth) ||
    8000000
  ));
  const streamAttrs = ["BANDWIDTH=" + bandwidth];
  if (audio.length) streamAttrs.push('AUDIO="aud"');
  if (subtitleRenditions.length) streamAttrs.push('SUBTITLES="subs"');
  lines.push("#EXT-X-STREAM-INF:" + streamAttrs.join(","), videoUri, "");

  const localPath = synthesizedMasterPath();
  try {
    fs.writeFileSync(localPath, lines.join("\n"), "utf8");
  } catch {
    return null;
  }
  const ttlMs = Number.isFinite(Number(options.synthesizedMasterTtlMs))
    ? Number(options.synthesizedMasterTtlMs) : SYNTHESIZED_MASTER_TTL_MS;
  scheduleSynthesizedMasterCleanup(localPath, ttlMs);
  // The winning video candidate is the authority for the request headers that
  // authenticate its own playlist. Copy them onto the generated master even if
  // the entry that reached synthesis carried none, so index.js can promote
  // Referer/Origin/User-Agent for the master's video, audio and segments.
  const fallbackHeaders = options.headers || headerFallbackForEntry(entry, intent);
  const title = mediaDisplayTitle(entry.title) || mediaDisplayTitle(intent.title);
  return {
    ...(title ? { title } : {}),
    url: localPath,
    localPath,
    kind: "hls-synthesized",
    sourceUrl: entry.sourceUrl || entry.url,
    effectiveUrl: entry.url,
    headers: mergeRequestHeaders(entry.headers, fallbackHeaders),
    start: entry.start || null,
    // The master already embeds these, but the raw media playlist fallback
    // needs them if rung 0 fails over. index.js skips the IPC attach while
    // embeddedAudioUrls is non-empty, so this never double-adds the audio.
    audioFiles: audio.map((item) => ({
      url: item.url,
      language: item.language || "",
      name: item.name || "",
      headers: item.headers || {},
    })),
    // Raw sidecars stay here for sub-add; only .m3u8 renditions are embedded.
    subs: sidecars,
    // What the written master actually embedded. The host trusts the kind alone
    // only when this list is non-empty; a video-only master must still be
    // repaired over IPC instead of launching silent.
    embeddedAudioUrls: audio.map((item) => item.url),
    embeddedSubUrls: subtitleRenditions.map((item) => item.url),
    // The wrapped playlist still carries SSAI ad segments; the relay rewrite is
    // what strips them once this master is routed through it.
    ...(hasSsaiAdMarkers(manifestText) ? { ssaiAds: true } : {}),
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
  const title = mediaDisplayTitle(intent.candidates?.find((candidate) => candidate?.url === pageUrl)?.title) ||
    mediaDisplayTitle(primary.title) || mediaDisplayTitle(intent.title);
  entries.push({
    ...(title ? { title } : {}),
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

// The Signed-HLS escape hatch: when verification is disabled by config, keep
// the old behavior for a tokenized first candidate and promote it without any
// request. Default-on (verifiedPrimary/verifySegmentFetch true) never gets here.
function signedManifestResult(candidate) {
  return {
    candidate,
    ok: true,
    reason: "signed manifest (verification disabled)",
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

// A live, already-verified dash/progressive candidate needs no manifest
// body, so the click does not have to spend the probe budget on it.
// HLS keeps probing: synthesizeMaster and the variant pick read the
// playlist text, which only a fetch can supply.
function isLiveDirectCandidate(candidate) {
  if (!candidate || candidate.liveBoosted !== true || candidate.verified !== true) return false;
  const kind = String(candidate.kind || "");
  if (/^(?:hls|hls-master|hls-media|hls-video-only)$/i.test(kind)) return false;
  return !/^hls-/i.test(kind) && Boolean(candidate.url);
}

function liveDirectResult(candidate) {
  return {
    ...signedManifestResult(candidate),
    reason: "live direct (probe skipped)",
    kind: candidate.kind,
  };
}

function strategyContextFor(primary, intent) {
  let cdnArchetype = "";
  try {
    if (primary && taxonomy && typeof taxonomy.classifyCdnArchetype === "function") {
      cdnArchetype = taxonomy.classifyCdnArchetype(
        primary.effectiveUrl || primary.sourceUrl || primary.url || "",
        primary.headers || {},
        primary.manifestText || "",
      ).cdn || "";
    }
  } catch {
    cdnArchetype = "";
  }
  const playerArchetype = String((intent && intent.playerArchetype) || "unknown").slice(0, 40);
  return {
    cdnArchetype: String(cdnArchetype || "").slice(0, 40),
    playerArchetype,
  };
}

// Reorder the finished ladder by the per-origin bandit memory. Arms are ranked
// over the rungs that actually exist, and the sort is stable, so a cold origin
// (all UCB values equal) keeps the planner's order exactly. A router failure is
// a no-op: playback must never depend on strategy memory. With pinFirst the
// caller keeps rung 0 fixed (a synthesized master must not be demoted behind
// its raw playlist, which would force an IPC audio-add on the same token).
function applyOriginStrategy(entries, strategy, intent, options = {}) {
  if (!strategy || typeof strategy.rankArms !== "function" || entries.length === 0) return null;
  try {
    const hostname = hostnameForPlan({ primary: entries[0], fallbacks: entries.slice(1) });
    if (!hostname) return null;
    const available = [];
    for (const entry of entries) {
      const arm = armForEntry(entry);
      if (arm && !available.includes(arm)) available.push(arm);
    }
    if (available.length === 0) return null;
    const context = strategyContextFor(entries[0], intent);
    const ranked = strategy.rankArms(hostname, available, context);
    if (!Array.isArray(ranked) || ranked.length === 0) return null;
    const rank = new Map(ranked.map((arm, index) => [String(arm), index]));
    const unranked = ranked.length + 1;
    const byRank = (a, b) => {
      const aRank = rank.has(armForEntry(a)) ? rank.get(armForEntry(a)) : unranked;
      const bRank = rank.has(armForEntry(b)) ? rank.get(armForEntry(b)) : unranked;
      return aRank - bRank;
    };
    const unpinSynthesized = typeof strategy.hasSynthesizedFailureHistory === "function" &&
      strategy.hasSynthesizedFailureHistory(hostname, context) === true;
    if (options.pinFirst === true && !unpinSynthesized && entries.length > 1) {
      const pinned = entries.shift();
      entries.sort(byRank);
      entries.unshift(pinned);
    } else {
      entries.sort(byRank);
    }
    return { hostname, arm: armForEntry(entries[0]) };
  } catch {
    return null;
  }
}

// Signed manifests are verified by default: verifyCandidate fetches the
// playlist once and proves its first segment with a 2 KB ranged read, so mpv
// is never the first client to touch a token whose state is unknown.
async function buildPlan(intent = {}, prefs = {}, options = {}) {
  // Prepared results (fresh prepare-cache entries) replace the probe race; they
  // are not a separate plan. Everything below builds the ladder identically.
  const prepared = Array.isArray(options.prepared) ? options.prepared.filter(Boolean) : [];
  const candidates = Array.isArray(intent.candidates) ? intent.candidates : [];
  const browserManifest = prepared.length === 0 && typeof options.probe !== "function" &&
    candidates[0] && candidates[0].manifestBody
    ? manifestResultFromBody(candidates[0], options)
    : null;
  const skipSignedProbe = prepared.length === 0 && !browserManifest &&
    (options.verifiedPrimary === false || options.verifySegmentFetch === false) &&
    isSignedManifestCandidate(candidates[0]);
  const skipLiveDirectProbe = prepared.length === 0 && !browserManifest &&
    options.verifiedPrimary !== false && isLiveDirectCandidate(candidates[0]);
  // A captured manifest proves that rung only. Verify the other captured
  // split-video rungs in the same bounded race, leaving audio for pairing.
  const probePool = browserManifest ? candidates.filter((candidate) => candidate === candidates[0] ||
    (!isAudioOnlyCandidate(candidate) && (candidate.manifestBody || candidate.kind === "hls-video-only"))) : candidates;
  const race = prepared.length
    ? { results: prepared.slice(), winner: prepared[0] }
    : browserManifest && probePool.length === 1
      ? { results: [browserManifest], winner: browserManifest.ok ? browserManifest : null, elapsedMs: 0 }
      : skipLiveDirectProbe
        ? { results: [liveDirectResult(candidates[0])], winner: null, elapsedMs: 0 }
        : skipSignedProbe
          ? { results: [signedManifestResult(candidates[0])], winner: null, elapsedMs: 0 }
          : await verifyCandidates(probePool, {
            ...options,
            variantHint: { currentHeight: intentCurrentHeight(intent), maxHeight: prefs.maxHeight },
          });
  // An equally fast mirror can finish in the same millisecond. Preserve the
  // selected browser-proven primary while retaining the verified alternates.
  if (browserManifest?.ok) race.winner = race.results.find((result) => result.candidate === candidates[0]) || race.winner;
  const playable = race.results.filter((result) => result.ok && !isAudioOnlyResult(result) && !previewGate(result, intent));
  let winner = race.winner && !isAudioOnlyResult(race.winner) && !previewGate(race.winner, intent) ? race.winner : orderLadder(null, playable)[0];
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
  const variantReads = { verified: new Map(), pending: new Map() };
  if (!options.probe && (!options.fetchImpl || options.fetchImpl === (options.fetch || globalThis.fetch))) {
    for (const result of ordered) {
      const fetched = result.fetchedVariant;
      if (!result.segmentVerified || !reusableVariant(fetched?.parsed) || previewGate(fetched, intent) ||
          classifyBody(fetched.text) !== "hls" ||
          !isSafePlanUrl(fetched.effectiveUrl, options)) continue;
      const variant = selectedVariant(result, intent, prefs);
      if (variant?.url !== fetched.url) continue;
      const baseUrl = result.effectiveUrl || result.candidate.url;
      const requestHeaders = headersForUrl(result.headers, baseUrl, variant.url);
      variantReads.verified.set(variantReadKey(variant, baseUrl, requestHeaders), variantWithFlags(fetched.parsed, fetched.text));
    }
  }
  const settled = await Promise.all(ordered.map((result) => planEntry(result, intent, prefs, options, variantReads)));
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
  // A synthesized master already embeds the split audio; attaching it again
  // over IPC would open the same playlist twice and select a duplicate track.
  // Only trust that when the master actually embedded the audio. A synthesized
  // master whose embedding lacked audio (video-only master) still gets the
  // paired audio re-attached over IPC instead of launching silent.
  const synthesizedEmbedded = Array.isArray(primary.embeddedAudioUrls) && primary.embeddedAudioUrls.length > 0
    || primary.embeddedAudio === true;
  if (primary.kind !== "hls-synthesized" || !synthesizedEmbedded) {
    const splitAudio = splitAudioFor(winner, intent, race.results, {
      allowFailedProbeAudio: winner && winner.reason === "unverified manifest fallback",
    });
    if (splitAudio && !(primary.audioFiles || []).some((audio) => audio && audio.url === splitAudio.url)) {
      primary.audioFiles = [...(primary.audioFiles || []), splitAudio];
    }
    // The capture can also carry the paired audio directly on the video
    // candidate (audioUrl), without the audio playlist ever appearing as its own
    // candidate. Use it rather than planning a silent video.
    if (!(primary.audioFiles || []).length) {
      const failed = failedProbeUrls(race.results);
      const pairedAudio = winner && winner.candidate && winner.candidate.audioUrl;
      if (pairedAudio && isSafeUrl(pairedAudio) && !failed.has(String(pairedAudio))) {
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
  }
  // Any non-synthesized fallback rung (e.g. a secondary DASH, progressive, or
  // stream candidate) that has no audioFiles of its own inherits the split
  // audio so a failover never lands on silent video.
  if (Array.isArray(primary.audioFiles) && primary.audioFiles.length) {
    for (let i = 1; i < entries.length; i += 1) {
      const rung = entries[i];
      if (!rung || rung.kind === "hls-synthesized" || rung.kind === "hls-master" ||
          rung.kind === "page" || rung.kind === "ytdlp") continue;
      if (!Array.isArray(rung.audioFiles) || rung.audioFiles.length === 0) {
        rung.audioFiles = primary.audioFiles.slice();
      }
    }
  }
  if (primary.kind === "hls-synthesized" && primary.sourceUrl && isSafeUrl(primary.sourceUrl) &&
      !entries.some((entry) => entry.url === primary.sourceUrl)) {
    // The prepare worker already wrote the master, so the raw media playlist is
    // no longer automatically in the ladder. Keep it as the first fallback.
    entries.splice(1, 0, {
      url: primary.sourceUrl,
      sourceUrl: primary.sourceUrl,
      ...(primary.title ? { title: primary.title } : {}),
      kind: "hls-media",
      headers: primary.headers,
      start: primary.start,
      subs: primary.subs || [],
      // The synthesized rung embedded the paired audio; the raw media playlist
      // fallback does not, so keep the audio files here or a failover to rung 1
      // plays silent video.
      audioFiles: primary.audioFiles || [],
      effectiveUrl: primary.sourceUrl,
    });
    if (entries.length > MAX_LADDER_RUNGS) entries.length = MAX_LADDER_RUNGS;
  } else if (primary.kind === "hls-media" && primary.sourceUrl && primary.sourceUrl !== primary.url &&
      !entries.some((entry) => entry.url === primary.sourceUrl)) {
    entries.splice(1, 0, {
      url: primary.sourceUrl,
      sourceUrl: primary.sourceUrl,
      ...(primary.title ? { title: primary.title } : {}),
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
      primary.kind !== "hls-master" && primary.kind !== "hls-synthesized") {
    const rawUrl = String(primary.sourceUrl || (winner.candidate && winner.candidate.url) || "");
    // A media-playlist entry resolves to the captured URL itself; pushing it
    // again only duplicated rung 0 (log: rungs=0:403,1:-) and burned a second
    // request on the same dead signature.
    if (entries.length < MAX_LADDER_RUNGS && rawUrl && isSafeUrl(rawUrl) && rawUrl !== primary.url) {
      entries.push({
        url: rawUrl,
        sourceUrl: rawUrl,
        ...(primary.title ? { title: primary.title } : {}),
        kind: primary.kind,
        headers: primary.headers,
        start: primary.start,
        // A failover to this raw rung must keep the split audio (and subtitle
        // sidecars) the primary carried, or rung 1 plays silent video.
        subs: primary.subs || [],
        audioFiles: primary.audioFiles || [],
        effectiveUrl: rawUrl,
      });
    }
  }
  // The same last rung for a variant+master capture: the master shares the
  // variant's signature, so one dead token exhausts both manifests.
  if (options.pageRung !== false) pushPageRung(entries, intent, primary);
  // Verified-Primary Contract: when the verified stream is only a media
  // playlist but the capture carries split audio/subtitles, HLS has no way to
  // bind them without a master. Write one into the OS temp dir and promote it
  // to index 0; the verified raw media playlist stays as the first fallback.
  if (options.verifiedPrimary !== false) {
    const synthesized = synthesizeMaster(entries[0], intent, {
      ...options,
      manifestText: winner && winner.manifestText,
      headers: winner && winner.candidate && winner.candidate.headers,
    });
    if (synthesized) {
      entries.unshift(synthesized);
      if (entries.length > MAX_LADDER_RUNGS) entries.length = MAX_LADDER_RUNGS;
    }
  }
  const strategy = applyOriginStrategy(entries, options.originStrategy, intent, {
    pinFirst: entries[0] && entries[0].kind === "hls-synthesized",
  });
  return {
    primary: entries[0],
    fallbacks: entries.slice(1),
    mpvOptions: { headers: entries[0].headers, start: entries[0].start, hlsBitrate: entries[0].hlsBitrate || 0 },
    subs: entries[0].subs || [],
    audioFiles: entries[0].audioFiles || [],
    reasons: [],
    probes: race.results,
    ...(strategy ? { strategyHost: strategy.hostname, strategyArm: strategy.arm } : {}),
  };
}

module.exports = {
  PROBE_TIMEOUT_MS,
  VERIFY_TIMEOUT_MS,
  RACE_BUDGET_MS,
  SCORE_GRACE_MS,
  SYNTHESIZED_MASTER_TTL_MS,
  headerMap,
  isInitSegmentUrl,
  isManifestUrl,
  isSignedManifestUrl,
  isSignedManifestCandidate,
  isSignedManifestCandidateUrl,
  isSegmentUrl,
  mp4Boxes,
  initOnlyBody,
  parseAttributeList,
  parseHls,
  firstMediaSegmentUrl,
  drmInHls,
  drmInDash,
  classifyBody,
  probeCandidate,
  verifyCandidate,
  verifyCandidates,
  selectVerifyCandidates,
  probeRace,
  pickVariant,
  previewGate,
  readHlsMedia,
  synthesizeMaster,
  sweepSynthesizedMasters,
  buildPlan,
  manifestResultFromBody,
  headersForUrl,
  pickAudioRendition,
  orderLadder,
  splitAudioFor,
  fallbackManifestResult,
};
