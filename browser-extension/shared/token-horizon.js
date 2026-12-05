"use strict";
// Deterministic token-expiry parsing. A signed manifest captured with a
// rotating CDN token can be dead before the prepare cache TTL or the user's
// click; this module reads the expiry the URL already carries. Pure and
// dependency-free: it is loaded by the MV3 worker with importScripts and
// required by the native host from ../browser-extension/shared/.
(function exposeTokenHorizon(root, factory) {
  const api = factory();
  root.EnhancedMpvTokenHorizon = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof globalThis === "undefined" ? this : globalThis, function makeTokenHorizon() {
  // 2001-09-09 in epoch seconds: below this a query number is a version id,
  // a bitrate or a random nonce, not an expiry.
  const MIN_EPOCH_SECONDS = 1e9;
  const MAX_EPOCH_MS = 8.64e15; // ECMAScript Date range.
  const HDNTS_EXP_RE = /(?:^|[~;|])exp=([0-9]{9,13})(?=$|[~;|])/i;
  const JWT_RE = /([A-Za-z0-9_-]{8,})\.([A-Za-z0-9_-]{8,})\.([A-Za-z0-9_-]*)/;

  function epochMs(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n < MIN_EPOCH_SECONDS || n > MAX_EPOCH_MS) return null;
    // 13+ digits are already milliseconds; 9..12 are epoch seconds.
    return n >= 1e12 ? Math.round(n) : Math.round(n * 1000);
  }

  function amzDateMs(value) {
    const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(String(value || ""));
    if (!match) return null;
    const ms = Date.UTC(
      Number(match[1]), Number(match[2]) - 1, Number(match[3]),
      Number(match[4]), Number(match[5]), Number(match[6]),
    );
    return Number.isFinite(ms) ? ms : null;
  }

  function base64UrlDecode(part) {
    let text = String(part || "").replace(/-/g, "+").replace(/_/g, "/");
    while (text.length % 4) text += "=";
    try {
      if (typeof atob === "function") return atob(text);
      if (typeof Buffer !== "undefined") return Buffer.from(text, "base64").toString("binary");
    } catch {
      return null;
    }
    return null;
  }

  // Only unverified payload claims: this never validates a signature, it only
  // asks when the token says it expires.
  function jwtExpiry(value) {
    const match = JWT_RE.exec(String(value || ""));
    if (!match) return null;
    const payload = base64UrlDecode(match[2]);
    if (!payload) return null;
    try {
      return epochMs((JSON.parse(payload) || {}).exp);
    } catch {
      return null;
    }
  }

  function scanHdnts(value, add) {
    const match = HDNTS_EXP_RE.exec(String(value || ""));
    if (match) add(epochMs(match[1]));
  }

  function addIfExpiry(add, value) {
    const ms = epochMs(value);
    if (ms != null) add(ms);
  }

  function collect(key, value, state, add) {
    switch (key) {
      case "exp":
      case "expires":
        addIfExpiry(add, value);
        return;
      case "e":
        // `e` is heavily overloaded; keep the epoch-seconds floor so a tiny
        // numeric version id is never read as an expiry.
        if (Number(value) >= MIN_EPOCH_SECONDS) addIfExpiry(add, value);
        return;
      case "key2":
        addIfExpiry(add, value);
        return;
      case "hdnts":
        scanHdnts(value, add);
        break;
      case "x-amz-date":
        state.amzDate = amzDateMs(value);
        return;
      case "x-amz-expires":
        state.amzExpires = Number(value);
        return;
      default:
        break;
    }
    // A JWT can arrive under any parameter name (token, auth, sig, ...).
    const jwt = jwtExpiry(value);
    if (jwt != null) add(jwt);
  }

  function parseTokenExpiryMs(url, now = Date.now()) {
    void now;
    let parsed;
    try {
      parsed = new URL(String(url || ""));
    } catch {
      return null;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;

    let earliest = null;
    const add = (ms) => {
      if (ms != null && (earliest == null || ms < earliest)) earliest = ms;
    };
    const state = { amzDate: null, amzExpires: NaN };

    for (const [rawKey, rawValue] of parsed.searchParams) {
      collect(String(rawKey).toLowerCase(), rawValue, state, add);
    }
    // Akamai-style tokens also appear in the path (/hdnts=exp=.../...).
    scanHdnts(parsed.pathname, add);
    for (const segment of parsed.pathname.split(/[/;,&]+/)) {
      if (!segment) continue;
      const eq = segment.indexOf("=");
      if (eq > 0) collect(segment.slice(0, eq).toLowerCase(), segment.slice(eq + 1), state, add);
      const jwt = jwtExpiry(segment);
      if (jwt != null) add(jwt);
    }
    if (state.amzDate != null && Number.isFinite(state.amzExpires) && state.amzExpires >= 0) {
      add(state.amzDate + Math.round(state.amzExpires * 1000));
    }
    return earliest;
  }

  function remainingHorizonMs(url, now = Date.now()) {
    const expiry = parseTokenExpiryMs(url, now);
    if (expiry == null) return null;
    const reference = Number.isFinite(now) ? now : Date.now();
    return expiry - reference;
  }

  return Object.freeze({
    MIN_EPOCH_SECONDS,
    parseTokenExpiryMs,
    remainingHorizonMs,
  });
});
