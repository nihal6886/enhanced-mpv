"use strict";

// This file intentionally has no browser or Node dependencies: it is loaded with
// importScripts by the extension and required directly by the Node golden tests.
(function exposeStreamScore(root, factory) {
  const api = factory();
  root.EnhancedMpvStreamScore = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof globalThis === "undefined" ? this : globalThis, function makeStreamScore() {
  const STREAM_SCORE_CONFIG = Object.freeze({
    gates: Object.freeze({ minVodDurationRatio: 0.2, minVodDurationSeconds: 60, supportedSmoothStreaming: false }),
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

  function number(value) { return Number.isFinite(Number(value)) ? Number(value) : 0; }
  function hasHeader(headers, name) { return Boolean(headers && headers[name] != null && headers[name] !== ""); }
  function reason(list, text) { list.push(text); }

  function expiredSignedUrl(url, nowMs) {
    try {
      const params = new URL(url).searchParams;
      for (const key of ["expire", "exp", "e"]) {
        const value = Number(params.get(key));
        if (!Number.isFinite(value) || value <= 0) continue;
        const expiryMs = value < 100000000000 ? value * 1000 : value;
        if (expiryMs < nowMs) return true;
      }
    } catch { return false; }
    return false;
  }

  // fMP4/DASH initialization boxes (_init.mp4, -init.mp4, /init.mp4, init.m4s,
  // init.cmfv, init.cmfa) only carry ftyp/moov; they are never standalone streams.
  const INIT_SEGMENT_RE = /(?:^|[/_.-])init\.(?:mp4|m4s|cmfv|cmfa)$/;

  function isInitSegment(value) {
    const path = String(value || "").split(/[?#]/)[0].toLowerCase();
    return INIT_SEGMENT_RE.test(path);
  }

  function kindWeight(candidate, weights) {
    const kind = String(candidate.kind || "").toLowerCase();
    const url = String(candidate.url || "").toLowerCase();
    if (isInitSegment(url)) return [weights.segmentInit, "fMP4 init segment"];
    if (kind === "audio" || kind === "hls-audio-only") return [weights.audioOnlyWithVideo, "audio-only with video"];
    if (kind === "hls-master") return [weights.hlsMaster, "HLS master"];
    if (kind === "dash" || /\.mpd(?:$|[?#])/.test(url)) return [weights.dash, "DASH"];
    if (kind === "hls" || kind === "hls-video-only" || /\.m3u8(?:$|[?#])/.test(url)) return [weights.hlsMedia, "HLS media"];
    if (/\.(webm|mkv)(?:$|[?#])/.test(url)) return [weights.webmOrMkv, "webm/mkv"];
    return [weights.progressive, "progressive"];
  }

  function scoreCandidate(candidate, nowPlaying = {}, _prefs = {}, siteMemory = {}, options = {}) {
    const config = options.config || STREAM_SCORE_CONFIG;
    const weights = config.weights;
    const nowMs = number(options.nowMs) || Date.now();
    const item = candidate || {};
    const url = String(item.url || "");
    const lowerUrl = url.toLowerCase();
    const reasons = [];
    const gate = (text) => ({ id: item.id || url, score: -Infinity, gated: true, reasons: [text], candidate: item });

    if (/^(blob|data):/i.test(url)) return gate("gate: browser-only URL");
    if (isInitSegment(url)) return gate("gate: fMP4 initialization segment");
    if (item.drm === true || /widevine|playready|streamingkeydelivery|sample-aes/.test(String(item.manifest || "").toLowerCase())) return gate("gate: DRM protected");
    if (item.isHtml || /text\/html/i.test(String(item.contentType || item.responseType || ""))) return gate("gate: HTML response");
    if (number(item.status) >= 400 || number(item.probe && item.probe.status) >= 400) return gate("gate: HTTP 4xx/5xx");
    if (expiredSignedUrl(url, nowMs)) return gate("gate: expired signed URL");
    if (/(doubleclick|googlesyndication|adservice|adsystem|pagead|prebid|analytics|tracking|pixel|\/ads\/)/i.test(lowerUrl)) return gate("gate: ad or tracker");
    if (/\.ism(?:\/|$|[?#])/i.test(url) && !config.gates.supportedSmoothStreaming) return gate("gate: unsupported Smooth Streaming");

    const pageDuration = number(nowPlaying.duration);
    const duration = number(item.duration);
    if (!nowPlaying.live && pageDuration > config.gates.minVodDurationSeconds && duration > 0 && duration < pageDuration * config.gates.minVodDurationRatio) {
      return gate("gate: short VOD preview");
    }

    let score = 0;
    const evidence = item.evidence || {};
    if (item.playing === true || evidence.playing === true || evidence.nowPlaying === true) { score += weights.playingEvidence; reason(reasons, "+60 playing evidence"); }
    if (item.frameId != null && nowPlaying.frameId != null && item.frameId === nowPlaying.frameId) { score += weights.activeFrame; reason(reasons, "+10 active frame"); }

    const width = number(item.width);
    const height = number(item.height);
    if (width && height && number(nowPlaying.videoWidth) && number(nowPlaying.videoHeight)) {
      const candidatePixels = width * height;
      const pagePixels = number(nowPlaying.videoWidth) * number(nowPlaying.videoHeight);
      if (candidatePixels >= pagePixels / 4 && candidatePixels <= pagePixels * 4) { score += weights.matchingResolution; reason(reasons, "+20 matching resolution"); }
    }
    if (duration && pageDuration && Math.abs(duration - pageDuration) / pageDuration <= 0.02) { score += weights.matchingDuration; reason(reasons, "+15 matching duration"); }

    const [typeScore, typeReason] = kindWeight(item, weights);
    score += typeScore;
    reason(reasons, `${typeScore >= 0 ? "+" : ""}${typeScore} ${typeReason}`);
    const probe = item.probe || {};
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

  function scoreCandidates(candidates, nowPlaying, prefs, siteMemory, options) {
    return (candidates || []).map((candidate) => scoreCandidate(candidate, nowPlaying, prefs, siteMemory, options))
      .sort((a, b) => b.score - a.score || String(a.id).localeCompare(String(b.id)));
  }

  return Object.freeze({ STREAM_SCORE_CONFIG, isInitSegment, scoreCandidate, scoreCandidates });
});
