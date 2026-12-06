"use strict";
// This file intentionally has no browser or Node dependencies: it is loaded with
// importScripts by the extension and required directly by the Node golden tests.
(function exposeStreamScore(root, factory) {
  const api = factory();
  root.EnhancedMpvStreamScore = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof globalThis === "undefined" ? this : globalThis, function makeStreamScore() {
  // One taxonomy for every consumer: require() in Node, the importScripts-
  // preloaded global in the worker. Absence is not fatal (an older worker or a
  // bare harness), it only disables the extra ad gates.
  function loadTaxonomy() {
    try {
      if (typeof module !== "undefined" && module.exports && typeof require === "function") {
        return require("./player-taxonomy.js");
      }
    } catch { /* fall back to the preloaded global */ }
    return typeof globalThis !== "undefined" ? globalThis.EnhancedMpvTaxonomy || null : null;
  }
  const taxonomy = loadTaxonomy();

  // Offline-calibrated deltas are optional and additive around the frozen
  // baseline: the default module carries none, so nothing changes out of the box.
  function loadCalibrated() {
    try {
      if (typeof module !== "undefined" && module.exports && typeof require === "function") {
        return require("./calibrated-weights.js");
      }
    } catch { /* fall back to the preloaded global */ }
    return typeof globalThis !== "undefined" ? globalThis.EnhancedMpvCalibratedWeights || null : null;
  }
  const calibratedWeights = loadCalibrated();

  const STREAM_SCORE_CONFIG = Object.freeze({
    gates: Object.freeze({
      minVodDurationRatio: 0.2,
      minVodDurationSeconds: 60,
      supportedSmoothStreaming: false,
      minClipSeconds: 15,          // absolute trailer/preview floor
      minEpochSeconds: 946684800,  // 2000-01-01: below this a query number is NOT an expiry
    }),
    weights: Object.freeze({
      playingEvidence: 60, activeFrame: 10, matchingResolution: 20, matchingDuration: 15,
      hlsMaster: 20, dash: 15, hlsMedia: 12, progressive: 10, webmOrMkv: 6, segmentInit: -100,
      audioOnlyWithVideo: -40, probeVerified: 40, fastProbe: 10, capturedHeaders: 10,
      fresh: 10, failedEarlier: -50, liveOnlyOnVod: -15, lowBandwidth: -20,
      missingAuthHeaders: -30, siteMemoryMin: -10, siteMemoryMax: 20,
    }),
    recencyMs: 60000,
    failureDecayMs: 300000,
    fastTtfbMs: 300,
    lowBandwidth: 300000,
  });

  // Only keys the baseline actually scores are merged; an unknown calibrated
  // feature name is inert instead of inventing a scoring term.
  function effectiveWeights(config, options) {
    const base = config.weights;
    if (options && options.useCalibrated === false) return base;
    const deltas = calibratedWeights && calibratedWeights.weights;
    if (!deltas || typeof deltas !== "object") return base;
    const keys = Object.keys(deltas).filter((key) =>
      Number.isFinite(Number(deltas[key])) && Object.prototype.hasOwnProperty.call(base, key));
    if (!keys.length) return base;
    const merged = { ...base };
    for (const key of keys) merged[key] = Number(base[key]) + Number(deltas[key]);
    return merged;
  }

  function number(value) { return Number.isFinite(Number(value)) ? Number(value) : 0; }
  function compareStrings(a, b) { return a < b ? -1 : a > b ? 1 : 0; }
  function reason(list, text) { list.push(text); }

  // Case-insensitive header lookup; accepts plain objects, webRequest arrays, or Headers.
  function hasHeader(headers, name) {
    const target = String(name).toLowerCase();
    if (!headers) return false;
    if (typeof headers.get === "function") {
      const value = headers.get(name);
      return value != null && value !== "";
    }
    if (Array.isArray(headers)) {
      return headers.some((h) => h && String(h.name || "").toLowerCase() === target && h.value != null && h.value !== "");
    }
    if (typeof headers !== "object") return false;
    for (const key of Object.keys(headers)) {
      if (String(key).toLowerCase() === target) {
        const value = headers[key];
        return value != null && value !== "";
      }
    }
    return false;
  }

  function pathOf(value) {
    let path = String(value || "").split(/[?#]/)[0];
    try {
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(path)) path = new URL(path).pathname;
    } catch { /* keep the raw path */ }
    return path.toLowerCase();
  }

  // Third-party scripts, stylesheets and page assets must never occupy a probe
  // slot or outrank a real stream. The FebBox diagnostic dump showed a
  // gstatic.com .js response scoring 830 as "progressive" because only MIME
  // families were inspected. Gate by both MIME and a conservative extension
  // list; text/html keeps its legacy reason for the extension's policy table.
  const NON_MEDIA_EXT_RE = /\.(?:js|mjs|css|html|svg|png|jpe?g|webp|gif|ico|json|woff2?|ttf|map)(?:$|[?#])/i;
  const NON_MEDIA_HOST_RE = /(?:^|\.)(?:gstatic\.com|googleapis\.com|doubleclick\.net|google-analytics\.com)$/i;
  const NON_MEDIA_PATH_RE = /\/(?:img|images|emoji|lottie|avatars|thumbnails|sprites)\//i;
  const REJECTED_SCHEME_RE = /^(?:data|blob|chrome-extension|moz-extension|chrome|edge|about|view-source|javascript|filesystem):/i;

  // The extension, popup diagnostics and the native-host regression tests all
  // classify junk through this one function. Query strings are ignored, so a
  // signed manifest such as master.m3u8?token=... stays real media while
  // app.js?v=1 is still a script.
  function isRejectedSchemeUrl(value) {
    return REJECTED_SCHEME_RE.test(String(value || "").trim());
  }

  function isNonMediaAssetUrl(value) {
    const raw = String(value || "").trim();
    if (!raw || isRejectedSchemeUrl(raw)) return true;
    let hostname = "";
    try {
      hostname = new URL(raw).hostname.toLowerCase();
    } catch {
      const match = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]+)/i.exec(raw);
      hostname = match ? match[1].toLowerCase() : "";
    }
    if (hostname && NON_MEDIA_HOST_RE.test(hostname)) return true;
    const path = pathOf(raw);
    return NON_MEDIA_PATH_RE.test(path) || NON_MEDIA_EXT_RE.test(path);
  }

  function isMediaManifestUrl(value) {
    return /\.(?:m3u8|mpd)$/i.test(pathOf(value));
  }

  function nonMediaReason(item) {
    const candidate = item || {};
    const type = String(candidate.contentType || candidate.mimeType || candidate.responseType || "").toLowerCase();
    if (/^(?:text\/javascript|application\/javascript|text\/css)$/.test(type) ||
        type.startsWith("image/") || type.startsWith("font/")) return "gate: non-media";
    const path = pathOf(candidate.url);
    if (!NON_MEDIA_EXT_RE.test(path)) return "";
    return /\.html(?:$|[?#])/.test(path) ? "gate: non-media HTML response" : "gate: non-media";
  }

  // fMP4/DASH initialization boxes (_init.mp4, init.m4s, init-123.cmfv, ...).
  const INIT_SEGMENT_RE = /(?:^|[/_.-])init[-_.]?\d*\.(?:mp4|m4s|cmfv|cmfa)$/i;
  function isInitSegment(value) { return INIT_SEGMENT_RE.test(pathOf(value)); }

  // Bare fragment containers are never standalone streams; keyword+number names
  // (seg-12, chunk_00012, frag-3, part-2 ...) are segments unless playing evidence
  // says the page is actually playing that exact progressive file.
  const FRAGMENT_EXT_RE = /\.(?:ts|m4s|cmfv|cmfa|cmft)$/i;
  const NUMBERED_SEGMENT_RE = /(?:^|[/_.-])(?:seg|segment|chunk|frag|fragment|slice|media|part|audio)[-_]?\d+\.(?:mp4|m4v|m4a|mov|ts|m4s|aac|cmfv|cmfa|mp3|webm|mkv)$/i;
  const PROGRESSIVE_EXT_RE = /\.(?:mp4|m4v|mov|webm|mkv|aac|m4a|mp3)$/i;
  function isSegmentUrl(value) {
    const path = pathOf(value);
    return FRAGMENT_EXT_RE.test(path) || NUMBERED_SEGMENT_RE.test(path);
  }
  function strongPlayingEvidence(item) {
    const evidence = (item && item.evidence) || {};
    return item.playing === true || evidence.playing === true || evidence.nowPlaying === true;
  }
  function isSegmentCandidate(item) {
    const candidate = item || {};
    const evidence = candidate.evidence || {};
    if (candidate.kind === "segment" || candidate.isSegment === true || evidence.segment === true) return true;
    const path = pathOf(candidate.url);
    if (FRAGMENT_EXT_RE.test(path)) return true;
    if (!NUMBERED_SEGMENT_RE.test(path)) return false;
    return !(strongPlayingEvidence(candidate) && PROGRESSIVE_EXT_RE.test(path));
  }

  // Evidence over URL patterns: probe verdict > manifest magic > explicit kind >
  // MIME > explicit extension > proxy query/path hints > generic progressive.
  function classifyKind(item) {
    const candidate = item || {};
    const url = String(candidate.url || "");
    const manifest = String(candidate.manifest || "");
    const probeKind = String((candidate.probe || {}).kind || "").toLowerCase();
    if (probeKind === "hls") return "hls-media";
    if (["hls-master", "hls-media", "dash", "mp4", "webm"].includes(probeKind)) return probeKind;
    if (/#EXTM3U/i.test(manifest)) {
      return /#EXT-X-STREAM-INF/i.test(manifest) ? "hls-master" : "hls-media";
    }
    if (/<MPD[\s/>]/i.test(manifest.slice(0, 1024))) return "dash";
    const kind = String(candidate.kind || "").toLowerCase();
    if (["hls-master", "hls-media", "dash", "audio", "hls-audio-only"].includes(kind)) return kind;
    const type = String(candidate.contentType || candidate.mimeType || candidate.responseType || "").toLowerCase();
    if (type.includes("mpegurl")) return candidate.isMaster === true ? "hls-master" : "hls-media";
    if (type.includes("dash+xml")) return "dash";
    if (type.includes("webm") || type.includes("matroska")) return "webm";
    if (type.startsWith("audio/")) return "audio";
    // Explicit extensions beat generic path hints (manifest.mpd is DASH, not HLS).
    if (/\.mpd(?:$|[?#])/i.test(url)) return "dash";
    if (/\.m3u8(?:$|[?#])/i.test(url)) return candidate.isMaster === true ? "hls-master" : "hls-media";
    try {
      const parsed = new URL(url);
      const params = {};
      for (const [key, value] of parsed.searchParams) params[key.toLowerCase()] = String(value).toLowerCase();
      const path = parsed.pathname.toLowerCase();
      const mimeHint = params.mime || params.contenttype || params.content_type || "";
      const formatHint = params.format || params.type || params.output || "";
      if (mimeHint.includes("mpegurl") || formatHint === "m3u8" || formatHint === "hls") {
        return candidate.isMaster === true ? "hls-master" : "hls-media";
      }
      if (mimeHint.includes("dash+xml") || formatHint === "mpd" || formatHint === "dash") return "dash";
      if (/m3u8_proxy|\/hls\/|\/playlist(?:[/._-]|$)|\/manifest(?:[/._-]|$)|\/master(?:[/._-]|$)/.test(path)) {
        return candidate.isMaster === true ? "hls-master" : "hls-media";
      }
      if (/\/dash\//.test(path)) return "dash";
    } catch { /* relative URL: skip query/path hints */ }
    if (kind === "hls" || kind === "hls-video-only") return "hls-media";
    if (/\.(?:webm|mkv)(?:$|[?#])/i.test(url)) return "webm";
    if (/\.(?:m4a|aac|mp3)(?:$|[?#])/i.test(url)) return "audio";
    return "progressive";
  }

  function kindWeight(candidate, weights, nowPlaying) {
    const kind = classifyKind(candidate);
    if (kind === "audio" || kind === "hls-audio-only") {
      const videoExists = !nowPlaying || nowPlaying.hasVideo !== false;
      return videoExists ? [weights.audioOnlyWithVideo, "audio-only with video"] : [0, "audio-only (no video on page)"];
    }
    if (kind === "hls-master") return [weights.hlsMaster, "HLS master"];
    if (kind === "dash") return [weights.dash, "DASH"];
    if (kind === "hls-media") return [weights.hlsMedia, "HLS media"];
    if (kind === "webm") return [weights.webmOrMkv, "webm/mkv"];
    return [weights.progressive, "progressive"];
  }

  // Case-insensitive expiry scan: Expires/exp/e/..., Akamai hdnts/hdntl, SigV4.
  // A plausibility floor stops `?e=1` style params from false-gating live URLs.
  function expiredSignedUrl(url, nowMs, minEpochSeconds) {
    const floor = Number(minEpochSeconds) || 946684800;
    const epochMs = (value) => (value < 100000000000 ? value * 1000 : value);
    const plausible = (value) => Number.isFinite(value) && value >= floor;
    let amzDate = "";
    let amzExpires = 0;
    try {
      const params = new URL(url).searchParams;
      for (const [rawKey, rawValue] of params) {
        const key = String(rawKey).toLowerCase();
        if (key === "x-amz-date") { amzDate = String(rawValue); continue; }
        if (key === "x-amz-expires") { amzExpires = Number(rawValue); continue; }
        if (key === "hdnts" || key === "hdntl") {
          const match = String(rawValue).match(/(?:^|~)exp=(\d+)/);
          if (match) {
            const value = Number(match[1]);
            if (plausible(value) && epochMs(value) < nowMs) return true;
          }
          continue;
        }
        if (!/^(?:expire|expires|exp|e|expiry|expiration|expiresat|validto|endtime)$/.test(key)) continue;
        const value = Number(rawValue); // Number() also parses 0x hex epochs
        if (plausible(value) && epochMs(value) < nowMs) return true;
      }
      if (amzDate && Number.isFinite(amzExpires) && amzExpires > 0) {
        const match = amzDate.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/);
        if (match) {
          const base = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), Number(match[4]), Number(match[5]), Number(match[6]));
          if (base + amzExpires * 1000 < nowMs) return true;
        }
      }
    } catch { return false; }
    return false;
  }

  const PREVIEW_PATH_RE = /(?:^|[/_.-])(?:preview|trailer|teaser|promo)(?:[/_.-]|$)/i;

  function scoreCandidate(candidate, nowPlaying = {}, _prefs = {}, siteMemory = {}, options = {}) {
    const config = options.config || STREAM_SCORE_CONFIG;
    const weights = effectiveWeights(config, options);
    const nowMs = number(options.nowMs) || Date.now();
    const item = candidate || {};
    const url = String(item.url || "");
    const lowerUrl = url.toLowerCase();
    const path = pathOf(url);
    const reasons = [];
    const gate = (text) => ({ id: item.id || url, score: -Infinity, gated: true, reasons: [text], candidate: item });
    const strongPlaying = strongPlayingEvidence(item);
    const probe = item.probe || {};
    const pageDuration = number(nowPlaying.duration);
    const duration = number(item.duration);

    if (/^(blob|data):/i.test(url)) return gate("gate: browser-only URL");
    const nonMedia = nonMediaReason(item);
    if (nonMedia) return gate(nonMedia);
    if (isInitSegment(url)) return gate("gate: fMP4 initialization segment");
    if (isSegmentCandidate(item)) return gate("gate: media segment");
    if (item.drm === true || probe.drm === true || probe.reason === "DRM protected" ||
        /widevine|playready|streamingkeydelivery|sample-aes/.test(String(item.manifest || "").toLowerCase())) {
      return gate("gate: DRM protected");
    }
    if (item.isHtml || /text\/html/i.test(String(item.contentType || item.responseType || ""))) return gate("gate: HTML response");
    if (number(item.status) >= 400 || number(probe.status) >= 400) return gate("gate: HTTP 4xx/5xx");
    if (expiredSignedUrl(url, nowMs, config.gates.minEpochSeconds)) return gate("gate: expired signed URL");
    if (/(doubleclick|googlesyndication|adservice|adsystem|pagead|prebid|analytics|tracking|pixel|\/ads\/)/i.test(lowerUrl)) return gate("gate: ad or tracker");
    // VAST/VMAP/IMA tags, tracking beacons, ad-pod-only playlists and a short
    // bumper on a long page are ads; a mid-roll pod inside a real feature is
    // only tagged (hasAdPods) and never gated.
    const adSignals = taxonomy ? taxonomy.detectAdSignals(item, nowPlaying) : null;
    if (adSignals && adSignals.isAd) return gate(adSignals.reason || "gate: ad or tracker");
    if (/\.ism(?:\/|$|[?#])/i.test(url) && !config.gates.supportedSmoothStreaming) return gate("gate: unsupported Smooth Streaming");
    if (!nowPlaying.live && pageDuration > config.gates.minVodDurationSeconds && duration > 0 && duration < pageDuration * config.gates.minVodDurationRatio) {
      return gate("gate: short VOD preview");
    }
    // URL-shape preview hints never override real playing evidence.
    if (!strongPlaying && PREVIEW_PATH_RE.test(path) && (pageDuration <= 0 || pageDuration > config.gates.minVodDurationSeconds)) {
      return gate("gate: preview/trailer path");
    }
    if (!strongPlaying && duration > 0 && duration <= config.gates.minClipSeconds &&
        (pageDuration <= 0 || pageDuration > config.gates.minClipSeconds)) {
      return gate("gate: short preview clip");
    }
    const contentLength = number(item.contentLength);
    if (contentLength > 0 && contentLength < 256 * 1024 && !strongPlaying && classifyKind(item) === "progressive") {
      return { id: item.id || url, gated: true, score: 0, reasons: ["gate: tiny progressive asset"], candidate: item };
    }

    let score = 0;
    if (strongPlaying) { score += weights.playingEvidence; reason(reasons, "+60 playing evidence"); }
    if (item.frameId != null && nowPlaying.frameId != null && item.frameId === nowPlaying.frameId) { score += weights.activeFrame; reason(reasons, "+10 active frame"); }
    const width = number(item.width);
    const height = number(item.height);
    if (width && height && number(nowPlaying.videoWidth) && number(nowPlaying.videoHeight)) {
      const candidatePixels = width * height;
      const pagePixels = number(nowPlaying.videoWidth) * number(nowPlaying.videoHeight);
      if (candidatePixels >= pagePixels / 4 && candidatePixels <= pagePixels * 4) { score += weights.matchingResolution; reason(reasons, "+20 matching resolution"); }
    }
    if (duration && pageDuration && Math.abs(duration - pageDuration) / pageDuration <= 0.02) { score += weights.matchingDuration; reason(reasons, "+15 matching duration"); }
    const [typeScore, typeReason] = kindWeight(item, weights, nowPlaying);
    score += typeScore;
    reason(reasons, `${typeScore >= 0 ? "+" : ""}${typeScore} ${typeReason}`);
    if (probe.verified === true) { score += weights.probeVerified; reason(reasons, "+40 probe verified"); }
    if (probe.verified === true && number(probe.ttfbMs) > 0 && number(probe.ttfbMs) < config.fastTtfbMs) { score += weights.fastProbe; reason(reasons, "+10 fast probe"); }
    if (hasHeader(item.headers, "referer") || hasHeader(item.headers, "origin") || hasHeader(item.headers, "cookie")) { score += weights.capturedHeaders; reason(reasons, "+10 captured headers"); }
    const age = nowMs - number(item.time || item.seenAt);
    if (age >= 0 && age <= config.recencyMs) {
      const recency = Math.round(weights.fresh * (1 - age / config.recencyMs));
      if (recency) { score += recency; reason(reasons, `+${recency} recent`); }
    }
    const failedAt = number(item.failedAt);
    if (failedAt && nowMs - failedAt < config.failureDecayMs) {
      const penalty = Math.round(weights.failedEarlier * (1 - Math.max(0, nowMs - failedAt) / config.failureDecayMs));
      score += penalty;
      reason(reasons, `${penalty} failed earlier`);
    }
    if (!nowPlaying.live && item.liveOnly === true) { score += weights.liveOnlyOnVod; reason(reasons, "-15 live-only on VOD"); }
    if (number(item.bandwidth) > 0 && number(item.bandwidth) < config.lowBandwidth) { score += weights.lowBandwidth; reason(reasons, "-20 low bandwidth"); }
    if (item.requiresAuthHeaders === true && !hasHeader(item.headers, "cookie") && !hasHeader(item.headers, "authorization")) { score += weights.missingAuthHeaders; reason(reasons, "-30 missing auth headers"); }
    const memory = Math.max(weights.siteMemoryMin, Math.min(weights.siteMemoryMax, number(siteMemory && (siteMemory.score ?? siteMemory))));
    if (memory) { score += memory; reason(reasons, `${memory > 0 ? "+" : ""}${memory} site memory`); }
    return { id: item.id || url, score, gated: false, reasons, candidate: item };
  }

  // Deterministic tie-breaks: score > playing evidence > duration closeness >
  // resolution closeness > recency > byte-order id. Never NaN on -Infinity ties.
  function compareRanked(a, b, nowPlaying) {
    if (a.score !== b.score) return a.score < b.score ? 1 : -1;
    const ap = strongPlayingEvidence(a.candidate) ? 1 : 0;
    const bp = strongPlayingEvidence(b.candidate) ? 1 : 0;
    if (bp !== ap) return bp - ap;
    const pageDuration = number(nowPlaying.duration);
    if (pageDuration > 0) {
      const distance = (row) => {
        const value = number(row.candidate.duration);
        return value > 0 ? Math.abs(value - pageDuration) : Infinity;
      };
      const ad = distance(a);
      const bd = distance(b);
      if (ad !== bd) return ad < bd ? -1 : 1;
    }
    const pagePixels = number(nowPlaying.videoWidth) * number(nowPlaying.videoHeight);
    if (pagePixels > 0) {
      const distance = (row) => {
        const pixels = number(row.candidate.width) * number(row.candidate.height);
        return pixels > 0 ? Math.abs(pixels - pagePixels) : Infinity;
      };
      const ad = distance(a);
      const bd = distance(b);
      if (ad !== bd) return ad < bd ? -1 : 1;
    }
    const at = number(a.candidate.time || a.candidate.seenAt);
    const bt = number(b.candidate.time || b.candidate.seenAt);
    if (bt !== at) return bt > at ? -1 : 1;
    return compareStrings(String(a.id), String(b.id));
  }

  function scoreCandidates(candidates, nowPlaying, prefs, siteMemory, options) {
    const np = nowPlaying || {};
    const ranked = (candidates || []).map((candidate) => scoreCandidate(candidate, np, prefs, siteMemory, options));
    ranked.sort((a, b) => compareRanked(a, b, np));
    return ranked;
  }

  return Object.freeze({
    STREAM_SCORE_CONFIG, isInitSegment, isSegmentUrl, classifyKind,
    isRejectedSchemeUrl, isNonMediaAssetUrl, isMediaManifestUrl,
    scoreCandidate, scoreCandidates,
  });
});