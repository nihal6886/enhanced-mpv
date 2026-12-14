"use strict";

// Complete-VOD segment index (WP-12): accumulated EXTINF timeline in
// integer microseconds, rows half-open [startUs, endUs). Anything less
// than a clean, complete, unique-row VOD declines indexing entirely —
// never index a clipped prefix, a live window, or an ambiguous map.

const { isSafePlanUrl } = require("./sanitizer");

const MAX_INDEX_BYTES = 1024 * 1024;
const MAX_ROWS = 16384;
const DECLINE_TAG_RE = /#EXT-X-(?:KEY|BYTERANGE|PART|GAP|SKIP|DEFINE|SESSION-KEY)\b|#EXT-X-SESSION-DATA\b/;
const VARIABLE_RE = /\$[A-Za-z0-9_]+\$/;

function parseNonNegativeInt(text) {
  if (!/^\d+$/.test(text)) return null;
  const value = Number(text);
  return Number.isSafeInteger(value) ? value : null;
}

function indexVod(text, base, policy = {}) {
  if (typeof text !== "string" || !text) return null;
  if (Buffer.byteLength(text, "utf8") > MAX_INDEX_BYTES) return null;
  if (DECLINE_TAG_RE.test(text) || VARIABLE_RE.test(text)) return null;
  const allowLoopback = policy.allowLoopback === true;
  let origin;
  try { origin = new URL(base).origin; } catch { return null; }
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  let firstContent = null;
  for (const raw of lines) {
    if (raw.trim()) { firstContent = raw.trim(); break; }
  }
  if (firstContent !== "#EXTM3U") return null;
  let mediaSeq = 0;
  let discSeq = 0;
  let sawMediaSeq = false;
  let sawDiscSeq = false;
  let disc = 0;
  let currentMap = null;
  let pendingDurationUs = null;
  let sawEndlist = false;
  let startUs = 0;
  const rows = [];
  const seenUrls = new Set();
  const resolveSameOrigin = (uri) => {
    try {
      const url = new URL(uri, base);
      if (url.origin !== origin) return null;
      return isSafePlanUrl(url.href, { allowLoopback }) ? url.href : null;
    } catch { return null; }
  };
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith("#EXTINF:")) {
      const duration = Number(line.slice("#EXTINF:".length).split(",")[0]);
      if (!Number.isFinite(duration) || duration <= 0) return null;
      const durationUs = Math.round(duration * 1000000);
      if (!Number.isSafeInteger(durationUs) || durationUs <= 0) return null;
      if (pendingDurationUs !== null) return null;
      pendingDurationUs = durationUs;
      continue;
    }
    if (line.startsWith("#EXT-X-MEDIA-SEQUENCE:")) {
      if (sawMediaSeq || rows.length) return null;
      const value = parseNonNegativeInt(line.slice("#EXT-X-MEDIA-SEQUENCE:".length).trim());
      if (value === null) return null;
      mediaSeq = value;
      sawMediaSeq = true;
      continue;
    }
    if (line.startsWith("#EXT-X-DISCONTINUITY-SEQUENCE:")) {
      if (sawDiscSeq || rows.length) return null;
      const value = parseNonNegativeInt(line.slice("#EXT-X-DISCONTINUITY-SEQUENCE:".length).trim());
      if (value === null) return null;
      discSeq = value;
      sawDiscSeq = true;
      continue;
    }
    if (line === "#EXT-X-DISCONTINUITY") {
      disc += 1;
      if (!Number.isSafeInteger(discSeq + disc)) return null;
      continue;
    }
    if (line.startsWith("#EXT-X-MAP:")) {
      const match = /^#EXT-X-MAP:URI="([^"]+)"\s*$/.exec(line);
      if (!match) return null;
      const resolved = resolveSameOrigin(match[1]);
      if (!resolved) return null;
      currentMap = resolved;
      continue;
    }
    if (line === "#EXT-X-ENDLIST") {
      if (pendingDurationUs !== null) return null;
      sawEndlist = true;
      continue;
    }
    if (line.startsWith("#")) continue;
    // A segment URI line.
    if (sawEndlist || pendingDurationUs === null) return null;
    const url = resolveSameOrigin(line);
    if (!url || seenUrls.has(url)) return null;
    const seq = mediaSeq + rows.length;
    const discValue = discSeq + disc;
    if (!Number.isSafeInteger(seq) || !Number.isSafeInteger(discValue) ||
        !Number.isSafeInteger(startUs + pendingDurationUs)) return null;
    seenUrls.add(url);
    rows.push({
      seq,
      disc: discValue,
      startUs,
      endUs: startUs + pendingDurationUs,
      url,
      map: currentMap,
    });
    if (rows.length > MAX_ROWS) return null;
    startUs += pendingDurationUs;
    pendingDurationUs = null;
  }
  if (!sawEndlist || pendingDurationUs !== null || !rows.length) return null;
  return { duration: startUs, rows };
}

// Binary search over half-open rows: an exact boundary selects the next
// row, and the total duration selects none.
function locate(index, seconds) {
  if (!index || !Array.isArray(index.rows) || !index.rows.length) return null;
  const atUs = Math.round(Number(seconds) * 1000000);
  if (!Number.isFinite(atUs) || atUs < 0) return null;
  let lo = 0;
  let hi = index.rows.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const row = index.rows[mid];
    if (atUs < row.startUs) hi = mid - 1;
    else if (atUs >= row.endUs) lo = mid + 1;
    else return mid;
  }
  return null;
}

module.exports = { indexVod, locate, MAX_INDEX_BYTES, MAX_ROWS };
