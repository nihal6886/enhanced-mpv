"use strict";
// Universal player/CDN taxonomy and ad-signal detection. Pure and
// dependency-free: the MV3 worker loads it with importScripts, the native host
// requires it, and both share one classification of (url, headers, manifest).
(function exposePlayerTaxonomy(root, factory) {
  const api = factory();
  root.EnhancedMpvTaxonomy = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof globalThis === "undefined" ? this : globalThis, function makePlayerTaxonomy() {
  // Protocol-level ad gate: VAST/VMAP/IMA tags, ad servers and SSP endpoints.
  const AD_ENDPOINT_RE = /(?:doubleclick|googlesyndication|adservice|adsystem|pagead|prebid|spotx|springserve|lkqd|innovid|teads|outbrain|taboola|analytics|tracking|pixel|\/ads\/)/i;
  const AD_TAG_RE = /\/vast\.xml|\/vmap\.xml|\bima3\b|googima|\bima-ad\b/i;
  const TRACKER_RE = /(?:^|[/_.?=&-])(?:1x1|spacer|beacon|telemetry|ping)(?:[/_.?=&-]|$)/i;
  const AD_MIME_RE = /(?:application|text)\/(?:x-)?(?:vast|vmap)|application\/vnd\.apple\.mpegurl-ad/i;

  // HLS ad markers: CUE-OUT/CUE-IN pairs and SCTE35 DATERANGE carriage. A
  // standalone playlist made almost entirely of cue-out segments is an ad pod.
  const CUE_OUT_RE = /^#EXT-X-CUE-OUT(?::([0-9.]+))?/i;
  const CUE_IN_RE = /^#EXT-X-CUE-IN(?:\b|:)/i;
  const DATERANGE_RE = /^#EXT-X-DATERANGE:/i;
  const DISCONTINUITY_RE = /^#EXT-X-DISCONTINUITY(?![\w-])/i;
  const EXTINF_RE = /^#EXTINF:([0-9.]+)/i;

  const PLAYER_ARCHETYPES = Object.freeze([
    "youtube-polymer", "hls-js", "shaka", "dash-js", "jwplayer", "videojs",
    "artplayer", "plyr", "native-html5",
  ]);

  function number(value) {
    const n = Number(value);
    return Number.isFinite(n) ? n : 0;
  }

  function parseUrl(value) {
    try {
      return new URL(String(value || ""));
    } catch {
      return null;
    }
  }

  function hostOf(value) {
    const parsed = parseUrl(value);
    return parsed ? parsed.hostname.toLowerCase() : "";
  }

  function pathOf(value) {
    const parsed = parseUrl(value);
    if (parsed) return parsed.pathname.toLowerCase();
    return String(value || "").split(/[?#]/)[0].toLowerCase();
  }

  function paramNames(value) {
    const parsed = parseUrl(value);
    if (!parsed) return [];
    return [...parsed.searchParams.keys()].map((name) => String(name).toLowerCase());
  }

  function headerNames(headers) {
    if (!headers || typeof headers !== "object") return [];
    return Object.keys(headers).map((name) => String(name).toLowerCase());
  }

  // Signing topology tells the launcher whether a pre-launch probe is safe:
  // spending a rotating KEY/sign/hash token is what made a verified URL 403.
  function signingTopology(url, headers) {
    const params = paramNames(url);
    if (params.some((name) => /^key\d+$|^(?:sign|signature|sig|hash|token|auth_key)$/.test(name))) {
      return "single-use-proxy";
    }
    if (params.some((name) => /^(?:exp|expire|expires|expiry|expiration|hdnts|hdntl|x-amz-expires|x-amz-signature|policy)$/.test(name))) {
      return "time-bounded-hmac";
    }
    const names = headerNames(headers);
    if (names.some((name) => /^(?:referer|origin|cookie|authorization)$/.test(name))) return "header-bound";
    return "none";
  }

  function packagingOf(url, manifestText) {
    const text = String(manifestText || "");
    if (/#EXT-X-STREAM-INF/i.test(text)) return "hls-master";
    if (/#EXTINF:/i.test(text)) return "hls-media";
    if (/<MPD[\s/>]/i.test(text.slice(0, 4096))) return "dash";
    const path = pathOf(url);
    if (/\.m3u8$/i.test(path) || /m3u8_proxy/.test(path)) return "hls-media";
    if (/\.mpd$/i.test(path)) return "dash";
    return "progressive";
  }

  // Demuxed HLS carries audio as its own rendition group; a split proxy serves
  // the audio as a sibling playlist under another path prefix.
  function splitAudioTopology(url, manifestText) {
    const text = String(manifestText || "");
    if (/m3u8_proxy\/audio(?:[/?#]|$)/i.test(String(url || ""))) return "split-proxy";
    if (/m3u8_proxy\/video\//i.test(String(url || ""))) return "split-proxy";
    if (/#EXT-X-MEDIA:[^\n]*TYPE=AUDIO/i.test(text) && /#EXT-X-STREAM-INF:[^\n]*AUDIO=/i.test(text)) {
      return "demuxed-master";
    }
    if (/#EXT-X-STREAM-INF:/i.test(text)) return "muxed";
    return "unknown";
  }

  function cdnOf(url, packaging) {
    const host = hostOf(url);
    const path = pathOf(url);
    if (/(?:^|\.)(?:youtube\.com|youtu\.be|googlevideo\.com|ytimg\.com)$/.test(host)) return "youtube";
    if (/(?:^|\.)mux\.com$/.test(host) || /\/stream\.mux\.com\//.test(path)) return "mux";
    if (/(?:^|\.)(?:videodelivery\.net|cloudflarestream\.com)$/.test(host) || /\/manifest\/video\.m3u8$/.test(path)) {
      return "cloudflare-stream";
    }
    if (/(?:^|\.)(?:b-cdn\.net|mediadelivery\.net)$/.test(host)) return "bunny-cdn";
    if (/(?:^|\.)(?:vimeocdn\.com|vimeo\.com)$/.test(host) || /(?:^|\.)akamaized\.net$/.test(host)) return "vimeo";
    if (/m3u8_proxy\/(?:audio|video)\//.test(path)) return "split-proxy-hls";
    if (/(?:^|\.)cloudfront\.net$/.test(host)) return "cloudfront-signed";
    if (packaging === "dash") return "generic-dash";
    if (packaging === "progressive") return "generic-progressive";
    return "generic-hls";
  }

  function classifyCdnArchetype(url, headers, manifestText) {
    const packaging = packagingOf(url, manifestText);
    const signing = signingTopology(url, headers);
    const params = paramNames(url);
    const cdn = params.some((name) => /^(?:hdnts|hdntl)$/.test(name))
      ? "akamai-hdnts"
      : cdnOf(url, packaging);
    return {
      cdn,
      packaging,
      signing,
      splitAudioTopology: splitAudioTopology(url, manifestText),
    };
  }

  function hlsAdPods(manifestText) {
    const lines = String(manifestText || "").replace(/\r\n?/g, "\n").split("\n");
    let total = 0;
    let cueOut = 0;
    let inCue = false;
    let discontinuities = 0;
    let declaredCueOut = 0;
    for (const raw of lines) {
      const line = raw.trim();
      if (!line) continue;
      const extinf = EXTINF_RE.exec(line);
      if (extinf) {
        const segment = number(extinf[1]);
        total += segment;
        if (inCue) cueOut += segment;
        continue;
      }
      const cueOutLine = CUE_OUT_RE.exec(line);
      if (cueOutLine) {
        inCue = true;
        declaredCueOut += number(cueOutLine[1]);
        continue;
      }
      if (CUE_IN_RE.test(line)) { inCue = false; continue; }
      if (DATERANGE_RE.test(line)) {
        if (/SCTE35-OUT/i.test(line)) inCue = true;
        else if (/SCTE35-IN/i.test(line)) inCue = false;
        continue;
      }
      if (DISCONTINUITY_RE.test(line)) discontinuities += 1;
    }
    // A CUE-OUT without per-segment EXTINF accounting (a pod described by the
    // tag's own duration) still counts as ad time.
    const adDuration = cueOut > 0 ? cueOut : declaredCueOut;
    const measured = total > 0 ? total : adDuration;
    return {
      cueOutDuration: Math.round(adDuration * 1000) / 1000,
      totalDuration: Math.round(total * 1000) / 1000,
      cueOutRatio: measured > 0 ? Math.min(1, adDuration / measured) : 0,
      hasCueOut: adDuration > 0,
      discontinuities,
      discontinuityRate: measured > 0 ? discontinuities / Math.max(1, measured / 60) : 0,
    };
  }

  function adEndpointReason(url, contentType) {
    const value = String(url || "");
    const lower = value.toLowerCase();
    if (AD_MIME_RE.test(String(contentType || ""))) return "VAST/VMAP/IMA ad tag";
    if (AD_TAG_RE.test(lower)) return "VAST/VMAP/IMA ad tag";
    if (AD_ENDPOINT_RE.test(lower)) return "ad or tracker host";
    if (TRACKER_RE.test(lower)) return "tracking beacon";
    return "";
  }

  function strongPlayingEvidence(item) {
    const evidence = (item && item.evidence) || {};
    return item.playing === true || evidence.playing === true || evidence.nowPlaying === true;
  }

  // Multi-layer ad immunity. A URL-level ad endpoint is an ad; a playlist that
  // is almost entirely inside a CUE-OUT is an ad pod; a short standalone file on
  // a long page (with no playing evidence for that exact URL) is a bumper.
  // Mid-roll pods inside a real feature are tagged, never gated.
  function detectAdSignals(candidate, nowPlaying, manifestText) {
    const item = candidate || {};
    const now = nowPlaying || {};
    const contentType = item.contentType || item.mimeType || (item.response && item.response.contentType) || "";
    const endpoint = adEndpointReason(item.url, contentType);
    const pods = hlsAdPods(manifestText || item.manifest || "");
    const strongPlaying = strongPlayingEvidence(item);
    const streamDuration = number(item.duration);
    const pageDuration = number(now.duration);
    const bumper = !strongPlaying && streamDuration > 0 && streamDuration <= 45 && pageDuration > 120;
    const podOnly = pods.cueOutRatio >= 0.85 && pods.hasCueOut;
    const isAd = Boolean(endpoint) || podOnly || bumper;
    const reason = endpoint
      ? "gate: ad or tracker"
      : podOnly || bumper
        ? "gate: ad pod or bumper"
        : "";
    return {
      isAd,
      reason,
      hasAdPods: pods.hasCueOut,
      adDurationSec: pods.cueOutDuration,
      cueOutRatio: pods.cueOutRatio,
      discontinuityRate: pods.discontinuityRate,
    };
  }

  function detectPlayerArchetype(signals) {
    const source = signals || {};
    const text = [source.domClass, source.scriptSrc, source.global, source.name]
      .filter(Boolean).join(" ").toLowerCase();
    if (/youtube|ytd-|polymer/.test(text)) return "youtube-polymer";
    if (/hls\.js|hlsjs/.test(text)) return "hls-js";
    if (/shaka/.test(text)) return "shaka";
    if (/dashjs|dash\.js/.test(text)) return "dash-js";
    if (/jwplayer|jw-flag/.test(text)) return "jwplayer";
    if (/video-js|vjs-/.test(text)) return "videojs";
    if (/artplayer/.test(text)) return "artplayer";
    if (/plyr/.test(text)) return "plyr";
    return "native-html5";
  }

  return Object.freeze({
    PLAYER_ARCHETYPES,
    adEndpointReason,
    hlsAdPods,
    signingTopology,
    classifyCdnArchetype,
    detectAdSignals,
    detectPlayerArchetype,
  });
});
