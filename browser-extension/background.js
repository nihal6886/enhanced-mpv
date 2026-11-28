"use strict";

const HOST = "com.enhanced.mpv.host";
const DAEMON_ENDPOINT_KEY = "empv_daemon_endpoint";
const DAEMON_TIMEOUT_MS = 20000;
const CANDIDATE_UPDATE_DEBOUNCE_MS = 120;
const VIDEO_RE = /\.(m3u8|mpd|mp4|mkv|webm)(?:$|[?#])/i;
const AUDIO_RE = /\.(aac|m4a)(?:$|[?#])/i;
const SUB_RE = /\.(vtt|srt|ass|ssa|dfxp|ttml)(?:$|[?#])/i;
const CHUNK_RE = /\.(ts|m4s|cmfv|cmfa)(?:$|[?#])/i;
const AD_RE = /(doubleclick|googlesyndication|adservice|adsystem|pagead|prebid|ads\d*\.|\/ads\/|analytics|tracking|pixel)/i;
const PIXEL_RE = /(1x1|pixel|spacer|transparent\.gif)/i;
const SEGMENT_HOST_RE = /(googlevideo\.com|\.m4s$|\.ts$)/i;
const AUDIO_PLAYLIST_RE = /(?:^|\/)audio(?:[_\-.]|\/|$)|audio_only|audio-only|mp4a|aac|channels=|type=audio/i;
const PROXY_VIDEO_RE = /m3u8_proxy\/video\//i;
const PROXY_AUDIO_RE = /m3u8_proxy\/audio(?:\/|$)/i;
const PROXY_PATTERNS = [/\/proxy\//i, /m3u8_proxy/i, /cors-anywhere/i, /\.proxy\./i, /\/proxy\./i];

// Simple UUID generator that works in both browser and Node.js test environments
function generateId() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  // Fallback: RFC4122 v4 UUID using Math.random
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

// Polyfill for chrome.alarms (Node.js test environment compatibility)
if (typeof chrome === "undefined") {
  globalThis.chrome = { alarms: {}, runtime: {}, storage: { local: {}, session: {}, sync: {} }, tabs: {}, scripting: {}, cookies: {}, webRequest: {}, contextMenus: {}, action: {}, notifications: {} };
}
if (typeof chrome.alarms === "undefined") {
  chrome.alarms = {
    create: (_name, _opts) => {},
    clear: (_name) => {},
    onAlarm: { addListener: (_fn) => {} }
  };
}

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

function isYtdlPage(url) {
  try {
    const host = new URL(url).hostname.replace(/^www\./, "");
    return YTDL_HOSTS.some((h) => host === h || host.endsWith("." + h));
  } catch {
    return false;
  }
}

const SCORE_YTDLP = 11000;
const SCORE_MUXED_MASTER = 7000;
const SCORE_HLS_MASTER = 5000;
const SCORE_DASH_MPD = 1200;
const SCORE_PROGRESSIVE = 800;
const LIVE_SIGNAL_SCORE = 4000;
const PROXY_PENALTY = -2000;

const PAGE_STREAM_LABEL = "Page Stream via yt-dlp (Best Video + Audio + Captions)";

const tabState = new Map();
const sessionRestorePromise = restoreSessionState();
const manifestResolution = new Map();
const preResolveInFlight = new Map();
const liveTraffic = new Map();
const liveBoostTimers = new Map();
const chunkManifestMap = new Map();

const MAX_STREAMS_PER_TAB = 15;
const MANIFEST_PROBE_TIMEOUT_MS = 2500;
const LIVE_TRAFFIC_TTL_MS = 15000;

function liveTrafficKey(url) {
  try {
    const u = new URL(url);
    return u.host + u.pathname.replace(/\/[^/]*$/, "");
  } catch {
    return "";
  }
}

function manifestPrefixKey(url) {
  try {
    const u = new URL(url);
    const base = u.pathname.replace(/\/[^/]*$/, "");
    return u.host + base;
  } catch {
    return "";
  }
}

function notifyLiveSegment(tabId, url) {
  if (tabId == null || tabId < 0) return;
  const key = liveTrafficKey(url);
  if (!key) return;
  let map = liveTraffic.get(tabId);
  if (!map) {
    map = new Map();
    liveTraffic.set(tabId, map);
  }
  const now = Date.now();
  map.set(key, now);
  for (const [k, ts] of map) {
    if (now - ts > LIVE_TRAFFIC_TTL_MS) map.delete(k);
  }
  const mKey = manifestPrefixKey(url);
  if (mKey) {
    const cm = chunkManifestMap.get(tabId);
    if (!cm) {
      chunkManifestMap.set(tabId, new Map());
    }
    chunkManifestMap.get(tabId).set(key, { manifestKey: mKey, time: now });
  }
  if (!liveBoostTimers.has(tabId)) {
    liveBoostTimers.set(tabId, setTimeout(() => {
      liveBoostTimers.delete(tabId);
      boostLiveScores(tabId);
    }, 100));
  }
}

function boostLiveScores(tabId) {
  const state = tabState.get(tabId);
  if (!state) return;
  let changed = false;
  for (const video of state.videos) {
    if (!video.liveBoosted && hasLiveTraffic(tabId, video.url)) {
      video.liveBoosted = true;
      video.score = (video.score || 0) + LIVE_SIGNAL_SCORE;
      changed = true;
    }
  }
  if (changed) {
    state.videos.sort((a, b) => b.score - a.score);
    persist(tabId);
  }
}

function hasLiveTraffic(tabId, url) {
  if (tabId == null || tabId < 0) return false;
  const map = liveTraffic.get(tabId);
  if (!map || !map.size) return false;
  const key = liveTrafficKey(url);
  if (!key) return false;
  const now = Date.now();
  let pathStem = "";
  try {
    const u = new URL(url);
    pathStem = u.host + u.pathname.replace(/\.m3u8?$/i, "");
  } catch {
    void 0;
  }
  for (const [liveKey, ts] of map) {
    if (now - ts > LIVE_TRAFFIC_TTL_MS) continue;
    if (liveKey === key) return true;
    if (pathStem && (liveKey.startsWith(pathStem + "/") || liveKey === pathStem)) return true;
    const originLen = liveKey.indexOf("/");
    if (originLen > 0 && liveKey.startsWith(key + "/")) return true;
  }
  return false;
}

function emptyState() {
  return {
    videos: [],
    audioStreams: [],
    subs: [],
    page: { title: "", url: "", selectedAudioTrack: null },
    cookies: "",
    requestHeaders: new Map(),
    frameResources: new Map(),
    pageResources: [],
  };
}

async function restoreSessionState() {
  try {
    const stored = await chrome.storage.session.get(null);
    for (const [key, value] of Object.entries(stored || {})) {
      if (!key.startsWith("tab:") || !value || typeof value !== "object") continue;
      const tabId = Number(key.slice(4));
      if (!Number.isInteger(tabId) || tabId < 0) continue;
      if (tabState.has(tabId)) continue;
      const restored = { ...emptyState(), ...value };
      restored.requestHeaders = new Map(Object.entries(value.requestHeaders || {}));
      restored.frameResources = new Map(Object.entries(value.frameResources || {}));
      restored.videos = Array.isArray(value.videos) ? value.videos : [];
      restored.audioStreams = Array.isArray(value.audioStreams) ? value.audioStreams : [];
      restored.subs = Array.isArray(value.subs) ? value.subs : [];
      restored.pageResources = Array.isArray(value.pageResources) ? value.pageResources : [];
      tabState.set(tabId, restored);
    }
  } catch { /* session storage may be unavailable in a constrained browser */ }
}

function getState(tabId) {
  if (!tabState.has(tabId)) tabState.set(tabId, emptyState());
  return tabState.get(tabId);
}

let lastWarmRequest = 0;
let warmInFlight = null;

function scheduleWarmLaunch() {
  const now = Date.now();
  if (warmInFlight || now - lastWarmRequest < 60000) return;
  lastWarmRequest = now;
  warmInFlight = prewarmNative()
    .catch(() => null)
    .finally(() => { warmInFlight = null; });
}

function pageStreamItem(url) {
  if (!isYtdlPage(url)) return null;
  return {
    url,
    type: "ytdlp",
    label: PAGE_STREAM_LABEL,
    score: Number.MAX_SAFE_INTEGER,
    primary: true,
    time: Date.now(),
  };
}

function isDisplayVideo(v) {
  if (!v) return false;
  if (v.kind === "hls-audio-only" || v.kind === "junk" || v.kind === "segment" || v.kind === "chunk") return false;
  if (isAudioPlaylistUrl(v.url)) return false;
  return true;
}

function isYoutubeMediaUrl(value) {
  try {
    const url = new URL(value);
    return /(^|\.)googlevideo\.com$/i.test(url.hostname) && url.pathname === "/videoplayback";
  } catch { return false; }
}

function viewState(tabId, pageUrl) {
  const state = getState(tabId);
  const item = pageStreamItem(pageUrl || state.page.url);
  const base = item
    ? state.videos.filter((v) => v.url.split("?")[0] !== item.url.split("?")[0])
    : state.videos;
  const videos = base.filter(isDisplayVideo);
  return {
    videos: item ? [item, ...videos] : videos,
    subs: state.subs,
    page: state.page,
  };
}

function parseM3U8Attributes(value) {
  const attrs = {};
  const re = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/g;
  let match;
  while ((match = re.exec(String(value || "")))) {
    attrs[match[1]] = match[2].replace(/^"|"$/g, "");
  }
  return attrs;
}

function parseManifestInfo(text, baseUrl) {
  const lines = String(text || "").replace(/\r\n?/g, "\n").split("\n");
  let isMaster = false;
  let hasAudio = false;
  let isMuxed = false;
  let bestBandwidth = 0;
  let bestVariant = null;
  let bestVariantCodecs = "";
  let bestWidth = 0;
  let bestHeight = 0;
  let audioVariantUrl = null;
  let audioBandwidth = 0;
  let audioCodecs = "";
  let pendingAttrs = null;
  const variants = [];
  const renditions = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line.startsWith("#EXT-X-STREAM-INF:")) {
      isMaster = true;
      pendingAttrs = parseM3U8Attributes(line.slice("#EXT-X-STREAM-INF:".length));
      const audioAttr = pendingAttrs.AUDIO;
      if (audioAttr) {
        isMuxed = true;
      }
    } else if (line.startsWith("#EXT-X-MEDIA:")) {
      const attrs = parseM3U8Attributes(line.slice("#EXT-X-MEDIA:".length));
      if (String(attrs.TYPE).toUpperCase() === "AUDIO") {
        hasAudio = true;
        const bw = parseInt(attrs.BANDWIDTH || "0", 10) || 0;
        if (attrs.URI) {
          try {
            const url = new URL(attrs.URI, baseUrl).toString();
            renditions.push({
              url,
              name: attrs.NAME || "Default",
              language: attrs.LANGUAGE || "",
              default: attrs.DEFAULT === "YES",
              bandwidth: bw,
              codecs: attrs.CODECS || "",
            });
            if (bw >= audioBandwidth) {
              audioVariantUrl = url;
              audioBandwidth = bw;
              audioCodecs = attrs.CODECS || "";
            }
          } catch {
            void 0;
          }
        }
      }
    } else if (line && !line.startsWith("#") && pendingAttrs) {
      try {
        const url = new URL(line, baseUrl).toString();
        const resMatch = /^(\d+)x(\d+)$/.exec(pendingAttrs.RESOLUTION || "") || [];
        const width = parseInt(resMatch[1] || "0", 10) || 0;
        const height = parseInt(resMatch[2] || "0", 10) || 0;
        const bandwidth = parseInt(pendingAttrs.BANDWIDTH || "0", 10) || 0;
        const codecs = pendingAttrs.CODECS || "";
        const variant = {
          url,
          bandwidth,
          width,
          height,
          resolution: width && height ? `${width}x${height}` : "",
          codecs,
          audio: pendingAttrs.AUDIO || "",
          frameRate: Number(pendingAttrs["FRAME-RATE"] || 0) || 0,
          label: height ? `${height}p` : bandwidth ? `${Math.round(bandwidth / 1000)}k` : "Auto",
        };
        variants.push(variant);
        if (bandwidth > bestBandwidth) {
          bestVariant = url;
          bestBandwidth = bandwidth;
          bestVariantCodecs = codecs;
          bestWidth = width;
          bestHeight = height;
        }
      } catch {
        void 0;
      }
      pendingAttrs = null;
    }
  }

  variants.sort((a, b) => (b.bandwidth - a.bandwidth) || (b.height - a.height));
  return {
    isMaster,
    hasAudio,
    isMuxed,
    bestBandwidth,
    bestVariant,
    bestVariantCodecs,
    bestWidth,
    bestHeight,
    audioVariantUrl,
    audioBandwidth,
    audioCodecs,
    variants,
    renditions,
  };
}

function isAudioPlaylistUrl(url) {
  return AUDIO_PLAYLIST_RE.test(url.toLowerCase());
}

function isProxyUrl(url) {
  return PROXY_PATTERNS.some(re => re.test(url));
}

const audioProbeDone = new Set();
const audioRecoveryInFlight = new Map();
const HOT_ATTACH_WINDOW_MS = 15000;
const hotAttached = new Set();

function isVideoOnlyVideo(v) {
  if (!v || !/\.m3u8(?:$|[?#])/i.test(v.url || "")) return false;
  if (isAudioPlaylistUrl(v.url)) return false;
  const info = v.manifestInfo || {};
  if (info.isMaster) return false;
  if (info.hasAudio) return false;
  return v.kind === "hls-video-only" || PROXY_VIDEO_RE.test(v.url);
}

function normalizeAudioTrack(track) {
  if (typeof track === "string") track = { id: track };
  if (!track || typeof track !== "object") return null;
  const id = String(track.id || track.trackId || "");
  const displayName = String(track.displayName || "");
  const idLanguage = id.match(/(?:^|[._])([a-z]{2,3}(?:-[a-z0-9]{2,8})?)(?=[._]|$)/i)?.[1] || "";
  const language = String(track.language || track.languageCode || track.lang || idLanguage);
  return id || language || displayName ? {
    id,
    language,
    displayName,
    isDefault: track.isDefault === true || track.audioIsDefault === true,
  } : null;
}

function audioLanguageKey(value) {
  const language = String(value || "").trim().toLowerCase().replace(/_/g, "-").split(/[.,]/)[0].split("-")[0];
  const aliases = { eng: "en", spa: "es", jpn: "ja", deu: "de", ger: "de", fra: "fr", fre: "fr", rus: "ru", hin: "hi" };
  return aliases[language] || language;
}

function audioTrackMatchScore(candidate, selectedTrack) {
  const wanted = normalizeAudioTrack(selectedTrack);
  const actual = normalizeAudioTrack(candidate && (candidate.audioTrack || candidate));
  if (!wanted || !actual) return 0;
  if (wanted.id && actual.id && wanted.id.toLowerCase() === actual.id.toLowerCase()) return 100;
  const wantedLanguage = audioLanguageKey(wanted.language || wanted.id.split(".")[0]);
  const actualLanguage = audioLanguageKey(actual.language || actual.id.split(".")[0]);
  if (wantedLanguage && actualLanguage && wantedLanguage === actualLanguage) return 50;
  if (wanted.displayName && actual.displayName && wanted.displayName.toLowerCase() === actual.displayName.toLowerCase()) return 25;
  return 0;
}

function preferredAudioStream(audioStreams, selectedTrack) {
  const pool = (audioStreams || []).slice();
  if (!pool.length) return null;
  if (selectedTrack) {
    const matching = pool.map((item) => ({ item, match: audioTrackMatchScore(item, selectedTrack) }))
      .filter((entry) => entry.match > 0)
      .sort((a, b) => b.match - a.match || (Number(b.item.bitrate) || 0) - (Number(a.item.bitrate) || 0));
    if (matching.length) return matching[0].item;
    const languageTagged = pool.filter((item) => normalizeAudioTrack(item.audioTrack || item)?.language);
    // If the active language is known but the stream labels do not match it,
    // do not silently substitute another known track (or an unknown one).
    if (languageTagged.length || pool.length > 1) return null;
  } else if (pool.length > 1) {
    const languages = new Set(pool.map((item) => audioLanguageKey(normalizeAudioTrack(item.audioTrack || item)?.language)).filter(Boolean));
    // A default flag cannot tell us which alternate track the user selected.
    if (languages.size > 1) return null;
  }
  return pool.sort((a, b) => Number(b.audioIsDefault === true || b.audioTrack?.isDefault === true) -
    Number(a.audioIsDefault === true || a.audioTrack?.isDefault === true) ||
    (Number(b.languagePreference) || 0) - (Number(a.languagePreference) || 0) ||
    (Number(b.pairScore || b.score) || 0) - (Number(a.pairScore || a.score) || 0) ||
    (Number(b.bitrate) || 0) - (Number(a.bitrate) || 0))[0];
}

function addAudioStream(tabId, url, extra) {
  if (!url || tabId == null || tabId < 0) return;
  const state = getState(tabId);
  if (isJunkVideo(url, extra)) return;
  const headers = (extra && extra.headers) || state.requestHeaders.get(url) || {};
  const frameId = (extra && extra.frameId) || null;
  upsert(state.audioStreams, {
    url,
    source: extra && extra.source || "",
    type: "audio",
    kind: "hls-audio-only",
    score: 100,
    time: Date.now(),
    headers,
    bitrate: Number(extra && extra.bitrate) || 0,
    audioTrack: normalizeAudioTrack(extra && extra.audioTrack),
    audioIsDefault: Boolean(extra && (extra.audioIsDefault === true || extra.audioTrack?.isDefault === true)),
    languagePreference: Number(extra && extra.languagePreference) || 0,
    frameId,
  }, (a) => a.url.split("?")[0]);
  state.audioStreams.sort((a, b) => (b.score || 0) - (a.score || 0));
  pairAllVideoOnly(tabId);
  maybeHotAttachAudio(tabId);
  persist(tabId);
  scheduleWarmLaunch();
}

function inferQualityLabel(url) {
  const value = String(url || "");
  if (/(2160|4k|uhd)/i.test(value)) return "2160p";
  if (/(1440|2k|qhd)/i.test(value)) return "1440p";
  if (/(1080|fhd)/i.test(value)) return "1080p";
  if (/(720|hd)/i.test(value)) return "720p";
  if (/(480|sd)/i.test(value)) return "480p";
  return "";
}

function getStreamType(url) {
  if (!url) return "UNKNOWN";
  const u = url.toLowerCase();
  if (u.includes("ytdlp") || u.includes("youtube.com") || u.includes("youtu.be") || u.includes("googlevideo.com")) return "YTDLP";
  if (u.includes(".m3u8") || u.includes(".m3u")) return "HLS";
  if (u.includes(".mpd")) return "DASH";
  if (u.includes(".mp4") || u.includes(".mkv") || u.includes(".webm")) return "DIRECT";
  if (u.includes("127.0.0.1") || u.includes("localhost")) return "RELAY";
  return "OTHER";
}

function buildQualityTiers(video, info) {
  if (!video) return [];
  const headers = video.headers || {};
  const baseUrl = video.playUrl || video.url;
  if (!baseUrl) return [];
  const variants = (info && info.variants) || [];
  const audioInfo = (info && info.renditions && info.renditions.find((r) => r.url)) || null;
  const fallbackAudio = video.kind === "hls-video-only" ? (video.audioUrl || null) : null;
  const fallbackAudioHeaders = video.audioHeaders || headers;
  const out = [{
    label: "Auto (Best)",
    url: baseUrl,
    width: Number(info && info.bestWidth) || 0,
    height: Number(info && info.bestHeight) || 0,
    bandwidth: Number(info && info.bestBandwidth) || 0,
    codecs: (info && info.bestVariantCodecs) || "",
    headers,
    audioUrl: audioInfo ? audioInfo.url : fallbackAudio,
    audioHeaders: audioInfo ? { ...headers, ...(audioInfo.headers || {}) } : fallbackAudioHeaders,
  }];
  const seen = new Set(["auto"]);
  for (const variant of variants) {
    const key = `${variant.height || 0}:${variant.bandwidth || 0}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      label: variant.label || inferQualityLabel(variant.url) || "Auto",
      url: variant.url,
      masterUrl: baseUrl,
      width: variant.width || 0,
      height: variant.height || 0,
      bandwidth: variant.bandwidth || 0,
      codecs: variant.codecs || "",
      audio: variant.audio || "",
      headers,
      audioUrl: audioInfo ? audioInfo.url : fallbackAudio,
      audioHeaders: audioInfo ? { ...headers, ...(audioInfo.headers || {}) } : fallbackAudioHeaders,
    });
  }
  if (out.length === 1) {
    out[0].label = inferQualityLabel(baseUrl) || "Auto (Best)";
  }
  return out;
}

function schedulePreResolve(tabId, url, headers) {
  if (tabId == null || tabId < 0 || !/\.m3u8(?:$|[?#])/i.test(url) || isAudioPlaylistUrl(url)) return;
  const state = getState(tabId);
  const entry = state.videos.find((v) => v.url.split("?")[0] === url.split("?")[0]);
  if (entry && entry.preResolvedAt && Date.now() - entry.preResolvedAt < 60000) return;
  const key = tabId + "|" + url;
  if (preResolveInFlight.has(key) || manifestResolution.has(key)) return;
  const promise = (async () => {
    const text = await fetchManifestText(url, headers, 3000);
    if (!text || !text.includes("#EXTM3U")) return;
    const info = parseManifestInfo(text, url);
    const currentState = getState(tabId);
    const idx = currentState.videos.findIndex((v) => v.url.split("?")[0] === url.split("?")[0]);
    if (idx < 0) return;
    const video = currentState.videos[idx];
    const next = {
      ...video,
      manifestInfo: info,
      qualities: buildQualityTiers({ ...video, manifestInfo: info }, info),
      preResolvedAt: Date.now(),
    };
    if (info.isMaster && info.hasAudio) {
      next.kind = "hls-master";
      next.isVerifiedMaster = true;
      next.isMuxedMaster = info.isMuxed;
      let baseScore = SCORE_HLS_MASTER;
      if (info.isMuxed) baseScore = SCORE_MUXED_MASTER;
      if (isProxyUrl(url)) baseScore += PROXY_PENALTY;
      next.score = Math.max(next.score || 0, baseScore);
      if (!next.liveBoosted && hasLiveTraffic(tabId, url)) {
        next.liveBoosted = true;
        next.score += LIVE_SIGNAL_SCORE;
      }
    }
    currentState.videos[idx] = next;
    currentState.videos.sort((a, b) => b.score - a.score);
    persist(tabId);
  })().catch(() => {
    void 0;
  }).finally(() => {
    preResolveInFlight.delete(key);
  });
  preResolveInFlight.set(key, promise);
}

async function harvestFrameAudioResources(tabId) {
  const allUrls = new Set();
  if (tabId == null || tabId < 0) return allUrls;
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: () => {
        const out = [];
        try {
          const entries = performance.getEntriesByType("resource");
          for (const e of entries) {
            const name = e && e.name ? e.name : "";
            if (/\.(m3u8|aac|m4a)(?:$|[?#])/i.test(name)) out.push(name);
          }
        } catch {
          void 0;
        }
        return out;
      },
    }).catch(() => null);
    if (results) {
      for (const r of results) {
        if (!r || r.error) continue;
        for (const name of (r.result || [])) {
          if (!name) continue;
          allUrls.add(name);
          allUrls.add(name.split("?")[0]);
          if (isAudioPlaylistUrl(name) || PROXY_AUDIO_RE.test(name) || /\.(aac|m4a)(?:$|[?#])/i.test(name)) {
            addAudioStream(tabId, name, { frameId: r.frameId });
          }
        }
      }
    }
  } catch {
    void 0;
  }
  return allUrls;
}

function siblingAudioUrl(videoUrl) {
  if (!videoUrl || !PROXY_VIDEO_RE.test(videoUrl)) return null;
  const sib = videoUrl.replace(/(\/m3u8_proxy\/)video\//i, "$1audio/");
  return sib === videoUrl ? null : sib;
}

async function recoverAudioForVideo(tabId, videoUrl, headers) {
  const allUrls = await harvestFrameAudioResources(tabId);
  const sib = siblingAudioUrl(videoUrl);
  if (sib) {
    const clean = sib.split("?")[0];
    const present = allUrls.has(sib) || allUrls.has(clean);
    const hasAudio = (getState(tabId).audioStreams || []).length > 0;
    if (present || !hasAudio) addAudioStream(tabId, sib, { frameId: null, headers });
  }
  rekindleAudioPairing(tabId, videoUrl);
}

function pairAllVideoOnly(tabId) {
  if (tabId == null || tabId < 0) return;
  const state = getState(tabId);
  for (const v of state.videos) {
    if ((v.kind === "hls-video-only" || PROXY_VIDEO_RE.test(v.url)) && !v.playUrl) {
      rekindleAudioPairing(tabId, v.url);
    }
  }
}

function maybeHotAttachAudio(tabId) {
  if (tabId == null || tabId < 0) return;
  const state = getState(tabId);
  const launched = state.lastLaunch;
  if (!launched || Date.now() - launched.time > HOT_ATTACH_WINDOW_MS) return;
  const video = state.videos.find((v) => {
    const key = v.url.split("?")[0];
    return (
      key === launched.url.split("?")[0] &&
      (v.kind === "hls-video-only" || PROXY_VIDEO_RE.test(v.url)) &&
      !v.audioUrl &&
      !v.playUrl
    );
  });
  if (!video) return;
  const key = tabId + "|" + video.url.split("?")[0];
  if (hotAttached.has(key)) return;
  const bestAudio = preferredAudioStream((state.audioStreams || []).filter((a) => !PROXY_VIDEO_RE.test(a.url)),
    state.page && state.page.selectedAudioTrack);
  if (!bestAudio) return;
  hotAttached.add(key);
  nativeSend({
    action: "attachAudio",
    audioUrl: bestAudio.url,
    audioHeaders: bestAudio.headers || {},
    url: video.url,
    tabId,
  });
  rekindleAudioPairing(tabId, video.url);
}

function rekindleAudioPairing(tabId, url) {
  if (tabId == null || tabId < 0) return;
  const state = getState(tabId);
  const idx = state.videos.findIndex(v => v.url.split("?")[0] === url.split("?")[0]);
  if (idx < 0) return;
  const v = state.videos[idx];
  if (v.playUrl || v.kind === "hls-master") return;
  const { score, kind, audioUrl } = scoreStreamCandidate(v.url, v.headers, tabId, state.videos, state.audioStreams, v.frameId);
  state.videos[idx] = { ...v, score, kind, audioUrl };
  state.videos.sort((a, b) => b.score - a.score);
  persist(tabId);
}

function parentMasterCandidates(videoUrl) {
  const candidates = new Set();
  try {
    const u = new URL(videoUrl);
    for (const name of ["master.m3u8", "index.m3u8"]) {
      try { candidates.add(new URL("../" + name, u).toString()); } catch { void 0; }
    }
    const parts = u.pathname.split("/").filter(Boolean);
    for (let cut = 1; cut <= 3; cut++) {
      const keep = Math.max(1, parts.length - 1 - cut);
      const basePath = "/" + parts.slice(0, keep).join("/") + "/";
      for (const name of ["index.m3u8", "master.m3u8"]) {
        try { candidates.add(new URL(u.origin + basePath + name).toString()); } catch { void 0; }
      }
    }
  } catch {
    void 0;
  }
  candidates.delete(videoUrl);
  return [...candidates];
}

function manifestFetchHeaders(headers) {
  const h = { "User-Agent": (headers && headers.userAgent) || navigator.userAgent };
  if (headers && headers.referer) h.Referer = headers.referer;
  if (headers && headers.origin) h.Origin = headers.origin;
  return h;
}

async function fetchManifestText(url, headers, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs || MANIFEST_PROBE_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: "GET",
      credentials: "include",
      headers: manifestFetchHeaders(headers),
      signal: controller.signal,
    });
    if (!res.ok) return null;
    return await res.text();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function looksLikeMasterManifest(text) {
  if (!text || text.indexOf("#EXTM3U") === -1) return false;
  return /#EXT-X-MEDIA:[^\n]*TYPE=AUDIO/i.test(text) || text.indexOf("#EXT-X-STREAM-INF") !== -1;
}

function promoteToMaster(tabId, videoUrl, masterUrl, text, headers) {
  if (PROXY_VIDEO_RE.test(videoUrl)) return false;
  const state = getState(tabId);
  const idx = state.videos.findIndex(v => v.url.split("?")[0] === videoUrl.split("?")[0]);
  if (idx < 0) return false;
  const manifestInfo = parseManifestInfo(text, masterUrl);
    state.videos[idx] = {
      ...state.videos[idx],
      url: videoUrl,
      playUrl: masterUrl,
      kind: "hls-master",
      verified: true,
      isVerifiedMaster: true,
      isMuxedMaster: manifestInfo.isMuxed,
      relayReady: true,
      manifestInfo,
      audioUrl: null,
      score: Math.max(state.videos[idx].score || 0, manifestInfo.isMuxed ? SCORE_MUXED_MASTER : SCORE_HLS_MASTER),
    headers: { ...(state.videos[idx].headers || {}), ...(headers || {}) },
  };
  state.videos.sort((a, b) => b.score - a.score);
  persist(tabId);

  const video = state.videos[idx];
  void prewarmStream(videoUrl, headers, video.audioUrl || null, video.audioHeaders || null, state.page.title || "", {
    candidateId: video.id || videoUrl,
    tabId,
    startTime: video.currentTime || 0,
    pageUrl: state.page.url || "",
    verified: video.verified === true,
  });

  return true;
}

async function probeAndPromoteParentMaster(tabId, url, headers) {
  if (tabId == null || tabId < 0) return false;
  const candidates = parentMasterCandidates(url).slice(0, 5);
  if (!candidates.length) return false;
  const probes = candidates.map(async (cand) => {
    const text = await fetchManifestText(cand, headers);
    if (text && looksLikeMasterManifest(text)) return { cand, text };
    return null;
  });
  const settled = await Promise.allSettled(probes);
  for (const r of settled) {
    if (r.status === "fulfilled" && r.value) {
      return promoteToMaster(tabId, url, r.value.cand, r.value.text, headers);
    }
  }
  return false;
}

function ensureAudioRecovery(tabId, url, headers, frameId) {
  if (tabId == null || tabId < 0) return Promise.resolve();
  const key = tabId + "|" + url;
  const existing = audioRecoveryInFlight.get(key);
  if (existing) return existing;
  const promise = (async () => {
    try {
      void frameId;
      const state = getState(tabId);
      if ((state.audioStreams || []).length === 0 && !audioProbeDone.has(key)) {
        audioProbeDone.add(key);
        await harvestFrameAudioResources(tabId);
        if ((getState(tabId).audioStreams || []).length === 0) {
          const sib = siblingAudioUrl(url);
          if (sib) {
            addAudioStream(tabId, sib, { frameId: null, headers });
          } else {
            await probeAndPromoteParentMaster(tabId, url, headers);
          }
        }
      }
      rekindleAudioPairing(tabId, url);
      const video = state.videos.find(v => v.url.split("?")[0] === url.split("?")[0]);
      if (video && video.audioUrl) {
        void prewarmStream(video.url, video.headers || {}, video.audioUrl, video.audioHeaders || {}, state.page.title || "", {
          candidateId: video.id || video.url,
          tabId,
          startTime: video.currentTime || 0,
          pageUrl: state.page.url || "",
          verified: video.verified === true,
        });
      }
    } catch {
      void 0;
    } finally {
      audioRecoveryInFlight.delete(key);
    }
  })();
  audioRecoveryInFlight.set(key, promise);
  return promise;
}

function audioGraphScore(videoUrl, audioUrl) {
  try {
    const v = new URL(videoUrl);
    const a = new URL(audioUrl);
    if (v.host !== a.host) return 0;
    let score = 40;
    const vParts = v.pathname.split("/").filter(Boolean);
    const aParts = a.pathname.split("/").filter(Boolean);
    if (vParts[0] && vParts[0] === aParts[0]) score += 80;
    const vStem = v.pathname.replace(/\.m3u8?$/i, "").replace(/\/[^/]*$/, "");
    const aStem = a.pathname.replace(/\.m3u8?$/i, "").replace(/\/[^/]*$/, "");
    if (vStem && aStem && (vStem === aStem || vStem.startsWith(aStem + "/") || aStem.startsWith(vStem + "/"))) {
      score += 120;
    }
    return score;
  } catch {
    return 0;
  }
}

function scoreVideoOnly(url, u, frameId, allVideos, audioStreams, baseScore) {
  let score = baseScore;

  if (/(2160|4k|uhd)/i.test(u)) score += 400;
  else if (/(1440|2k|qhd)/i.test(u)) score += 300;
  else if (/(1080|fhd)/i.test(u)) score += 300;
  else if (/(720|hd)/i.test(u)) score += 200;

  if (!/(proxy|relay|googlevideo|manifest\.googlevideo)/i.test(u)) score += 100;

  const bw = /bandwidth[=_](\d+)/i.exec(url);
  if (bw) score += Math.min(Number(bw[1]) / 1e6, 300);

  const audioPool = [
    ...allVideos.filter(v => v.kind === "hls-audio-only" || isAudioPlaylistUrl(v.url)),
    ...audioStreams,
  ];
  const audioCandidates = audioPool
    .filter(v => !(frameId && v.frameId && v.frameId !== frameId))
    .map((a) => ({
      ...a,
      pairScore: (a.score || 0) + audioGraphScore(url, a.url) + (frameId && a.frameId === frameId ? 100 : 0),
    }))
    .sort((a, b) => b.pairScore - a.pairScore);

  let audioUrl = null;
  if (audioCandidates.length > 0) {
    audioUrl = audioCandidates[0].url;
    score += 300;
  } else {
    score -= 100;
  }
  return { score, kind: "hls-video-only", audioUrl };
}

function scoreStreamCandidate(url, headers, tabId, allVideos = [], audioStreams = [], frameId = null) {
  if (!url) return { score: -Infinity, kind: "unknown", audioUrl: null, manifestInfo: null, frameId: null };

  const u = url.toLowerCase();
  let score = 0;
  let kind = "unknown";
  const audioUrl = null;
  const manifestInfo = null;

  if (AD_RE.test(url) || PIXEL_RE.test(url)) return { score: -Infinity, kind: "junk", audioUrl: null, manifestInfo: null, frameId: null };
  if (SEGMENT_HOST_RE.test(url) && !/\.m3u8/i.test(url)) return { score: -Infinity, kind: "segment", audioUrl: null, manifestInfo: null, frameId: null };
  if (CHUNK_RE.test(url) && !VIDEO_RE.test(url)) return { score: -Infinity, kind: "chunk", audioUrl: null, manifestInfo: null, frameId: null };
  if (/\.ts(?:$|[?#])/i.test(url) && !/\.m3u8/i.test(url)) return { score: -Infinity, kind: "segment", audioUrl: null, manifestInfo: null, frameId: null };

  if (isYtdlPage(url)) {
    return { score: SCORE_YTDLP, kind: "ytdlp", audioUrl: null, manifestInfo: null, frameId: null };
  }

  if (isAudioPlaylistUrl(u) || PROXY_AUDIO_RE.test(u)) {
    return { score: 100, kind: "hls-audio-only", audioUrl: null, manifestInfo: null, frameId: frameId };
  }

  const liveBonus = hasLiveTraffic(tabId, url) ? LIVE_SIGNAL_SCORE : 0;

  if (PROXY_VIDEO_RE.test(u)) {
    const r = scoreVideoOnly(url, u, frameId, allVideos, audioStreams, SCORE_HLS_MASTER + PROXY_PENALTY);
    return { score: r.score + liveBonus, kind: r.kind, audioUrl: r.audioUrl, manifestInfo: null, frameId: frameId };
  }

  if (/\.m3u8/i.test(u)) {
    const r = scoreVideoOnly(url, u, frameId, allVideos, audioStreams, 500);
    return { score: r.score + liveBonus, kind: r.kind, audioUrl: r.audioUrl, manifestInfo: null, frameId: frameId };
  }

  if (/\.mpd/i.test(u)) {
    kind = "dash";
    score += SCORE_DASH_MPD;

    if (/(2160|4k|uhd)/i.test(u)) score += 400;
    else if (/(1440|2k|qhd)/i.test(u)) score += 300;
    else if (/(1080|fhd)/i.test(u)) score += 300;
    else if (/(720|hd)/i.test(u)) score += 200;
    return { score, kind, audioUrl: null, manifestInfo: null, frameId: null };
  }

  if (/\.(mp4|mkv|webm)(?:$|[?#])/i.test(u)) {
    kind = "progressive";
    score += SCORE_PROGRESSIVE;

    if (/(2160|4k|uhd)/i.test(u)) score += 400;
    else if (/(1440|2k|qhd)/i.test(u)) score += 300
    else if (/(1080|fhd)/i.test(u)) score += 300;
    else if (/(720|hd)/i.test(u)) score += 200;
    return { score, kind, audioUrl: null, manifestInfo: null, frameId: null };
  }

  return { score, kind, audioUrl, manifestInfo, frameId };
}

const livenessCache = new Map();
const LIVENESS_PROBE_TIMEOUT_MS = 1500;
const LIVENESS_MAX_PARALLEL = 3;
const LIVENESS_MAX_BYTES = 2048;

async function probeLivenessParallel(candidates) {
  const results = new Map();
  const queue = candidates.map(c => c && c.url ? c : null).filter(Boolean);
  let next = 0;
  async function worker() {
    while (next < queue.length) {
      const candidate = queue[next++];
      const url = candidate.url;
      if (livenessCache.has(url)) {
        results.set(url, { url, ...livenessCache.get(url) });
        continue;
      }
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), LIVENESS_PROBE_TIMEOUT_MS);
      try {
        const headers = { "Accept": "*/*" };
        for (const [name, value] of Object.entries(candidate.headers || {})) {
          if (/^(accept|range|authorization|x-[\w-]+)$/i.test(name) && typeof value === "string") headers[name] = value;
        }
        const res = await fetch(url, { method: "GET", credentials: "include", signal: controller.signal,
          headers: { ...headers, Range: "bytes=0-2047" } });
        const isHtml = (res.headers.get("content-type") || "").toLowerCase().includes("text/html");
        let bytes = new Uint8Array(0);
        if (res.body && !isHtml) {
          const reader = res.body.getReader();
          const chunks = [];
          let size = 0;
          while (size < LIVENESS_MAX_BYTES) {
            const { done, value } = await reader.read();
            if (done) break;
            const chunk = value.subarray(0, LIVENESS_MAX_BYTES - size);
            chunks.push(chunk);
            size += chunk.length;
            if (chunk.length < value.length) break;
          }
          if (size >= LIVENESS_MAX_BYTES) await reader.cancel().catch(() => {});
          bytes = new Uint8Array(size);
          let offset = 0;
          for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
        }
        const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
        const mediaSig = text.includes("#EXTM3U") || text.includes("#EXT-X-STREAM-INF") ||
          text.includes("#EXTINF") || text.includes("<MPD") ||
          (bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70);
        const result = { status: res.status, verified: res.ok && !isHtml && mediaSig, mediaSig, isHtml };
        livenessCache.set(url, result);
        results.set(url, { url, ...result });
      } catch (e) {
        const result = { status: 0, verified: false, error: String(e) };
        livenessCache.set(url, result);
        results.set(url, { url, ...result });
      } finally {
        clearTimeout(timeout);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(LIVENESS_MAX_PARALLEL, queue.length) }, () => worker()));
  return results;
}

async function enhanceScoresWithLiveness(candidates, _tabId) {
  const probes = candidates
    .filter(c => c && c.url && (c.kind === "hls-master" || c.kind === "hls-video-only" || c.kind === "dash" || c.kind === "progressive" || c.url.includes(".m3u8") || c.url.includes(".mpd") || c.url.includes(".mp4") || c.url.includes(".mkv") || c.url.includes(".webm")))
    .slice(0, 12);
  if (!probes.length) return candidates;

  const livenessResults = await probeLivenessParallel(probes);

  return candidates.map(c => {
    const liveness = livenessResults.get(c.url);
    if (!liveness) return c;

    let newScore = c.score;
    let newVerified = c.verified;

    if (liveness.status === 403 || liveness.status === 404) {
      newScore -= 10000; // disqualify
    } else if (liveness.verified) {
      newScore += 5000; // boost verified streams
      newVerified = true;
    } else if (liveness.mediaSig) {
      newScore += 2000; // media signature found
    }

    // Penalize proxy wrappers when direct stream exists
    if (c.url.includes("/m3u8_proxy/") && candidates.some(other => other.url.includes(c.url.replace("/m3u8_proxy/", "/")) && other.verified)) {
      newScore -= 2500;
    }

    return { ...c, score: newScore, verified: newVerified, liveness: { status: liveness.status, verified: liveness.verified, mediaSig: liveness.mediaSig } };
  });
}

function isJunkVideo(url, details) {
  if (!url) return true;
  if (AD_RE.test(url) || PIXEL_RE.test(url)) return true;
  const trustedYoutubeMedia = details &&
    (details.source === "youtube-extracted" || details.type === "youtube-extracted") && isYoutubeMediaUrl(url);
  if (SEGMENT_HOST_RE.test(url) && !/\.m3u8/i.test(url) && !trustedYoutubeMedia) return true;
  if (CHUNK_RE.test(url) && !VIDEO_RE.test(url)) return true;
  if (/\.ts(?:$|[?#])/i.test(url) && !/\.m3u8/i.test(url)) return true;
  if (details && details.type === "image") return true;
  if (details && details.type === "ping") return true;
  return false;
}

function upsert(list, item, keyFn) {
  const key = keyFn(item);
  const idx = list.findIndex((x) => keyFn(x) === key);
  if (idx >= 0) {
    // Keep a candidate's identity stable as repeated frame scans refresh its
    // URL metadata. A changing id defeats the prewarm debounce and restarts
    // the paused standby load on every scan.
    list[idx] = { ...list[idx], ...item, id: list[idx].id || item.id };
    return;
  }
  if (list.length >= MAX_STREAMS_PER_TAB) {
    list.shift();
  }
  list.push(item);
}

function addVideo(tabId, url, extra) {
  const extractedYoutubeMedia = extra && extra.type === "youtube-extracted" && isYoutubeMediaUrl(url);
  if (!VIDEO_RE.test(url) && !/\.m3u8|\.mpd/i.test(url) && !extractedYoutubeMedia) return;
  if (isJunkVideo(url, extra)) return;
  const state = getState(tabId);
  const requestHeaders = state.requestHeaders.get(url) || {};
  const headers = { ...requestHeaders, ...(extra?.headers || {}) };
  const frameId = extra?.frameId || null;

  const streamScore = extractedYoutubeMedia
    ? {
      score: SCORE_PROGRESSIVE + Math.min(Number(extra.height) || 0, 2160) + Math.min((Number(extra.bitrate) || 0) / 10000, 500),
      kind: "youtube-extracted",
      audioUrl: null,
    }
    : scoreStreamCandidate(url, headers, tabId, state.videos, state.audioStreams, frameId);
  const { score, kind, audioUrl } = streamScore;

  if (kind === "hls-audio-only") {
    upsert(state.audioStreams, {
      url,
      type: "audio",
      kind,
      score,
      time: Date.now(),
      headers,
      frameId,
    }, (a) => a.url.split("?")[0]);
    state.audioStreams.sort((a, b) => b.score - a.score);
    for (const v of state.videos) {
      if ((v.kind === "hls-video-only" || PROXY_VIDEO_RE.test(v.url)) && !v.audioUrl && !v.playUrl) {
        rekindleAudioPairing(tabId, v.url);
      }
    }
    maybeHotAttachAudio(tabId);
    persist(tabId);
    scheduleWarmLaunch();
    return;
  }

  const videoItem = {
    id: generateId(),
    url,
    streamType: getStreamType(url),
    type: extractedYoutubeMedia ? "youtube-extracted" : (url.match(VIDEO_RE) || [, "stream"])[1].toLowerCase(),
    kind,
    score,
    audioUrl,
    verified: false,
    time: Date.now(),
    headers,
    frameId,
    liveBoosted: hasLiveTraffic(tabId, url),
  };
  if (extractedYoutubeMedia) {
    videoItem.height = Number(extra.height) || 0;
    videoItem.width = Number(extra.width) || 0;
    videoItem.bitrate = Number(extra.bitrate) || 0;
    videoItem.isVideoOnly = extra.isVideoOnly === true;
    videoItem.audioTrack = normalizeAudioTrack(extra.audioTrack);
  }
  if (extra && Number.isFinite(Number(extra.currentTime))) videoItem.currentTime = Number(extra.currentTime);
  if (extra && Number.isFinite(Number(extra.duration))) videoItem.duration = Number(extra.duration);
  upsert(state.videos, videoItem, (v) => v.url.split("?")[0]);
  state.videos.sort((a, b) => b.score - a.score);

  persist(tabId);
  scheduleWarmLaunch();
  schedulePreResolve(tabId, url, headers);

  // Non-blocking liveness probe to enhance scores
  void (async () => {
    try {
      const enhanced = await enhanceScoresWithLiveness(state.videos, tabId);
      if (enhanced && enhanced.length) {
        state.videos = enhanced;
        state.videos.sort((a, b) => b.score - a.score);
        persist(tabId);
      }
    } catch {
      // ignore liveness probe errors
    }
  })();

  if (kind === "hls-master" || kind === "hls-video-only" || PROXY_VIDEO_RE.test(url)) {
    void prewarmStream(url, headers, audioUrl, null, state.page.title || "", {
      candidateId: videoItem.id || url,
      tabId,
      startTime: extra?.currentTime || 0,
      pageUrl: state.page.url || "",
      verified: videoItem.verified === true,
    });
  }

  if (kind === "hls-video-only" && !audioUrl) {
    void ensureAudioRecovery(tabId, url, headers, frameId);
  }
}

function demoteRootManifestCandidate(tabId, url) {
  const state = getState(tabId);
  const idx = state.videos.findIndex(v => v.url.split("?")[0] === url.split("?")[0]);
  if (idx < 0) return false;
  const v = state.videos[idx];
  if (v.kind !== "hls-master" || v.playUrl) return false;
  const r = scoreVideoOnly(v.url, v.url.toLowerCase(), v.frameId, state.videos, state.audioStreams, 500);
  state.videos[idx] = { ...v, kind: r.kind, score: r.score, audioUrl: r.audioUrl, isVerifiedMaster: false, isMuxedMaster: false };
  state.videos.sort((a, b) => b.score - a.score);
  persist(tabId);
  return true;
}

async function resolveAndVerifyM3U8(tabId, url, headers) {
  const key = tabId + "|" + url;
  if (manifestResolution.has(key)) {
    return manifestResolution.get(key);
  }

  const promise = (async () => {
    const targetHeaders = { ...headers };
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), MANIFEST_PROBE_TIMEOUT_MS);

      const response = await fetch(url, {
        method: "GET",
        credentials: "include",
        headers: {
          "Referer": headers.referer || "",
          "Origin": headers.origin || "",
          "User-Agent": headers.userAgent || navigator.userAgent,
          "Cookie": headers.cookie || "",
        },
        signal: controller.signal,
      });
      clearTimeout(timeout);

      if (!response.ok) {
        throw new Error(`Manifest fetch failed: ${response.status}`);
      }

      const text = await response.text();
      const manifestInfo = parseManifestInfo(text, url);
      const isMaster = manifestInfo.isMaster;
      const bestVariant = manifestInfo.bestVariant;
      const lines = text.split("\n");

      const targetUrl = isMaster && bestVariant ? bestVariant : url;

      if (isMaster && bestVariant) {
        try {
          const varResponse = await fetch(bestVariant, {
            method: "GET",
            credentials: "include",
            headers: {
              "Referer": headers.referer || "",
              "Origin": headers.origin || "",
              "User-Agent": headers.userAgent || navigator.userAgent,
              "Cookie": headers.cookie || "",
            },
            signal: AbortSignal.timeout(MANIFEST_PROBE_TIMEOUT_MS),
          });
          if (!varResponse.ok) {
            throw new Error(`Variant fetch failed: ${varResponse.status}`);
          }
          const varText = await varResponse.text();
          const varLines = varText.split("\n");

          for (let i = 0; i < varLines.length; i++) {
            const line = varLines[i].trim();
            if (line.startsWith("#EXTINF:")) {
              const nextLine = varLines[i + 1]?.trim();
              if (nextLine && !nextLine.startsWith("#")) {
                try {
                  const segmentUrl = new URL(nextLine, bestVariant).toString();
                  const headResponse = await fetch(segmentUrl, {
                    method: "HEAD",
                    credentials: "include",
                    headers: {
                      "Referer": headers.referer || "",
                      "Origin": headers.origin || "",
                      "User-Agent": headers.userAgent || navigator.userAgent,
                      "Cookie": headers.cookie || "",
                    },
                    signal: AbortSignal.timeout(MANIFEST_PROBE_TIMEOUT_MS),
                  });
                  if (headResponse.ok || headResponse.status === 206) {
                    return { url: targetUrl, verified: true, headers: targetHeaders, manifestInfo };
                  }
                } catch {
                  void 0;
                }
              }
            }
          }
          return { url: targetUrl, verified: false, headers: targetHeaders, manifestInfo };
        } catch {
          return { url: targetUrl, verified: false, headers: targetHeaders, manifestInfo };
        }
      }

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();
        if (line.startsWith("#EXTINF:")) {
          const nextLine = lines[i + 1]?.trim();
          if (nextLine && !nextLine.startsWith("#")) {
            try {
              const segmentUrl = new URL(nextLine, url).toString();
              const headResponse = await fetch(segmentUrl, {
                method: "HEAD",
                credentials: "include",
                headers: {
                  "Referer": headers.referer || "",
                  "Origin": headers.origin || "",
                  "User-Agent": headers.userAgent || navigator.userAgent,
                  "Cookie": headers.cookie || "",
                },
                signal: AbortSignal.timeout(MANIFEST_PROBE_TIMEOUT_MS),
              });
              if (headResponse.ok || headResponse.status === 206) {
                return { url, verified: true, headers: targetHeaders, manifestInfo };
              }
} catch {
              void 0;
            }
          }
        }

      return { url, verified: false, headers: targetHeaders, manifestInfo };
    }
    } catch (err) {
      return { url, verified: false, headers: targetHeaders, error: String(err), manifestInfo: null };
    }
  })();

  manifestResolution.set(key, promise);
  try {
    return await promise;
  } finally {
    manifestResolution.delete(key);
  }
}

function guessLang(url, headers) {
  try {
    const u = new URL(url);
    const q = u.searchParams.get("lang") || u.searchParams.get("language") || u.searchParams.get("hl");
    if (q) return q;
    const path = /(?:[/._-])([a-z]{2}(?:-[A-Z]{2})?)(?:[/._-]|\.vtt|\.srt|\.ass)/.exec(u.pathname);
    if (path) return path[1];
  } catch {
    void 0;
  }
  if (headers) {
    const c = headers["content-language"] || headers["Content-Language"];
    if (c) return c;
  }
  return "und";
}

function addSub(tabId, url, extra) {
  if (!SUB_RE.test(url) && !/ttml|dfxp/i.test(url)) return;
  if (AD_RE.test(url)) return;
  const state = getState(tabId);
  upsert(state.subs, {
    url,
    language: extra && extra.language ? extra.language : guessLang(url, extra && extra.headers),
    label: (extra && extra.label) || "",
    kind: ((url.match(SUB_RE) || [, "vtt"])[1] || "vtt").toLowerCase(),
  }, (s) => s.url.split("?")[0]);
  persist(tabId);
}

function updateBadge(tabId) {
  const state = getState(tabId);
  const n = state.videos.filter(isDisplayVideo).length + state.subs.length;
  const text = n > 0 ? String(n) : "";
  chrome.action.setBadgeBackgroundColor({ tabId, color: "#1faa59" });
  chrome.action.setBadgeTextColor && chrome.action.setBadgeTextColor({ tabId, color: "#ffffff" });
  chrome.action.setBadgeText({ tabId, text });
}

chrome.webRequest.onBeforeRequest.addListener(
  (details) => {
    if (details.tabId < 0) return;
    const url = details.url;
    if (CHUNK_RE.test(url) || /\.ts(?:$|[?#])/i.test(url)) notifyLiveSegment(details.tabId, url);
    if (VIDEO_RE.test(url)) addVideo(details.tabId, url, details);
    if (AUDIO_RE.test(url)) addAudioStream(details.tabId, url, details);
    if (SUB_RE.test(url)) addSub(details.tabId, url, details);
  },
  { urls: ["<all_urls>"] }
);

chrome.webRequest.onBeforeSendHeaders.addListener(
  (details) => {
    if (details.tabId < 0) return;
    const state = getState(details.tabId);
    const cookieHeader = details.requestHeaders?.find((h) => h.name.toLowerCase() === "cookie");
    const refererHeader = details.requestHeaders?.find((h) => h.name.toLowerCase() === "referer");
    const originHeader = details.requestHeaders?.find((h) => h.name.toLowerCase() === "origin");
    const uaHeader = details.requestHeaders?.find((h) => h.name.toLowerCase() === "user-agent");
    if (cookieHeader) {
      state.cookies = cookieHeader.value;
      persist(details.tabId);
    }
    const requestHeaders = {};
    if (refererHeader) requestHeaders.referer = refererHeader.value;
    else if (details.initiator) requestHeaders.referer = details.initiator;
    else if (details.documentUrl) requestHeaders.referer = details.documentUrl;
    if (originHeader) requestHeaders.origin = originHeader.value;
    if (uaHeader) requestHeaders.userAgent = uaHeader.value;
    if (cookieHeader) requestHeaders.cookie = cookieHeader.value;
    if (Object.keys(requestHeaders).length > 0) {
      state.requestHeaders.set(details.url, requestHeaders);
    }
  },
  { urls: ["<all_urls>"] },
  ["requestHeaders", "extraHeaders"]
);

chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    if (details.tabId < 0) return;
    const headers = {};
    for (const h of details.responseHeaders || []) {
      if (h.name && h.value) headers[h.name.toLowerCase()] = h.value;
    }
    const ct = headers["content-type"] || "";
    const url = details.url;
    if (/mpegurl|dash\+xml|application\/vnd\.apple\.mpegurl/i.test(ct) || VIDEO_RE.test(url)) {
      addVideo(details.tabId, url, details);
      if (/\.m3u8/i.test(url) && details.tabId > 0) {
        const state = getState(details.tabId);
        const requestHeaders = state.requestHeaders.get(url) || {};
        const pageUrl = state.page.url || url;
        const origin = requestHeaders.origin || (() => { try { return new URL(pageUrl).origin; } catch { return ""; } })();
        resolveAndVerifyM3U8(details.tabId, url, {
          referer: requestHeaders.referer || pageUrl,
          origin,
          userAgent: requestHeaders.userAgent || navigator.userAgent,
          cookie: requestHeaders.cookie || state.cookies,
        }).then((result) => {
          if (result && result.verified) {
            const videoIdx = state.videos.findIndex(v => v.url.split("?")[0] === url.split("?")[0]);
            if (videoIdx >= 0) {
              const isMaster = !!(result.manifestInfo && result.manifestInfo.isMaster);
              state.videos[videoIdx] = {
                ...state.videos[videoIdx],
                url: isMaster ? state.videos[videoIdx].url : result.url,
                ...(isMaster ? {
                  kind: "hls-master",
                  isVerifiedMaster: true,
                  isMuxedMaster: result.manifestInfo.isMuxed,
                  audioUrl: null,
                  score: Math.max(state.videos[videoIdx].score || 0, result.manifestInfo.isMuxed ? SCORE_MUXED_MASTER : SCORE_HLS_MASTER),
                } : {}),
                verified: true,
                relayReady: true,
                manifestInfo: result.manifestInfo,
                headers: { ...state.videos[videoIdx].headers, ...result.headers },
              };
              state.videos.sort((a, b) => b.score - a.score);
              persist(details.tabId);
            }
          }
          const info = result && result.manifestInfo;
          if (info && !info.isMaster) demoteRootManifestCandidate(details.tabId, url);
          if (info && !info.isMaster && !info.hasAudio) {
            const entry = state.videos.find(v => v.url.split("?")[0] === url.split("?")[0]);
            if ((state.audioStreams || []).length === 0) {
              void ensureAudioRecovery(details.tabId, url, (entry && entry.headers) || {}, entry && entry.frameId);
            } else if (entry && !entry.audioUrl) {
              rekindleAudioPairing(details.tabId, url);
            }
          }
        }).catch(() => {
        });
      }
    }
    if (/text\/vtt|application\/ttml|subtitle/i.test(ct) || SUB_RE.test(url)) {
      addSub(details.tabId, url, { headers });
    }
  },
  { urls: ["<all_urls>"] },
  ["responseHeaders"]
);

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const tabId = sender.tab ? sender.tab.id : msg.tabId;
  (async () => {
    if (msg.type === "tracks") {
      const state = getState(tabId);
      if (msg.page) {
        state.page = {
          title: msg.page.title || state.page.title,
          url: msg.page.url || state.page.url,
        };
      }
      for (const t of msg.tracks || []) {
        addSub(tabId, t.src, { language: t.srclang, label: t.label });
      }
      for (const v of msg.videos || []) {
        if (v.src) addVideo(tabId, v.src, { type: "media", frameId: v.frameId, currentTime: v.currentTime, duration: v.duration });
      }
      if (msg.pageResources && Array.isArray(msg.pageResources)) {
        state.pageResources = msg.pageResources;
        for (const res of msg.pageResources) {
          if (res.type === "manifest") {
            addVideo(tabId, res.url, { type: "performance", frameId: null });
          } else if (res.type === "subtitle") {
            addSub(tabId, res.url, {});
          }
        }
      }
      if (msg.frames && Array.isArray(msg.frames)) {
        for (const frame of msg.frames) {
          const frameId = frame.frameId;
          if (frame.resources && Array.isArray(frame.resources)) {
            state.frameResources.set(frameId, frame.resources);
            for (const res of frame.resources) {
              if (res.type === "manifest") {
                addVideo(tabId, res.url, { type: "frame-performance", frameId });
              } else if (res.type === "subtitle") {
                addSub(tabId, res.url, {});
              }
            }
          }
          if (frame.videos && Array.isArray(frame.videos)) {
            for (const v of frame.videos) {
              if (v.src) addVideo(tabId, v.src, { type: "frame-video", frameId, currentTime: v.currentTime, duration: v.duration });
            }
          }
          if (frame.tracks && Array.isArray(frame.tracks)) {
            for (const t of frame.tracks) {
              addSub(tabId, t.src, { language: t.srclang, label: t.label });
            }
          }
        }
      }
      persist(tabId);
      scheduleActiveTabPrewarm(tabId);
      sendResponse({ ok: true });
      return;
    }
    if (msg.type === "autoPrewarm") {
      scheduleActiveTabPrewarm(tabId);
      sendResponse({ ok: true });
      return;
    }
    if (msg.type === "REQUEST_TAB_SCAN") {
      const id = msg.tabId != null ? msg.tabId : tabId;
      try {
        await injectTabContentScripts(id);
        const state = getState(id);
        const frameIds = new Set([0]);
        if (state.frameResources && typeof state.frameResources.keys === "function") {
          for (const frameId of state.frameResources.keys()) frameIds.add(frameId);
        }
        await Promise.all([...frameIds].map((frameId) =>
          chrome.tabs.sendMessage(id, { type: "scan" }, { frameId }).catch(() => null)
        ));
      } catch { /* no content script in this tab */ }
      persist(id);
      let pageUrl = getState(id).page.url;
      try {
        const t = await chrome.tabs.get(id);
        if (t && t.url) pageUrl = t.url;
      } catch { /* tab closed */ }
      sendResponse(viewState(id, pageUrl));
      return;
    }
    if (msg.type === "getState") {
      const id = msg.tabId || tabId;
      let pageUrl = getState(id).page.url;
      try {
        const t = await chrome.tabs.get(id);
        if (t && t.url) pageUrl = t.url;
      } catch {
        void 0;
      }
      sendResponse(viewState(id, pageUrl));
      return;
    }
    if (msg.type === "scanAudio") {
      const id = (msg && msg.tabId != null) ? msg.tabId : tabId;
      const state = getState(id);
      const video = state.videos.find(v => PROXY_VIDEO_RE.test(v.url) && isDisplayVideo(v))
        || state.videos.find(isDisplayVideo);
      if (video) {
        await recoverAudioForVideo(id, video.url, video.headers || {});
      } else {
        await harvestFrameAudioResources(id);
      }
      const pageUrl = (msg && msg.pageUrl) || state.page.url;
      sendResponse(viewState(id, pageUrl));
      return;
    }
    if (msg.type === "launch") {
      const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      const tab = tabs[0];
      const out = await launch(tab, msg.url, msg.action || "play", msg);
      sendResponse(out);
      return;
    }
    if (msg.type === "player:seek") {
      if (await shouldUseDaemon()) {
        const endpoint = await getDaemonEndpoint();
        if (endpoint) {
          try {
            await fetch("http://127.0.0.1:" + endpoint.port + "/dispatch", {
              method: "POST",
              headers: {
                "content-type": "application/json",
                "X-Enhanced-Mpv-Token": endpoint.token,
              },
              body: JSON.stringify({ type: "extension:seek", timePos: msg.timePos }),
              signal: AbortSignal.timeout(500),
            });
          } catch { /* ignore */ }
        }
      }
      sendResponse({ ok: true });
      return;
    }
    if (msg.type === "player:pause") {
      if (await shouldUseDaemon()) {
        const endpoint = await getDaemonEndpoint();
        if (endpoint) {
          try {
            await fetch("http://127.0.0.1:" + endpoint.port + "/dispatch", {
              method: "POST",
              headers: {
                "content-type": "application/json",
                "X-Enhanced-Mpv-Token": endpoint.token,
              },
              body: JSON.stringify({ type: "extension:pause", paused: msg.paused }),
              signal: AbortSignal.timeout(500),
            });
          } catch { /* ignore */ }
        }
      }
      sendResponse({ ok: true });
      return;
    }
    if (msg.type === "player:switch-quality") {
      if (await shouldUseDaemon()) {
        const endpoint = await getDaemonEndpoint();
        if (endpoint) {
          try {
            await fetch("http://127.0.0.1:" + endpoint.port + "/dispatch", {
              method: "POST",
              headers: {
                "content-type": "application/json",
                "X-Enhanced-Mpv-Token": endpoint.token,
              },
              body: JSON.stringify({ type: "extension:switch-quality", index: msg.index }),
              signal: AbortSignal.timeout(500),
            });
          } catch { /* ignore */ }
        }
      }
      sendResponse({ ok: true });
      return;
    }
    if (msg.type === "bridge:getStatus") {
      // WebSocket bridge removed - return disconnected status
      sendResponse({ connected: false, candidateCount: 0 });
      return;
    }
    if (msg.type === "native") {
      const payload = msg.payload || { action: "getConfig" };
      if (payload.action === "prewarm") {
        sendResponse(await prewarmNative(payload));
        return;
      }
      if (payload.action === "play" || payload.action === "queue") {
        if (await shouldUseDaemon()) {
          const endpoint = await getDaemonEndpoint();
          const daemonResult = await daemonSend(payload, endpoint);
          if (daemonResult) {
            sendResponse(daemonResult);
            return;
          }
        } else {
          sendResponse(await nativeSend(buildThinLaunchMessage(payload)));
          return;
        }
      }
      const nativeResult = await nativeSend(payload);
      if ((await shouldUseDaemon()) && nativeResult && nativeResult.endpoint) {
        await setDaemonEndpoint(nativeResult.endpoint);
      }
      sendResponse(nativeResult);
      return;
    }
    if (msg.type === "linkExtension") {
      sendResponse(await registerId());
      return;
    }
    if (msg.type === "pauseAndHandoff") {
      const tabs = sender.tab ? [sender.tab] : await chrome.tabs.query({ active: true, currentWindow: true });
      const tab = tabs[0];
      const out = await launch(tab, msg.url, "play", msg);
      sendResponse(out);
      return;
    }
    if (msg.type === "copyCommand") {
      const last = (await chrome.storage.local.get("lastLaunch")).lastLaunch;
      sendResponse(last || null);
      return;
    }
    if (msg.type === "extractedStreams") {
      const state = getState(tabId);
      const data = msg.data;
      if (data && data.videoStreams) {
        state.page.title = data.title || state.page.title;
        if (Object.prototype.hasOwnProperty.call(data, "selectedAudioTrack")) {
          state.page.selectedAudioTrack = normalizeAudioTrack(data.selectedAudioTrack);
        }
        for (const stream of data.videoStreams) {
          const headers = {
            referer: state.page.url,
            origin: new URL(state.page.url).origin,
            userAgent: navigator.userAgent,
            cookie: state.cookies,
          };
          addVideo(tabId, stream.url, {
            type: "youtube-extracted",
            frameId: null,
            headers,
            currentTime: 0,
            duration: stream.approxDuration / 1000,
            height: stream.height,
            width: stream.width,
            bitrate: stream.bitrate,
            isVideoOnly: stream.isVideoOnly === true,
            audioUrl: stream.audioUrl || null,
            audioTrack: stream.audioTrack || null,
          });
          const videoIdx = state.videos.findIndex(v => v.url.split("?")[0] === stream.url.split("?")[0]);
          if (videoIdx >= 0) {
            state.videos[videoIdx] = {
              ...state.videos[videoIdx],
              height: stream.height,
              width: stream.width,
              bitrate: stream.bitrate,
              codecs: stream.codecs,
              qualityLabel: stream.qualityLabel,
              isVideoOnly: stream.isVideoOnly,
              audioUrl: stream.audioUrl || null,
              audioTrack: normalizeAudioTrack(stream.audioTrack),
              type: "youtube-extracted",
              itag: stream.itag,
              fps: stream.fps,
            };
          }
        }
        if (data.audioStreams && data.audioStreams.length) {
          for (const audio of data.audioStreams) {
            const headers = {
              referer: state.page.url,
              origin: new URL(state.page.url).origin,
              userAgent: navigator.userAgent,
              cookie: state.cookies,
            };
            addAudioStream(tabId, audio.url, {
              source: "youtube-extracted",
              headers,
              frameId: null,
              bitrate: audio.bitrate,
              audioTrack: audio.audioTrack,
              audioIsDefault: audio.audioIsDefault,
              languagePreference: audio.languagePreference,
            });
          }
        }
        state.videos.sort((a, b) => b.score - a.score);
        persist(tabId);
      }
      sendResponse({ ok: true });
      return;
    }
    if (msg.type === "manifestUrl") {
      const state = getState(tabId);
      const url = msg.url;
      const playerType = msg.playerType || "unknown";
      if (url && (url.includes(".m3u8") || url.includes(".mpd"))) {
        const headers = {
          referer: state.page.url,
          origin: new URL(state.page.url).origin,
          userAgent: navigator.userAgent,
          cookie: state.cookies,
        };
        addVideo(tabId, url, {
          type: "manifest-hook",
          frameId: null,
          headers,
          playerType,
        });
        persist(tabId);
      }
      sendResponse({ ok: true });
      return;
    }
  })();
  return true;
});

function resumeStartTime(startTime, duration) {
  const s = Number(startTime);
  const d = Number(duration);
  if (!Number.isFinite(s) || !Number.isFinite(d)) return 0;
  if (s > 3 && d > 15 && s < d - 10) return Math.floor(s);
  return 0;
}

function pickUrl(info, tab) {
  return (info && (info.srcUrl || info.linkUrl || info.selectionText))
    || (tab && tab.url)
    || "";
}

function httpHeaderObject(headers) {
  const source = headers || {};
  const out = {};
  if (source.referer) out.Referer = source.referer;
  if (source.origin) out.Origin = source.origin;
  if (source.userAgent) out["User-Agent"] = source.userAgent;
  if (source.cookie) out.Cookie = source.cookie;
  for (const [key, value] of Object.entries(source)) {
    if (/^(referer|origin|useragent|cookie)$/i.test(key)) continue;
    if (!value || typeof value !== "string") continue;
    if (!/^[a-zA-Z0-9-]+$/.test(key)) continue;
    out[key] = value;
  }
  return out;
}

async function getDomainCookies(url) {
  try {
    const list = await chrome.cookies.getAll({ url });
    return list.map((c) => c.name + "=" + c.value).join("; ");
  } catch {
    return "";
  }
}

function bestAudioForVideo(state, video, selectedTrack) {
  const frameId = video && video.frameId;
  const pool = [
    ...(state.audioStreams || []),
    ...(state.videos || []).filter((v) => v.kind === "hls-audio-only" || isAudioPlaylistUrl(v.url)),
  ];
  const ordered = pool
    .filter((a) => !(frameId && a.frameId && a.frameId !== frameId))
    .map((a) => ({ ...a, pairScore: (a.score || 0) + (video ? audioGraphScore(video.url, a.url) : 0) }))
    .sort((a, b) => b.pairScore - a.pairScore);
  const activeTrack = normalizeAudioTrack(selectedTrack) || (state.page && state.page.selectedAudioTrack);
  if (video && video.type === "youtube-extracted") {
    const youtubeTracks = ordered.filter((item) => item.source === "youtube-extracted");
    const selected = preferredAudioStream(youtubeTracks, activeTrack);
    if (selected) return selected;
    if (activeTrack || new Set(youtubeTracks.map((item) => audioLanguageKey(item.audioTrack?.language)).filter(Boolean)).size > 1) return null;
  }
  return ordered[0] || null;
}

function candidateFromVideo(state, video, titleFallback, selectedAudioTrack) {
  if (!video || !video.url) return null;
  const headers = video.headers || {};
  const info = video.manifestInfo || null;
  const needsSeparateAudio = video.kind !== "hls-master" &&
    (video.kind === "hls-video-only" || video.isVideoOnly === true || isVideoOnlyVideo(video));
  const activeTrack = normalizeAudioTrack(selectedAudioTrack) || (state.page && state.page.selectedAudioTrack);
  const bestAudio = needsSeparateAudio &&
    (!video.audioUrl || (video.type === "youtube-extracted" && activeTrack))
    ? bestAudioForVideo(state, video, activeTrack) : null;
  const audio = needsSeparateAudio
    ? (video.type === "youtube-extracted" && activeTrack
      ? (bestAudio && bestAudio.url) || null
      : video.audioUrl || (bestAudio && bestAudio.url) || null)
    : null;
  const audioInfo = audio ? [...(state.audioStreams || []), ...(state.videos || [])]
    .find((item) => item.url === audio) : null;
  const audioHeaders = audio ? httpHeaderObject((bestAudio && bestAudio.headers) || headers) : null;
  const height = Number(info && info.bestHeight) || 0;
  const width = Number(info && info.bestWidth) || 0;
  const bandwidth = Number((info && info.bestBandwidth) || video.bitrate) || 0;
  const label = height
    ? `${height}p`
    : (inferQualityLabel(video.url) || (() => { try { return new URL(video.url).hostname; } catch { return "Source"; } })());
  return {
    id: video.id || generateId(),
    url: video.playUrl || video.url,
    streamType: video.streamType || getStreamType(video.url),
    audioUrl: audio,
    selectedAudioTrack: activeTrack || null,
    audioHeaders: audioHeaders || {},
    headers: httpHeaderObject(headers),
    referer: headers.referer || "",
    userAgent: headers.userAgent || "",
    cookies: headers.cookie || "",
    title: video.title || titleFallback || "",
    label,
    quality: label,
    kind: video.kind || "",
    width,
    height,
    bandwidth,
    audioBandwidth: Number((bestAudio && (bestAudio.bandwidth || bestAudio.bitrate)) || (audioInfo && (audioInfo.bandwidth || audioInfo.bitrate))) || 0,
    startTime: Number(video.currentTime) || 0,
    codecs: (info && info.bestVariantCodecs) || "",
    score: video.score || 0,
    verified: video.verified || false,
    qualities: buildQualityTiers(video, info),
  };
}

function rankedCandidates(state, selectedVideo, titleFallback, selectedAudioTrack) {
  if (!selectedVideo) return [];
  const selectedKey = selectedVideo.url.split("?")[0];
  const ordered = [
    selectedVideo,
    ...(state.videos || []).filter((v) => isDisplayVideo(v) && v.url.split("?")[0] !== selectedKey),
  ];
  return ordered.slice(0, 8).map((v) => candidateFromVideo(state, v, titleFallback, selectedAudioTrack)).filter(Boolean);
}

async function buildPayload(tab, url, extra) {
  const state = tab ? getState(tab.id) : emptyState();
  const pageUrl = (tab && tab.url) || url;
  let cookies = state.cookies || "";
  if (!cookies) {
    try {
      const list = await chrome.cookies.getAll({ url: pageUrl });
      cookies = list.map((c) => c.name + "=" + c.value).join("; ");
    } catch {
      cookies = "";
    }
  }
  const suppliedCandidate = extra?.forcePageUrl !== true && extra?.candidate &&
    typeof extra.candidate.url === "string" && extra.candidate.url ? extra.candidate : null;
  const selected = extra?.forcePageUrl === true ? pageUrl : (url || (state.videos[0] && state.videos[0].url) || pageUrl);
  const cfg = (await chrome.storage.sync.get("extension")).extension || {};
  const storedVideo = state.videos.find(v => v.url.split("?")[0] === selected.split("?")[0]);
  let selectedVideo = suppliedCandidate
    ? { ...(storedVideo || {}), ...suppliedCandidate }
    : storedVideo;
  const selectedAudioTrack = normalizeAudioTrack(extra && extra.selectedAudioTrack) ||
    normalizeAudioTrack(state.page && state.page.selectedAudioTrack);

  if (selectedVideo && selectedVideo.isVideoOnly === true && selectedVideo.type === "youtube-extracted") {
    const bestAudio = bestAudioForVideo(state, selectedVideo, selectedAudioTrack);
    selectedVideo = { ...selectedVideo, audioUrl: bestAudio ? bestAudio.url : null };
    if (!selectedVideo.audioUrl && selectedAudioTrack) {
      throw new Error("The selected YouTube audio language is not available for this video stream.");
    }
    if (!selectedVideo.audioUrl && (state.audioStreams || []).some((item) => item.source === "youtube-extracted" && item.audioTrack?.language)) {
      throw new Error("YouTube reported multiple audio languages but the active language could not be identified.");
    }
  } else if (selectedVideo && isVideoOnlyVideo(selectedVideo) && !selectedVideo.audioUrl) {
    const bestAudio = bestAudioForVideo(state, selectedVideo, selectedAudioTrack);
    if (bestAudio) {
      selectedVideo = { ...selectedVideo, audioUrl: bestAudio.url, audioHeaders: bestAudio.headers || {} };
    } else {
      const tabId = tab ? tab.id : -1;
      void ensureAudioRecovery(tabId, selectedVideo.url, selectedVideo.headers || {}, selectedVideo.frameId);
    }
  }

  const requestHeaders = selectedVideo?.headers || {};
  const headers = { ...requestHeaders };
  const rawExtraStart = extra && (extra.startTime != null ? extra.startTime : extra.start);
  const hasExtraStart = rawExtraStart != null && Number.isFinite(Number(rawExtraStart));
  const rawStart = hasExtraStart ? Number(rawExtraStart) : Number(selectedVideo?.currentTime);
  const rawDuration = hasExtraStart ? Number(extra.duration) : Number(selectedVideo?.duration);
  const startTime = hasExtraStart ? Math.floor(rawStart) : resumeStartTime(rawStart, rawDuration);
  const duration = Number.isFinite(rawDuration) ? rawDuration : 0;

  const manifestInfo = selectedVideo?.manifestInfo || null;
  const isVerifiedMaster = selectedVideo?.verified === true && selectedVideo?.kind === "hls-master";
  const masterHasAudio = manifestInfo?.hasAudio === true;

  const playUrl = selectedVideo?.playUrl || selected;

  let audioUrl = selectedVideo?.audioUrl || null;
  let audioHeaders = null;

  const needsSeparateAudio = Boolean(selectedVideo) &&
    selectedVideo.kind !== "hls-master" && !(isVerifiedMaster && masterHasAudio) &&
    (selectedVideo.isVideoOnly === true || selectedVideo.kind === "hls-video-only" || isVideoOnlyVideo(selectedVideo));
  if (!needsSeparateAudio) {
    audioUrl = null;
  } else if (!audioUrl) {
    if (selectedVideo?.type === "youtube-extracted") {
      const bestAudio = bestAudioForVideo(state, selectedVideo, selectedAudioTrack);
      if (bestAudio) {
        audioUrl = bestAudio.url;
        audioHeaders = { ...(selectedVideo?.headers || {}), ...(bestAudio.headers || {}) };
      }
    } else {
      const videoFrameId = selectedVideo?.frameId || null;
      const audioPool = [
        ...(state.audioStreams || []),
        ...(state.videos || []).filter(v => v.kind === "hls-audio-only" || isAudioPlaylistUrl(v.url))
      ];
      const sameFrameAudio = audioPool
        .filter(a => videoFrameId && a.frameId && a.frameId === videoFrameId)
        .sort((a, b) => (b.score || 0) - (a.score || 0));
      const otherAudio = audioPool
        .filter(a => !(videoFrameId && a.frameId && a.frameId === videoFrameId))
        .sort((a, b) => (b.score || 0) - (a.score || 0));
      const orderedAudio = [...sameFrameAudio, ...otherAudio];

      if (orderedAudio.length > 0) {
        const bestAudio = orderedAudio[0];
        audioUrl = bestAudio.url;
        audioHeaders = { ...(selectedVideo?.headers || {}), ...(bestAudio.headers || {}) };
      }
    }
  } else if (audioUrl) {
    const audioVideo = state.videos.find(v => v.url.split("?")[0] === audioUrl.split("?")[0])
      || (state.audioStreams || []).find(v => v.url.split("?")[0] === audioUrl.split("?")[0]);
    audioHeaders = { ...(selectedVideo?.headers || {}), ...((audioVideo && audioVideo.headers) || {}) };
  }

  const title = (tab && tab.title) || state.page.title || "";
  const candidates = rankedCandidates(state, selectedVideo, title, selectedAudioTrack);
  const qualities = selectedVideo ? buildQualityTiers(selectedVideo, manifestInfo) : [];

  // Merge per-domain cookies onto every candidate and its paired audio track
  const domainCookies = await getDomainCookies(pageUrl);
  const enrichedCandidates = candidates.map(c => ({
    ...c,
    cookies: c.cookies || domainCookies,
    headers: { ...httpHeaderObject(c.headers || {}), Cookie: c.cookies || domainCookies },
    audioHeaders: c.audioHeaders ? { ...c.audioHeaders, Cookie: c.audioHeaders.Cookie || domainCookies } : { Cookie: domainCookies },
  }));

  return {
    action: extra && extra.action ? extra.action : "play",
    candidateId: candidates[0] && candidates[0].id || selectedVideo?.id || playUrl,
    tabId: tab && Number.isInteger(tab.id) ? tab.id : 0,
    url: playUrl,
    pageUrl,
    title,
    referer: requestHeaders.referer || pageUrl,
    userAgent: requestHeaders.userAgent || (extra && extra.userAgent) || navigator.userAgent,
    cookies: requestHeaders.cookie || cookies,
    headers,
    subtitles: state.subs,
    quality: cfg.videoQuality || "best",
    height: Number(selectedVideo && selectedVideo.height) || 0,
    width: Number(selectedVideo && selectedVideo.width) || 0,
    profile: cfg.profile || "",
    startTime,
    duration,
    startTimeSource: (extra && extra.startTimeSource) || "",
    audioUrl,
    audioHeaders,
    selectedAudioTrack,
    manifestInfo,
    isVerifiedMaster,
    candidates: enrichedCandidates,
    qualities,
  };
}

const USE_DAEMON_TTL_MS = 5000;
let cachedUseDaemon = null;
let cachedUseDaemonAt = 0;
let useDaemonPromise = null;

function updateUseDaemonCache(config) {
  if (!config || typeof config !== "object") return;
  cachedUseDaemon = config.useDaemon !== false;
  cachedUseDaemonAt = Date.now();
}

async function shouldUseDaemon() {
  if (cachedUseDaemon !== null && (Date.now() - cachedUseDaemonAt) < USE_DAEMON_TTL_MS) {
    return cachedUseDaemon;
  }
  if (useDaemonPromise) return useDaemonPromise;
  useDaemonPromise = (async () => {
    try {
      const res = await nativeSend({ action: "getConfig" });
      if (res && res.ok && res.config) {
        updateUseDaemonCache(res.config);
        return cachedUseDaemon;
      }
      return cachedUseDaemon !== null ? cachedUseDaemon : true;
    } catch {
      return cachedUseDaemon !== null ? cachedUseDaemon : true;
    } finally {
      useDaemonPromise = null;
    }
  })();
  return useDaemonPromise;
}

function buildThinLaunchMessage(payload) {
  const rawStart = payload && payload.start !== undefined ? payload.start : payload && payload.startTime;
  const start = Number.isFinite(Number(rawStart)) ? Math.max(0, Math.floor(Number(rawStart))) : 0;
  return {
    ...(payload || {}),
    action: "launch",
    mode: (payload && payload.action) || "play",
    start,
  };
}

function nativeSend(payload) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendNativeMessage(HOST, payload, (response) => {
        if (chrome.runtime.lastError) {
          resolve({
            ok: false,
            error: chrome.runtime.lastError.message,
            code: "HOST_ERROR",
            command: [],
          });
          return;
        }
        if (response && response.ok && response.config && payload &&
            (payload.action === "getConfig" || payload.action === "setConfig")) {
          updateUseDaemonCache(response.config);
        }
        resolve(response || { ok: false, error: "empty host response", code: "HOST_ERROR", command: [] });
      });
    } catch (err) {
      resolve({ ok: false, error: String(err.message || err), code: "HOST_ERROR", command: [] });
    }
  });
}

function isValidEndpoint(endpoint) {
  return Boolean(endpoint) &&
    Number.isInteger(endpoint.port) && endpoint.port > 0 &&
    typeof endpoint.token === "string" && endpoint.token.length >= 16;
}

let daemonHealthCache = { port: 0, ok: false, at: 0 };
let cachedDaemonEndpoint = null;

async function checkDaemonHealth(endpoint, timeoutMs) {
  if (!isValidEndpoint(endpoint)) return false;
  const now = Date.now();
  if (daemonHealthCache.port === endpoint.port && now - daemonHealthCache.at < 2000) {
    return daemonHealthCache.ok;
  }
  let ok = false;
  try {
    const res = await fetch("http://127.0.0.1:" + endpoint.port + "/health", {
      method: "GET",
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs || 400),
    });
    ok = res.ok;
  } catch {
    ok = false;
  }
  daemonHealthCache = { port: endpoint.port, ok, at: now };
  return ok;
}

async function getDaemonEndpoint() {
  if (isValidEndpoint(cachedDaemonEndpoint)) return cachedDaemonEndpoint;
  let endpoint = null;
  try {
    const stored = await chrome.storage.local.get([DAEMON_ENDPOINT_KEY]);
    endpoint = stored[DAEMON_ENDPOINT_KEY] || null;
  } catch { /* storage unavailable */ }

  if (isValidEndpoint(endpoint)) {
    cachedDaemonEndpoint = endpoint;
    return endpoint;
  }

  // Cached port is stale or missing: re-read the real port/token from
  // daemon.json through the native host, then verify it before using it.
  try {
    const res = await nativeSend({ action: "getConfig" });
    const cfg = res && res.config;
    const fresh = cfg && Number.isInteger(cfg.daemonPort)
      ? { port: cfg.daemonPort, token: cfg.daemonToken }
      : null;
    if (isValidEndpoint(fresh) && await checkDaemonHealth(fresh)) {
      await setDaemonEndpoint(fresh);
      return fresh;
    }
  } catch { /* native host unavailable */ }

  if (endpoint) await clearDaemonEndpoint();
  return null;
}

async function setDaemonEndpoint(endpoint) {
  if (!isValidEndpoint(endpoint)) return;
  cachedDaemonEndpoint = endpoint;
  daemonHealthCache = { port: 0, ok: false, at: 0 };
  try {
    await chrome.storage.local.set({ [DAEMON_ENDPOINT_KEY]: endpoint });
  } catch { /* storage unavailable */ }
}

async function clearDaemonEndpoint() {
  cachedDaemonEndpoint = null;
  daemonHealthCache = { port: 0, ok: false, at: 0 };
  try {
    await chrome.storage.local.remove(DAEMON_ENDPOINT_KEY);
  } catch { /* storage unavailable */ }
  try {
    await chrome.storage.session.remove(DAEMON_ENDPOINT_KEY);
  } catch { /* storage unavailable */ }
}

async function daemonSend(payload, endpoint) {
  if (!endpoint) return null;
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const timeoutMs = payload.action === "play" || payload.action === "queue" ? DAEMON_TIMEOUT_MS : 1200;
  const timer = setTimeout(() => controller && controller.abort(), timeoutMs);
  try {
    const response = await fetch("http://127.0.0.1:" + endpoint.port + "/dispatch", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-enhanced-mpv-token": endpoint.token,
      },
      body: JSON.stringify(payload),
      signal: controller ? controller.signal : undefined,
    });
    if (response.status === 401 || response.status === 403) {
      await clearDaemonEndpoint();
      return null;
    }
    const body = await response.json().catch(() => ({}));
    if (!response.ok) return { ...body, ok: false, error: body.error || ("daemon status " + response.status) };
    return body;
  } catch (err) {
    if (err && (err.name === "AbortError" || err.name === "TimeoutError")) {
      bgLog("daemonSend timed out after " + timeoutMs + "ms action=" + String(payload.action || "unknown") +
        " candidate=" + String(payload.candidateId || "unknown"));
      return { ok: false, error: "Launch daemon request timed out", code: "DAEMON_TIMEOUT" };
    }
    await clearDaemonEndpoint();
    return { ok: false, error: String(err && err.message || err), code: "DAEMON_REQUEST_FAILED" };
  } finally {
    clearTimeout(timer);
  }
}

function shouldRetryDaemonDispatch(result) {
  // A timed-out play request may still be executing in the daemon. Replaying it
  // could replace the stream that the first request is already opening.
  return !result || (!result.ok && result.code !== "DAEMON_TIMEOUT");
}

// ============================================================================
// Stateless HTTP Loopback Communication (replaces WebSocket)
// ============================================================================

// Debounce prewarm offers per tab so repeated sniffer updates stay cheap.
const lastPrewarmByTab = new Map();
const speculativePrewarmTimers = new Map();
const pendingCandidateUpdates = new Map();
const candidateUpdateTimers = new Map();
const lastCandidateUpdateByTab = new Map();
let lastCandidateUpdateTimeoutLog = 0;

function scheduleActiveTabPrewarm(tabId) {
  if (!Number.isInteger(tabId) || tabId < 0) return;
  const previous = speculativePrewarmTimers.get(tabId);
  if (previous) clearTimeout(previous);
  speculativePrewarmTimers.set(tabId, setTimeout(async () => {
    speculativePrewarmTimers.delete(tabId);
    try {
      const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!active || active.id !== tabId) return;
      const state = getState(tabId);
      const video = state.videos.find(v => isDisplayVideo(v) &&
        (v.verified || v.kind === "hls-master" || v.kind === "hls-video-only" || VIDEO_RE.test(v.url)));
      if (!video) return;
      const candidate = candidateFromVideo(state, video, state.page.title);
      if (!candidate || !candidate.url) return;
      const domainCookies = await getDomainCookies(state.page.url);
      const pageOrigin = (() => { try { return new URL(state.page.url).origin; } catch { return ""; } })();
      const requestHeaders = {
        ...(candidate.headers || {}),
        Referer: state.page.url || "",
        Origin: pageOrigin,
        "User-Agent": navigator.userAgent,
        ...(domainCookies ? { Cookie: domainCookies } : {}),
      };
      const key = String(candidate.id || "") + ":" + candidate.url;
      const prev = lastPrewarmByTab.get(tabId);
      if (prev && prev.key === key && Date.now() - prev.at < 15000) return;
      lastPrewarmByTab.set(tabId, { key, at: Date.now() });
      void prewarmStream(candidate.url, requestHeaders, candidate.audioUrl || null,
        candidate.audioHeaders || {}, state.page.title || "", {
          candidateId: candidate.id, tabId, startTime: video.currentTime || 0,
          pageUrl: state.page.url || "",
          verified: candidate.verified === true,
        });
    } catch { /* active tab may have navigated or closed */ }
  }, 600));
}

function bgLog(msg) {
  try { console.log('[' + new Date().toISOString() + '] ' + msg); } catch { /* ignore */ }
}

// Push candidate updates to daemon via HTTP /dispatch (stateless)
function pushCandidatesUpdate(tabId, candidates, qualities) {
  if (!candidates || !candidates.length) return;
  pendingCandidateUpdates.set(tabId, { tabId, candidates, qualities });
  if (candidateUpdateTimers.has(tabId)) return;
  candidateUpdateTimers.set(tabId, setTimeout(() => {
    candidateUpdateTimers.delete(tabId);
    const update = pendingCandidateUpdates.get(tabId);
    pendingCandidateUpdates.delete(tabId);
    if (update) void sendCandidatesUpdate(update);
  }, CANDIDATE_UPDATE_DEBOUNCE_MS));
}

async function sendCandidatesUpdate(update) {
  if (!(await shouldUseDaemon())) return;
  const { tabId, candidates, qualities } = update;
  const endpoint = await getDaemonEndpoint();
  if (!endpoint) return;

  const prewarmCandidate = candidates.find((candidate) => candidate.verified === true);

  const payload = {
    type: "extension:candidates-update",
    tabId,
    pageUrl: (() => { try { return getState(tabId).page.url || ""; } catch { return ""; } })(),
    candidates,
    qualities,
  };
  const fingerprint = JSON.stringify(payload);
  if (lastCandidateUpdateByTab.get(tabId) === fingerprint) return;

  // Use /dispatch for candidate updates (daemon will update PipelineState)
  try {
    const response = await fetch("http://127.0.0.1:" + endpoint.port + "/dispatch", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "X-Enhanced-Mpv-Token": endpoint.token,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(1000),
    });
    if (response.ok) lastCandidateUpdateByTab.set(tabId, fingerprint);
    else throw new Error("daemon status " + response.status);
  } catch (err) {
    const now = Date.now();
    if (now - lastCandidateUpdateTimeoutLog > 15000) {
      lastCandidateUpdateTimeoutLog = now;
      bgLog("candidate update request aborted or failed: " + String(err && err.message || err));
    }
  }

  // Trigger prewarm for the first verified candidate, debounced per tab so
  // repeated sniffer updates do not spam the daemon.
  if (prewarmCandidate) {
    const key = String(prewarmCandidate.id || "") + ":" + prewarmCandidate.url;
    const previous = lastPrewarmByTab.get(tabId);
    if (!previous || previous.key !== key || Date.now() - previous.at > 15000) {
      lastPrewarmByTab.set(tabId, { key, at: Date.now() });
      void prewarmStream(prewarmCandidate.url, prewarmCandidate.headers || {}, prewarmCandidate.audioUrl || null, prewarmCandidate.audioHeaders || {}, prewarmCandidate.title || "", {
        candidateId: prewarmCandidate.id,
        tabId,
        startTime: Number(prewarmCandidate.startTime) || 0,
        pageUrl: payload.pageUrl,
        verified: prewarmCandidate.verified === true,
      });
    }
  }
}

// Persist tab state to storage and push updates via HTTP
async function persist(tabId) {
  const state = getState(tabId);
  const durable = {
    ...state,
    requestHeaders: Object.fromEntries(state.requestHeaders || []),
    frameResources: Object.fromEntries(state.frameResources || []),
  };
  try {
    await chrome.storage.session.set({ ["tab:" + tabId]: durable });
  } catch { /* keep cookies and request headers out of persistent local storage */ }
  updateBadge(tabId);

  // Push candidate updates to daemon via HTTP
  const candidates = state.videos
    .filter(v => isDisplayVideo(v))
    .map(v => candidateFromVideo(state, v, state.page.title))
    .filter(Boolean);
  const qualities = state.videos[0] ? buildQualityTiers(state.videos[0], state.videos[0].manifestInfo) : [];

  pushCandidatesUpdate(tabId, candidates, qualities);
}

// No WebSocket initialization on startup - stateless HTTP only
chrome.runtime.onStartup.addListener(() => {
  void sessionRestorePromise.then(() => Promise.all([prewarmNative().catch(() => null), injectOpenTabs()]));
});

chrome.runtime.onInstalled.addListener(() => {
  void sessionRestorePromise.then(() => Promise.all([prewarmNative().catch(() => null), injectOpenTabs()]));
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: "play-now",
      title: "Play Now in Enhanced MPV",
      contexts: ["link", "video", "audio", "page", "selection"],
    }, () => { void chrome.runtime.lastError; });
    chrome.contextMenus.create({
      id: "queue",
      title: "Queue in MPV",
      contexts: ["link", "video", "audio", "page", "selection"],
    }, () => { void chrome.runtime.lastError; });
    chrome.contextMenus.create({
      id: "play-link",
      title: "Play Link in Enhanced MPV",
      contexts: ["link", "video", "audio"],
    }, () => { void chrome.runtime.lastError; });
  });
});

async function prewarmNative(options) {
  if (!(await shouldUseDaemon())) {
    if (options && (options.url || options.videoId)) {
      return nativeSend({ action: "prewarm", ...options });
    }
    return { ok: true, skipped: true, reason: "thin_host", command: [] };
  }
  const result = await nativeSend({ action: "prewarm", ...(options || {}) });

  // Log chrome.runtime.lastError if present
  if (chrome.runtime.lastError) {
    bgLog("nativeSend lastError: " + chrome.runtime.lastError.message);
  }

  // Normalize any valid response shape:
  // 1. { ok: true, port, token, daemon: endpoint }
  // 2. { ok: true, endpoint: { port, token, ... } }
  // 3. { ok: true, port, token } (top-level)
  const ep = (result && result.daemon) || (result && result.endpoint) || (result && result.port ? { port: result.port, token: result.token } : null);

  if (!ep) {
    bgLog("prewarmNative: no valid endpoint in response: " + JSON.stringify(result));
    return result;
  }

  if (ep.port && ep.token) {
    await setDaemonEndpoint(ep);
  } else {
    bgLog("prewarmNative: endpoint missing port or token: " + JSON.stringify(ep));
  }
  return result;
}

async function injectTabContentScripts(tabId) {
  if (!Number.isInteger(tabId) || tabId < 0) return;
  try {
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      world: "MAIN",
      files: ["content-extractor.js"],
    });
  } catch { /* restricted pages and browser-owned tabs cannot be injected */ }
  try {
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      files: ["content.js"],
    });
  } catch { /* restricted pages and browser-owned tabs cannot be injected */ }
}

async function injectOpenTabs() {
  try {
    const tabs = await chrome.tabs.query({});
    await Promise.allSettled(tabs.filter(tab => Number.isInteger(tab.id)).map(tab => injectTabContentScripts(tab.id)));
  } catch { /* browser startup may not have tabs available yet */ }
}

async function prewarmStream(videoUrl, videoHeaders, audioUrl, audioHeaders, title, extra = {}) {
  if (!(await shouldUseDaemon())) return { ok: true, skipped: true };
  const endpoint = await getDaemonEndpoint();
  if (!endpoint) return { ok: false, error: "no daemon endpoint" };
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const timer = setTimeout(() => controller && controller.abort(), 5000);
  const requestStartedAt = Date.now();
  try {
    const response = await fetch("http://127.0.0.1:" + endpoint.port + "/prewarm-stream", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-enhanced-mpv-token": endpoint.token,
      },
      body: JSON.stringify({
        videoUrl,
        videoHeaders: videoHeaders || {},
        audioUrl: audioUrl || null,
        audioHeaders: audioHeaders || {},
        title: title || "",
        candidateId: extra.candidateId || videoUrl,
        tabId: extra.tabId || 0,
        startTime: extra.startTime || 0,
        pageUrl: extra.pageUrl || "",
        verified: extra.verified || false,
      }),
      signal: controller ? controller.signal : undefined,
    });
    if (response.status === 401 || response.status === 403) {
      await clearDaemonEndpoint();
      return { ok: false, error: "unauthorized" };
    }
    if (!response.ok) throw new Error("prewarm-stream status " + response.status);
    return await response.json();
  } catch (err) {
    bgLog("prewarm-stream request failed after " + (Date.now() - requestStartedAt) + "ms candidate=" +
      String(extra.candidateId || "unknown") + " error=" + String(err && err.message || err));
    return { ok: false, error: String(err) };
  } finally {
    clearTimeout(timer);
  }
}

async function registerId() {
  const res = await nativeSend({ action: "register_id", extensionId: chrome.runtime.id });
  if (res && res.endpoint) await setDaemonEndpoint(res.endpoint);
  try {
    await chrome.storage.local.set({ linkStatus: { ...res, id: chrome.runtime.id, at: Date.now() } });
  } catch {
    void 0;
  }
  return res;
}

function redactPayload(payload) {
  const rest = { ...payload };
  const headerNames = Object.keys(payload.headers || {});
  delete rest.cookies;
  delete rest.headers;
  return { ...rest, cookies: "", headers: {}, headerNames };
}

async function launch(tab, url, action, extra) {
  const useDaemonTask = shouldUseDaemon();
  const takeover = action === "play" && tab && Number.isInteger(tab.id)
    ? chrome.tabs.sendMessage(tab.id, { type: "TAKEOVER_PAUSE" }).catch(() => null)
    : Promise.resolve(null);
  let startTime = extra && extra.startTime;
  let duration = extra && extra.duration;
  let startTimeSource = extra && extra.startTimeSource;
  if (startTime == null && (!extra || extra.start == null) && !startTimeSource &&
      tab && Number.isInteger(tab.id) && tab.id >= 0) {
    try {
      const videoState = await chrome.tabs.sendMessage(tab.id, { type: "getVideoState" }).catch(() => null);
      const videos = Array.isArray(videoState && videoState.videos) ? videoState.videos : [];
      const activeVideo = videos
        .filter((v) => v && !v.ended && Number.isFinite(Number(v.currentTime)) && Number(v.currentTime) > 0)
        .sort((a, b) => (Number(b.duration) || 0) - (Number(a.duration) || 0))[0];
      if (activeVideo) {
        startTime = Number(activeVideo.currentTime);
        duration = Number(activeVideo.duration) || 0;
        startTimeSource = "getVideoState";
      }
    } catch { /* content script unavailable */ }
  }
  let payload;
  try {
    await sessionRestorePromise;
    payload = await buildPayload(tab, url, {
      action,
      candidate: extra && extra.candidate,
      selectedAudioTrack: extra && extra.selectedAudioTrack,
      forcePageUrl: extra && extra.forcePageUrl === true,
      startTime,
      start: extra && extra.start,
      duration,
      startTimeSource,
      userAgent: extra && extra.userAgent,
    });
  } catch (err) {
    await takeover;
    if (tab && Number.isInteger(tab.id)) {
      void chrome.tabs.sendMessage(tab.id, { type: "TAKEOVER_RESUME" }).catch(() => {});
    }
    throw err;
  }
  const state = tab ? getState(tab.id) : null;
  if (state) state.lastLaunch = { time: Date.now(), url: payload.url };
  const dispatchStartedAt = Date.now();
  bgLog("launch dispatch begin action=" + payload.action + " candidate=" + String(payload.candidateId || "unknown"));
  let result = null;
  const useDaemon = await useDaemonTask;

  if (!useDaemon) {
    if (payload.action === "play" || payload.action === "queue") {
      result = await nativeSend(buildThinLaunchMessage(payload));
    } else {
      result = await nativeSend(payload);
    }
  } else if (payload.action === "play" || payload.action === "queue") {
    // Playback uses the daemon HTTP bridge when useDaemon is enabled.
    let endpoint = await getDaemonEndpoint();
    if (!endpoint) {
      await prewarmNative();
      endpoint = await getDaemonEndpoint();
    }
    result = await daemonSend(payload, endpoint);
    // The daemon can restart between the health check and dispatch. Refresh
    // its port/token through Native Messaging and retry once before reporting
    // failure; never turn a stale cached port into a cold playback launch.
    if (shouldRetryDaemonDispatch(result)) {
      await clearDaemonEndpoint();
      await prewarmNative();
      const refreshed = await getDaemonEndpoint();
      if (refreshed) result = await daemonSend(payload, refreshed);
    }
    if (!result) result = { ok: false, error: "Launch daemon unavailable; check the native host and daemon status.", code: "DAEMON_UNAVAILABLE" };
  } else {
    result = await nativeSend(payload);
    if (result && result.endpoint) await setDaemonEndpoint(result.endpoint);
  }
  bgLog("launch dispatch result ok=" + Boolean(result && result.ok) + " code=" +
    String(result && result.code || "unknown") + " elapsed=" + (Date.now() - dispatchStartedAt) + "ms");
  await takeover;
  if (!result || !result.ok) {
    if (tab && Number.isInteger(tab.id)) {
      void chrome.tabs.sendMessage(tab.id, { type: "TAKEOVER_RESUME" }).catch(() => {});
    }
  }
  await chrome.storage.local.set({ lastLaunch: { payload: redactPayload(payload), result, at: Date.now() } });
  if (!result.ok) {
    const msg = result.error || "Playback failed";
    try {
      await chrome.notifications.create("empv-fail", {
        type: "basic",
        iconUrl: "icons/icon128.png",
        title: "Enhanced MPV",
        message: msg + (result.code === "DRM" ? " (DRM-protected or token expired)" : ""),
      });
    } catch {
      void 0;
    }
  }
  return { payload, result };
}

if (chrome.commands && chrome.commands.onCommand) {
  chrome.commands.onCommand.addListener(async (command) => {
    if (command !== "launch-active") return;
    try {
      const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      const tab = tabs[0];
      if (!tab || !tab.id || !tab.url) return;
      const launchTask = launch(tab, tab.url, "play", { startTimeSource: "shortcut" });
      await launchTask;
    } catch (err) {
      bgLog("launch-active failed: " + String((err && err.message) || err));
    }
  });
}

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  const url = pickUrl(info, tab);
  const action = info.menuItemId === "queue" ? "queue" : "play";
  await launch(tab, url, action);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  tabState.delete(tabId);
  liveTraffic.delete(tabId);
  chunkManifestMap.delete(tabId);
  const timer = liveBoostTimers.get(tabId);
  if (timer) clearTimeout(timer);
  liveBoostTimers.delete(tabId);
  manifestResolution.forEach((_, key) => {
    if (key.startsWith(tabId + "|")) manifestResolution.delete(key);
  });
  preResolveInFlight.forEach((_, key) => {
    if (key.startsWith(tabId + "|")) preResolveInFlight.delete(key);
  });
  audioProbeDone.forEach((key) => {
    if (key.startsWith(tabId + "|")) audioProbeDone.delete(key);
  });
  audioRecoveryInFlight.forEach((_, key) => {
    if (key.startsWith(tabId + "|")) audioRecoveryInFlight.delete(key);
  });
});

const prewarmedYoutubeVideos = new Set();
const prewarmYoutubeInFlight = new Set();

function youtubeVideoIdFromUrl(value) {
  try {
    const url = new URL(value);
    if (url.hostname === "youtu.be") return url.pathname.split("/").filter(Boolean)[0] || null;
    if (!/(^|\.)youtube\.com$/i.test(url.hostname)) return null;
    return url.searchParams.get("v") || url.pathname.match(/^\/(?:shorts|live)\/([^/?]+)/)?.[1] || null;
  } catch {
    return null;
  }
}

async function maybePrewarmYoutubeUrl(url) {
  const videoId = youtubeVideoIdFromUrl(url);
  if (!videoId || prewarmedYoutubeVideos.has(videoId) || prewarmYoutubeInFlight.has(videoId)) {
    return { ok: true, skipped: true };
  }
  prewarmYoutubeInFlight.add(videoId);
  try {
    if (await shouldUseDaemon()) return { ok: true, skipped: true };
    if (prewarmedYoutubeVideos.has(videoId)) return { ok: true, skipped: true };
    prewarmedYoutubeVideos.add(videoId);
    if (prewarmedYoutubeVideos.size > 200) {
      const oldest = prewarmedYoutubeVideos.values().next().value;
      prewarmedYoutubeVideos.delete(oldest);
    }
    bgLog("thin prewarm youtube videoId=" + videoId);
    const res = await nativeSend({ action: "prewarm", url, videoId });
    if (!res || !res.ok) {
      bgLog("thin prewarm failed videoId=" + videoId + " error=" + String((res && res.error) || "unknown"));
    }
    return res;
  } finally {
    prewarmYoutubeInFlight.delete(videoId);
  }
}

chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
  if (change.status === "loading" && change.url) {
    tabState.set(tabId, emptyState());
    persist(tabId);
  }
  const tabUrl = (change && change.url) || (tab && tab.url) || "";
  if (tabUrl) {
    void maybePrewarmYoutubeUrl(tabUrl);
  }
  if (change.title) {
    const s = getState(tabId);
    s.page.title = change.title;
  }
});

chrome.storage.sync.get("extension", (data) => {
  void data;
});
