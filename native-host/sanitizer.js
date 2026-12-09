"use strict";

const path = require("path");

// Only plain web URLs ever reach mpv, yt-dlp, or the subtitle downloader.
// Everything else — local file:, script/data:/blob: schemes, magnet:/rtmp:/
// rtsp: custom handlers, and flag-like values — is rejected outright to block
// SSRF, local-file disclosure, and argument injection.
const ALLOWED_PROTOCOLS = new Set(["http:", "https:"]);

function stripNul(s) {
  return String(s || "").replace(/\0/g, "");
}

function isSafeUrl(raw) {
  const value = stripNul(raw).trim();
  if (!value || value.length > 8000) return false;
  if (value.startsWith("-")) return false;
  if (/[\r\n]/.test(value)) return false;
  if (value.startsWith("\\\\")) return false;

  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  if (!ALLOWED_PROTOCOLS.has(parsed.protocol.toLowerCase())) return false;
  if (parsed.username && /[;&|`$<>]/.test(parsed.username)) return false;
  return true;
}

// Loopback is legitimate for the local relay, but plan/probe candidates from a
// page must not be pointed at the user's machine unless a test/fixture path
// explicitly opts in.
function isLoopbackUrl(raw) {
  try {
    const host = new URL(stripNul(raw).trim()).hostname.toLowerCase().replace(/^\[|\]$/g, "");
    return host === "localhost" ||
      host.endsWith(".localhost") ||
      /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host) ||
      host === "0.0.0.0" ||
      host === "::" ||
      host === "::1" ||
      host === "0:0:0:0:0:0:0:1" ||
      /^::ffff:(?:127\.|0\.0\.0\.0|7f[0-9a-f]{2}:)/i.test(host);
  } catch {
    return false;
  }
}

function isSafePlanUrl(raw, options = {}) {
  if (!isSafeUrl(raw)) return false;
  return options.allowLoopback === true || !isLoopbackUrl(raw);
}

function redirectTarget(current, location, redirects, options = {}) {
  if (!location || redirects >= 5) throw new Error("unsafe redirect");
  const next = new URL(location, current).href;
  if (!isSafePlanUrl(next, options)) throw new Error("unsafe redirect");
  return next;
}

function redirectHeaders(headers, from, to) {
  if (new URL(from).origin === new URL(to).origin) return headers;
  return Object.fromEntries(Object.entries(headers || {}).filter(([name]) =>
    /^(accept|accept-language|user-agent|range|origin|referer)$/i.test(name)));
}

function isSafeLocalPath(raw) {
  const value = stripNul(raw).trim();
  if (!value || /[\r\n\0]/.test(value)) return false;
  if (value.startsWith("-")) return false;
  const normalized = path.normalize(value);
  if (normalized.includes("\0")) return false;
  return true;
}

function sanitizeHeaderValue(value) {
  return stripNul(value).replace(/[\r\n]/g, "").slice(0, 4000);
}

function sanitizeTitle(title) {
  return stripNul(title).replace(/[\r\n]/g, " ").slice(0, 300);
}

// One header model. `entry.headers` is the only HTTP header map a launch may
// carry; the old scalar referer/userAgent/cookies trio is gone because sending
// both forms produced duplicate Referer headers on the wire (a CDN answered
// 403 while the browser's single-header request played).
const HEADER_NAME_RE = /^[A-Za-z0-9-]{1,80}$/;
const CANONICAL_HEADER_NAMES = Object.freeze({
  "user-agent": "User-Agent",
  referer: "Referer",
  origin: "Origin",
  cookie: "Cookie",
  authorization: "Authorization",
  accept: "Accept",
  "accept-language": "Accept-Language",
});
// Browser/transport metadata that must never be replayed by mpv: hop-by-hop
// headers, fetch metadata (Sec-Fetch-*, Sec-CH-UA-*), cache validators and
// headers mpv/ffmpeg set itself (Range, Accept-Encoding).
const DENIED_HEADERS = new Set([
  "host", "connection", "content-length", "range", "accept-encoding",
  "accept-charset", "te", "trailer", "transfer-encoding", "expect",
  "upgrade-insecure-requests", "priority", "dnt", "cache-control", "pragma",
  "if-match", "if-none-match", "if-modified-since", "if-unmodified-since",
  "if-range", "proxy-connection", "proxy-authorization", "content-type",
]);
const DENIED_HEADER_PREFIXES = ["sec-", ":"];
// Headers that mpv can also install process-wide, so a ladder rung that shares
// them does not have to repeat them in its per-file list (and never duplicates).
const PROMOTABLE_HEADERS = Object.freeze(["user-agent", "referer", "origin"]);

function isDeniedHeader(name) {
  const lower = String(name).toLowerCase();
  if (DENIED_HEADERS.has(lower)) return true;
  return DENIED_HEADER_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

// Dedupe by lower-cased name, last value wins, drop unsafe names instead of
// rewriting them (`"X Yi"` must not silently become `"XYi"`).
function normalizeHeaderMap(raw) {
  const out = new Map();
  if (!raw || typeof raw !== "object") return out;
  for (const [name, value] of Object.entries(raw)) {
    const key = String(name).trim();
    if (!HEADER_NAME_RE.test(key) || isDeniedHeader(key)) continue;
    const clean = sanitizeHeaderValue(value);
    if (!clean) continue;
    const lower = key.toLowerCase();
    out.set(lower, { name: CANONICAL_HEADER_NAMES[lower] || key, value: clean });
  }
  return out;
}

// A launch message carries headers under `headers`; a bare header map is also
// accepted so stream-prep can pass one directly. A message with no headers must
// yield an empty map, never treat `url`/`action` as header names.
function headerMapFrom(payload) {
  if (!payload || typeof payload !== "object") return new Map();
  const isMessage = "headers" in payload || "url" in payload || "action" in payload;
  return normalizeHeaderMap(isMessage ? payload.headers : payload);
}

function headerLines(map) {
  const parts = [];
  for (const item of map.values()) parts.push(item.name + ": " + item.value);
  return parts;
}

function headerFields(payload) {
  return headerLines(headerMapFrom(payload));
}

// The single launch-header builder. Returns the per-file header list plus the
// map, with any promoted names removed from the list so the caller can install
// them once as global flags without duplicating a header on the wire. When
// `promotedValues` is given, a name is only stripped from a rung whose value is
// exactly what the global flag installed (the primary's). A rung with its own
// value, or with a header the global flags never installed, keeps its per-file
// copy, so no header is ever dropped between the two paths.
function launchHeaders(entry, options = {}) {
  const map = headerMapFrom(entry);
  const promotedValues = options.promotedValues || null;
  const promote = new Set();
  for (const name of options.promote || []) {
    const item = map.get(name);
    if (!item) continue;
    if (promotedValues && promotedValues[name] !== item.value) continue;
    promote.add(name);
  }
  const lines = [];
  for (const [lower, item] of map) {
    if (promote.has(lower)) continue;
    lines.push(item.name + ": " + item.value);
  }
  return { map, lines, fields: joinHeaderFields(lines), promoted: [...promote] };
}

// A name is promoted as long as every rung that carries it agrees on the value.
// Rungs without the header inherit the global flag; that is what lets an
// `audio-add` / `sub-add` sub-demuxer (which has no per-file options of its own)
// authenticate against the same CDN. A rung with a different value keeps its
// own per-file copy, which overrides the global one for that file only.
function sharedHeaderPromotion(entries) {
  const list = (Array.isArray(entries) ? entries : [entries]).filter(Boolean);
  if (!list.length) return [];
  const maps = list.map((entry) => headerMapFrom(entry));
  const promoted = [];
  for (const name of PROMOTABLE_HEADERS) {
    let value = "";
    let agrees = true;
    for (const map of maps) {
      const item = map.get(name);
      if (!item) continue;
      if (!value) value = item.value;
      else if (item.value !== value) { agrees = false; break; }
    }
    if (value && agrees) promoted.push(name);
  }
  return promoted;
}

// The exact values the global flags above will install, keyed by lower-case
// header name. Per-rung builders use it to decide whether a name still needs a
// per-file copy (only when the rung's value differs).
function promotedHeaderValues(entry, promote = []) {
  const map = headerMapFrom(entry);
  const out = {};
  for (const name of promote) {
    const item = map.get(name);
    if (item) out[name] = item.value;
  }
  return out;
}

// Global flags for promoted headers. Exactly one of each reaches mpv, and the
// per-file list built by launchHeaders leaves the same names out.
function globalHeaderArgs(entry, promote = []) {
  const map = headerMapFrom(entry);
  const args = [];
  for (const name of promote) {
    const item = map.get(name);
    if (!item) continue;
    if (name === "user-agent") args.push("--user-agent=" + item.value);
    else if (name === "referer") args.push("--referrer=" + item.value);
    else if (name === "origin") args.push("--http-header-fields=" + joinHeaderFields(["Origin: " + item.value]));
  }
  return args;
}

// Plain header object for Node probes: identical to what the launcher will send
// (after promotion), so a successful probe is evidence about mpv's request.
function probeHeaderMap(entry) {
  const map = headerMapFrom(entry);
  const out = {};
  for (const item of map.values()) out[item.name] = item.value;
  return out;
}

// Hosts where handing the canonical page URL to mpv + yt-dlp is the right move.
// Keep this list in sync with YTDL_HOSTS in browser-extension/background.js.
const YTDL_HOSTS = [
  "youtube.com",
  "youtu.be",
  "instagram.com",
  "tiktok.com",
  "vimeo.com",
  "twitch.tv",
  "reddit.com",
  "x.com",
  "twitter.com",
  "dailymotion.com",
  "bilibili.com",
  "soundcloud.com",
  "niconico.jp",
  "nicovideo.jp",
];

function ytdlSupported(url) {
  try {
    const host = new URL(url).hostname.replace(/^www\./, "");
    return YTDL_HOSTS.some((h) => host === h || host.endsWith("." + h));
  } catch {
    return false;
  }
}

// --http-header-fields is a comma-separated list, so a comma inside a header
// value (Cookie, Date, Accept, ...) must be escaped with a backslash or mpv
// splits the header into malformed fragments. Backslashes are escaped too.
function escapeHeaderField(field) {
  return String(field).replace(/\\/g, "\\\\").replace(/,/g, "\\,");
}

function joinHeaderFields(parts) {
  return (Array.isArray(parts) ? parts : []).map(escapeHeaderField).join(",");
}

function mpvArgv(mpvBin, args) {
  const out = [mpvBin];
  for (const a of args) {
    if (typeof a !== "string") continue;
    if (a.includes("\0")) continue;
    out.push(a);
  }
  return out;
}

module.exports = {
  redirectTarget,
  redirectHeaders,
  isSafeUrl,
  isLoopbackUrl,
  isSafePlanUrl,
  isSafeLocalPath,
  sanitizeHeaderValue,
  sanitizeTitle,
  headerFields,
  normalizeHeaderMap,
  headerMapFrom,
  launchHeaders,
  sharedHeaderPromotion,
  promotedHeaderValues,
  globalHeaderArgs,
  probeHeaderMap,
  PROMOTABLE_HEADERS,
  ytdlSupported,
  escapeHeaderField,
  joinHeaderFields,
  mpvArgv,
  stripNul,
};
