"use strict";

// One consuming path per resource (WP-10). classifyRead decides what may be
// done with a candidate before any network read; createReadBudget bounds the
// reads one plan may spend (350 ms, 3 video + 2 audio, one per exact key).

const { isSafePlanUrl } = require("./sanitizer");

const SENSITIVE_HEADER_RE = /^(cookie|authorization|proxy-authorization)$/i;
const SIGNED_PARAM_RE = /^(?:key\d*|sign|signature|token|expires?|expiry|hdnts|policy|sig|auth|auth_key|hash)$/i;

function hasSensitiveHeaders(headers) {
  if (!headers || typeof headers !== "object") return false;
  return Object.keys(headers).some((name) => SENSITIVE_HEADER_RE.test(String(name)));
}

function signedOrUnknownExpiry(candidate, url) {
  try {
    const parsed = new URL(url);
    for (const key of parsed.searchParams.keys()) {
      if (SIGNED_PARAM_RE.test(key)) return true;
    }
  } catch { /* unparseable is handled by the safe-URL check first */ }
  const expiresAt = Number(candidate.expiresAt);
  return !(Number.isFinite(expiresAt) && expiresAt > 0);
}

function classifyRead(candidate, options = {}) {
  const now = typeof options.now === "function" ? options.now : Date.now;
  const url = candidate && candidate.url;
  if (!candidate || typeof url !== "string" || !url ||
      !isSafePlanUrl(url, { allowLoopback: options.allowLoopback === true })) {
    return "blocked";
  }
  if (options.consumed === true || candidate.consumed === true || candidate.exhausted === true) {
    return "blocked";
  }
  if (candidate.drm === true || candidate.protected === true) return "blocked";
  if (candidate.preview === true) return "blocked";
  const expiresAt = Number(candidate.expiresAt);
  if (Number.isFinite(expiresAt) && expiresAt > 0 && expiresAt <= now()) return "blocked";

  const evidence = candidate.readEvidence;
  const complete = Boolean(evidence && evidence.complete === true);
  const fullResponses = evidence ? Number(evidence.fullResponses) : 0;
  const ageMs = evidence ? Number(evidence.ageMs) : Infinity;
  if (complete && fullResponses >= 1 && ageMs <= 30000 &&
      (typeof candidate.manifestBody === "string" && candidate.manifestBody.length > 0)) {
    return "captured";
  }
  if (complete && fullResponses >= 2 && ageMs <= 30000 &&
      !hasSensitiveHeaders(candidate.headers) && !hasSensitiveHeaders(candidate.audioHeaders) &&
      !signedOrUnknownExpiry(candidate, url)) {
    return "repeatable";
  }
  // Independently proven child (WP-10): the segment the accumulated EXTINF
  // timeline targets was itself captured complete at least twice in 30 s.
  // The parent's evidence never implies this; without a complete known VOD
  // with unique rows the target cannot be computed and we omit (consume).
  const childTarget = typeof candidate.manifestBody === "string" && candidate.manifestBody
    ? matchingChildTarget(candidate.manifestBody, url,
      Number(candidate.startTime) || Number(candidate.currentTime) || 0)
    : null;
  if (childTarget && provenChildRead(candidate, childTarget) &&
      !hasSensitiveHeaders(candidate.headers) && !hasSensitiveHeaders(candidate.audioHeaders) &&
      !signedOrUnknownExpiry(candidate, url)) {
    return "repeatable";
  }
  return "consume";
}

// Accumulated-EXTINF rows of a complete known VOD with unique segment URLs.
// Any doubt (live, truncated, a segment without EXTINF, a duplicate row, an
// unparseable duration or URI) yields null instead of a guessed timeline.
function mediaPlaylistRows(text, baseUrl) {
  if (typeof text !== "string" || !text || !/#EXT-X-ENDLIST/i.test(text)) return null;
  const rows = [];
  const seen = new Set();
  let pendingDuration = null;
  let start = 0;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^#EXTINF:/i.test(line)) {
      const duration = Number(line.slice(line.indexOf(":") + 1).split(",")[0]);
      if (!Number.isFinite(duration) || duration <= 0) return null;
      pendingDuration = duration;
      continue;
    }
    if (line.startsWith("#")) continue;
    if (pendingDuration === null) return null;
    let resolved;
    try { resolved = new URL(line, baseUrl).toString(); } catch { return null; }
    if (seen.has(resolved)) return null;
    seen.add(resolved);
    rows.push({ url: resolved, start, duration: pendingDuration });
    start += pendingDuration;
    pendingDuration = null;
  }
  if (pendingDuration !== null || !rows.length) return null;
  return rows;
}

function matchingChildTarget(text, baseUrl, atSeconds) {
  const rows = mediaPlaylistRows(text, baseUrl);
  if (!rows) return null;
  const at = Number.isFinite(Number(atSeconds)) && Number(atSeconds) > 0 ? Number(atSeconds) : 0;
  const row = rows.find((item) => at >= item.start && at < item.start + item.duration) || rows[0];
  return row ? row.url : null;
}

function provenChildRead(candidate, targetUrl) {
  if (!candidate || !Array.isArray(candidate.childReads) || !targetUrl) return null;
  const child = candidate.childReads.slice(0, 2).find((item) => item && item.url === targetUrl);
  if (!child || child.complete !== true) return null;
  if (!(Number(child.fullResponses) >= 2)) return null;
  const ageMs = Number(child.ageMs);
  if (!Number.isFinite(ageMs) || ageMs < 0 || ageMs > 30000) return null;
  return child;
}

function budgetKeyFor(candidate, options = {}) {
  const headers = candidate?.headers && typeof candidate.headers === "object"
    ? Object.entries(candidate.headers).map(([k, v]) => [String(k).toLowerCase(), String(v)]).sort()
    : [];
  const bucket = /audio/i.test(String(candidate?.kind || "")) ? "audio" : "video";
  return JSON.stringify([
    bucket,
    String(candidate?.url || ""),
    String(options.range || ""),
    headers,
    options.route ?? candidate?.route ?? 0,
    options.qualityEpoch ?? candidate?.qualityEpoch ?? 0,
  ]);
}

function createReadBudget(nowFn, signal) {
  const now = typeof nowFn === "function" ? nowFn : Date.now;
  const startedAt = now();
  const deadline = startedAt + 350;
  const seen = new Set();
  const counts = { video: 0, audio: 0 };
  let closed = false;

  function left() {
    return Math.max(0, deadline - now());
  }

  function take(key) {
    if (closed || (signal && signal.aborted)) return false;
    if (now() > deadline) return false;
    const serialized = typeof key === "string" ? key : JSON.stringify(key);
    if (seen.has(serialized)) return false;
    let parsed = null;
    try { parsed = JSON.parse(serialized); } catch { /* opaque key */ }
    const bucket = parsed && parsed[0] === "audio" ? "audio" : "video";
    const cap = bucket === "audio" ? 2 : 3;
    if (counts[bucket] >= cap) return false;
    seen.add(serialized);
    counts[bucket] += 1;
    return true;
  }

  function close() {
    closed = true;
  }

  return { take, left, close };
}

module.exports = {
  classifyRead,
  createReadBudget,
  budgetKeyFor,
  hasSensitiveHeaders,
  mediaPlaylistRows,
  matchingChildTarget,
  provenChildRead,
};
