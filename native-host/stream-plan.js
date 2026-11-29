"use strict";

const { isSafeUrl, sanitizeHeaderValue } = require("./sanitizer");

const PROBE_TIMEOUT_MS = 1500;
const RACE_BUDGET_MS = 400;
const SCORE_GRACE_MS = 300;
const MAX_CANDIDATES = 3;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function headerMap(headers) {
  const out = {};
  if (!headers || typeof headers !== "object") return out;
  for (const [name, value] of Object.entries(headers)) {
    const key = String(name).replace(/[^\w-]/g, "");
    if (!key || /^(host|connection|content-length|range)$/i.test(key)) continue;
    const clean = sanitizeHeaderValue(value);
    if (clean) out[key] = clean;
  }
  return out;
}

// fMP4/DASH init boxes carry only ftyp/moov. They are never a standalone
// stream, so drop them before they take one of the three probe slots.
const INIT_SEGMENT_RE = /(?:^|[/_.-])init\.(?:mp4|m4s|cmfv|cmfa)$/;

function isInitSegmentUrl(value) {
  let path = String(value || "").split(/[?#]/)[0];
  try { path = new URL(path).pathname; } catch { /* keep the raw path */ }
  return INIT_SEGMENT_RE.test(path.toLowerCase());
}

function totalBytes(headers) {
  const get = (name) => (headers && typeof headers.get === "function" ? headers.get(name) : null);
  const range = String(get("content-range") || "").match(/\/(\d+)\s*$/);
  if (range) return Number(range[1]);
  const length = Number(get("content-length"));
  return Number.isFinite(length) && length > 0 ? length : null;
}

// Minimal ISO-BMFF top-level box walk over the 1 KB probe. A truncated moov is
// inconclusive (it may continue past the probe), while a complete ftyp/moov and
// no mdat is an initialization box.
function mp4Boxes(body) {
  const bytes = Buffer.from(body || "");
  const found = { ftyp: false, moov: false, mdat: false, truncated: "" };
  let offset = 0;
  while (offset + 8 <= bytes.length) {
    const size = bytes.readUInt32BE(offset);
    const type = bytes.subarray(offset + 4, offset + 8).toString("ascii");
    if (!/^[\x20-\x7e]{4}$/.test(type)) break;
    if (size === 0) {
      if (type === "moov" || type === "mdat") found[type] = true;
      break;
    }
    if (size < 8) break;
    if (type === "ftyp" || type === "moov" || type === "mdat") found[type] = true;
    if (size > bytes.length - offset) {
      found.truncated = type;
      break;
    }
    offset += size;
  }
  return found;
}

function initOnlyBody(body, responseHeaders) {
  const boxes = mp4Boxes(body);
  if (boxes.mdat) return false;
  if (!boxes.ftyp && !boxes.moov) return false;
  if (boxes.truncated === "ftyp" || boxes.truncated === "moov") return false;
  const total = totalBytes(responseHeaders);
  if (Number.isFinite(total) && total > 65536) return false;
  return true;
}

function parseAttributeList(raw) {
  const out = {};
  const re = /([A-Z0-9-]+)=(?:"([^"]*)"|([^,]*))(?:,|$)/gi;
  let match;
  while ((match = re.exec(String(raw || "")))) out[match[1].toUpperCase()] = match[2] === undefined ? match[3] : match[2];
  return out;
}

function absoluteUrl(value, baseUrl) {
  try {
    const url = new URL(String(value || ""), baseUrl).toString();
    return isSafeUrl(url) ? url : null;
  } catch {
    return null;
  }
}

function drmInHls(text) {
  for (const line of String(text || "").split(/\r?\n/)) {
    if (!/^#EXT-X-KEY:/i.test(line)) continue;
    const attrs = parseAttributeList(line.slice(line.indexOf(":") + 1));
    const method = String(attrs.METHOD || "").toUpperCase();
    const keyFormat = String(attrs.KEYFORMAT || "identity").toLowerCase();
    if (keyFormat === "com.apple.streamingkeydelivery") return true;
    if (method === "SAMPLE-AES" && keyFormat !== "identity") return true;
  }
  return false;
}

function drmInDash(text) {
  const value = String(text || "").toLowerCase();
  return /contentprotection/.test(value) && /(widevine|playready|edef8ba9|9a04f079)/.test(value);
}

function parseHls(text, baseUrl) {
  const lines = String(text || "").split(/\r?\n/).map((line) => line.trim());
  const variants = [];
  const groups = { audio: [], subtitles: [] };
  let duration = 0;
  let discontinuities = 0;
  let isMaster = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^#EXT-X-STREAM-INF:/i.test(line)) {
      isMaster = true;
      const attrs = parseAttributeList(line.slice(line.indexOf(":") + 1));
      const next = lines.slice(i + 1).find((item) => item && !item.startsWith("#"));
      const resolution = String(attrs.RESOLUTION || "").match(/^(\d+)x(\d+)$/i);
      const url = absoluteUrl(next, baseUrl);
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
        url: absoluteUrl(attrs.URI, baseUrl),
      });
      continue;
    }
    if (/^#EXTINF:/i.test(line)) duration += Number.parseFloat(line.slice(8)) || 0;
    if (/^#EXT-X-DISCONTINUITY/i.test(line)) discontinuities += 1;
  }
  return {
    kind: isMaster ? "hls-master" : "hls-media",
    variants,
    groups,
    duration,
    discontinuities,
    live: !lines.some((line) => /^#EXT-X-ENDLIST/i.test(line)),
    drm: drmInHls(text),
  };
}

function classifyBody(body, contentType) {
  const text = Buffer.from(body || "").toString("utf8");
  const type = String(contentType || "").toLowerCase();
  if (/^#EXTM3U/i.test(text.trim())) return "hls";
  if (/<MPD(?:\s|>)/i.test(text)) return "dash";
  const bytes = Buffer.from(body || "");
  if (bytes.length >= 8 && bytes.subarray(4, 8).toString("ascii") === "ftyp") return "mp4";
  if (type.includes("mpegurl") || type.includes("vnd.apple.mpegurl")) return "hls";
  if (type.includes("dash+xml")) return "dash";
  if (type.includes("video/mp4")) return "mp4";
  return null;
}

async function probeCandidate(candidate, options = {}) {
  const startedAt = Date.now();
  const timeoutMs = Math.min(PROBE_TIMEOUT_MS, Math.max(1, Number(options.timeoutMs) || PROBE_TIMEOUT_MS));
  const url = candidate && candidate.url;
  if (!isSafeUrl(url)) return { candidate, ok: false, reason: "unsafe URL", elapsedMs: 0, completedAt: startedAt };
  if (isInitSegmentUrl(url)) return { candidate, ok: false, reason: "init segment", elapsedMs: 0, completedAt: startedAt };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await (options.fetch || globalThis.fetch)(url, {
      method: "GET",
      headers: { ...headerMap(candidate.headers), Range: "bytes=0-1023" },
      signal: controller.signal,
    });
    const body = Buffer.from(await response.arrayBuffer());
    const kind = classifyBody(body, response.headers && response.headers.get("content-type"));
    const parsed = kind === "hls" ? parseHls(body, url) : null;
    const drm = kind === "dash" ? drmInDash(body) : Boolean(parsed && parsed.drm);
    const initOnly = kind === "mp4" && initOnlyBody(body, response.headers);
    const ok = (response.status === 200 || response.status === 206) && Boolean(kind) && !drm && !initOnly;
    return {
      candidate,
      ok,
      reason: initOnly ? "init segment (no mdat)" : (drm ? "DRM protected" : (ok ? "playable" : "not playable")),
      status: response.status,
      kind: parsed ? parsed.kind : kind,
      parsed,
      headers: headerMap(candidate.headers),
      elapsedMs: Date.now() - startedAt,
      completedAt: Date.now(),
    };
  } catch (error) {
    return {
      candidate,
      ok: false,
      reason: error && error.name === "AbortError" ? "probe timeout" : "probe failed",
      elapsedMs: Date.now() - startedAt,
      completedAt: Date.now(),
    };
  } finally {
    clearTimeout(timer);
  }
}

async function probeRace(candidates, options = {}) {
  const selected = (Array.isArray(candidates) ? candidates : [])
    .filter((item) => item && item.url && !isInitSegmentUrl(item.url))
    .slice(0, MAX_CANDIDATES);
  const startedAt = Date.now();
  const probe = options.probe || ((candidate) => probeCandidate(candidate, options));
  const results = [];
  const tasks = selected.map((candidate) => Promise.resolve().then(() => probe(candidate)).then((result) => {
    results.push({ ...result, candidate: result.candidate || candidate, completedAt: result.completedAt || Date.now() });
  }));
  const allDone = Promise.all(tasks);
  await Promise.race([allDone, sleep(Math.max(1, Number(options.raceBudgetMs) || RACE_BUDGET_MS))]);
  const valid = results.filter((result) => result.ok).sort((a, b) => a.completedAt - b.completedAt);
  if (valid.length === 0) return { winner: null, results, elapsedMs: Date.now() - startedAt };
  const first = valid[0];
  const graceEnd = first.completedAt + (Number(options.scoreGraceMs) || SCORE_GRACE_MS);
  const contenders = valid.filter((result) => result.completedAt <= graceEnd);
  const winner = contenders.reduce((best, result) => {
    const score = Number(result.candidate.staticScore) || 0;
    const bestScore = Number(best.candidate.staticScore) || 0;
    return score > bestScore + 15 ? result : best;
  }, first);
  return { winner, results, elapsedMs: Date.now() - startedAt };
}

function pickVariant(variants, currentHeight, maxHeight) {
  const list = Array.isArray(variants) ? variants.filter((variant) => variant && variant.url) : [];
  const target = Number(currentHeight);
  const cap = Number(maxHeight);
  const capped = Number.isFinite(cap) && cap > 0 ? list.filter((variant) => !variant.height || variant.height <= cap) : list;
  const choices = capped.length ? capped : list;
  if (!Number.isFinite(target) || target <= 0 || choices.length === 0) return null;
  return choices.slice().sort((a, b) => Math.abs(a.height - target) - Math.abs(b.height - target) || b.bandwidth - a.bandwidth)[0];
}

async function readHlsMedia(url, headers, options) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    const response = await (options.fetch || globalThis.fetch)(url, {
      method: "GET",
      headers: { ...headers, Range: "bytes=0-1023" },
      signal: controller.signal,
    });
    if (response.status !== 200 && response.status !== 206) return null;
    const body = Buffer.from(await response.arrayBuffer());
    if (classifyBody(body, response.headers && response.headers.get("content-type")) !== "hls") return null;
    return parseHls(body, url);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function planEntry(result, intent, prefs, options) {
  const parsed = result.parsed;
  const currentHeight = intent.currentHeight || (intent.nowPlaying && intent.nowPlaying.height);
  const variant = parsed && parsed.kind === "hls-master" ? pickVariant(parsed.variants, currentHeight, prefs.maxHeight) : null;
  const url = variant ? variant.url : result.candidate.url;
  const media = variant ? await readHlsMedia(url, result.headers, options) : parsed;
  return {
    url,
    sourceUrl: result.candidate.url,
    kind: variant ? "hls-media" : result.kind,
    headers: result.headers,
    start: media && media.live ? null : (Number(intent.currentTime) > 0 ? Number(intent.currentTime) : null),
    parsed: media,
  };
}

function previewGate(result, intent) {
  const pageDuration = Number(intent.duration || (intent.nowPlaying && intent.nowPlaying.duration));
  const streamDuration = Number(result.parsed && result.parsed.duration);
  if (pageDuration > 60 && streamDuration > 0 && streamDuration < pageDuration * 0.2) return "short preview";
  return "";
}

async function buildPlan(intent = {}, prefs = {}, options = {}) {
  const race = await probeRace(intent.candidates, options);
  const playable = race.results.filter((result) => result.ok && !previewGate(result, intent));
  const winner = race.winner && !previewGate(race.winner, intent) ? race.winner : playable[0];
  if (!winner) {
    const drm = race.results.find((result) => result.reason === "DRM protected");
    const preview = race.results.find((result) => previewGate(result, intent));
    return { primary: null, fallbacks: [], mpvOptions: {}, subs: [], audioFiles: [], reasons: [drm ? "DRM protected" : (preview ? "short preview" : "No playable stream")], probes: race.results };
  }
  const ordered = [winner, ...playable.filter((result) => result !== winner)];
  const entries = await Promise.all(ordered.map((result) => planEntry(result, intent, prefs, options)));
  return {
    primary: entries[0],
    fallbacks: entries.slice(1),
    mpvOptions: { headers: entries[0].headers, start: entries[0].start },
    subs: [],
    audioFiles: [],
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
};
