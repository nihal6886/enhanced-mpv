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
  return "consume";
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
};
