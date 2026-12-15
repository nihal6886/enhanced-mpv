"use strict";

// Keep stream ranking policy usable by both this classic service worker and
// Node's golden tests.  importScripts is unavailable in the VM test harness,
// which preloads the same file on globalThis instead.
if (typeof globalThis.importScripts === "function") {
  // player-taxonomy and calibrated-weights must load before stream-score: the
  // scorer reads the taxonomy gates and the calibrated deltas at load time.
  globalThis.importScripts("shared/player-taxonomy.js", "shared/calibrated-weights.js",
    "shared/stream-score.js", "shared/token-horizon.js", "shared/browser-subtitles.js",
    "shared/bridge-session.js", "shared/intent-policy.js", "shared/launch-status.js");
}
const sharedStreamScore = globalThis.EnhancedMpvStreamScore || null;
const sharedTokenHorizon = globalThis.EnhancedMpvTokenHorizon || null;
const sharedTaxonomy = globalThis.EnhancedMpvTaxonomy || null;
const remainingTokenHorizonMs = sharedTokenHorizon && typeof sharedTokenHorizon.remainingHorizonMs === "function"
  ? sharedTokenHorizon.remainingHorizonMs
  : () => null;
// fMP4 init boxes are never playable on their own; keep one definition in the
// shared scorer and fall back inline when a test harness preloads only this file.
const isInitSegment = sharedStreamScore && typeof sharedStreamScore.isInitSegment === "function"
  ? sharedStreamScore.isInitSegment
  : (value) => /(?:^|[/_.-])init\.(?:mp4|m4s|cmfv|cmfa)$/.test(String(value || "").split(/[?#]/)[0].toLowerCase());

const HOST = "com.enhanced.mpv.host";
// WP-02 rollout: V2 negotiation is opt-in per install through the existing
// storage.sync extension object (extension.bridgeV2 boolean). Missing or
// invalid values use this constant, so the legacy path stays the default.
const BRIDGE_V2_DEFAULT = false;
const VIDEO_RE = /\.(m3u8|mpd|mp4|mkv|webm|mov)(?:$|[?#])/i;
const AUDIO_RE = /\.(aac|m4a)(?:$|[?#])/i;
const SUB_RE = /\.(vtt|srt|ass|ssa|dfxp|ttml)(?:$|[?#])/i;
// YouTube timedtext tracks are extensionless: the format lives in ?fmt=vtt.
const SUB_FMT_RE = /[?&]fmt=(?:vtt|srt|ttml)\b/i;
const SUB_FMT_KIND_RE = /[?&]fmt=(vtt|srt|ttml)\b/i;
const CHUNK_RE = /\.(ts|m4s|cmfv|cmfa)(?:$|[?#])/i;
// Extensionless HLS proxies (site-specific but already captured here) still pass.
const CAPTURE_HINT_RE = /\.(m3u8|mpd|mp4|mkv|webm|mov|aac|m4a|vtt|srt|ass|ssa|dfxp|ttml|ts|m4s|cmfv|cmfa)(?:$|[?#.])|m3u8_proxy\/(?:audio|video)\//i;
const AD_RE = /(doubleclick|googlesyndication|adservice|adsystem|pagead|prebid|ads\d*\.|\/ads\/|analytics|tracking|pixel)/i;
const PIXEL_RE = /(1x1|pixel|spacer|transparent\.gif)/i;
// One classifier for popup diagnostics, background capture and the Node tests.
// The shared scorer owns the host/path/extension rules; keep a conservative
// fallback for harnesses that load this file without preloading the scorer.
const JUNK_SCHEME_RE = /^(?:data|blob|chrome-extension|moz-extension|chrome|edge|about|view-source|javascript|filesystem):/i;
function isRejectedSchemeUrl(value) {
  if (sharedStreamScore && typeof sharedStreamScore.isRejectedSchemeUrl === "function") {
    return sharedStreamScore.isRejectedSchemeUrl(value);
  }
  return JUNK_SCHEME_RE.test(String(value || "").trim());
}
function isNonMediaAssetUrl(value) {
  if (sharedStreamScore && typeof sharedStreamScore.isNonMediaAssetUrl === "function") {
    return sharedStreamScore.isNonMediaAssetUrl(value);
  }
  const raw = String(value || "").trim();
  if (!raw || isRejectedSchemeUrl(raw)) return true;
  return /\.(?:js|mjs|css|html|svg|png|jpe?g|webp|gif|ico|json|woff2?|ttf|map)(?:$|[?#])/i.test(raw);
}
const SEGMENT_HOST_RE = /(googlevideo\.com|\.m4s$|\.ts$)/i;
const AUDIO_PLAYLIST_RE = /(?:^|\/)audio(?:[_\-.]|\/|$)|audio_only|audio-only|mp4a|aac|channels=|type=audio/i;
const PROXY_VIDEO_RE = /m3u8_proxy\/video\//i;
const PROXY_AUDIO_RE = /m3u8_proxy\/audio(?:\/|$)/i;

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

// Watch, shorts and live pages (and youtu.be links) carry the player response
// with captionTracks; a sniffed googlevideo.com media URL does not.
function isYoutubeVideoPage(url) {
  return Boolean(youtubeVideoIdFromUrl(url));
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

// Per-host outcome feedback for the candidate scorer. Keys are hostnames only
// and the map is bounded, so no URL, path or query can reach local storage.
const SITE_MEMORY_KEY = "siteMemory";
const SITE_MEMORY_MAX_HOSTS = 256;
const siteMemory = {};

function normalizeSiteHostname(value) {
  const raw = String(value || "").trim().toLowerCase();
  if (!raw) return "";
  try {
    const parsed = new URL(/^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : "https://" + raw);
    return parsed.hostname.toLowerCase();
  } catch {
    return "";
  }
}

function clampSiteMemory(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.max(-10, Math.min(20, Math.round(n)));
}

function siteMemoryFor(url) {
  const host = normalizeSiteHostname(url);
  if (!host) return {};
  const score = clampSiteMemory(siteMemory[host]);
  return score ? { score } : {};
}

// A finished launch is real feedback: a clean end nudges the host toward +20, a
// failure toward -10, in roughly three observations.
function recordSiteOutcome(url, ok) {
  const host = normalizeSiteHostname(url);
  if (!host) return null;
  const previous = clampSiteMemory(siteMemory[host]);
  const target = ok ? 20 : -10;
  siteMemory[host] = clampSiteMemory(previous + (target - previous) * 0.34);
  const hosts = Object.keys(siteMemory);
  if (hosts.length > SITE_MEMORY_MAX_HOSTS) {
    for (const stale of hosts.slice(0, hosts.length - SITE_MEMORY_MAX_HOSTS)) delete siteMemory[stale];
  }
  try {
    void chrome.storage.local.set({ [SITE_MEMORY_KEY]: { ...siteMemory } });
  } catch { /* local storage is best effort */ }
  return siteMemory[host];
}

async function restoreSiteMemory() {
  try {
    const stored = await chrome.storage.local.get(SITE_MEMORY_KEY);
    const raw = stored && stored[SITE_MEMORY_KEY];
    if (!raw || typeof raw !== "object") return;
    for (const [host, value] of Object.entries(raw)) {
      const key = normalizeSiteHostname(host);
      if (key && Number.isFinite(Number(value))) siteMemory[key] = clampSiteMemory(value);
    }
  } catch { /* local storage may be unavailable in a constrained browser */ }
}
void restoreSiteMemory();
let launchStatus = null;
// WP-18: one observed-state snapshot for the current launch owner only.
let bridgeStateCache = null;

// Tabs with a live MSE relay: tabId -> { port, token }. The port carries the
// SourceBuffer chunks to the host and stays open for as long as mpv plays.
const activeMseTabs = new Map();
const MSE_START_TIMEOUT_MS = 5000;
let activeLaunchPort = null;
const pendingHandoffs = new Map();
const returnOwners = new Map();

function forgetBrowserReturn(tabId) {
  const owner = returnOwners.get(tabId);
  if (!owner) return;
  returnOwners.delete(tabId);
  void owner.frame("forget");
}

// WP-23: the explicit local takeover for a retained uncertain return. It
// confirms through the stored owner identity only, releases the retained
// transaction solely on the content reply, and never starts a native return.
async function confirmUncertainOwner(tabId, owner) {
  if (!owner || owner.returnUncertain !== true || !owner.returnResume) return false;
  const msg = {
    type: "playbackHandoff", op: "confirmReturn", id: owner.id,
    returnId: owner.returnResume.returnId, state: owner.returnState || undefined,
  };
  let reply = null;
  try {
    const helper = globalThis.EnhancedMpvBridge;
    if (owner.doc && helper && typeof helper.sendOwned === "function") {
      const r = await helper.sendOwned(
        { tabId, frameId: owner.frameId, doc: owner.doc, route: owner.route }, msg, 1000)
        .catch(() => null);
      reply = r && (r.ok || r.value) ? r.value : null;
    } else {
      reply = await chrome.tabs.sendMessage(tabId, msg, { frameId: owner.frameId });
    }
  } catch { reply = null; }
  if (!reply || reply.ok !== true) return false;
  delete owner.returnUncertain;
  delete owner.returnResume;
  delete owner.returnId;
  delete owner.returnState;
  if (returnOwners.get(tabId) === owner) returnOwners.delete(tabId);
  notifyBridgeView(tabId);
  return true;
}
let playRequest = 0;
// A frame answers the pre-spawn hold in a few milliseconds, but the port must not
// wait on a frame that never answers: the plan opens either way.
const HANDOFF_HOLD_WAIT_MS = 300;
const LATE_SUBTITLE_WATCH_MS = 9000;
let lateSubtitleWatchSeq = 0;
let activeLateSubtitleWatch = null;
const manifestResolution = new Map();
const preResolveInFlight = new Map();
const liveTraffic = new Map();
const liveBoostTimers = new Map();
const chunkManifestMap = new Map();

const persistTimers = new Map();
function schedulePersist(tabId) {
  if (persistTimers.has(tabId)) return;
  persistTimers.set(tabId, setTimeout(() => { persistTimers.delete(tabId); persist(tabId); }, 250));
}
function flushPersist(tabId) {
  if (!persistTimers.has(tabId)) return;
  clearTimeout(persistTimers.get(tabId));
  persistTimers.delete(tabId);
  persist(tabId);
}

const MAX_STREAMS_PER_TAB = 50;
const MAX_CANDIDATES_PER_TAB = 50;
// Restored chrome.storage.session tab state older than this is discarded.
const SESSION_STATE_TTL_MS = 30 * 60 * 1000;
const SEGMENT_EVIDENCE_TTL_MS = 30000;

function headerValue(headers, name) {
  if (!headers) return "";
  return String(headers[String(name).toLowerCase()] || "");
}

// candidate.headers is the outgoing browser REQUEST map. onHeadersReceived
// captures the other direction; those response names must never be merged into
// a candidate (or kept from a session written by an older build), where they
// would later look like request headers and be replayed by mpv.
const RESPONSE_ONLY_HEADER_RE = /^(?:cf-(?:ray|cache-status|request-id)|content-(?:type|length|encoding|range|disposition)|access-control-(?:allow|expose|max-age)[\w-]*|edge-debug[\w-]*|server|date|age|etag|last-modified|vary|alt-svc|via|x-cache|set-cookie)$/i;

function requestHeaderMap(headers) {
  const out = {};
  for (const [name, value] of Object.entries(headers && typeof headers === "object" ? headers : {})) {
    if (typeof value !== "string") continue;
    if (RESPONSE_ONLY_HEADER_RE.test(String(name))) continue;
    out[name] = value;
  }
  return out;
}

function parseHttpUrl(value) {
  try {
    const parsed = new URL(String(value || ""));
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed : null;
  } catch {
    return null;
  }
}

function pageCaptureHeaders(state) {
  const pageUrl = parseHttpUrl(state && state.page && state.page.url);
  return {
    referer: pageUrl ? pageUrl.href : "",
    origin: pageUrl ? pageUrl.origin : "",
    "user-agent": navigator.userAgent,
  };
}

// MAIN-world media-hook captures and sessions restored after an extension
// reload often have zero webRequest headers (Copy diagnostics: headerNames:
// []). Fill ONLY missing values so a real captured Referer/Origin/Cookie and
// its case are never replaced. A blank Referer means protected CDNs refuse the
// nested HLS playlists/segments, which looks like an endless "starting" stall.
function backfillStreamHeaders(headers, streamUrl, frameUrl, pageUrl) {
  const out = { ...(headers && typeof headers === "object" ? headers : {}) };
  const lookup = (name) => {
    for (const [key, value] of Object.entries(out)) {
      if (String(key).toLowerCase() === name && typeof value === "string" && value) return value;
    }
    return "";
  };
  const page = parseHttpUrl(lookup("referer") || frameUrl || pageUrl);
  if (!lookup("referer") && page) out.referer = page.href;
  const referer = parseHttpUrl(lookup("referer"));
  const stream = parseHttpUrl(streamUrl);
  if (!lookup("origin") && referer && stream && referer.origin !== stream.origin) {
    out.origin = referer.origin;
  }
  if (!lookup("user-agent") && typeof navigator !== "undefined" && navigator.userAgent) {
    out["user-agent"] = String(navigator.userAgent).slice(0, 400);
  }
  return out;
}

// This is deliberately independent of webRequest so fixtures can exercise the
// same classification used for both browser traffic and MAIN-world hints.
function classifyStreamCandidate(url, responseHeaders = {}) {
  const value = String(url || "");
  const lower = value.toLowerCase();
  const contentType = headerValue(responseHeaders, "content-type").toLowerCase();
  const acceptRanges = headerValue(responseHeaders, "accept-ranges").toLowerCase();
  if (!value || isRejectedSchemeUrl(value) || AD_RE.test(value) || PIXEL_RE.test(value) || isNonMediaAssetUrl(value)) {
    return "junk";
  }
  // Shared protocol-level ad gate: VAST/VMAP/IMA tags and tracking beacons are
  // never captured as a candidate, whatever their extension claims.
  if (sharedTaxonomy && sharedTaxonomy.adEndpointReason(value, contentType)) return "junk";
  if (/^(?:image\/|font\/|text\/(?:css|javascript|html)|application\/(?:x-)?javascript|application\/json)/i.test(contentType)) return "junk";
  if (isProbeNoise(value)) return "junk";
  if (isInitSegment(value)) return "segment-init";
  if (CHUNK_RE.test(value) || /(?:seg(?:ment)?|chunk|frag)[_-]?\d+/i.test(lower)) return "segment";
  if (/text\/vtt|application\/(?:ttml|x-subrip)|subtitle/i.test(contentType) || SUB_RE.test(value)) return "subtitle";
  if (/^audio\//i.test(contentType) || AUDIO_RE.test(value) || isAudioPlaylistUrl(value)) return "audio";
  if (/mpegurl|application\/vnd\.apple\.mpegurl/i.test(contentType) || /\.m3u8?(?:$|[?#])/i.test(value) || /(?:[?&](?:format|type)=m3u8\b|\/(?:master|playlist)(?:[/?#]|$))/i.test(lower)) return "hls";
  if (/dash\+xml/i.test(contentType) || /\.mpd(?:$|[?#])/i.test(value)) return "dash";
  if (/^video\/(?:mp4|webm|x-matroska|quicktime)/i.test(contentType) || /\.(?:mp4|webm|mkv|mov)(?:$|[?#])/i.test(value)) return "progressive";
  if (acceptRanges === "bytes") {
    const contentLength = Number(headerValue(responseHeaders, "content-length") || 0);
    if (VIDEO_RE.test(value) || ((!contentType || /^application\/octet-stream\b/i.test(contentType)) && contentLength >= 512 * 1024)) {
      return "progressive";
    }
  }
  return "unknown";
}

function segmentDirectory(url) {
  try {
    const parsed = new URL(url);
    parsed.search = "";
    parsed.hash = "";
    parsed.pathname = parsed.pathname.replace(/\/[^/]*$/, "/");
    return parsed.toString();
  } catch {
    return "";
  }
}

function looksLikeSegmentPath(tabId, url) {
  const directory = segmentDirectory(url);
  if (!directory) return false;
  const state = tabState.get(tabId);
  return Boolean(state && state.segmentEvidence && state.segmentEvidence.has(directory));
}

function isSegmentRequest(url, metadata = {}) {
  if (classifyStreamCandidate(url, metadata.responseHeaders) === "segment") return true;
  const range = headerValue(metadata.requestHeaders, "range");
  const contentRange = headerValue(metadata.responseHeaders, "content-range");
  const length = Number(headerValue(metadata.responseHeaders, "content-length"));
  return Boolean((range || contentRange) && Number.isFinite(length) && length > 0 && length < 1024 * 1024);
}

function inferSegmentEvidence(existing, url, metadata = {}, now = Date.now()) {
  const directory = segmentDirectory(url);
  if (!directory || !isSegmentRequest(url, metadata)) return existing || null;
  const previous = existing && typeof existing === "object" ? existing : {};
  const siblings = (Array.isArray(previous.siblings) ? previous.siblings : [])
    .filter((item) => item && now - Number(item.time || 0) <= SEGMENT_EVIDENCE_TTL_MS);
  const key = String(url).split("?")[0];
  const idx = siblings.findIndex((item) => item.url === key);
  if (idx >= 0) siblings[idx] = { url: key, time: now };
  else siblings.push({ url: key, time: now });
  const uniqueSiblings = new Set(siblings.map((item) => item.url));
  return {
    directory,
    siblings,
    lastSeen: now,
    numbered: /(?:seg(?:ment)?|chunk|frag)[_-]?\d+/i.test(url),
    ranged: Boolean(headerValue(metadata.requestHeaders, "range") || headerValue(metadata.responseHeaders, "content-range")),
    active: uniqueSiblings.size >= 3,
    inferredManifestUrl: uniqueSiblings.size >= 3 ? directory + "index.m3u8" : "",
  };
}

function candidateMatchesSegmentDirectory(url, directory) {
  const candidateDirectory = segmentDirectory(url);
  return Boolean(candidateDirectory && directory && (candidateDirectory === directory || directory.startsWith(candidateDirectory)));
}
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
    // Monotonic per-tab page epoch. It is bumped by resetTabState so a late
    // async probe can tell its captures belong to a page that no longer exists.
    generation: 0,
    // Quality epoch: bumped on every in-player rendition upgrade. Evidence and
    // audio pairings belong to one epoch only.
    qualityEpoch: 0,
    qualityChangedAt: 0,
    videos: [],
    audioStreams: [],
    subs: [],
    page: { title: "", url: "", selectedAudioTrack: null },
    cookies: "",
    requestHeaders: new Map(),
    requestMeta: new Map(),
    childReadsObs: new Map(),
    segmentEvidence: new Map(),
    nowPlaying: null,
    mse: false,
    mseFrameId: null,
    frameResources: new Map(),
    frameGraph: new Map(),
    pageResources: [],
    adUrls: new Set(),
  };
}

async function restoreSessionState() {
  try {
    const stored = await chrome.storage.session.get(null);
    const now = Date.now();
    for (const [key, value] of Object.entries(stored || {})) {
      if (!key.startsWith("tab:") || !value || typeof value !== "object") continue;
      const tabId = Number(key.slice(4));
      if (!Number.isInteger(tabId) || tabId < 0) continue;
      if (tabState.has(tabId)) continue;
      // Session candidates are a short-lived hint. A stale tab entry (an old
      // worker generation, or a tab id reused after a restart) must never come
      // back as a launch candidate.
      const savedAt = Number(value.savedAt) || 0;
      if (!savedAt || now - savedAt > SESSION_STATE_TTL_MS) {
        try { await chrome.storage.session.remove(key); } catch { /* best effort */ }
        continue;
      }
      const restored = { ...emptyState(), ...value };
      restored.requestHeaders = new Map(Object.entries(value.requestHeaders || {}));
      restored.requestMeta = new Map(Object.entries(value.requestMeta || {}));
      restored.segmentEvidence = new Map(Object.entries(value.segmentEvidence || {}));
      restored.frameResources = new Map(Object.entries(value.frameResources || {}));
      restored.frameGraph = new Map(Object.entries(value.frameGraph || {}));
      restored.videos = Array.isArray(value.videos) ? value.videos.filter((v) => v && !isProbeNoise(v.url)) : [];
      restored.audioStreams = Array.isArray(value.audioStreams) ? value.audioStreams.filter((v) => v && !isProbeNoise(v.url)) : [];
      restored.subs = Array.isArray(value.subs) ? value.subs : [];
      restored.pageResources = Array.isArray(value.pageResources) ? value.pageResources : [];
      restored.adUrls = new Set(Array.isArray(value.adUrls) ? value.adUrls : []);
      tabState.set(tabId, restored);
    }
  } catch { /* session storage may be unavailable in a constrained browser */ }
}

// Phase 2: manifest text the page already fetched. It lives only in the
// service-worker heap, is bounded per tab, and never reaches storage.session.
const MANIFEST_BODY_TTL_MS = 300000;
const manifestBodyCache = new Map();

function storeManifestBody(tabId, url, body) {
  if (!Number.isInteger(tabId) || tabId < 0 || !url) return;
  if (typeof body !== "string" || !body.length || body.length > 262144) return;
  let tabMap = manifestBodyCache.get(tabId);
  if (!tabMap) {
    tabMap = new Map();
    manifestBodyCache.set(tabId, tabMap);
  }
  if (tabMap.size >= 20 && !tabMap.has(url)) {
    const oldestKey = tabMap.keys().next().value;
    if (oldestKey !== undefined) tabMap.delete(oldestKey);
  }
  tabMap.set(url, { body, at: Date.now() });
}

function readManifestBody(tabId, url) {
  const tabMap = manifestBodyCache.get(tabId);
  if (!tabMap || !url) return "";
  const entry = tabMap.get(url);
  if (!entry) return "";
  if (Date.now() - entry.at > MANIFEST_BODY_TTL_MS) {
    tabMap.delete(url);
    return "";
  }
  return entry.body;
}

// Bounded cues-only cache (WP-15): living dialogue cues read in parallel
// with planning, keyed by tab + doc + route + exact player + exact track
// identity (never language or path alone). 8 entries, 1 MiB total, 60 s.
const SUBTITLE_CUE_CACHE_MAX = 8;
const SUBTITLE_CUE_CACHE_BYTES = 1024 * 1024;
const SUBTITLE_CUE_CACHE_TTL_MS = 60000;
const subtitleCueCache = new Map();

function subtitleCueKey(tabId, sub) {
  const state = tabState.get(tabId);
  const node = state ? frameGraphFor(state, sub && sub.frameId) : null;
  return [
    tabId,
    (node && node.doc) || "",
    (node && Number.isInteger(node.route) ? node.route : ""),
    (sub && (sub.playerSrc || sub.url)) || "",
    (sub && sub.url) || "",
    (sub && sub.language) || "",
    (sub && sub.label) || "",
  ].join("|");
}

async function cachedSubtitleCues(tabId, sub) {
  const key = subtitleCueKey(tabId, sub);
  const cached = subtitleCueCache.get(key);
  if (cached && Date.now() - cached.at <= SUBTITLE_CUE_CACHE_TTL_MS) return cached.text;
  if (cached) subtitleCueCache.delete(key);
  const text = await globalThis.browserSubtitleCues(tabId, sub, { cuesOnly: true });
  if (!text) return "";
  const bytes = new TextEncoder().encode(text).length;
  if (bytes > 262144) return "";
  subtitleCueCache.set(key, { text, at: Date.now(), bytes, tabId });
  let total = 0;
  for (const entry of subtitleCueCache.values()) total += entry.bytes;
  while (subtitleCueCache.size > SUBTITLE_CUE_CACHE_MAX || total > SUBTITLE_CUE_CACHE_BYTES) {
    const oldestKey = subtitleCueCache.keys().next().value;
    if (oldestKey === undefined) break;
    total -= subtitleCueCache.get(oldestKey).bytes;
    subtitleCueCache.delete(oldestKey);
  }
  return text;
}

function clearSubtitleCueCache(tabId) {
  if (tabId == null) {
    subtitleCueCache.clear();
    return;
  }
  for (const [key, entry] of [...subtitleCueCache]) {
    if (entry.tabId === tabId) subtitleCueCache.delete(key);
  }
}

function getState(tabId) {
  if (!tabState.has(tabId)) tabState.set(tabId, emptyState());
  return tabState.get(tabId);
}

function safeOrigin(url) {
  try { return new URL(url).origin; } catch { return ""; }
}

function sameOrigin(origin, url) {
  return origin !== "" && safeOrigin(url) === origin;
}

// Bounded per-tab frame graph. Content scripts report the frame's own origin,
// active video, tracks and selected audio language; webRequest fills in the
// origin/parent for frames whose script cannot see the player. Split-audio
// pairing uses this instead of a flat tab-wide list.
const MAX_FRAME_GRAPH = 32;
const FRAME_GRAPH_TTL_MS = 10 * 60 * 1000;

function frameGraphNode(state, frameId) {
  const key = String(frameId == null ? 0 : frameId);
  let node = state.frameGraph.get(key);
  if (!node) {
    node = {
      frameId: Number.isInteger(Number(key)) ? Number(key) : key,
      origin: "",
      parentFrameId: null,
      activeVideo: null,
      tracks: [],
      audioTrack: null,
      updatedAt: 0,
    };
    state.frameGraph.set(key, node);
  }
  while (state.frameGraph.size > MAX_FRAME_GRAPH) {
    const oldest = [...state.frameGraph.entries()]
      .sort((a, b) => (Number(a[1].updatedAt) || 0) - (Number(b[1].updatedAt) || 0))[0];
    if (!oldest) break;
    state.frameGraph.delete(oldest[0]);
  }
  return node;
}

function frameGraphFor(state, frameId) {
  if (!state || !state.frameGraph || frameId == null) return null;
  const node = state.frameGraph.get(String(frameId)) || null;
  if (!node) return null;
  if (Date.now() - (Number(node.updatedAt) || 0) > FRAME_GRAPH_TTL_MS) return null;
  return node;
}

function touchFrameGraph(state, details) {
  if (!state || !details || !Number.isInteger(details.frameId)) return null;
  const node = frameGraphNode(state, details.frameId);
  const origin = safeOrigin(details.documentUrl || details.initiator || "");
  if (origin) node.origin = origin;
  if (Number.isInteger(details.parentFrameId) && details.parentFrameId >= 0) {
    node.parentFrameId = details.parentFrameId;
  }
  // Isolated-world generation (WP-04): only content-supplied doc/route bind.
  if (typeof details.doc === "string" && details.doc) node.doc = details.doc;
  if (Number.isInteger(details.route)) node.route = details.route;
  node.updatedAt = Date.now();
  return node;
}

function meaningfulMediaTitle(value) {
  if (typeof value !== "string") return "";
  const title = value.slice(0, 4096).replace(/[\p{Cc}\s]+/gu, " ").trim();
  if (!title || /^(?:[a-z][a-z\d+.-]*:\/\/|blob:|data:|[a-z]:[\\/]|[\\/]|\.{1,2}[\\/])/i.test(title) ||
      /^(?:www\.|\S+\.(?:m3u8|mpd|m4s|mp4|mkv|webm|mov|ts)(?:[?#]|$))/i.test(title)) return "";
  return title.slice(0, 300);
}

// Scans can finish in a different order than they started. Frame ownership
// follows the document and its SPA revision, with scan order inside a revision.
function acceptMediaCapture(state, msg, sender, kind) {
  const capture = msg.capture;
  if (!capture) return true;
  const { url, documentStartedAt, route, sequence, startedAt } = capture;
  if (typeof url !== "string" || !url || url.length > 4096 ||
      !Number.isFinite(documentStartedAt) || !Number.isSafeInteger(route) || !Number.isSafeInteger(sequence)) return false;
  const frameId = sender.frameId ?? 0;
  if (documentStartedAt <= (state.previousTitleDocuments?.[frameId] || 0) ||
      (Number.isFinite(startedAt) && startedAt < (state.titleResetAt || 0))) return false;
  const frame = frameGraphNode(state, frameId);
  const before = frame.titleCapture;
  if (documentStartedAt <= (frame.previousTitleDocument || 0) ||
      (Number.isFinite(startedAt) && startedAt < (frame.titleNavigationAt || 0))) return false;
  if (before && (documentStartedAt < before.documentStartedAt ||
      (documentStartedAt === before.documentStartedAt && route < before.route))) return false;
  if (!before || documentStartedAt !== before.documentStartedAt || route !== before.route) {
    frame.mediaTitle = null;
    frame.youtubeTitle = null;
    frame.titleCapture = { documentStartedAt, route, url };
  } else if (before.url !== url || sequence <= (before[kind] || 0)) {
    return false;
  }
  frame.titleCapture[kind] = sequence;
  frame.updatedAt = Date.now();
  return true;
}

function setFrameMediaTitle(frame, evidence, msg) {
  const title = meaningfulMediaTitle(evidence?.title);
  const graphs = (Array.isArray(msg.playerGraphs) ? msg.playerGraphs : []).slice(0, 16).filter(Boolean);
  const src = typeof evidence.src === "string" ? evidence.src : "";
  const matching = graphs.filter((graph) => graph.masterUrl === src ||
    (Array.isArray(graph.levels) && graph.levels.some((level) => level?.url === src)));
  const manifestUrls = (Array.isArray(msg.pageResources) ? msg.pageResources : [])
    .filter((resource) => resource?.type === "manifest").map((resource) => resource.url);
  const graph = matching.length === 1 ? matching[0] : src.startsWith("blob:") && graphs.length === 1 ? graphs[0] : null;
  const singleManifest = src.startsWith("blob:") && !graphs.length && new Set(manifestUrls).size === 1
    ? manifestUrls[0] : "";
  const levels = Array.isArray(graph?.levels) ? graph.levels.slice(0, 16) : [];
  const splitManifests = evidence.solePlayer === true && src.startsWith("blob:") && !graphs.length
    ? manifestUrls.filter((url) => !msg.adUrls?.includes(url)).slice(-16) : [];
  const urls = [src, singleManifest, ...splitManifests, graph?.masterUrl, ...levels.map((level) => level?.url)]
    .filter((url) => typeof url === "string" && url.length <= 4096 && /^https?:\/\//i.test(url));
  frame.mediaTitle = { title, engine: knownPlayerArchetype(evidence.engine), urls: [...new Set(urls)],
    soleBlob: evidence.solePlayer === true && src.startsWith("blob:") };
}

function ownsCapturedMedia(frame, video) {
  if (frame?.mediaTitle?.urls.includes(video.url)) return true;
  const seen = video.segmentEvidence?.lastSeen;
  return frame?.mediaTitle?.soleBlob && video.liveBoosted && video.segmentEvidence?.playing &&
    seen >= (frame.titleNavigationAt || 0) && Date.now() - seen < FRAME_GRAPH_TTL_MS;
}

function titleForCapturedVideo(state, video) {
  if (!video?.url) return "";
  const frame = frameGraphFor(state, video.frameId ?? 0);
  if (!frame) return "";
  const youtube = frame.youtubeTitle;
  if (youtube?.urls.includes(video.url)) return youtube.title;
  if (!ownsCapturedMedia(frame, video)) return "";
  const title = frame.mediaTitle.title;
  // A proxy's basename can also be the embed document's only title. Once
  // media ownership is established, prefer the current watch page in that case.
  const filename = parseHttpUrl(video.url)?.pathname.split("/").pop();
  if (title && title !== filename) return title;
  const top = frameGraphFor(state, 0);
  return top?.titleCapture?.url === state.page.url ? meaningfulMediaTitle(state.page.title) : "";
}

function titleForPage(state, url) {
  const frame = frameGraphFor(state, 0);
  if (frame?.titleCapture?.url !== url || typeof url !== "string" || !url) return "";
  if (youtubeVideoIdFromUrl(url) && frame.youtubeTitle) return frame.youtubeTitle.title;
  if (/\.(?:m3u8|mpd|mp4|mkv|webm|mov|ts)(?:[?#]|$)/i.test(url)) return "";
  return frame.mediaTitle?.title || "";
}

function observePlayback(state, info, sender) {
  if (!info || typeof info !== "object") return;
  const frameId = captureFrameId(sender) ?? 0;
  touchFrameGraph(state, { frameId, documentUrl: sender.url });
  if (!info.paused && Number.isFinite(Number(info.currentTime))) {
    const prior = playbackAdvanceByState.get(state);
    const current = Number(info.currentTime);
    if (!prior || current < prior.currentTime) {
      playbackAdvanceByState.set(state, { firstAt: Date.now(), currentTime: current });
    } else {
      prior.currentTime = current;
    }
  } else {
    playbackAdvanceByState.delete(state);
  }
  const current = state.nowPlaying;
  if (info.paused && current?.paused === false && current.frameId !== frameId &&
      frameGraphFor(state, current.frameId)) return;
  const { playerSrc, caption, ...summary } = info;
  state.nowPlaying = { ...summary, frameId };
  // Exact addresses are only for live rechecks, never serialized snapshots.
  Object.defineProperties(state.nowPlaying, {
    playerSrc: { value: playerSrc },
    caption: { value: caption },
  });
}

function updateFrameGraphFromTracks(state, msg, sender) {
  const frameId = sender && Number.isInteger(sender.frameId) ? sender.frameId : 0;
  const node = frameGraphNode(state, frameId);
  const origin = safeOrigin((msg.page && msg.page.url) || state.page.url);
  if (origin) node.origin = origin;
  if (Number.isInteger(sender && sender.frameId) && sender.frameId !== 0) {
    // Chrome reports the top frame as parent of every sub-frame.
    if (node.parentFrameId == null) node.parentFrameId = 0;
  }
  const videos = Array.isArray(msg.videos) ? msg.videos : [];
  let active = null;
  for (const video of videos) {
    if (!video || !video.src) continue;
    if (!active) { active = video; continue; }
    const current = Number(video.currentTime) || 0;
    const previous = Number(active.currentTime) || 0;
    if ((video.paused === active.paused && current > previous) || (video.paused === false && active.paused !== false)) active = video;
  }
  if (active) {
    node.activeVideo = {
      url: active.src,
      currentTime: Number(active.currentTime) || 0,
      duration: Number(active.duration) || 0,
      paused: active.paused === true,
    };
  }
  node.tracks = (Array.isArray(msg.tracks) ? msg.tracks : [])
    .filter((track) => track && track.src)
    .slice(0, 16)
    .map((track) => ({
      src: track.src,
      language: String(track.srclang || "").slice(0, 20),
      label: String(track.label || "").slice(0, 60),
    }));
  if (msg.mediaTitle) setFrameMediaTitle(node, msg.mediaTitle, msg);
  const audioLanguage = String((msg.nowPlaying && msg.nowPlaying.audioLang) || (active && active.audioLang) || "");
  node.audioTrack = normalizeAudioTrack({ language: audioLanguage }) || node.audioTrack;
  if (typeof msg.doc === "string" && msg.doc) node.doc = msg.doc;
  if (Number.isInteger(msg.route)) node.route = msg.route;
  if (msg.page && typeof msg.page.visible === "boolean") node.visible = msg.page.visible;
  node.updatedAt = Date.now();
  return node;
}

// Telemetry (nowPlaying/lastLaunch) survives a same-origin route change for as
// long as the popup would still consider it "the launch from this tab".
const LAUNCH_TELEMETRY_TTL_MS = 90_000;
function resetTabState(tabId, { preserveTelemetry = null } = {}) {
  if (warmLease) warmLease.release(tabId);
  try {
    negotiatedBridgePort?.postMessage({ action: "dropWarm", requestId: generateId(), holderId: tabId });
  } catch { /* negotiated port already closed */ }
  pendingHandoffs.get(tabId)?.release("cancel");
  forgetBrowserReturn(tabId);
  const prev = tabState.get(tabId);
  const fresh = emptyState();
  fresh.generation = (Number(prev && prev.generation) || 0) + 1;
  // Every URL captured on the page being replaced loses its sticky evidence:
  // a hot-attach marker would silence the new page's split-audio attach and a
  // cached liveness verdict would keep a dead manifest "verified" forever.
  const staleUrls = prev
    ? [...(prev.videos || []), ...(prev.audioStreams || [])].map((item) => item && item.url).filter(Boolean)
    : [];
  clearTabHotAttached(tabId);
  clearTabLivenessCache(staleUrls);
  if (prev && preserveTelemetry) {
    const launched = prev.lastLaunch;
    const launchedAt = launched ? Number(launched.at || launched.time || 0) : 0;
    const keepLive = launched && (Date.now() - launchedAt) < LAUNCH_TELEMETRY_TTL_MS &&
      sameOrigin(preserveTelemetry.origin, prev.page && prev.page.url);
    if (keepLive) {
      fresh.nowPlaying = prev.nowPlaying;
      fresh.lastLaunch = launched;
      fresh.page.url = preserveTelemetry.url || prev.page.url;
    }
  }
  tabState.set(tabId, fresh);
  // The old page's MSE relay and captured manifest bodies cannot describe the
  // page that just replaced it.
  fresh.mseFrameId = null;
  stopMseRelay(tabId);
  manifestBodyCache.delete(tabId);
  clearSubtitleCueCache(tabId);
  traceHistories.delete(tabId);
  // Shared cleanup parity with tabs.onRemoved (lines 3547-3564):
  liveTraffic.delete(tabId); chunkManifestMap.delete(tabId); clearPrepareHint(tabId);
  for (const [k] of manifestResolution) if (k.startsWith(tabId + "|")) manifestResolution.delete(k);
  for (const [k] of preResolveInFlight) if (k.startsWith(tabId + "|")) preResolveInFlight.delete(k);
  for (const k of [...audioProbeDone]) if (k.startsWith(tabId + "|")) audioProbeDone.delete(k);
  for (const [k] of audioRecoveryInFlight) if (k.startsWith(tabId + "|")) audioRecoveryInFlight.delete(k);
  // A prewarmed plan belongs to the page that produced it. Drop it so the next
  // click re-probes instead of trusting a manifest this page no longer owns.
  if (staleUrls.length) void nativeSend({ action: "invalidatePrepare", urls: staleUrls.slice(0, 8) });
  // Speculative extraction is page-scoped too: stop the worker (and its
  // yt-dlp child) and drop the completed entry before the new route warms.
  void cancelPrewarmForTab(tabId, { invalidate: true });
  clearYoutubePrewarmTimer(tabId);
  clearTimeout(persistTimers.get(tabId)); persistTimers.delete(tabId);
  persist(tabId);
  return fresh;
}

function captureRequestHeaders(requestHeaders) {
  const captured = {};
  for (const header of requestHeaders || []) {
    if (!header || !header.name || typeof header.value !== "string") continue;
    captured[header.name.toLowerCase()] = header.value;
  }
  return captured;
}

function capMap(map, max = MAX_CANDIDATES_PER_TAB) {
  while (map.size > max) map.delete(map.keys().next().value);
}

function captureRequestMetadata(tabId, details) {
  const state = getState(tabId);
  const headers = captureRequestHeaders(details.requestHeaders);
  const fallbackReferer = details.initiator || details.documentUrl || "";
  if (!headers.referer && fallbackReferer) headers.referer = fallbackReferer;
  state.requestHeaders.set(details.url, headers);
  state.requestMeta.set(details.url, {
    frameId: details.frameId == null ? null : details.frameId,
    initiator: details.initiator || details.documentUrl || "",
    timestamp: Date.now(),
    headers,
  });
  capMap(state.requestHeaders);
  capMap(state.requestMeta);
  if (headers.cookie) state.cookies = headers.cookie;
  return headers;
}

function captureResponseMetadata(details) {
  const headers = {};
  for (const header of details.responseHeaders || []) {
    if (header && header.name && typeof header.value === "string") headers[header.name.toLowerCase()] = header.value;
  }
  return {
    status: Number(details.statusCode) || 0,
    contentType: headerValue(headers, "content-type"),
    contentLength: Number(headerValue(headers, "content-length")) || 0,
    contentRange: headerValue(headers, "content-range"),
    acceptRanges: headerValue(headers, "accept-ranges"),
    headers,
  };
}

// Exact webRequest observations of complete child responses (WP-10): a
// 200 with a length and no content-range is a full response; partials and
// header-less guesses never count. Memory only, bounded per tab.
function childReadObservations(state) {
  if (!state.childReadsObs || typeof state.childReadsObs.get !== "function") {
    state.childReadsObs = new Map();
  }
  return state.childReadsObs;
}

function recordChildReadObservation(tabId, url, response, frameId) {
  if (!Number.isInteger(tabId) || tabId < 0 || !url || !response) return;
  const complete = Number(response.status) === 200 && Number(response.contentLength) > 0 &&
    !response.contentRange;
  if (!complete) return;
  const state = getState(tabId);
  const observations = childReadObservations(state);
  const previous = observations.get(url);
  observations.set(url, {
    fullResponses: (previous ? previous.fullResponses : 0) + 1,
    complete: true,
    lastAt: Date.now(),
    frameId: frameId == null ? null : frameId,
    qualityEpoch: Number(state.qualityEpoch) || 0,
  });
  capMap(observations, 200);
}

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

// Child evidence for one candidate: at most the EXTINF-matching target
// segment, and only when it was independently captured complete at least
// twice within 30 s in the current generation. In doubt, omit entirely.
function childReadsForCandidate(state, candidate, manifestBody) {
  if (!state || !candidate || !manifestBody) return null;
  const rows = mediaPlaylistRows(manifestBody, candidate.url);
  if (!rows) return null;
  const at = Number(candidate.startTime) || Number(candidate.currentTime) || 0;
  const target = rows.find((row) => at >= row.start && at < row.start + row.duration) || rows[0];
  if (!target) return null;
  const observation = childReadObservations(state).get(target.url);
  if (!observation || observation.complete !== true || observation.fullResponses < 2) return null;
  const ageMs = Date.now() - Number(observation.lastAt || 0);
  if (!(ageMs >= 0 && ageMs <= 30000)) return null;
  if ((Number(state.qualityEpoch) || 0) !== observation.qualityEpoch) return null;
  if (candidate.frameId != null && observation.frameId != null &&
      candidate.frameId !== observation.frameId) return null;
  return [{ url: target.url, fullResponses: observation.fullResponses, complete: true, ageMs: Math.round(ageMs) }];
}

function recordSegmentEvidence(tabId, url, metadata, frameId) {
  const state = getState(tabId);
  const directory = segmentDirectory(url);
  if (!directory) return;
  const next = inferSegmentEvidence(state.segmentEvidence.get(directory), url, metadata);
  if (!next) return;
  state.segmentEvidence.set(directory, next);
  capMap(state.segmentEvidence);
  const playbackAdvancing = Boolean(state.nowPlaying && !state.nowPlaying.paused &&
    (Number(state.nowPlaying.decodedByteGrowth) > 0 || Number(state.nowPlaying.currentTime) > 0));
  if (next.active && playbackAdvancing) {
    for (const candidate of state.videos) {
      if (!candidateMatchesSegmentDirectory(candidate.url, directory)) continue;
      if (frameId != null && candidate.frameId != null && candidate.frameId !== frameId) continue;
      candidate.segmentEvidence = { directory, lastSeen: next.lastSeen, siblings: new Set(next.siblings.map((item) => item.url)).size, playing: true };
      candidate.liveBoosted = true;
    }
  }
  if (CHUNK_RE.test(url) || next.numbered || next.ranged) notifyLiveSegment(tabId, url);
  persist(tabId);
}

const playbackAdvanceByState = new WeakMap();
let cachedHostConfig = null;
const warmLease = globalThis.EnhancedMpvIntent && typeof globalThis.EnhancedMpvIntent.createWarmLease === "function"
  ? globalThis.EnhancedMpvIntent.createWarmLease(Date.now) : null;
let negotiatedBridgePort = null;

function visibleForState(state) {
  const node = state && frameGraphFor(state, (state.nowPlaying && state.nowPlaying.frameId) ?? 0);
  return !node || node.visible !== false;
}

function advancedMsForState(state) {
  const np = state && state.nowPlaying;
  if (!np || np.paused) return 0;
  if (Number(np.decodedByteGrowth) > 0) return 750;
  const sample = playbackAdvanceByState.get(state);
  return sample ? Math.max(0, Date.now() - sample.firstAt) : 0;
}

const youtubePrewarmTimers = new Map();

function clearYoutubePrewarmTimer(tabId) {
  const timer = youtubePrewarmTimers.get(tabId);
  if (timer) clearTimeout(timer);
  youtubePrewarmTimers.delete(tabId);
}

function scheduleYoutubePrewarm(tabId, state, url) {
  if (!Number.isInteger(tabId) || tabId < 0 || !isYoutubeVideoPage(url)) return;
  if (youtubePrewarmTimers.has(tabId)) return;
  const delay = Math.max(0, 750 - advancedMsForState(state));
  const timer = setTimeout(() => {
    youtubePrewarmTimers.delete(tabId);
    const current = tabState.get(tabId);
    if (!current || !isYoutubeVideoPage(url) || current.nowPlaying?.paused !== false) return;
    if (advancedMsForState(current) < 750) {
      scheduleYoutubePrewarm(tabId, current, url);
      return;
    }
    void maybePrewarmPageUrl(tabId, url);
  }, delay);
  youtubePrewarmTimers.set(tabId, timer);
}

function intentPrefs() {
  return {
    pointerPrewarm: cachedHostConfig?.pointerPrewarm === true,
    prepareStreams: cachedHostConfig?.prepareStreams === true,
    keepWarm: cachedHostConfig?.keepWarm === true,
  };
}

async function intentDecision(tabId, extra = {}) {
  const policy = globalThis.EnhancedMpvIntent;
  if (!policy || typeof policy.decide !== "function") {
    return { level: "warm", extract: true, prime: false };
  }
  let tab = null;
  try { tab = await chrome.tabs.get?.(tabId); } catch { /* unknown tab */ }
  const state = getState(tabId);
  const np = state.nowPlaying;
  return policy.decide({
    active: tab ? tab.active === true : true,
    visible: visibleForState(state),
    playing: extra.playing === true || Boolean(np && !np.paused),
    advancedMs: advancedMsForState(state),
    hoverAgeMs: extra.hoverAgeMs != null ? extra.hoverAgeMs
      : (recentHoverAt.has(tabId) ? Date.now() - recentHoverAt.get(tabId) : Infinity),
    explicit: extra.explicit === true,
    protectedMedia: Boolean(np && (np.protected === true || np.mediaKeys)),
  }, intentPrefs());
}

// Card S5: prepare hints. The host probes the top candidates ahead of a click;
// hints are throttled per tab so a busy page cannot spawn workers in a loop.
const PREPARE_HINT_MIN_GAP_MS = 5000;
const INTENT_HOVER_WINDOW_MS = 10000;
const INTENT_THRESHOLD = 0.70;
const prepareHintAt = new Map();
const prepareHintTimers = new Map();
const recentHoverAt = new Map();

function autoPrewarmIntent(tabId, tab, playingHint, now = Date.now()) {
  const active = Boolean(tab && tab.active === true);
  const state = getState(tabId);
  const nowPlaying = state.nowPlaying;
  const playing = playingHint === true || Boolean(nowPlaying && !nowPlaying.paused &&
    (Number(nowPlaying.decodedByteGrowth) > 0 || Number(nowPlaying.currentTime) > 0));
  const hover = now - (recentHoverAt.get(tabId) || 0) <= INTENT_HOVER_WINDOW_MS;
  const score = (active ? 0.45 : 0) + (playing ? 0.30 : 0) + (hover ? 0.25 : 0);
  const policy = globalThis.EnhancedMpvIntent;
  const decision = policy && typeof policy.decide === "function"
    ? policy.decide({
      active, visible: visibleForState(state), playing,
      advancedMs: advancedMsForState(state),
      hoverAgeMs: recentHoverAt.has(tabId) ? now - recentHoverAt.get(tabId) : Infinity,
      explicit: false, protectedMedia: Boolean(nowPlaying && (nowPlaying.protected === true || nowPlaying.mediaKeys)),
    }, intentPrefs())
    : null;
  const schedule = decision ? decision.level === "warm" : (active && score >= INTENT_THRESHOLD);
  return { active, playing, hover, score, schedule };
}

function schedulePrepareHint(tabId) {
  if (!Number.isInteger(tabId) || tabId < 0) return;
  const now = Date.now();
  const wait = PREPARE_HINT_MIN_GAP_MS - (now - (prepareHintAt.get(tabId) || 0));
  if (wait <= 0) {
    prepareHintAt.set(tabId, now);
    void sendPrepareHint(tabId);
    return;
  }
  if (prepareHintTimers.has(tabId)) return;
  const timer = setTimeout(() => {
    prepareHintTimers.delete(tabId);
    schedulePrepareHint(tabId);
  }, wait);
  prepareHintTimers.set(tabId, timer);
}

function clearPrepareHint(tabId) {
  const timer = prepareHintTimers.get(tabId);
  if (timer) clearTimeout(timer);
  prepareHintTimers.delete(tabId);
  prepareHintAt.delete(tabId);
  recentHoverAt.delete(tabId);
}

async function sendPrepareHint(tabId) {
  try {
    const decision = await intentDecision(tabId);
    if (!decision.extract) return;
    const tab = await chrome.tabs.get(tabId);
    if (!tab || !tab.url || !/^https?:/i.test(tab.url)) return;
    const tabState = getState(tabId);
    if (!tabState.videos.length) return;
    const payload = await buildPayload(tab, tab.url, { action: "play", preparing: true });
    const planMessage = buildLaunchPlanMessage(payload);
    if (!planMessage.intent.candidates.length) return;
    // The host prepare worker probes the top candidates; for a signed manifest
    // that is another pre-launch request that can spend the token.
    if (skipPreLaunchProbe(planMessage.intent.candidates[0])) return;
    const horizonMs = remainingTokenHorizonMs(planMessage.intent.candidates[0].url, Date.now());
    if (horizonMs != null && horizonMs <= TOKEN_PREWARM_HORIZON_MS) return;
    // The host only pre-spawns a standby player while the user is actually
    // watching; a paused or idle tab must not leave an mpv idling behind it.
    const prewarmPlayer = Boolean(tabState.nowPlaying && !tabState.nowPlaying.paused);
    await nativeSend({ ...planMessage, action: "prepare", prewarmPlayer });
  } catch { /* prepare is best effort; the click still probes */ }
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

function captureFrameId(item) {
  return Number.isInteger(item?.frameId) && item.frameId >= 0 ? item.frameId : null;
}

function isProbeNoise(url) {
  const path = String(url || "").split(/[?#]/, 1)[0];
  return /\.mp3$|\/(?:previews?|storyboards?|thumbnails?|sprites?)(?:[./_-]|$)/i.test(path);
}

function isDisplayVideo(v) {
  if (!v) return false;
  if (v.kind === "unknown" || v.gated === true || v.isAd === true) return false;
  if (!Number.isFinite(Number(v.score)) || Number(v.score) <= 0) return false;
  if (v.kind === "hls-audio-only" || v.kind === "junk" || v.kind === "segment" || v.kind === "chunk" || v.kind === "segment-init") return false;
  if (isAudioCandidateItem(v) || isProbeNoise(v.url)) return false;
  return true;
}

function canonicalPathKey(url) {
  try {
    const parsed = new URL(url);
    return parsed.origin + parsed.pathname;
  } catch {
    return String(url || "").split("?")[0];
  }
}

function masterWrapsCandidate(master, candidate) {
  const height = Number(candidate && candidate.height) || 0;
  if (!height) return true;
  const variants = master && master.manifestInfo && Array.isArray(master.manifestInfo.variants)
    ? master.manifestInfo.variants
    : null;
  if (variants && variants.length) {
    return variants.some((variant) => Number(variant && variant.height) === height);
  }
  const masterHeight = Number(master && master.height) || 0;
  return !masterHeight || masterHeight === height;
}

function isYoutubeMediaUrl(value) {
  try {
    const url = new URL(value);
    return /(^|\.)googlevideo\.com$/i.test(url.hostname) && url.pathname === "/videoplayback";
  } catch { return false; }
}

const STALE_CANDIDATE_AGE_MS = 15000;
const MUXED_PRIORITY_BONUS = 1500;
const STALE_CANDIDATE_PENALTY = 1000;

function videoCapturedAt(v) {
  return Number(v && (v.capturedAt || v.time)) || 0;
}

function isMuxedCandidate(v) {
  return Boolean(v && (
    v.isMuxedMaster === true ||
    v.manifestInfo?.isMuxed === true ||
    v.manifestInfo?.hasAudio === true
  ));
}

function isUnpairedHlsVideoOnly(v) {
  return Boolean(v && v.kind === "hls-video-only" && !v.audioUrl);
}

function hasFreshOrLiveVideo(videos, now = Date.now()) {
  const cutoff = now - STALE_CANDIDATE_AGE_MS;
  return (videos || []).some((v) =>
    Boolean(v && (v.liveBoosted === true || videoCapturedAt(v) >= cutoff))
  );
}

function effectiveVideoScore(v, context = {}) {
  if (!v) return 0;
  let score = Number(v.score) || 0;
  if (context.hasUnpairedVideoOnly && isMuxedCandidate(v)) {
    score += MUXED_PRIORITY_BONUS;
  }
  if (context.hasFreshOrLive) {
    const capturedAt = videoCapturedAt(v);
    if (!v.liveBoosted && capturedAt > 0 && context.now - capturedAt > STALE_CANDIDATE_AGE_MS) {
      score -= STALE_CANDIDATE_PENALTY;
    }
  }
  return score;
}

// A page is an extraction option. Only replace it with media that belongs
// to the active frame and can play with its matching audio.
function readyCapture(state, video, player, pageUrl, selectedTrack) {
  if (!isDisplayVideo(video) || !parseHttpUrl(video.url) || video.url === pageUrl ||
      video.type === "ytdlp" || video.kind === "ytdlp" || video.kind === "page" || video.drm || video.response?.status >= 400) return false;
  const frame = captureFrameId(player);
  const src = player?.src || player?.playerSrc;
  if (frame !== null && video.frameId !== frame && video.url !== src) return false;
  if (src && state.videos.some((item) => item.url === src && isDisplayVideo(item)) && video.url !== src) return false;
  const pageId = youtubeVideoIdFromUrl(pageUrl);
  if (pageId && (isYoutubeMediaUrl(video.url) || (video.youtubeId && video.youtubeId !== pageId))) return false;
  const readyUrl = (url) => {
    const horizon = remainingTokenHorizonMs(url, Date.now());
    return horizon == null || horizon > TOKEN_REFRESH_HORIZON_MS;
  };
  // Outside extractor sites the host must still verify incomplete HLS captures.
  if (!isYtdlPage(pageUrl) && !pageId) return true;
  if (!readyUrl(video.playUrl || video.url)) return false;
  if (isMuxedCandidate(video) || (!video.isVideoOnly && video.kind !== "hls-video-only")) return true;
  const active = selectedTrack || state.page.selectedAudioTrack;
  const audio = video.type === "youtube-extracted" && active
    ? bestAudioForVideo(state, video, active)?.url
    : video.audioUrl || bestAudioForVideo(state, video, active)?.url;
  return Boolean(audio && parseHttpUrl(audio) && readyUrl(audio));
}

function viewState(tabId, pageUrl) {
  const state = getState(tabId);
  const item = pageStreamItem(pageUrl || state.page.url);
  if (item) item.frameId = captureFrameId(state.nowPlaying) ?? 0;
  const base = item
    ? state.videos.filter((v) => v.url.split("?")[0] !== item.url.split("?")[0])
    : state.videos;
  const display = base.filter(isDisplayVideo);
  const verifiedMastersByPrefix = new Map();
  for (const v of display) {
    if (v.kind === "hls-master" && v.verified === true) {
      const prefix = manifestPrefixKey(v.url);
      if (prefix) {
        if (!verifiedMastersByPrefix.has(prefix)) verifiedMastersByPrefix.set(prefix, []);
        verifiedMastersByPrefix.get(prefix).push(v);
      }
    }
  }
  const collapsed = verifiedMastersByPrefix.size
    ? display.filter((v) => {
      if (v.kind === "hls-master" && v.verified === true) return true;
      if (v.qualityPromoted === true) return true;
      const prefix = manifestPrefixKey(v.url);
      const masters = prefix ? verifiedMastersByPrefix.get(prefix) : null;
      if (!masters || !masters.length) return true;
      return !masters.some((master) => masterWrapsCandidate(master, v));
    })
    : display;
  const now = Date.now();
  const rankContext = {
    now,
    hasUnpairedVideoOnly: collapsed.some(isUnpairedHlsVideoOnly),
    hasFreshOrLive: hasFreshOrLiveVideo(state.videos, now),
  };
  const byPath = new Map();
  for (const v of collapsed) {
    const key = v.type === "youtube-extracted" ? v.url : canonicalPathKey(v.url);
    const existing = byPath.get(key);
    if (!existing || effectiveVideoScore(v, rankContext) > effectiveVideoScore(existing, rankContext)) {
      byPath.set(key, v);
    }
  }
  const videos = [...byPath.values()].sort(
    (a, b) => effectiveVideoScore(b, rankContext) - effectiveVideoScore(a, rankContext)
  );
  const ready = videos.find((v) => readyCapture(state, v, state.nowPlaying, pageUrl || state.page.url));
  if (item && ready) {
    item.primary = false;
    item.score = 0;
  }
  const displayVideos = ready ? [ready, ...videos.filter((v) => v !== ready)] : videos;
  if (item) {
    if (ready) displayVideos.push(item);
    else displayVideos.unshift(item);
  }
  return {
    videos: displayVideos.map((video) => ({
      ...video,
      title: video === item ? titleForPage(state, item.url) : titleForCapturedVideo(state, video),
    })),
    subs: orderedSubtitles(state),
    page: state.page,
    mediaTitle: titleForPage(state, pageUrl || state.page.url),
  };
}

const MAX_DIAGNOSTICS_CHARS = 48 * 1024;
const EXPIRY_QUERY_PARAM_RE = /^(?:exp|expire|expires|expiry|expiration)$/i;
// FebBox/hls.shegu.net sign the proxy manifest with KEY2=<epoch seconds>, while
// KEY7/KEY8 stay non-numeric version ids, so only a 10-digit KEY* value is an
// expiry. Before this, every one of those URLs reported expiryTimestamps: [].
const EPOCH_KEY_QUERY_PARAM_RE = /^key\d+$/i;

function diagnosticPathShape(pathname) {
  const parts = String(pathname || "").split("/").filter(Boolean);
  if (!parts.length) return "/";
  return "/" + parts.map((part, index) => {
    if (index !== parts.length - 1) return "*";
    const extension = /\.([a-z0-9]{1,10})$/i.exec(part);
    return extension ? "*." + extension[1].toLowerCase() : "*";
  }).join("/");
}

function diagnosticUrlParts(value) {
  const parsed = parseHttpUrl(value);
  if (!parsed) return { host: "", pathShape: "non-http", queryParameterNames: [], expiryTimestamps: [] };
  const queryParameterNames = [...new Set([...parsed.searchParams.keys()].map((name) => String(name).slice(0, 60)))].sort().slice(0, 30);
  const expiryTimestamps = [];
  for (const name of queryParameterNames) {
    const raw = String(parsed.searchParams.get(name) || "").trim();
    const epochKey = EPOCH_KEY_QUERY_PARAM_RE.test(name) && /^\d{10}$/.test(raw);
    if (!epochKey && !EXPIRY_QUERY_PARAM_RE.test(name)) continue;
    const seconds = Number(raw);
    if (!Number.isFinite(seconds) || seconds <= 0) continue;
    expiryTimestamps.push(seconds < 1e11 ? Math.round(seconds * 1000) : Math.round(seconds));
  }
  return {
    host: parsed.host.slice(0, 255),
    pathShape: diagnosticPathShape(parsed.pathname),
    queryParameterNames,
    expiryTimestamps: [...new Set(expiryTimestamps)].slice(0, 5),
  };
}

function diagnosticHeaderNames(...headers) {
  return [...new Set(headers.flatMap((value) => Object.keys(value || {}).map((name) => String(name).toLowerCase().slice(0, 80))))]
    .sort()
    .slice(0, 20);
}

function diagnosticNowPlaying(nowPlaying) {
  if (!nowPlaying || typeof nowPlaying !== "object") return null;
  const out = {};
  for (const key of ["frameId", "currentTime", "duration", "width", "height", "area", "readyState", "decodedByteGrowth"]) {
    const value = Number(nowPlaying[key]);
    if (Number.isFinite(value)) out[key] = value;
  }
  for (const key of ["paused", "ended", "mse"]) {
    if (typeof nowPlaying[key] === "boolean") out[key] = nowPlaying[key];
  }
  return out;
}

function diagnosticCandidate(candidate) {
  const url = diagnosticUrlParts(candidate && candidate.url);
  const response = (candidate && candidate.response) || {};
  return {
    kind: String((candidate && candidate.kind) || "unknown").slice(0, 80),
    type: String((candidate && candidate.type) || "unknown").slice(0, 80),
    score: Number.isFinite(Number(candidate && candidate.score)) ? Number(candidate.score) : null,
    frameId: Number.isInteger(candidate && candidate.frameId) ? candidate.frameId : null,
    status: Number.isFinite(Number(response.status)) ? Number(response.status) : null,
    contentType: String(response.contentType || headerValue(response.headers, "content-type") || "").slice(0, 160),
    // Request names and response names stay separate so Copy diagnostics can
    // never make a cf-ray/edge-debug response look like a candidate header.
    headerNames: diagnosticHeaderNames(candidate && candidate.headers, candidate && candidate.request && candidate.request.headers),
    responseHeaderNames: diagnosticHeaderNames(response.headers),
    ...url,
  };
}

function diagnosticFrames(state) {
  const frames = new Map();
  for (const item of [state.nowPlaying, ...state.frameGraph.values(), ...state.videos, ...state.audioStreams]) {
    const id = captureFrameId(item);
    if (id !== null) frames.set(id, []);
  }
  for (const [id, resources] of state.frameResources) {
    if (Number.isInteger(Number(id))) frames.set(Number(id), resources);
  }
  return [...frames].slice(0, 50).map(([frameId, resources]) => ({
    frameId: Number.isInteger(Number(frameId)) ? Number(frameId) : null,
    resourceCount: Array.isArray(resources) ? resources.length : 0,
    resourceTypes: [...new Set((resources || []).map((resource) => String(resource && resource.type || "unknown").slice(0, 40)))].sort().slice(0, 5),
  }));
}

// Redacted mpv stderr lines captured by the host when a launch never rendered a
// frame; bounded the same way the host bounds them.
function diagnosticStderrTail(value) {
  return (Array.isArray(value) ? value : []).slice(-8)
    .map((line) => String(line || "").slice(0, 300))
    .filter(Boolean);
}

function diagnosticLaunch(status) {
  if (!status || typeof status !== "object") return null;
  const numberOrNull = (value) => (value != null && Number.isFinite(Number(value)) ? Number(value) : null);
  return {
    state: String(status.state || "").slice(0, 20),
    tabId: Number.isInteger(status.tabId) ? status.tabId : null,
    thinFallback: status.thinFallback === true,
    firstFrameMs: numberOrNull(status.firstFrameMs),
    failoverCount: numberOrNull(status.failoverCount) || 0,
    quality: status.quality ? { height: numberOrNull(status.quality.height), bitrate: numberOrNull(status.quality.bitrate) } : null,
    planned: status.planned ? {
      kind: String(status.planned.kind || "").slice(0, 40),
      fallbackCount: numberOrNull(status.planned.fallbackCount) || 0,
      primary: status.planned.primary || null,
      reasons: (Array.isArray(status.planned.reasons) ? status.planned.reasons : []).slice(0, 6).map((r) => String(r).slice(0, 200)),
    } : null,
    // Did the page stop before the player started? A launch that keeps the tab
    // playing behind mpv is the one failure mode diagnostics must name.
    handoff: status.handoff ? {
      pause: String(status.handoff.pause || "").slice(0, 40),
      hold: String(status.handoff.hold || "").slice(0, 40),
      tabPaused: status.handoff.tabPaused === true,
      // "first-frame" means the page had already stopped, so the player
      // revealed at its first ready frame instead of aligning to a live clock.
      reveal: String(status.handoff.reveal || "").slice(0, 20),
    } : null,
    error: status.error ? String(status.error).slice(0, 200) : null,
    code: status.code ? String(status.code).slice(0, 40) : null,
    stderrTail: diagnosticStderrTail(status.stderrTail),
    events: (Array.isArray(status.events) ? status.events : []).slice(-64),
  };
}

function buildDiagnostics(tabId) {
  const state = getState(tabId);
  const diagnostics = {
    extensionVersion: (chrome.runtime.getManifest && chrome.runtime.getManifest().version) || "",
    candidates: [...state.videos, ...state.audioStreams].filter((v) => !isProbeNoise(v.url)).slice(0, MAX_CANDIDATES_PER_TAB).map(diagnosticCandidate),
    frames: diagnosticFrames(state),
    nowPlaying: diagnosticNowPlaying(state.nowPlaying),
    mse: Boolean(state.mse),
    launch: diagnosticLaunch(getLaunchStatus()),
  };
  while (diagnostics.candidates.length && JSON.stringify(diagnostics).length > MAX_DIAGNOSTICS_CHARS) {
    diagnostics.candidates.pop();
  }
  return diagnostics;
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

const audioProbeDone = new Set();
const audioRecoveryInFlight = new Map();
const HOT_ATTACH_WINDOW_MS = 15000;
const hotAttached = new Set();

// Sticky per-tab bookkeeping. Both structures are keyed `${tabId}|...`, so a
// reset for one tab deletes exactly that tab's entries and nothing else.
function clearTabHotAttached(tabId) {
  if (tabId == null || tabId < 0) return;
  const prefix = tabId + "|";
  for (const key of [...hotAttached]) {
    if (key.startsWith(prefix)) hotAttached.delete(key);
  }
}

function clearTabLivenessCache(urls) {
  for (const url of Array.isArray(urls) ? urls : []) {
    if (typeof url === "string" && url) livenessCache.delete(url);
  }
}

function isVideoOnlyVideo(v) {
  if (!v || !/\.m3u8(?:$|[?#])/i.test(v.url || "")) return false;
  if (isAudioPlaylistUrl(v.url)) return false;
  const info = v.manifestInfo || {};
  if (info.isMaster) return false;
  if (info.hasAudio) return false;
  return v.kind === "hls-video-only" || PROXY_VIDEO_RE.test(v.url);
}

function isAudioCandidateItem(item) {
  if (!item || typeof item.url !== "string" || !item.url) return false;
  return !isProbeNoise(item.url) && (item.kind === "hls-audio-only" || AUDIO_RE.test(item.url) ||
    /^audio\//i.test(item.contentType || item.mimeType || "") ||
    item.kind === "audio" ||
    item.classification === "audio" ||
    isAudioPlaylistUrl(item.url) ||
    PROXY_AUDIO_RE.test(item.url));
}

// A captured video whose sound travels in a separate resource. HLS video-only
// rungs are always eligible; a DASH (.mpd), progressive (.mp4), or extensionless
// stream capture once there is evidence of a split (a paired audioUrl or a
// captured audio sibling), so a plain muxed .mp4 click never pays for audio
// recovery it cannot use. Sites that ship video and audio as two tracks need
// the same pairing as a FebBox-style split HLS playlist.
function isSplitAudioEligibleVideo(v, audioStreams = [], allVideos = []) {
  if (!v || typeof v.url !== "string" || !v.url) return false;
  if (v.isVideoOnly === true) return true;
  if (isVideoOnlyVideo(v)) return true;
  const kind = String(v.kind || "").toLowerCase();
  if (kind !== "dash" && kind !== "progressive" && kind !== "mp4" && kind !== "stream" && kind !== "unknown") {
    return false;
  }
  if (typeof v.audioUrl === "string" && v.audioUrl) return true;
  return [...(audioStreams || []), ...(allVideos || [])].some((a) =>
    a && a.url !== v.url && isAudioCandidateItem(a));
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

// A browser AudioTrack carries no default flag and reports an undetermined
// language, so a single page track looks like an explicit pick to the resolver
// gate: the prewarmed extraction already returns that same track. Only a known,
// non-default language needs a fresh extraction at click time.
// YouTube's active track often has no language at all, and then the player's
// itag ("140", "251-1") is all that is left: an itag is not a language, so it
// must not turn the page's own track into a dubbed-language pick.
function explicitAudioSelection(track) {
  if (!track || track.isDefault === true) return false;
  const languageTag = /^[a-z]{2,3}(?:[-_][a-z0-9]{2,8})*$/i;
  const id = String(track.id || "");
  const source = String(track.language || "").trim() || (languageTag.test(id) ? id : "");
  const language = audioLanguageKey(source);
  return /^[a-z]{2,3}$/.test(language) && language !== "und";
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
  if (isProbeNoise(url) || isJunkVideo(url, extra)) return;
  const headers = requestHeaderMap((extra && extra.headers) || state.requestHeaders.get(url) || {});
  const frameId = captureFrameId(extra);
  upsert(state.audioStreams, {
    url,
    source: extra && extra.source || "",
    type: "audio",
    kind: "hls-audio-only",
    score: 100,
    qualityEpoch: Number(state.qualityEpoch) || 0,
    time: Date.now(),
    headers,
    bitrate: Number(extra && extra.bitrate) || 0,
    audioTrack: normalizeAudioTrack(extra && extra.audioTrack),
    audioIsDefault: Boolean(extra && (extra.audioIsDefault === true || extra.audioTrack?.isDefault === true)),
    languagePreference: Number(extra && extra.languagePreference) || 0,
    frameId,
  }, (a) => a.source === "youtube-extracted" ? a.url : a.url.split("?")[0]);
  capCandidates(state);
  state.audioStreams.sort((a, b) => (b.score || 0) - (a.score || 0));
  pairAllVideoOnly(tabId);
  maybeHotAttachAudio(tabId);
  persist(tabId);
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
            // Split audio is not always HLS: a DASH video can pair with a
            // .m4a/.mp4/.webm audio track, and a proxy can serve audio under any path.
            if (/\.(m3u8|mpd|mp4|webm|aac|m4a)(?:$|[?#])/i.test(name)) out.push(name);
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
          if (isAudioPlaylistUrl(name) || PROXY_AUDIO_RE.test(name) || AUDIO_RE.test(name)) {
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
  if (hasSignedQueryParams(videoUrl)) return null;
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
    if (present || !hasAudio) {
      const video = getState(tabId).videos.find((item) => item.url === videoUrl);
      addAudioStream(tabId, sib, { frameId: captureFrameId(video), headers });
    }
  }
  rekindleAudioPairing(tabId, videoUrl);
}

function pairAllVideoOnly(tabId) {
  if (tabId == null || tabId < 0) return;
  const state = getState(tabId);
  for (const v of state.videos) {
    if (needsAudioPairing(v)) {
      rekindleAudioPairing(tabId, v.url);
    }
  }
}

// Whether a captured video candidate is still waiting for its split audio.
// playUrl only proves that the manifest resolved, not that it carries sound, so
// a promoted video-only hls-master stays a pair target: guarding on !playUrl
// made late-arriving hls-audio-only captures skip it forever.
function needsAudioPairing(v) {
  if (!v || typeof v.url !== "string" || !v.url) return false;
  const info = v.manifestInfo || {};
  if (v.kind === "hls-master") return info.isMuxed !== true && info.hasAudio !== true;
  // A DASH/progressive capture has no manifestInfo to prove it is muxed; it is a
  // pair target until an audio sibling actually lands.
  if (v.kind === "dash" || v.kind === "progressive" || v.kind === "mp4" || v.kind === "stream") {
    return !v.audioUrl;
  }
  if (!(v.kind === "hls-video-only" || PROXY_VIDEO_RE.test(v.url))) return false;
  return !v.audioUrl && !v.playUrl;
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
      isSplitAudioEligibleVideo(v, state.audioStreams, state.videos) &&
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
  // YouTube pairs through its own language-aware pool; re-scoring the extracted
  // googlevideo URL here would relabel it a media segment.
  if (v.type === "youtube-extracted") return;
  const info = v.manifestInfo || {};
  // A verified muxed master already carries audio. A video-only master is a
  // split-audio pair target just like an hls-video-only rung, and promotion to
  // hls-master must not drop its sibling. Keep the promoted kind so the next
  // verification pass does not demote the manifest again.
  const masterNeedsAudio = v.kind === "hls-master" && info.isMuxed !== true && info.hasAudio !== true;
  if (v.kind === "hls-master") {
    if (!masterNeedsAudio) return;
  } else if (v.playUrl) {
    return;
  }
  const combinedHeaders = {
    ...(v.headers || {}),
    ...(v.response && v.response.headers ? v.response.headers : {}),
  };
  const scored = scoreStreamCandidate(v.url, combinedHeaders, tabId, state.videos, state.audioStreams, v.frameId);
  const audioUrl = scored.audioUrl || v.audioUrl || null;
  const keepKind = scored.kind === "unknown" && v.kind && v.kind !== "unknown";
  state.videos[idx] = v.kind === "hls-master"
    ? { ...v, audioUrl }
    : {
      ...v,
      score: keepKind ? v.score : scored.score,
      kind: keepKind ? v.kind : scored.kind,
      audioUrl,
    };
  state.videos.sort((a, b) => b.score - a.score);
  persist(tabId);
}

// An in-player quality upgrade invalidates the evidence that made the old rung
// win: the sticky live boost, the previous epoch's audio pairing and the
// prepared plan built for the superseded variant.
function applyQualityChange(tabId, width, height, src) {
  const state = getState(tabId);
  const now = Date.now();
  state.qualityEpoch = (Number(state.qualityEpoch) || 0) + 1;
  state.qualityChangedAt = now;
  const nextWidth = Number(width) || 0;
  const nextHeight = Number(height) || 0;
  if (state.nowPlaying && typeof state.nowPlaying === "object") {
    if (nextWidth > 0) state.nowPlaying.videoWidth = nextWidth;
    if (nextHeight > 0) state.nowPlaying.videoHeight = nextHeight;
  } else {
    state.nowPlaying = { videoWidth: nextWidth, videoHeight: nextHeight };
  }
  const superseded = [];
  for (const video of state.videos) {
    const evidenceAt = Number(video.segmentEvidence && video.segmentEvidence.lastSeen) || 0;
    const evidenceStale = !evidenceAt || now - evidenceAt > LIVE_TRAFFIC_TTL_MS;
    if (evidenceStale && video.liveBoosted) {
      video.liveBoosted = false;
      video.score = (Number(video.score) || 0) - LIVE_SIGNAL_SCORE;
    }
    const videoHeight = Number(video.height) || urlQualityHeight(video.url);
    if (nextHeight > 0 && videoHeight > 0 && videoHeight !== nextHeight) superseded.push(video.url);
  }
  state.videos.sort((a, b) => (b.score || 0) - (a.score || 0));
  const staleUrls = superseded.filter((url) => typeof url === "string" && url);
  if (typeof src === "string" && /^https?:/i.test(src)) staleUrls.push(src);
  if (staleUrls.length) void nativeSend({ action: "invalidatePrepare", urls: staleUrls.slice(0, 8) });
  // The paired audio of the previous rung is not the new rung's sibling.
  for (const video of state.videos) {
    if (needsAudioPairing(video)) {
      void ensureAudioRecovery(tabId, video.url, video.headers || {}, video.frameId);
    }
  }
  persist(tabId);
  return state;
}

function ensureAudioRecovery(tabId, url, headers, frameId) {
  if (tabId == null || tabId < 0) return Promise.resolve();
  // Recovery is scoped to a quality epoch: after a 720p -> 1080p switch the
  // audio streams captured for the old rung are not an answer for the new one.
  const epoch = Number(getState(tabId).qualityEpoch) || 0;
  const key = tabId + "|" + epoch + "|" + url;
  const existing = audioRecoveryInFlight.get(key);
  if (existing) return existing;
  const promise = (async () => {
    try {
      const state = getState(tabId);
      // An audio entry captured for this tab says nothing about THIS video: it
      // can be cross-frame, from another host, or left over from the previous
      // quality epoch. Treating the pool as proof skipped the harvest that would
      // have found the real sibling, so the first click launched silent. Only a
      // pool that actually pairs with this URL can skip recovery.
      const currentEpoch = Number(state.qualityEpoch) || 0;
      const pairedAudio = bestAudioForVideo(state, { url, frameId }, null);
      const pairedEpoch = pairedAudio ? (Number(pairedAudio.qualityEpoch) || 0) : null;
      if (pairedEpoch !== currentEpoch && !audioProbeDone.has(key)) {
        audioProbeDone.add(key);
        await harvestFrameAudioResources(tabId);
        if (!bestAudioForVideo(getState(tabId), { url, frameId }, null)) {
          const sib = siblingAudioUrl(url);
          if (sib) {
            addAudioStream(tabId, sib, { frameId, headers });
          }
          // No automatic parent-guess network probes (WP-07): recovery stays
          // local harvesting plus exact sibling pairing.
        }
      }
      rekindleAudioPairing(tabId, url);
    } catch {
      void 0;
    } finally {
      audioRecoveryInFlight.delete(key);
    }
  })();
  audioRecoveryInFlight.set(key, promise);
  return promise;
}

// Cross-frame pair score: 40 for the same frame, 30 * normalized directory
// prefix similarity, 30 for a matching selected audio language. Callers require
// >= 35 before binding audio from a different frame; a same-frame pair is always
// eligible even when the CDN paths share nothing.
function pathPrefixSimilarity(videoUrl, audioUrl) {
  try {
    const v = new URL(videoUrl);
    const a = new URL(audioUrl);
    if (v.host !== a.host) return 0;
    const dirs = (pathname) => {
      const parts = pathname.split("/").filter(Boolean);
      if (parts.length <= 1) return [];
      return parts.slice(0, -1);
    };
    const vDirs = dirs(v.pathname);
    const aDirs = dirs(a.pathname);
    if (!vDirs.length || !aDirs.length) return 0;
    let common = 0;
    while (common < vDirs.length && common < aDirs.length && vDirs[common] === aDirs[common]) common += 1;
    return common / Math.max(vDirs.length, aDirs.length);
  } catch {
    return 0;
  }
}

function audioGraphScore(videoUrl, audioUrl, options = {}) {
  try {
    const v = new URL(videoUrl);
    const a = new URL(audioUrl);
    if (v.host !== a.host) return 0;
    let score = 0;
    const videoFrame = options.videoFrameId;
    const audioFrame = options.audioFrameId;
    if (videoFrame != null && audioFrame != null &&
      String(videoFrame) === String(audioFrame)) {
      score += 40;
    }
    score += pathPrefixSimilarity(videoUrl, audioUrl) * 30;
    const wanted = normalizeAudioTrack(options.selectedTrack);
    const actual = normalizeAudioTrack(options.audioTrack);
    if (wanted && actual && audioTrackMatchScore(actual, wanted) > 0) score += 30;
    return score;
  } catch {
    return 0;
  }
}

function isCrossFrame(video, audio) {
  return Boolean(video && audio && video.frameId != null && audio.frameId != null &&
    String(video.frameId) !== String(audio.frameId));
}

// One audio-pairing decision shared by every video-only shape: HLS, DASH and a
// progressive .mp4 whose sound is captured as its own resource.
function pairedAudioFor(url, frameId, allVideos = [], audioStreams = []) {
  const audioPool = [
    ...(allVideos || []).filter(isAudioCandidateItem),
    ...(audioStreams || []),
  ];
  const audioCandidates = audioPool
    .filter((a) => !isProbeNoise(a.url))
    .map((a) => {
      const graphScore = audioGraphScore(url, a.url, {
        videoFrameId: frameId,
        audioFrameId: a.frameId,
        audioTrack: a.audioTrack,
      });
      return {
        ...a,
        graphScore,
        pairScore: (a.score || 0) + graphScore + (Number.isInteger(frameId) && a.frameId === frameId ? 100 : 0),
      };
    })
    .filter((a) => !isCrossFrame({ frameId }, a) || a.graphScore >= 35)
    .sort((a, b) => b.pairScore - a.pairScore);
  return audioCandidates[0] || null;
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

        const pairedAudio = pairedAudioFor(url, frameId, allVideos, audioStreams);

      let audioUrl = null;
      if (pairedAudio) {
        audioUrl = pairedAudio.url;
        score += 300;
      } else {
        score -= 100;
      }
  return { score, kind: "hls-video-only", audioUrl };
}

// A newly selected 1080p rung arrives with no liveness history while the 720p
// rung it replaced still carries +5000 (verified) and +4000 (sticky live). The
// fresh higher rung has to win, or every in-player upgrade re-launches the old
// quality for the rest of the session.
const QUALITY_PROMOTION_WINDOW_MS = 8000;
const QUALITY_PROMOTION_SCORE = 6000;

function urlQualityHeight(value) {
  const match = /(?:^|[^\d])(2160|1440|1080|720|480|360)(?:p|[^\d]|$)/i.exec(String(value || ""));
  return match ? Number(match[1]) : 0;
}

function qualityPromotionBonus(state, url, metadata, existingVideos) {
  const changedAt = Number(state && state.qualityChangedAt) || 0;
  if (!changedAt || Date.now() - changedAt > QUALITY_PROMOTION_WINDOW_MS) return 0;
  const target = Number(state.nowPlaying && state.nowPlaying.videoHeight) || 0;
  const height = Number(metadata && metadata.height) || urlQualityHeight(url);
  if (!(height > 0)) return 0;
  if (target > 0 && height >= target) return QUALITY_PROMOTION_SCORE;
  const bestExisting = (existingVideos || []).reduce((best, video) => {
    if (!video || video.url === url) return best;
    return Math.max(best, Number(video.height) || urlQualityHeight(video.url));
  }, 0);
  return bestExisting > 0 && height > bestExisting ? QUALITY_PROMOTION_SCORE : 0;
}

const POLICY_SCORE_SCALE = 10;

function scoreStreamCandidate(url, headers, tabId, allVideos = [], audioStreams = [], frameId = null, metadata = {}) {
  const state = getState(tabId);
  const policy = sharedStreamScore && sharedStreamScore.scoreCandidate({
    url,
    headers,
    kind: classifyStreamCandidate(url, headers),
    frameId,
    status: metadata.status || (metadata.response && metadata.response.status),
    contentType: headerValue(headers, "content-type"),
    contentLength: Number(metadata.contentLength ?? headerValue(headers, "content-length") ?? 0) || undefined,
    duration: metadata.duration,
    width: metadata.width,
    height: metadata.height,
    bandwidth: metadata.bandwidth,
    evidence: metadata.evidence,
    playing: metadata.playing,
    liveOnly: metadata.liveOnly,
    requiresAuthHeaders: metadata.requiresAuthHeaders,
    drm: metadata.drm,
    manifest: metadata.manifest,
    time: metadata.time,
  }, state.nowPlaying || {}, {}, metadata.siteMemory || {});
  if (policy && policy.gated) {
    const kind = isInitSegment(url) ? "segment-init" : "junk";
    return { score: -Infinity, kind, audioUrl: null, manifestInfo: null, frameId, reasons: policy.reasons, gated: true };
  }
  const legacy = legacyScoreStreamCandidate(url, headers, tabId, allVideos, audioStreams, frameId);
  const promotion = Number.isFinite(legacy.score)
    ? qualityPromotionBonus(state, url, metadata, allVideos)
    : 0;
  const scored = !policy || !Number.isFinite(legacy.score)
    ? legacy
    : {
      ...legacy,
      score: legacy.score + policy.score * POLICY_SCORE_SCALE,
      reasons: policy.reasons,
      staticScore: policy.score,
      gated: false,
    };
  if (!promotion) return scored;
  return {
    ...scored,
    score: scored.score + promotion,
    qualityPromoted: true,
    reasons: [...(scored.reasons || []), "quality promotion"],
  };
}

function legacyScoreStreamCandidate(url, headers, tabId, allVideos = [], audioStreams = [], frameId = null) {
  if (!url) return { score: -Infinity, kind: "unknown", audioUrl: null, manifestInfo: null, frameId: null };

  const u = url.toLowerCase();
  const classification = classifyStreamCandidate(url, headers);
  let score = 0;
  let kind = "unknown";
  const audioUrl = null;
  const manifestInfo = null;

  if (AD_RE.test(url) || PIXEL_RE.test(url)) return { score: -Infinity, kind: "junk", audioUrl: null, manifestInfo: null, frameId: null };
  if (isInitSegment(url)) return { score: -Infinity, kind: "segment-init", audioUrl: null, manifestInfo: null, frameId: null };
  if (SEGMENT_HOST_RE.test(url) && !/\.m3u8/i.test(url)) return { score: -Infinity, kind: "segment", audioUrl: null, manifestInfo: null, frameId: null };
  if (CHUNK_RE.test(url) && !VIDEO_RE.test(url)) return { score: -Infinity, kind: "chunk", audioUrl: null, manifestInfo: null, frameId: null };
  if (/\.ts(?:$|[?#])/i.test(url) && !/\.m3u8/i.test(url)) return { score: -Infinity, kind: "segment", audioUrl: null, manifestInfo: null, frameId: null };

  if (classification === "unknown" && isYtdlPage(url)) {
    return { score: SCORE_YTDLP, kind: "ytdlp", audioUrl: null, manifestInfo: null, frameId: null };
  }

  if (classification === "audio" || isAudioPlaylistUrl(u) || PROXY_AUDIO_RE.test(u)) {
    return { score: 100, kind: "hls-audio-only", audioUrl: null, manifestInfo: null, frameId: frameId };
  }

  const liveBonus = hasLiveTraffic(tabId, url) ? LIVE_SIGNAL_SCORE : 0;

  if (PROXY_VIDEO_RE.test(u)) {
    const r = scoreVideoOnly(url, u, frameId, allVideos, audioStreams, SCORE_HLS_MASTER + PROXY_PENALTY);
    return { score: r.score + liveBonus, kind: r.kind, audioUrl: r.audioUrl, manifestInfo: null, frameId: frameId };
  }

  if (classification === "hls") {
    const r = scoreVideoOnly(url, u, frameId, allVideos, audioStreams, 500);
    return { score: r.score + liveBonus, kind: r.kind, audioUrl: r.audioUrl, manifestInfo: null, frameId: frameId };
  }

  if (classification === "dash") {
    kind = "dash";
    score += SCORE_DASH_MPD;

    if (/(2160|4k|uhd)/i.test(u)) score += 400;
    else if (/(1440|2k|qhd)/i.test(u)) score += 300;
    else if (/(1080|fhd)/i.test(u)) score += 300;
    else if (/(720|hd)/i.test(u)) score += 200;
    // A DASH/progressive capture can be video-only too (a .mpd video adaptation
    // beside a separate audio one, or a video-only .mp4 beside an .m4a), so pair
    // the captured sibling and keep frameId instead of discarding both.
    const paired = pairedAudioFor(url, frameId, allVideos, audioStreams);
    return { score, kind, audioUrl: paired ? paired.url : null, manifestInfo: null, frameId };
  }

  if (classification === "progressive") {
    kind = "progressive";
    score += SCORE_PROGRESSIVE;

    if (/(2160|4k|uhd)/i.test(u)) score += 400;
    else if (/(1440|2k|qhd)/i.test(u)) score += 300
    else if (/(1080|fhd)/i.test(u)) score += 300;
    else if (/(720|hd)/i.test(u)) score += 200;
    // A DASH/progressive capture can be video-only too (a .mpd video adaptation
    // beside a separate audio one, or a video-only .mp4 beside an .m4a), so pair
    // the captured sibling and keep frameId instead of discarding both.
    const paired = pairedAudioFor(url, frameId, allVideos, audioStreams);
    return { score, kind, audioUrl: paired ? paired.url : null, manifestInfo: null, frameId };
  }

  return { score, kind, audioUrl, manifestInfo, frameId };
}

const livenessCache = new Map();
// A liveness verdict is a snapshot of one moment: a signed manifest that
// answered 206 ten minutes ago (or an hour ago, in a long-lived worker) may be
// a 403 now. Expiring the cache keeps repair rungs honest.
const LIVENESS_CACHE_TTL_MS = 30_000;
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
      const cached = livenessCache.get(url);
      if (cached && Date.now() - Number(cached.cachedAt || 0) <= LIVENESS_CACHE_TTL_MS) {
        results.set(url, { url, ...cached });
        continue;
      }
      livenessCache.delete(url);
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), LIVENESS_PROBE_TIMEOUT_MS);
      try {
        const headers = { "Accept": "*/*" };
        for (const [name, value] of Object.entries(candidate.headers || {})) {
          if (/^(accept|range|authorization|x-[\w-]+)$/i.test(name) && typeof value === "string") headers[name] = value;
          else if (/^user-agent$/i.test(name) && typeof value === "string") headers["User-Agent"] = value;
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
        livenessCache.set(url, { ...result, cachedAt: Date.now() });
        results.set(url, { url, ...result });
      } catch (e) {
        const result = { status: 0, verified: false, error: String(e) };
        livenessCache.set(url, { ...result, cachedAt: Date.now() });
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
    // skipPreLaunchProbe covers both signed manifests and rungs verify already
    // proved playable, so neither spends another round trip on the click path.
    .filter(c => c && c.url && !skipPreLaunchProbe(c) && (c.kind === "hls-master" || c.kind === "hls-video-only" || c.kind === "dash" || c.kind === "progressive" || c.url.includes(".m3u8") || c.url.includes(".mpd") || c.url.includes(".mp4") || c.url.includes(".mkv") || c.url.includes(".webm")))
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
  if (isRejectedSchemeUrl(url) || AD_RE.test(url) || PIXEL_RE.test(url) || isNonMediaAssetUrl(url)) return true;
  if (isInitSegment(url)) return true;
  const trustedYoutubeMedia = details &&
    (details.source === "youtube-extracted" || details.type === "youtube-extracted") && isYoutubeMediaUrl(url);
  if (SEGMENT_HOST_RE.test(url) && !/\.m3u8/i.test(url) && !trustedYoutubeMedia) return true;
  if (CHUNK_RE.test(url) && !VIDEO_RE.test(url)) return true;
  if (/\.ts(?:$|[?#])/i.test(url) && !/\.m3u8/i.test(url)) return true;
  if (details && /^(?:image|font|stylesheet|script|ping)$/i.test(String(details.type || ""))) return true;
  return false;
}

// BackfillStreamHeaders synthesizes exactly Origin/Referer/User-Agent when a
// capture (MAIN-world hook, restored session) had none, so those three alone do
// not prove the browser made a request. Anything beyond them, or an observed
// 2xx/3xx response, does.
const BACKFILLED_ONLY_HEADERS = new Set(["origin", "referer", "user-agent", "useragent"]);

function realHeaderCount(headers) {
  if (!headers || typeof headers !== "object") return 0;
  return Object.entries(headers).filter(([name, value]) =>
    typeof value === "string" && value.length > 0 && !BACKFILLED_ONLY_HEADERS.has(String(name).toLowerCase())
  ).length;
}

// The richer header set wins; the other map only fills keys it is missing, so
// neither a fresh capture nor the browser's own values are ever replaced by
// synthesized defaults.
function mergeCapturedHeaders(previous, incoming) {
  const prev = previous && typeof previous === "object" ? requestHeaderMap(previous) : null;
  const next = incoming && typeof incoming === "object" ? requestHeaderMap(incoming) : null;
  if (!prev) return next || {};
  if (!next) return prev;
  const [base, extra] = realHeaderCount(next) >= realHeaderCount(prev) ? [next, prev] : [prev, next];
  const merged = { ...base };
  for (const [name, value] of Object.entries(extra)) {
    if (!(name in merged) && typeof value === "string" && value) merged[name] = value;
  }
  return merged;
}

function upsert(list, item, keyFn) {
  const key = keyFn(item);
  const idx = list.findIndex((x) => keyFn(x) === key);
  if (idx >= 0) {
    // Keep a candidate's identity stable as repeated frame scans refresh its
    // URL metadata. A changing id defeats the prewarm debounce and restarts
    // the paused standby load on every scan.
    const previous = list[idx];
    const sameUrl = item.url === previous.url;
    const merged = { ...previous, ...item, id: previous.id || item.id };
    if (!sameUrl) {
      // Same path, different query: the token rotated, or the page switched to
      // another quality rung. Nothing learned about the old URL may survive the
      // swap, or the new rung inherits a verified/playUrl verdict it never had.
      delete merged.manifestInfo;
      delete merged.playUrl;
      delete merged.preResolvedAt;
      delete merged.qualities;
      delete merged.isVerifiedMaster;
      delete merged.isMuxedMaster;
      delete merged.audioHeaders;
      merged.verified = item.verified === true;
      merged.audioUrl = item.audioUrl || null;
    }
    if (item.frameId == null && previous.frameId != null) merged.frameId = previous.frameId;
    // A later MAIN-world/restored scan re-adds the same URL with only the
    // backfilled trio and no response; plain spreading let it erase the real
    // webRequest capture (13 headers, status 200) that proves the URL works.
    const keepPreviousHeaders = !item.response && Boolean(previous.response) &&
      realHeaderCount(item.headers) <= realHeaderCount(previous.headers);
    merged.headers = keepPreviousHeaders
      ? mergeCapturedHeaders(item.headers, previous.headers)
      : mergeCapturedHeaders(previous.headers, item.headers);
    if (!item.response && previous.response) merged.response = previous.response;
    if (sameUrl) {
      if (item.verified !== true && previous.verified === true) merged.verified = true;
      if (!item.audioUrl && previous.audioUrl) merged.audioUrl = previous.audioUrl;
      if (!item.audioHeaders && previous.audioHeaders) merged.audioHeaders = previous.audioHeaders;
    }
    list[idx] = merged;
    return;
  }
  if (list.length >= MAX_STREAMS_PER_TAB) {
    list.shift();
  }
  list.push(item);
}

function capCandidates(state) {
  const lists = [state.videos, state.audioStreams];
  while (lists.reduce((total, list) => total + list.length, 0) > MAX_CANDIDATES_PER_TAB) {
    let oldest = null;
    for (const list of lists) {
      for (let index = 0; index < list.length; index++) {
        if (!oldest || Number(list[index].time || 0) < Number(oldest.item.time || 0)) {
          oldest = { list, index, item: list[index] };
        }
      }
    }
    if (!oldest) return;
    oldest.list.splice(oldest.index, 1);
  }
}

function logCapturedCandidate(candidate) {
  if (!console || typeof console.debug !== "function") return;
  const nowPlaying = diagnosticNowPlaying(candidate.nowPlaying);
  console.debug("[Enhanced MPV] captured candidate", { kind: candidate.kind, nowPlaying });
}

function addVideo(tabId, url, extra) {
  const extractedYoutubeMedia = extra && extra.type === "youtube-extracted" && isYoutubeMediaUrl(url);
  const classification = (extra && extra.classification) || classifyStreamCandidate(url, extra && extra.responseHeaders);
  if (classification === "segment-init" || isInitSegment(url)) return;
  if (!["hls", "dash", "progressive", "audio"].includes(classification) && !VIDEO_RE.test(url) && !extractedYoutubeMedia) return;
  if (isProbeNoise(url) || isJunkVideo(url, extra)) return;
  const state = getState(tabId);
  const normalizedUrl = String(url || "").split("?")[0];
  if (state.adUrls && state.adUrls.has(normalizedUrl)) return;
  const rawContentLength = headerValue(extra && extra.responseHeaders, "content-length")
    || headerValue(extra && extra.response && extra.response.headers, "content-length");
  const contentLength = Number(rawContentLength || 0);
  if (classification === "progressive" && contentLength > 0 && contentLength < 256 * 1024 && !(extra && extra.playing)) return;
  const requestHeaders = state.requestHeaders.get(url) || {};
  const merged = Object.keys(requestHeaders).length
    ? mergeCapturedHeaders(extra && extra.headers, requestHeaders)
    : { ...(extra && extra.headers ? extra.headers : {}) };
  const headers = requestHeaderMap(backfillStreamHeaders(
    merged, url,
    (extra && (extra.frameUrl || extra.documentUrl)) || "",
    (state.page && state.page.url) || "",
  ));
  const frameId = captureFrameId(extra);
  schedulePrepareHint(tabId);

  const streamScore = extractedYoutubeMedia
    ? {
      score: SCORE_PROGRESSIVE + Math.min(Number(extra.height) || 0, 2160) +
        Math.min((Number(extra.bitrate) || 0) / 10000, 500) +
        qualityPromotionBonus(state, url, { height: extra && extra.height }, state.videos),
      kind: "youtube-extracted",
      audioUrl: null,
    }
    : scoreStreamCandidate(url, { ...headers, ...(extra?.response?.headers || {}), ...(extra?.responseHeaders || {}) }, tabId, state.videos, state.audioStreams, frameId, {
      response: extra && extra.response,
      status: extra && extra.response && extra.response.status,
      duration: extra && extra.duration,
      width: extra && extra.width,
      height: extra && extra.height,
      bandwidth: extra && extra.bitrate,
      evidence: extra && extra.evidence,
      playing: extra && extra.playing,
      liveOnly: extra && extra.liveOnly,
      requiresAuthHeaders: extra && extra.requiresAuthHeaders,
      drm: extra && extra.drm,
      manifest: extra && extra.manifest,
      siteMemory: siteMemoryFor(url),
      time: Date.now(),
    });
  const { score, kind, audioUrl, reasons = [] } = streamScore;
  if (kind === "junk") return;

  if (kind === "hls-audio-only" || kind === "audio" || classification === "audio") {
    upsert(state.audioStreams, {
      url,
      type: "audio",
      kind: kind === "audio" ? "audio" : "hls-audio-only",
      classification,
      score,
      time: Date.now(),
      headers,
      frameId,
      // An audio sibling belongs to the quality epoch that discovered it; a
      // later switch makes it a candidate for recovery, not a pairing answer.
      qualityEpoch: Number(state.qualityEpoch) || 0,
      reasons,
    }, (a) => a.url.split("?")[0]);
    capCandidates(state);
    state.audioStreams.sort((a, b) => b.score - a.score);
    for (const v of state.videos) {
      if (needsAudioPairing(v)) {
        rekindleAudioPairing(tabId, v.url);
      }
    }
    maybeHotAttachAudio(tabId);
    persist(tabId);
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
    request: state.requestMeta.get(url) || null,
    response: extra && extra.response ? extra.response : null,
    classification,
    nowPlaying: state.nowPlaying || null,
    reasons,
  };
  if (extractedYoutubeMedia) {
    videoItem.height = Number(extra.height) || 0;
    videoItem.youtubeId = extra.youtubeId || "";
    videoItem.audioUrl = extra.audioUrl || null;
    videoItem.width = Number(extra.width) || 0;
    videoItem.bitrate = Number(extra.bitrate) || 0;
    videoItem.isVideoOnly = extra.isVideoOnly === true;
    videoItem.audioTrack = normalizeAudioTrack(extra.audioTrack);
  }
  if (extra && extra.isVideoOnly === true) videoItem.isVideoOnly = true;
  if (extra && typeof extra.language === "string" && extra.language) videoItem.language = extra.language;
  if (extra && typeof extra.name === "string" && extra.name) videoItem.name = extra.name;
  if (extra && Number.isFinite(Number(extra.currentTime))) videoItem.currentTime = Number(extra.currentTime);
  if (extra && Number.isFinite(Number(extra.duration))) videoItem.duration = Number(extra.duration);
  upsert(state.videos, videoItem, (v) => v.type === "youtube-extracted" ? v.url : v.url.split("?")[0]);
  capCandidates(state);
  state.videos.sort((a, b) => b.score - a.score);
  logCapturedCandidate(videoItem);

  persist(tabId);

  // Liveness enhancement is an autonomous network probe: only under intent.
  void (async () => {
    try {
      const decision = await intentDecision(tabId);
      if (!decision.extract) return;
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

  // A YouTube extracted stream pairs its language tracks itself; recovery is
  // HLS-sibling oriented and would re-score the googlevideo URL as a segment.
  if (!audioUrl && !extractedYoutubeMedia &&
      isSplitAudioEligibleVideo(videoItem, state.audioStreams, state.videos)) {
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
  // webRequest captures lowercase every header name, so `headers.userAgent`
  // parsed as the browser default long after the real UA had been dropped.
  const userAgent = (headers && (headers.userAgent || headers["user-agent"])) || navigator.userAgent;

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
          "User-Agent": userAgent,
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
              "User-Agent": userAgent,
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
                      "User-Agent": userAgent,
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
                  "User-Agent": userAgent,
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

const SUB_THUMBNAIL_RE = /(?:^|[/?_.-])(?:thumbs?|thumbnails?|storyboard|sprites?|bif)(?:$|[/?_.-])/i;
const SUB_IGNORED_KINDS = new Set(["metadata", "chapters", "descriptions", "thumbnails"]);

// A plain sidecar path identifies one track, but every YouTube timedtext
// rendition shares /api/timedtext and differs only by query. Key those by
// language/kind/format so 16 caption tracks do not collapse into one.
function subtitleStorageKey(url) {
  if (SUB_RE.test(url)) return url.split("?")[0];
  try {
    const parsed = new URL(url);
    const parts = ["lang", "tlang", "kind", "fmt"]
      .map((name) => parsed.searchParams.get(name))
      .filter(Boolean);
    if (parts.length) return parsed.origin + parsed.pathname + "?" + parts.join("&");
  } catch {
    // Fall back to the path-only key for relative or malformed URLs.
  }
  return url.split("?")[0];
}

let preferredLanguages = ["eng", "spa"];

function subtitleLanguage(value) {
  const code = String(value || "").toLowerCase().split(/[-_]/)[0];
  if (!code || code === "und") return "";
  // Intl also canonicalizes ISO 639-2 preferences to HTML language codes.
  try { return new Intl.Locale(code).language; } catch { return code; }
}

function orderedSubtitles(state, selectedUrl, player) {
  const now = state.nowPlaying;
  const frameId = captureFrameId(player) ?? captureFrameId(now);
  const local = frameId === captureFrameId(now);
  const showing = player?.caption ?? (local ? now?.caption : null);
  const language = subtitleLanguage(showing?.language || (local && now?.subLang));
  const preferred = preferredLanguages.map(subtitleLanguage);
  const tracks = (state.subs || []).slice();
  if (showing && frameId !== null) {
    const url = showing.url || ("blob:empv-text/" + frameId);
    const matching = tracks.findIndex((track) => track.url === url);
    if (matching >= 0) tracks[matching] = { ...tracks[matching], frameId };
    else if (showing.url || player?.src || now?.playerSrc) {
      tracks.push({ url, language: showing.language, label: showing.label, kind: "captions", frameId,
        ...(!showing.url ? { playerSrc: player?.src || now.playerSrc } : {}) });
    }
  }
  return tracks.map((track) => {
    const code = subtitleLanguage(track.language);
    const sameFrame = frameId === null || track.frameId === frameId;
    const active = sameFrame && (showing ? (showing.url ? track.url === showing.url : Boolean(track.playerSrc))
      : (track.active || Boolean(language && code === language)));
    const automatic = Boolean(track.automatic || /auto[- ]?generated|automatic captions/i.test(track.label));
    const pref = code ? preferred.indexOf(code) : -1;
    return { ...track, active: Boolean(active), automatic, preferred: pref,
      rank: [track.url === selectedUrl, active, sameFrame, pref >= 0, -pref, !automatic, Boolean(code || track.label)] };
  }).sort((a, b) => {
    for (let i = 0; i < a.rank.length; i++) {
      const diff = Number(b.rank[i]) - Number(a.rank[i]);
      if (diff) return diff;
    }
    return 0;
  }).map((track) => { delete track.rank; return track; });
}

function addSub(tabId, url, extra) {
  const fmtMatch = SUB_FMT_KIND_RE.exec(url);
  if (!SUB_RE.test(url) && !SUB_FMT_RE.test(url) && !/ttml|dfxp/i.test(url) &&
      !/^(subtitles|captions)$/i.test(extra?.kind || "")) return;
  if (AD_RE.test(url) || SUB_THUMBNAIL_RE.test(url)) return;
  const trackKind = extra && typeof extra.kind === "string" ? extra.kind.toLowerCase() : "";
  if (trackKind && SUB_IGNORED_KINDS.has(trackKind)) return;
  const state = getState(tabId);
  const key = subtitleStorageKey(url);
  const prev = (state.subs || []).find((s) => s && subtitleStorageKey(s.url) === key) || null;
  const rawLang = (extra && extra.language)
    ? String(extra.language).trim()
    : guessLang(url, extra && extra.headers);
  const rawLabel = (extra && extra.label) ? String(extra.label).trim() : "";
  // A later page scan can report the same sidecar as "und" or with no label.
  // That is missing metadata, not a correction: keep what the track element
  // already told us instead of losing the language the planner ranks on.
  const language = (prev && prev.language && prev.language.toLowerCase() !== "und" &&
      (!rawLang || rawLang.toLowerCase() === "und"))
    ? prev.language
    : (rawLang || "und");
  const label = (!rawLabel && prev && prev.label) ? prev.label : rawLabel;
  upsert(state.subs, {
    url,
    language,
    label,
    ...(captureFrameId(extra) !== null ? { frameId: extra.frameId } : {}),
    ...(typeof extra?.active === "boolean" ? { active: extra.active } : {}),
    ...(typeof extra?.automatic === "boolean" ? { automatic: extra.automatic } : {}),
    ...(extra?.frameUrl ? { frameUrl: extra.frameUrl } : {}),
    ...(state.requestHeaders.has(url) ? { headers: requestHeaderMap(state.requestHeaders.get(url)) } : {}),
    kind: ((url.match(SUB_RE) || [, (fmtMatch && fmtMatch[1]) || "vtt"])[1] || "vtt").toLowerCase(),
  }, (s) => subtitleStorageKey(s.url));
  persist(tabId);
  if (activeLateSubtitleWatch && Number.isInteger(extra?.frameId)) {
    void dispatchLateSubtitles(tabId, extra.frameId);
  }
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
    if (details.type === "sub_frame" && Number.isInteger(details.frameId) &&
        Number.isFinite(details.timeStamp)) {
      const node = frameGraphNode(getState(details.tabId), details.frameId);
      node.mediaTitle = null;
      node.youtubeTitle = null;
      node.previousTitleDocument = node.titleCapture?.documentStartedAt || node.previousTitleDocument;
      node.titleNavigationAt = Math.floor(details.timeStamp);
      node.updatedAt = Date.now();
      void persist(details.tabId);
    }
    if (!CAPTURE_HINT_RE.test(details.url) && !looksLikeSegmentPath(details.tabId, details.url)) return;
    const url = details.url;
    const state = getState(details.tabId);
    touchFrameGraph(state, details);
    const requestHeaders = state.requestHeaders.get(url) || {};
    recordSegmentEvidence(details.tabId, url, { requestHeaders }, details.frameId);
    if (VIDEO_RE.test(url)) addVideo(details.tabId, url, { ...details, headers: requestHeaders });
    if (AUDIO_RE.test(url)) addAudioStream(details.tabId, url, details);
    if (SUB_RE.test(url)) addSub(details.tabId, url, details);
  },
  { urls: ["<all_urls>"] }
);

(chrome.webRequest.onSendHeaders || chrome.webRequest.onBeforeSendHeaders).addListener(
  (details) => {
    if (details.tabId < 0) return;
    captureRequestMetadata(details.tabId, details);
    schedulePersist(details.tabId);
  },
  { urls: ["<all_urls>"] },
  ["requestHeaders", "extraHeaders"]
);

chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    if (details.tabId < 0) return;
    const hasMediaContentType = (details.responseHeaders || []).some((h) =>
      h && /^content-type$/i.test(h.name || "") &&
      /^(?:video|audio)\/|mpegurl|dash\+xml|text\/vtt|application\/(?:ttml|x-subrip)|subtitle/i.test(h.value || ""));
    if (!CAPTURE_HINT_RE.test(details.url) && !looksLikeSegmentPath(details.tabId, details.url) &&
        !hasMediaContentType) return;
    const response = captureResponseMetadata(details);
    const headers = response.headers;
    const url = details.url;
    const classification = classifyStreamCandidate(url, headers);
    const state = getState(details.tabId);
    touchFrameGraph(state, details);
    const requestHeaders = state.requestHeaders.get(url) || {};
    recordSegmentEvidence(details.tabId, url, { requestHeaders, responseHeaders: headers }, details.frameId);
    recordChildReadObservation(details.tabId, url, response, details.frameId);
    if (["hls", "dash", "progressive", "audio"].includes(classification)) {
      addVideo(details.tabId, url, { ...details, classification, response, responseHeaders: headers, headers: requestHeaders });
      if (classification === "hls" && details.tabId > 0 && !skipPreLaunchProbe({ url, headers: requestHeaders, response })) {
        const state = getState(details.tabId);
        const requestHeaders = state.requestHeaders.get(url) || {};
        const pageUrl = state.page.url || url;
        const origin = requestHeaders.origin || (() => { try { return new URL(pageUrl).origin; } catch { return ""; } })();
        void intentDecision(details.tabId).then((decision) => {
          if (!decision.extract) return null;
          return resolveAndVerifyM3U8(details.tabId, url, {
            referer: requestHeaders.referer || pageUrl,
            origin,
            userAgent: requestHeaders["user-agent"] || requestHeaders.userAgent || navigator.userAgent,
            cookie: requestHeaders.cookie || state.cookies,
          });
        }).then((result) => {
          if (result && result.verified) {
            const videoIdx = state.videos.findIndex(v => v.url.split("?")[0] === url.split("?")[0]);
            if (videoIdx >= 0) {
              const isMaster = !!(result.manifestInfo && result.manifestInfo.isMaster);
              const isMuxed = !!(result.manifestInfo && result.manifestInfo.isMuxed === true);
              const previous = state.videos[videoIdx];
              state.videos[videoIdx] = {
                ...previous,
                url: isMaster ? previous.url : result.url,
                ...(isMaster ? {
                  kind: "hls-master",
                  isVerifiedMaster: true,
                  isMuxedMaster: result.manifestInfo.isMuxed,
                  audioUrl: isMuxed ? null : (previous.audioUrl || null),
                  score: Math.max(previous.score || 0, result.manifestInfo.isMuxed ? SCORE_MUXED_MASTER : SCORE_HLS_MASTER),
                } : {}),
                verified: true,
                relayReady: true,
                manifestInfo: result.manifestInfo,
                headers: requestHeaderMap({ ...previous.headers, ...result.headers }),
              };
              state.videos.sort((a, b) => b.score - a.score);
              persist(details.tabId);
            }
          }
          const info = result && result.manifestInfo;
          if (info && !info.isMaster) demoteRootManifestCandidate(details.tabId, url);
          if (info && !info.hasAudio) {
            const entry = state.videos.find(v => v.url.split("?")[0] === url.split("?")[0]);
            rekindleAudioPairing(details.tabId, url);
            if ((state.audioStreams || []).length === 0) {
              void ensureAudioRecovery(details.tabId, url, (entry && entry.headers) || {}, entry && entry.frameId);
            }
          }
        }).catch(() => {
        });
      }
    }
    if (classification === "subtitle") {
      addSub(details.tabId, url, { headers, kind: "subtitles", frameId: details.frameId, frameUrl: details.documentUrl });
    }
  },
  { urls: ["<all_urls>"] },
  ["responseHeaders"]
);

function knownPlayerArchetype(value) {
  return globalThis.EnhancedMpvTaxonomy?.PLAYER_ARCHETYPES.includes(value) ? value : "unknown";
}

function capturedPlayerArchetype(state, video) {
  if (!video?.url) return "unknown";
  const node = frameGraphFor(state, video.frameId ?? 0);
  const evidence = node?.engines?.get(video.url.split("?")[0]);
  if (evidence && Date.now() - evidence.at <= FRAME_GRAPH_TTL_MS) return evidence.engine;
  return ownsCapturedMedia(node, video) ? knownPlayerArchetype(node.mediaTitle.engine) : "unknown";
}

function applyPlayerGraphs(tabId, graphs, frameId) {
  if (!Array.isArray(graphs) || !graphs.length) return;
  const state = getState(tabId);
  for (const g of graphs) {
    if (!g || typeof g !== "object") continue;
    const levels = Array.isArray(g.levels) ? g.levels : [];
    const audioTracks = Array.isArray(g.audioTracks) ? g.audioTracks : [];
    const subtitleTracks = Array.isArray(g.subtitleTracks) ? g.subtitleTracks : [];
    const activeLevel = levels.find((l) => l && l.active) || levels[0] || null;
    const activeAudio = audioTracks.find((a) => a && a.active && a.url) || audioTracks.find((a) => a && a.url) || null;
    const hasEmbeddedAudio = levels.some((l) => l && l.audioCodec) && audioTracks.length === 0;
    const reportedEngine = g.engine === "hls.js" ? "hls-js" : g.engine === "dash.js" ? "dash-js" : g.engine;
    const engine = knownPlayerArchetype(reportedEngine);
    if (engine !== "unknown") {
      const node = touchFrameGraph(state, { frameId: frameId ?? 0 });
      if (node) {
        const engines = node.engines ||= new Map();
        for (const url of [g.masterUrl, activeLevel?.url, ...levels.slice(0, 16).map((level) => level?.url)]) {
          if (typeof url !== "string" || url.length > 4096 || !/^https?:\/\//i.test(url)) continue;
          const key = url.split("?")[0];
          engines.delete(key);
          engines.set(key, { engine, at: Date.now() });
          if (engines.size > 24) engines.delete(engines.keys().next().value);
        }
      }
    }
    if (g.masterUrl && /^https?:\/\//i.test(g.masterUrl)) {
      const masterKind = g.engine === "shaka" && /\.mpd(?:$|[?#])/i.test(g.masterUrl) ? "dash" : "hls-master";
      addVideo(tabId, g.masterUrl, {
        type: "player-graph",
        frameId,
        kind: masterKind,
        verified: true,
        isMuxedMaster: hasEmbeddedAudio,
        score: hasEmbeddedAudio ? SCORE_MUXED_MASTER : SCORE_HLS_MASTER + 500,
        ...(activeAudio && !hasEmbeddedAudio ? { audioUrl: activeAudio.url } : {}),
      });
      const masterIdx = (state.videos || []).findIndex(
        (v) => v && v.url && v.url.split("?")[0] === g.masterUrl.split("?")[0]
      );
      if (masterIdx >= 0) {
        const master = state.videos[masterIdx];
        master.kind = masterKind;
        master.verified = true;
        master.isVerifiedMaster = true;
        if (hasEmbeddedAudio) master.isMuxedMaster = true;
        master.score = Math.max(
          Number(master.score) || 0,
          hasEmbeddedAudio ? SCORE_MUXED_MASTER : SCORE_HLS_MASTER + 500
        );
        if (activeAudio && !hasEmbeddedAudio && !master.audioUrl) master.audioUrl = activeAudio.url;
      }
    }
    if (activeAudio && activeAudio.url) {
      addAudioStream(tabId, activeAudio.url, {
        frameId,
        language: activeAudio.lang || "",
        name: activeAudio.name || "",
      });
      if (activeLevel && activeLevel.url) {
        const lvl = (state.videos || []).find(
          (v) => v && v.url && v.url.split("?")[0] === activeLevel.url.split("?")[0]
        );
        if (lvl && !lvl.audioUrl) lvl.audioUrl = activeAudio.url;
      }
    }
    for (const sub of subtitleTracks) {
      if (sub && sub.url) {
        addSub(tabId, sub.url, { language: sub.lang || "", label: sub.name || "", kind: "subtitles", frameId });
      }
    }
  }
  if (Array.isArray(state.videos)) state.videos.sort((a, b) => (Number(b.score) || 0) - (Number(a.score) || 0));
  void persist(tabId);
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === "mseChunk") {
    const tabId = sender && sender.tab && Number.isInteger(sender.tab.id) ? sender.tab.id : null;
    const entry = tabId != null ? activeMseTabs.get(tabId) : null;
    const active = entry && typeof msg.dataBase64 === "string" && Number.isInteger(entry.frameId) &&
      sender.frameId === entry.frameId &&
      (!entry.attemptId || msg.attemptId === entry.attemptId);
    const chunk = {
      kind: msg.kind === "audio" ? "audio" : "video", dataBase64: msg.dataBase64,
      attemptId: msg.attemptId, append: msg.append, index: msg.index, count: msg.count,
    };
    sendResponse({ ok: Boolean(active && forwardMseChunk(entry, chunk)) });
    return false;
  }
  if (msg.type === "getStatus") {
    // WP-18: the observed snapshot for this tab's launch, or null when it
    // is stale (>3500 ms: controls stay disabled until resynchronized).
    sendResponse(bridgeStatusFor(msg.tabId));
    return false;
  }
  if (msg.type === "bridgeIntent") {
    // WP-21: content intents only from the exact owned parked frame with
    // matching document identity, owner id and revision. The worker fills
    // the host identity fields; page-synthetic events never reach here.
    const intentTabId = sender && sender.tab && Number.isInteger(sender.tab.id)
      ? sender.tab.id : null;
    const owner = intentTabId != null ? returnOwners.get(intentTabId) : null;
    const intentOk = Boolean(owner && intentTabId != null &&
      sender.frameId === owner.frameId &&
      msg.id === owner.id && msg.doc === owner.doc && msg.route === owner.route &&
      Number.isSafeInteger(Number(msg.revision)) &&
      typeof msg.op === "string" && ("value" in msg));
    if (!intentOk) {
      sendResponse({ ok: false, code: "BAD_MESSAGE", data: null });
      return;
    }
    // WP-22/WP-23: an uncertain finish keeps the element muted; the explicit
    // Resume here intent is the user takeover that confirms it locally.
    if (msg.op === "return" && msg.value === null) {
      const resumeOwner = returnOwners.get(intentTabId);
      if (resumeOwner?.returnUncertain === true) {
        void (async () => {
          const confirmed = await confirmUncertainOwner(intentTabId, resumeOwner);
          sendResponse(confirmed
            ? { ok: true, code: "OK", data: { state: bridgeStateCache?.state || null } }
            : { ok: false, code: "RETURN_UNCERTAIN", data: null });
        })();
        return true;
      }
    }
    void runBridgeControl({
      tabId: intentTabId,
      requestId: typeof msg.requestId === "string" &&
        /^[A-Za-z0-9._:-]{1,64}$/.test(msg.requestId) ? msg.requestId : generateId(),
      revision: Number(msg.revision),
      op: msg.op,
      value: msg.value,
    }).then((result) => sendResponse(result));
    return true;
  }
  const tabId = sender.tab ? sender.tab.id : msg.tabId;
  (async () => {
    if (msg.type === "cancelPlaybackHandoff") {
      const owner = pendingHandoffs.get(tabId);
      if (owner?.id === msg.id && owner.frameId === sender.frameId) owner.release("cancel");
      const relayEntry = activeMseTabs.get(tabId);
      if (relayEntry && relayEntry.frameId === sender.frameId) {
        relayEntry.queue?.close(msg.reason === "clock" || msg.code === "MSE_CLOCK" ? "MSE_CLOCK" : undefined);
      }
      sendResponse({ ok: true }); return;
    }
    if (msg.type === "lateSubtitleWatchEnded") {
      const watch = activeLateSubtitleWatch;
      if (watch && watch.id === msg.watchId && watch.tabId === tabId && watch.frameId === sender.frameId) {
        cancelLateSubtitleWatch(watch);
      }
      sendResponse({ ok: true }); return;
    }
    if (msg.type === "lateSubtitleCapture") {
      const watch = activeLateSubtitleWatch;
      if (!watch || watch.cancelled || msg.watchId !== watch.id || watch.tabId !== tabId ||
          watch.frameId !== sender.frameId || Date.now() > watch.expiresAt) {
        sendResponse({ ok: true, ignored: true }); return;
      }
      const state = getState(tabId);
      if (!acceptMediaCapture(state, msg, sender, "tracks")) {
        sendResponse({ ok: true, ignored: true }); return;
      }
      for (const track of (Array.isArray(msg.tracks) ? msg.tracks : []).slice(0, 20)) {
        if (!track || typeof track.src !== "string") continue;
        addSub(tabId, track.src, {
          language: track.srclang || track.language || "",
          label: track.label || track.name || "",
          kind: track.kind || "subtitles",
          frameId: sender.frameId,
          frameUrl: sender.url || "",
        });
      }
      applyPlayerGraphs(tabId, msg.playerGraphs, sender.frameId);
      void dispatchLateSubtitles(tabId, sender.frameId);
      sendResponse({ ok: true }); return;
    }
    if (msg.type === "tracks") {
      const state = getState(tabId);
      if (!acceptMediaCapture(state, msg, sender, "tracks")) {
        sendResponse({ ok: true, ignored: true }); return;
      }
      observePlayback(state, msg.nowPlaying, sender);
      if (msg.nowPlaying?.paused === false && isYoutubeVideoPage(sender.tab?.url)) {
        scheduleYoutubePrewarm(tabId, state, sender.tab.url);
      }
      if (msg.page && (sender.frameId ?? 0) === 0) {
        state.page = {
          ...state.page,
          title: meaningfulMediaTitle(msg.page.title),
          url: msg.page.url || state.page.url,
        };
      }
      for (const t of msg.tracks || []) {
        addSub(tabId, t.src, { language: t.srclang, label: t.label, kind: t.kind,
          frameId: sender.frameId ?? 0, frameUrl: sender.url || msg.page?.url });
      }
      if (Array.isArray(msg.adUrls) && msg.adUrls.length) {
        if (!state.adUrls) state.adUrls = new Set();
        for (const u of msg.adUrls) {
          const normalized = String(u || "").split("?")[0];
          if (normalized) state.adUrls.add(normalized);
        }
        state.videos = (state.videos || []).filter((v) => {
          if (!v || !state.adUrls.has(String(v.url || "").split("?")[0])) return true;
          v.isAd = true;
          return false;
        });
      }
      for (const v of msg.videos || []) {
        if (v.src) addVideo(tabId, v.src, { type: "media", frameId: sender.frameId ?? v.frameId, currentTime: v.currentTime, duration: v.duration });
      }
      if (msg.pageResources && Array.isArray(msg.pageResources)) {
        if ((sender.frameId ?? 0) === 0) state.pageResources = msg.pageResources;
        for (const res of msg.pageResources) {
          if (res.type === "manifest") {
            addVideo(tabId, res.url, { type: "performance", frameId: sender.frameId });
          } else if (res.type === "subtitle") {
            addSub(tabId, res.url, { frameId: sender.frameId, frameUrl: sender.url });
          }
        }
      }
      if (msg.frames && Array.isArray(msg.frames)) {
        for (const frame of msg.frames) {
          // DOM names are not browser frame IDs.
          const frameId = captureFrameId(frame);
          if (frame.resources && Array.isArray(frame.resources)) {
            if (frameId !== null) state.frameResources.set(frameId, frame.resources);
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
              addSub(tabId, t.src, { language: t.srclang, label: t.label, kind: t.kind });
            }
          }
        }
      }
      updateFrameGraphFromTracks(state, msg, sender);
      applyPlayerGraphs(tabId, msg.playerGraphs, sender.frameId);
      for (const inlineUrl of msg.inlineStreams || []) {
        if (typeof inlineUrl === "string" && /^https?:\/\//i.test(inlineUrl)) {
          addVideo(tabId, inlineUrl, { type: "inline-config", frameId: sender.frameId });
        }
      }
      persist(tabId);
      sendResponse({ ok: true });
      return;
    }
    if (msg.type === "mediaObserved") {
      const state = getState(tabId);
      if (!acceptMediaCapture(state, msg, sender, "media")) {
        sendResponse({ ok: true, ignored: true }); return;
      }
      observePlayback(state, msg.nowPlaying, sender);
      if (msg.kind === "mse") {
        state.mse = true;
        if (Number.isInteger(sender.frameId)) state.mseFrameId = sender.frameId;
      }
      const url = String(msg.url || "");
      if (typeof msg.manifestBody === "string" && msg.manifestBody.length > 0) {
        storeManifestBody(tabId, url, msg.manifestBody);
      }
      const classification = classifyStreamCandidate(url);
      if (classification === "segment") recordSegmentEvidence(tabId, url, {}, sender.frameId);
      else if (["hls", "dash", "progressive", "audio"].includes(classification)) {
        addVideo(tabId, url, { type: "media-hook", frameId: sender.frameId, classification });
      }
      persist(tabId);
      sendResponse({ ok: true });
      return;
    }
    if (msg.type === "qualityChanged") {
      // MSE players switch rendition without a new loadedmetadata; content.js
      // reports the new intrinsic size so the higher rung can win immediately.
      if (Number.isInteger(tabId) && tabId >= 0) {
        const state = applyQualityChange(tabId, msg.width, msg.height, msg.src);
        sendResponse({ ok: true, qualityEpoch: state.qualityEpoch });
      } else {
        sendResponse({ ok: true, ignored: true });
      }
      return;
    }
    if (msg.type === "spaNavigate") {
      const state = getState(tabId);
      const frameId = sender.frameId ?? 0;
      cancelLateSubtitleWatch(tabId, frameId);
      const url = String(msg.url || "");
      const previous = state.frameGraph.get(String(frameId));
      const priorUrls = previous?.mediaTitle?.urls || [];
      if ((frameId !== 0 && !msg.capture) || !acceptMediaCapture(state, msg, sender, "navigation")) {
        sendResponse({ ok: true, ignored: true }); return;
      }
      if (frameId !== 0) {
        frameGraphNode(state, frameId).titleNavigationAt = msg.capture.startedAt || Date.now();
        const bodies = manifestBodyCache.get(tabId);
        for (const mediaUrl of priorUrls) bodies?.delete(mediaUrl);
        void persist(tabId);
      } else if (url && url !== state.page.url) {
        resetTabState(tabId, { reason: "spa-route", preserveTelemetry: { url, origin: safeOrigin(url) } });
        const fresh = getState(tabId);
        fresh.titleResetAt = msg.capture?.startedAt || Date.now();
        fresh.previousTitleDocuments = state.previousTitleDocuments;
        acceptMediaCapture(fresh, msg, sender, "navigation");
        void persist(tabId);
        void maybePrewarmPageUrl(tabId, url);
      }
      sendResponse({ ok: true }); return;
    }
    if (msg.type === "autoPrewarm") {
      // Behavioral intent: active tab 0.45 + playing 0.30 + recent hover 0.25.
      // Below 0.70 nothing is probed, so a background tab costs no network.
      if (Number.isInteger(tabId) && tabId >= 0) {
        const intent = autoPrewarmIntent(tabId, sender.tab, msg.playing === true);
        if (intent.schedule) {
          schedulePrepareHint(tabId);
          void maybePrewarmPageUrl(tabId, sender.tab?.url);
        }
        sendResponse({ ok: true, intentScore: intent.score, scheduled: intent.schedule });
      } else {
        sendResponse({ ok: true, intentScore: 0, scheduled: false });
      }
      return;
    }
    if (msg.type === "REQUEST_TAB_SCAN") {
      const id = msg.tabId != null ? msg.tabId : tabId;
      try {
        await injectTabContentScripts(id);
        const state = getState(id);
        const frameIds = new Set([0]);
        if (state.frameResources && typeof state.frameResources.keys === "function") {
          for (const frameId of state.frameResources.keys()) if (Number.isInteger(Number(frameId))) frameIds.add(Number(frameId));
        }
        for (const frame of state.frameGraph.values()) {
          if (Number.isInteger(frame.frameId)) frameIds.add(frame.frameId);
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
      schedulePrepareHint(id);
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
    if (msg.type === "copyDiagnostics") {
      const id = msg.tabId != null ? msg.tabId : tabId;
      sendResponse(buildDiagnostics(id));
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
    if (msg.type === "prewarmHint") {
      // Card O5-8: reuse the S5 prepare hint and its per-tab throttle. A hint
      // only probes; it can never spawn a player. Remember the pointer/focus
      // as behavioral intent for a later autoPrewarm.
      const id = Number(msg.tabId);
      if (Number.isInteger(id) && id >= 0) recentHoverAt.set(id, Date.now());
      schedulePrepareHint(id);
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === "launch") {
      const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      const tab = tabs[0];
      if (Number.isInteger(msg.sampledTabId) && msg.sampledTabId !== tab?.id) {
        sendResponse({ result: { ok: false, error: "The active tab changed. Click Play again." } });
        return;
      }
      const out = await launch(tab, msg.url, msg.action || "play", msg);
      sendResponse(out);
      return;
    }
    if (msg.type === "bridge:control" || msg.type === "player:pause" ||
        msg.type === "player:seek") {
      // WP-19: acknowledged transport controls. Only extension-owned UI
      // senders (runtime.id + extension-origin path) may mutate; legacy
      // player:pause/player:seek map onto the same validated operation.
      const op = msg.type === "player:pause" ? "pause"
        : msg.type === "player:seek" ? "position" : msg.op;
      const value = msg.type === "player:pause" ? msg.paused
        : msg.type === "player:seek" ? (msg.position ?? msg.timePos) : msg.value;
      const controlTabId = Number.isInteger(msg.tabId) ? msg.tabId
        : (sender && sender.tab && Number.isInteger(sender.tab.id) ? sender.tab.id : null);
      const valueOk = op === "return" ? value === null
        : (op === "pause" || op === "mute")
        ? typeof value === "boolean"
        : op === "position"
          ? Number.isFinite(Number(value)) && Number(value) >= 0
          : op === "rate"
            ? Number.isFinite(Number(value)) && Number(value) > 0 && Number(value) <= 16
            : op === "volume"
              ? Number.isFinite(Number(value)) && Number(value) >= 0 && Number(value) <= 1
              : op === "caption"
                ? value === null || (Number.isSafeInteger(value) && value >= 0)
                : op === "audio" || op === "quality"
                  ? Number.isSafeInteger(value) && value >= 0
                  : false;
      if (!bridgeControlSenderOk(sender) || controlTabId == null || controlTabId < 0 ||
          !valueOk) {
        sendResponse({ ok: false, code: "BAD_MESSAGE", data: null });
        return;
      }
      // WP-23: the popup takeover echoes the view's resume identity. Validate
      // it exactly against this tab's retained transaction; a mismatch never
      // falls through to native dispatch, and resume is never forwarded.
      if (msg.type === "bridge:control" && msg.resume != null) {
        const resume = msg.resume;
        const resumeOwner = returnOwners.get(controlTabId);
        const resumeOk = op === "return" && value === null && resumeOwner?.returnUncertain === true &&
          resumeOwner.returnResume &&
          resume.launchId === resumeOwner.returnResume.launchId &&
          resume.attemptId === resumeOwner.returnResume.attemptId &&
          Number(resume.epoch) === Number(resumeOwner.returnResume.epoch) &&
          resume.returnId === resumeOwner.returnResume.returnId;
        if (!resumeOk) {
          sendResponse({ ok: false, code: "BAD_MESSAGE", data: null });
          return;
        }
        const confirmed = await confirmUncertainOwner(controlTabId, resumeOwner);
        sendResponse(confirmed
          ? { ok: true, code: "OK", data: { state: bridgeStateCache?.state || null } }
          : { ok: false, code: "RETURN_UNCERTAIN", data: null });
        return;
      }
      const snapshot = (bridgeStateCache && bridgeStateCache.state &&
        Date.now() - bridgeStateCache.receivedAt <= 3500)
        ? bridgeStateCache.state : null;
      const revision = Number.isSafeInteger(Number(msg.revision)) ? Number(msg.revision)
        : (snapshot && Number.isSafeInteger(Number(snapshot.revision))
          ? Number(snapshot.revision) : null);
      if (revision == null) {
        sendResponse({ ok: false, code: "BAD_MESSAGE", data: null });
        return;
      }
      const requestId = typeof msg.requestId === "string" &&
        /^[A-Za-z0-9._:-]{1,64}$/.test(msg.requestId) ? msg.requestId : generateId();
      sendResponse(await runBridgeControl({
        tabId: controlTabId, requestId, revision, op, value,
      }));
      return;
    }
    if (msg.type === "player:switch-quality") {
      const id = Number.isInteger(tabId) ? tabId : Number(msg.tabId);
      // WP-20: an explicit choice ID is an acknowledged bridge control;
      // without one the message stays passive capture evidence below.
      if (Number.isSafeInteger(Number(msg.choiceId)) && Number(msg.choiceId) >= 0) {
        if (!bridgeControlSenderOk(sender) || !Number.isInteger(id) || id < 0) {
          sendResponse({ ok: false, code: "BAD_MESSAGE", data: null });
          return;
        }
        const snapshot = (bridgeStateCache && bridgeStateCache.state &&
          Date.now() - bridgeStateCache.receivedAt <= 3500)
          ? bridgeStateCache.state : null;
        const revision = Number.isSafeInteger(Number(msg.revision)) ? Number(msg.revision)
          : (snapshot && Number.isSafeInteger(Number(snapshot.revision))
            ? Number(snapshot.revision) : null);
        if (revision == null) {
          sendResponse({ ok: false, code: "BAD_MESSAGE", data: null });
          return;
        }
        sendResponse(await runBridgeControl({
          tabId: id,
          requestId: typeof msg.requestId === "string" &&
            /^[A-Za-z0-9._:-]{1,64}$/.test(msg.requestId) ? msg.requestId : generateId(),
          revision,
          op: "quality",
          value: Number(msg.choiceId),
        }));
        return;
      }
      if (!Number.isInteger(id) || id < 0) {
        sendResponse({ ok: false, error: "no tab for quality switch" });
        return;
      }
      const switchUrl = typeof msg.url === "string" ? msg.url : "";
      // Open the epoch first so the incoming rung is scored inside the
      // promotion window instead of inheriting the old rung's boost.
      const state = applyQualityChange(id, msg.width, msg.height, switchUrl);
      if (switchUrl) {
        addVideo(id, switchUrl, {
          type: "player-switch",
          frameId: Number.isInteger(msg.frameId) ? msg.frameId : null,
          height: msg.height,
          width: msg.width,
        });
      }
      sendResponse({ ok: true, qualityEpoch: getState(id).qualityEpoch || state.qualityEpoch });
      return;
    }
    if (msg.type === "bridge:getStatus") {
      sendResponse({ connected: false, candidateCount: 0 });
      return;
    }
    if (msg.type === "native") {
      const payload = msg.payload || { action: "getConfig" };
      if (payload.action === "prewarm") {
        sendResponse(await prewarmNative(payload));
        return;
      }
      if (payload.action === "play") {
        const target = sender.tab || (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
        if (target) {
          const out = await launch(target, payload.url || target.url, "play", payload);
          sendResponse(out.result);
          return;
        }
        sendResponse(await launchPlanDispatch({ ...payload, pageUrl: payload.pageUrl || payload.url }));
        return;
      }
      if (payload.action === "queue") {
        if (sender.tab && Number.isInteger(sender.tab.id)) flushPersist(sender.tab.id);
        sendResponse(await nativeSend(buildThinLaunchMessage(payload)));
        return;
      }
      const reply = await nativeSend(payload);
      if (payload.action === "getConfig" && reply.config && typeof reply.config === "object") {
        cachedHostConfig = reply.config;
        if (Array.isArray(reply.config.preferredSubtitleLanguages)) {
          preferredLanguages = reply.config.preferredSubtitleLanguages.slice(0, 20);
        }
      }
      sendResponse(reply);
      return;
    }
    if (msg.type === "linkExtension") {
      sendResponse(await registerId());
      return;
    }
    if (msg.type === "autoLaunch") {
      const tabs = sender.tab ? [sender.tab] : await chrome.tabs.query({ active: true, currentWindow: true });
      const tab = tabs[0];
      const out = await launch(tab, msg.url, "play", { ...msg, sampledTabId: tab?.id,
        player: msg.player && { ...msg.player, frameId: sender.frameId } });
      sendResponse(out);
      return;
    }
    if (msg.type === "copyCommand") {
      if (copyCommandRam && Date.now() - copyCommandRam.at <= COPY_COMMAND_TTL_MS) {
        sendResponse(copyCommandRam.data);
      } else {
        copyCommandRam = null;
        sendResponse({ ok: false, error: "No launch command is available.", code: "UNAVAILABLE", command: [] });
      }
      return;
    }
    if (msg.type === "extractedStreams") {
      const state = getState(tabId);
      const data = msg.data;
      if (data && data.videoStreams) {
        const frameId = sender.frameId ?? 0;
        const routeUrl = msg.capture?.url || sender.url || state.page.url;
        const currentId = youtubeVideoIdFromUrl(routeUrl);
        if ((msg.capture && (!currentId || currentId !== data.videoId)) ||
            !acceptMediaCapture(state, msg, sender, "youtube")) {
          sendResponse({ ok: true, ignored: true }); return;
        }
        const title = currentId && currentId === data.videoId ? meaningfulMediaTitle(data.title) : "";
        if (title) {
          const node = frameGraphNode(state, frameId);
          node.youtubeTitle = {
            title,
            urls: data.videoStreams.length
              ? data.videoStreams.slice(0, MAX_CANDIDATES_PER_TAB).map((stream) => stream.url)
              : node.youtubeTitle?.urls || [],
          };
          node.updatedAt = Date.now();
        }
        if (frameId === 0 && Object.prototype.hasOwnProperty.call(data, "selectedAudioTrack")) {
          state.page.selectedAudioTrack = normalizeAudioTrack(data.selectedAudioTrack);
        }
        for (const stream of data.videoStreams) {
          const headers = pageCaptureHeaders(state);
          addVideo(tabId, stream.url, {
            type: "youtube-extracted",
            youtubeId: currentId,
            frameId,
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
          const videoIdx = state.videos.findIndex(v => v.url === stream.url);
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
            const headers = pageCaptureHeaders(state);
            addAudioStream(tabId, audio.url, {
              source: "youtube-extracted",
              headers,
              frameId,
              bitrate: audio.bitrate,
              audioTrack: audio.audioTrack,
              audioIsDefault: audio.audioIsDefault,
              languagePreference: audio.languagePreference,
            });
          }
        }
        // YouTube's playerResponse carries live, authorized captionTracks that
        // webRequest never sees (timedtext URLs have no .vtt extension).
        if (Array.isArray(data.captions) && data.captions.length) {
          for (const cap of data.captions) {
            if (!cap || typeof cap.url !== "string" || !cap.url) continue;
            addSub(tabId, cap.url, {
              frameId, frameUrl: sender.url || routeUrl,
              active: cap.active === true, automatic: cap.automatic === true,
              language: cap.language || "und",
              label: cap.label || "",
              kind: cap.kind || "subtitles",
              headers: pageCaptureHeaders(state),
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
        const headers = pageCaptureHeaders(state);
        addVideo(tabId, url, {
          type: "manifest-hook",
          frameId: sender && sender.frameId != null ? sender.frameId : null,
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
  const canonical = {
    referer: "Referer",
    origin: "Origin",
    useragent: "User-Agent",
    "user-agent": "User-Agent",
    cookie: "Cookie",
  };
  for (const [key, value] of Object.entries(source)) {
    if (!value || typeof value !== "string") continue;
    const mapped = canonical[String(key).toLowerCase()];
    if (mapped) {
      out[mapped] = value;
      continue;
    }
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

const COOKIE_CACHE_TTL_MS = 5000;
const cookieTtlCache = new Map(); // href -> { at, value: Promise<string> }
async function cookiesForUrl(targetUrl) {
  const parsed = parseHttpUrl(targetUrl);
  if (!parsed) return "";
  const href = parsed.href;
  const now = Date.now();
  const cached = cookieTtlCache.get(href);
  if (cached && now - cached.at < COOKIE_CACHE_TTL_MS) return cached.value;
  const value = getDomainCookies(href);
  cookieTtlCache.set(href, { at: now, value });
  try {
    return await value;
  } catch (err) {
    cookieTtlCache.delete(href);
    throw err;
  }
}

function bestAudioForVideo(state, video, selectedTrack) {
  const frameId = video && video.frameId;
  const videoNode = frameGraphFor(state, frameId);
  const pool = [
    ...(state.audioStreams || []).filter((item) => !isProbeNoise(item.url)),
    ...(state.videos || []).filter(isAudioCandidateItem),
  ];
  const activeTrack = normalizeAudioTrack(selectedTrack) ||
    (state.page && state.page.selectedAudioTrack) ||
    (videoNode && videoNode.audioTrack);
  const ordered = pool
    .map((a) => {
      const audioNode = frameGraphFor(state, a.frameId);
      const graphScore = audioGraphScore(video && video.url, a.url, {
        videoFrameId: frameId,
        audioFrameId: a.frameId,
        selectedTrack: activeTrack,
        audioTrack: a.audioTrack || (audioNode && audioNode.audioTrack),
      });
      return { ...a, graphScore, pairScore: (a.score || 0) + graphScore };
    })
    // Frame-local audio always binds; another frame's audio must prove itself
    // with a shared path and/or the selected language (score >= 35).
    .filter((a) => !isCrossFrame(video, a) || a.graphScore >= 35)
    .sort((a, b) => b.pairScore - a.pairScore);
  if (video && video.type === "youtube-extracted") {
    const youtubeTracks = ordered.filter((item) => item.source === "youtube-extracted" && !isCrossFrame(video, item));
    return preferredAudioStream(youtubeTracks, activeTrack);
  }
  return ordered[0] || null;
}

function candidateFromVideo(state, video, pageTitle, selectedAudioTrack) {
  if (!video || !video.url) return null;
  const headers = video.headers || {};
  const info = video.manifestInfo || null;
  const masterNeedsAudio = video.kind === "hls-master" && info &&
    info.isMuxed !== true && info.hasAudio !== true;
  const needsSeparateAudio = masterNeedsAudio ||
    (video.kind !== "hls-master" &&
      (video.isVideoOnly === true ||
        isSplitAudioEligibleVideo(video, state.audioStreams, state.videos)));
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
  const audioHeaders = audio
    ? httpHeaderObject((bestAudio && bestAudio.headers) || (audioInfo && audioInfo.headers) || headers)
    : null;
  const height = Number(info && info.bestHeight) || 0;
  const width = Number(info && info.bestWidth) || 0;
  const bandwidth = Number((info && info.bestBandwidth) || video.bitrate) || 0;
  const label = height
    ? `${height}p`
    : (inferQualityLabel(video.url) || (() => { try { return new URL(video.url).hostname; } catch { return "Source"; } })());
  return {
    id: video.id || generateId(),
    frameId: video.frameId ?? null,
    url: video.playUrl || video.url,
    streamType: video.streamType || getStreamType(video.url),
    audioUrl: audio,
    selectedAudioTrack: activeTrack || null,
    audioHeaders: audioHeaders || {},
    headers: httpHeaderObject(headers),
    referer: headers.referer || "",
    userAgent: headers.userAgent || "",
    cookies: headers.cookie || "",
    title: titleForCapturedVideo(state, video) ||
      (video.type === "ytdlp" ? titleForPage(state, video.url) || meaningfulMediaTitle(pageTitle) : ""),
    language: typeof video.language === "string"
      ? video.language
      : (video.audioTrack && typeof video.audioTrack.language === "string" ? video.audioTrack.language : ""),
    name: typeof video.name === "string"
      ? video.name
      : (video.audioTrack && typeof video.audioTrack.displayName === "string" ? video.audioTrack.displayName : ""),
    ...(video.isVideoOnly === true ? { isVideoOnly: true } : {}),
    label,
    quality: label,
    kind: video.kind === "hls-video-only" && isMuxedCandidate(video) ? "hls-media" : video.kind || "",
    width,
    height,
    bandwidth,
    audioBandwidth: Number((bestAudio && (bestAudio.bandwidth || bestAudio.bitrate)) || (audioInfo && (audioInfo.bandwidth || audioInfo.bitrate))) || 0,
    startTime: Number(video.currentTime) || 0,
    capturedAt: videoCapturedAt(video),
    codecs: (info && info.bestVariantCodecs) || "",
    score: video.score || 0,
    liveBoosted: video.liveBoosted === true,
    verified: video.verified || false,
    evidence: {
      ageMs: Math.max(0, Date.now() - (Number(video.time) || Date.now())),
      status: (video.response && video.response.status === 206) || video.status === 206 ? 206 : 200,
      advancing: video.paused === false && Number(video.currentTime) > 0,
      paired: Boolean(audio) || isMuxedCandidate(video),
      qualityEpoch: Number(state.qualityEpoch) || 0,
      origin: video.hookId != null || video.source === "graph" ? "graph" : video.response ? "response" : "element",
    },
    ...(video.response ? {
      readEvidence: {
        fullResponses: 1,
        complete: video.response.complete === true || Boolean(video.manifestBody),
        ageMs: Math.max(0, Date.now() - (Number(video.time) || Date.now())),
      },
    } : {}),
    qualities: buildQualityTiers(video, info),
  };
}

function videoNeedsSeparateAudio(state, video, videos) {
  if (!video || isMuxedCandidate(video)) return false;
  const info = video.manifestInfo || null;
  const masterNeedsAudio = video.kind === "hls-master" && info &&
    info.isMuxed !== true && info.hasAudio !== true;
  return masterNeedsAudio ||
    (video.type !== "youtube-extracted" &&
      (video.isVideoOnly === true ||
        isSplitAudioEligibleVideo(video, state.audioStreams, videos)));
}

function rankedCandidates(state, selectedVideo, selectedAudioTrack, player, eligible = state.videos) {
  if (!selectedVideo) return [];
  const selectedKey = selectedVideo.url.split("?")[0];
  const videos = state.videos || [];
  const now = Date.now();
  const displaySources = [];
  const seenUrls = new Set();
  for (const video of [
    selectedVideo,
    ...(eligible || []).filter((v) => isDisplayVideo(v) && v.url.split("?")[0] !== selectedKey),
  ]) {
    if (!video || typeof video.url !== "string" || !video.url || isProbeNoise(video.url) || isAudioCandidateItem(video)) continue;
    if (player && video !== selectedVideo && video.frameId !== player.frameId) continue;
    if (seenUrls.has(video.url)) continue;
    seenUrls.add(video.url);
    const candidate = candidateFromVideo(state, video, "", selectedAudioTrack);
    if (!candidate) continue;
    displaySources.push({ source: video, candidate });
  }
  if (!displaySources.length) return [];

  const hasUnpairedVideoOnly = displaySources.some(({ candidate }) => isUnpairedHlsVideoOnly(candidate));
  const hasFreshOrLive = hasFreshOrLiveVideo([...videos, selectedVideo], now);
  const rankContext = { now, hasUnpairedVideoOnly, hasFreshOrLive };

  const rankedDisplay = displaySources.map((entry) => {
    const effective = effectiveVideoScore({
      ...entry.source,
      ...entry.candidate,
      isMuxedMaster: entry.source.isMuxedMaster === true || entry.candidate.isMuxedMaster === true,
      manifestInfo: entry.source.manifestInfo || entry.candidate.manifestInfo || null,
      liveBoosted: entry.source.liveBoosted === true || entry.candidate.liveBoosted === true,
      capturedAt: videoCapturedAt(entry.source) || videoCapturedAt(entry.candidate),
      score: entry.candidate.score,
    }, rankContext);
    return {
      source: entry.source,
      candidate: { ...entry.candidate, score: effective },
      effective,
    };
  }).sort((a, b) => (player && Number(b.source === selectedVideo) - Number(a.source === selectedVideo)) ||
    b.effective - a.effective);

  // FebBox-style sites capture video and audio as two playlists. Keep the
  // audio sibling directly behind a split-audio top candidate (or behind the
  // ranked display videos when a muxed master leads) so the host probe race
  // and splitAudioFor still see it within the top 8.
  const top = rankedDisplay[0];
  const topNeedsAudio = videoNeedsSeparateAudio(state, top.source, videos);
  const anyNeedsAudio = rankedDisplay.some((entry) => videoNeedsSeparateAudio(state, entry.source, videos));
  const rawAudioPool = anyNeedsAudio
    ? [...(state.audioStreams || []).filter((a) => !isProbeNoise(a.url)), ...videos.filter(isAudioCandidateItem)]
    : [];
  const audioCandidates = [];
  for (const audio of rawAudioPool) {
    if (!audio || typeof audio.url !== "string" || !audio.url || seenUrls.has(audio.url)) continue;
    seenUrls.add(audio.url);
    const mapped = candidateFromVideo(state, audio, "", selectedAudioTrack);
    if (mapped) audioCandidates.push({ ...mapped, kind: mapped.kind === "hls-audio-only" ? mapped.kind : "audio" });
  }

  const ordered = topNeedsAudio
    ? [top.candidate, ...audioCandidates, ...rankedDisplay.slice(1).map((entry) => entry.candidate)]
    : [top.candidate, ...rankedDisplay.slice(1).map((entry) => entry.candidate), ...audioCandidates];
  return ordered.slice(0, 8);
}

async function buildPayload(tab, url, extra) {
  const state = tab ? getState(tab.id) : emptyState();
  const player = extra?.player;
  const pageUrl = (player?.frameId > 0 && /^https?:\/\//i.test(player.frameUrl) && !extra.forcePageUrl
    ? player.frameUrl : tab?.url) || url;
  const pageCookies = pageUrl === tab?.url ? state.cookies : null;
  const settings = extra?.settings || chrome.storage.sync.get("extension");
  // Popup, shortcut and automatic launches share the same eligibility checks.
  const suppliedCandidate = extra?.forcePageUrl !== true && extra?.candidate &&
    typeof extra.candidate.url === "string" && extra.candidate.url ? extra.candidate : null;
  const now = Date.now();
  const selectedAudioTrack = normalizeAudioTrack(extra && extra.selectedAudioTrack) ||
    normalizeAudioTrack(state.page && state.page.selectedAudioTrack);
  const displayVideos = (state.videos || []).filter((v) =>
    readyCapture(state, v, player || state.nowPlaying, pageUrl, selectedAudioTrack));
  const pickContext = {
    now,
    hasUnpairedVideoOnly: displayVideos.some(isUnpairedHlsVideoOnly),
    hasFreshOrLive: hasFreshOrLiveVideo(state.videos, now),
  };
  const bestStateVideo = displayVideos.sort((a, b) =>
    effectiveVideoScore(b, pickContext) - effectiveVideoScore(a, pickContext))[0];
  const automaticPage = !suppliedCandidate && (!url || url === pageUrl || url === tab?.url || player);
  const youtubePage = automaticPage && extra?.action === "play" && isYoutubeVideoPage(pageUrl);
  const selected = extra?.forcePageUrl === true || youtubePage ? pageUrl
    : suppliedCandidate?.url || (automaticPage && bestStateVideo?.url) || url || pageUrl;
  const cfg = (await settings).extension || {};
  const storedVideo = state.videos.find((v) => v.url === selected) || state.videos.find(v => v.url.split("?")[0] === selected.split("?")[0]);
  let selectedVideo = suppliedCandidate
    ? { ...(storedVideo || {}), ...suppliedCandidate }
    : storedVideo;
  if (extra?.forcePageUrl || youtubePage || suppliedCandidate?.type === "ytdlp") {
    selectedVideo = null;
  } else if (player && selectedVideo) {
    selectedVideo = { ...selectedVideo, frameId: player.frameId };
  }

  if (selectedVideo && selectedVideo.isVideoOnly === true && selectedVideo.type === "youtube-extracted") {
    const bestAudio = bestAudioForVideo(state, selectedVideo, selectedAudioTrack);
    selectedVideo = { ...selectedVideo, audioUrl: bestAudio?.url || (!selectedAudioTrack && selectedVideo.audioUrl) || null };
    if (!selectedVideo.audioUrl && selectedAudioTrack) {
      throw new Error("The selected YouTube audio language is not available for this video stream.");
    }
    if (!selectedVideo.audioUrl && (state.audioStreams || []).some((item) => item.source === "youtube-extracted" && item.audioTrack?.language)) {
      throw new Error("YouTube reported multiple audio languages but the active language could not be identified.");
    }
  } else if (selectedVideo &&
      isSplitAudioEligibleVideo(selectedVideo, state.audioStreams, state.videos) &&
      !selectedVideo.audioUrl) {
    let bestAudio = bestAudioForVideo(state, selectedVideo, selectedAudioTrack);
    if (!bestAudio) {
      const tabId = tab ? tab.id : -1;
      const recovery = ensureAudioRecovery(tabId, selectedVideo.url, selectedVideo.headers || {}, selectedVideo.frameId);
      // The video winner and its audio sibling are usually captured at the same
      // moment, so a bounded 300 ms wait pairs them on the first click instead
      // of launching a silent rung. Never skip the wait just because the pool is
      // non-empty: an unmatched or stale-epoch entry sits there while the real
      // sibling is still arriving, and a fire-and-forget recovery would only
      // help the second click. A slower recovery still runs in the background
      // and the click is never held longer than this.
      await Promise.race([recovery, new Promise((resolve) => setTimeout(resolve, 300))]);
      bestAudio = bestAudioForVideo(state, selectedVideo, selectedAudioTrack);
    }
    if (bestAudio) {
      selectedVideo = { ...selectedVideo, audioUrl: bestAudio.url, audioHeaders: bestAudio.headers || {} };
    }
  }

  const requestHeaders = selectedVideo?.headers || {};
  const headers = { ...requestHeaders };
  const rawExtraStart = extra && (extra.startTime != null ? extra.startTime : extra.start);
  const hasExtraStart = rawExtraStart != null && Number.isFinite(Number(rawExtraStart));
  const rawStart = hasExtraStart ? Number(rawExtraStart) : Number(selectedVideo?.currentTime);
  const rawDuration = hasExtraStart ? Number(extra.duration) : Number(selectedVideo?.duration);
  const startTime = hasExtraStart ? (player?.paused === false ? rawStart : Math.floor(rawStart))
    : resumeStartTime(rawStart, rawDuration);
  const duration = Number.isFinite(rawDuration) ? rawDuration : 0;

  const manifestInfo = selectedVideo?.manifestInfo || null;
  const isVerifiedMaster = selectedVideo?.verified === true && selectedVideo?.kind === "hls-master";
  const masterHasAudio = manifestInfo?.hasAudio === true;

  const playUrl = selectedVideo?.playUrl || selected;

  let audioUrl = selectedVideo?.audioUrl || null;
  let audioHeaders = null;

  const masterNeedsAudio = selectedVideo?.kind === "hls-master" && manifestInfo &&
    manifestInfo.isMuxed !== true && manifestInfo.hasAudio !== true;
  const needsSeparateAudio = Boolean(selectedVideo) &&
    (masterNeedsAudio ||
      (selectedVideo.kind !== "hls-master" && !(isVerifiedMaster && masterHasAudio) &&
        (selectedVideo.isVideoOnly === true ||
          isSplitAudioEligibleVideo(selectedVideo, state.audioStreams, state.videos))));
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
      // The frame/language-aware pairing decides, not "same frame first, then
      // anything": that order bound a stale or cross-frame track and launched a
      // silent rung even when the real sibling was in the pool.
      const bestAudio = bestAudioForVideo(state, selectedVideo, selectedAudioTrack);
      if (bestAudio) {
        audioUrl = bestAudio.url;
        audioHeaders = { ...(selectedVideo?.headers || {}), ...(bestAudio.headers || {}) };
      }
    }
  } else if (audioUrl) {
    const audioVideo = state.videos.find(v => v.url.split("?")[0] === audioUrl.split("?")[0])
      || (state.audioStreams || []).find(v => v.url.split("?")[0] === audioUrl.split("?")[0]);
    audioHeaders = { ...(selectedVideo?.headers || {}), ...((audioVideo && audioVideo.headers) || {}) };
  }

  const title = titleForCapturedVideo(state, selectedVideo) || (selected === pageUrl ? titleForPage(state, pageUrl) : "");
  const candidates = rankedCandidates(state, selectedVideo, selectedAudioTrack, player,
    automaticPage && isYtdlPage(pageUrl) ? displayVideos : state.videos);
  const qualities = selectedVideo ? buildQualityTiers(selectedVideo, manifestInfo) : [];
  // nowPlaying is forwarded to the plan worker; keep it free of the frame URL
  // (it can carry signed query tokens) and of anything not needed to plan.
  const nowPlaying = state.nowPlaying && typeof state.nowPlaying === "object"
    ? {
        currentTime: Number(state.nowPlaying.currentTime) || 0,
        duration: Number(state.nowPlaying.duration) || 0,
        width: Number(state.nowPlaying.videoWidth || state.nowPlaying.width) || 0,
        height: Number(state.nowPlaying.videoHeight || state.nowPlaying.height) || 0,
        paused: state.nowPlaying.paused !== false,
        playbackRate: Number(state.nowPlaying.playbackRate) || 0,
        isLive: state.nowPlaying.isLive === true,
        audioLang: String(state.nowPlaying.audioLang || "").slice(0, 20),
        subLang: String(state.nowPlaying.subLang || "").slice(0, 20),
      }
    : null;

  // Merge per-URL cookies onto every candidate and its paired audio track so
  // top-page cookies never bleed onto cross-origin media or audio requests.
  const withCookie = (map, cookie) => {
    const out = { ...(map || {}) };
    if (cookie && !Object.keys(out).some((key) => key.toLowerCase() === "cookie")) out.Cookie = cookie;
    return out;
  };
  // Cookie lookups are budgeted per *display video* candidate (the top three)
  // plus the split-audio tracks that pair with them. Counting raw array
  // positions let two audio entries occupy slots 1-2 and starved every
  // fallback rung of its origin cookies.
  let cookieVideoSlots = 0;
  // Per-click credential map (also supplied by launch()): exact URLs share
  // one read started together with the other required reads above.
  const CREDENTIAL_DEADLINE_MS = 250;
  const credentialMap = new Map();
  const credentialForUrl = (targetUrl) => {
    const supplied = typeof extra?.credentialForUrl === "function" ? extra.credentialForUrl : null;
    const key = String(targetUrl || "");
    if (!key) return Promise.resolve("");
    if (!credentialMap.has(key)) {
      credentialMap.set(key, Promise.resolve()
        .then(() => (supplied ? supplied(key) : cookiesForUrl(key))).catch(() => ""));
    }
    return credentialMap.get(key);
  };
  const playCookiesPromise = requestHeaders.cookie
    ? Promise.resolve(requestHeaders.cookie)
    : credentialForUrl(playUrl).then((value) => value || (playUrl === pageUrl ? pageCookies || "" : ""));
  const enrichedCandidatesPromise = Promise.all(candidates.map(async (c) => {
    const audioOnly = String(c.kind || "").toLowerCase() === "hls-audio-only";
    const lookupCookies = audioOnly ? cookieVideoSlots < 3 : cookieVideoSlots++ < 3;
    const [urlCookies, audioCookies] = await Promise.all([
      c.cookies ? Promise.resolve(c.cookies) : (lookupCookies ? credentialForUrl(c.url) : Promise.resolve("")),
      c.audioUrl && lookupCookies ? credentialForUrl(c.audioUrl) : Promise.resolve(""),
    ]);
    const tabIdNum = tab && Number.isInteger(tab.id) ? tab.id : 0;
    const manifestBody = (!audioOnly && lookupCookies) ? readManifestBody(tabIdNum, c.url) : "";
    const childReads = manifestBody ? childReadsForCandidate(state, c, manifestBody) : null;
    return {
      ...c,
      ...(manifestBody ? { manifestBody } : {}),
      ...(childReads ? { childReads } : {}),
      headers: withCookie(c.headers, urlCookies),
      audioHeaders: c.audioUrl ? withCookie(c.audioHeaders, audioCookies) : (c.audioHeaders || {}),
    };
  }));
  // A stream captured before webRequest had headers may have none; backfill the
  // three always-safe values so the thin launch is not header-less.
  const [enrichedResult, playResult] = await Promise.all([
    raceDeadline(enrichedCandidatesPromise, CREDENTIAL_DEADLINE_MS),
    raceDeadline(playCookiesPromise, CREDENTIAL_DEADLINE_MS),
  ]);
  let playCookies;
  if (playResult.settled) {
    playCookies = playResult.value;
  } else if (playUrl === pageUrl && pageCookies) {
    playCookies = pageCookies;
  } else {
    const unavailable = new Error("HEADER_UNAVAILABLE");
    unavailable.code = "HEADER_UNAVAILABLE";
    throw unavailable;
  }
  // Optional candidate credentials never delay posting past the deadline.
  const enrichedCandidates = enrichedResult.settled ? enrichedResult.value : candidates;
  const launchHeaderMap = withCookie(
    backfillStreamHeaders(headers, playUrl, "", pageUrl),
    playCookies,
  );

  const orderedSubs = orderedSubtitles(state, extra?.selectedSubtitleUrl, extra?.player).slice(0, 20);
  const checkedUrl = extra?.selectedSubtitleUrl || (orderedSubs[0]?.active ? orderedSubs[0].url : "");
  const subtitles = extra?.subtitlesDisabled === true ? [] : await Promise.all(orderedSubs.map(async (sub) => {
    const selected = sub.url === checkedUrl;
    if (sub.url.startsWith("blob:")) {
      // V2 (WP-15): never block posting on a cues fetch; the host claims a
      // cues-only read in parallel with planning instead.
      const inlineVtt = selected && !extra?.preparing && extra?.bridgeV2 !== true
        ? await globalThis.browserSubtitleCues(tab?.id, { ...sub, selected }) : "";
      if (selected && !extra?.preparing && extra?.bridgeV2 !== true && !inlineVtt) bgLog("selected browser subtitle had no readable timed cues");
      return { ...sub, selected, inlineVtt };
    }
    const headers = backfillStreamHeaders(state.requestHeaders.get(sub.url) || sub.headers || {},
      sub.url, sub.frameUrl || frameGraphFor(state, sub.frameId)?.origin, pageUrl);
    const [cookieResult, inlineVtt] = await Promise.all([
      raceDeadline(credentialForUrl(sub.url), CREDENTIAL_DEADLINE_MS),
      selected && !extra?.preparing && extra?.bridgeV2 !== true
        ? globalThis.browserSubtitleCues(tab?.id, { ...sub, selected }) : "",
    ]);
    const cookie = cookieResult.settled ? cookieResult.value : "";
    return { ...sub, selected, headers: withCookie(headers, cookie), ...(inlineVtt ? { inlineVtt } : {}) };
  }));

  return {
    action: extra && extra.action ? extra.action : "play",
    ...(extra?.forcePageUrl || suppliedCandidate?.type === "ytdlp" ? { forcePageUrl: true } : {}),
    ...(player || captureFrameId(state.nowPlaying) !== null
      ? { frameId: player?.frameId ?? state.nowPlaying.frameId } : {}),
    candidateId: candidates[0] && candidates[0].id || selectedVideo?.id || "",
    playerArchetype: capturedPlayerArchetype(state,
      state.videos.find((video) => video.id && video.id === candidates[0]?.id) || selectedVideo),
    tabId: tab && Number.isInteger(tab.id) ? tab.id : 0,
    url: playUrl,
    pageUrl,
    title,
    headers: launchHeaderMap,
    subtitles,
    subtitlesDisabled: extra?.subtitlesDisabled === true,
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
    nowPlaying,
    candidates: enrichedCandidates,
    qualities,
  };
}

// Native message limits apply to the UTF-8 JSON, including escaped newlines.
function fitSubtitleMessage(message, tracks) {
  if (!tracks?.some((track) => track.inlineVtt)) return message;
  const encoder = new TextEncoder();
  const size = (value) => encoder.encode(JSON.stringify(value)).length;
  let bytes = size(message);
  const limit = 1024 * 1024;
  if (bytes <= limit) return message;
  const drop = (entry, key) => {
    if (bytes <= limit || !entry[key]) return;
    bytes -= size(entry[key]) + key.length + 4;
    delete entry[key];
  };
  for (const track of tracks.slice().reverse()) if (!track.selected) drop(track, "inlineVtt");
  for (const entry of (message.intent?.candidates || []).slice().reverse()) drop(entry, "manifestBody");
  for (const track of tracks) drop(track, "inlineVtt");
  return message;
}

function buildThinLaunchMessage(payload) {
  const rawStart = payload && payload.start !== undefined ? payload.start : payload && payload.startTime;
  const start = Number.isFinite(Number(rawStart)) ? Math.max(0, Math.floor(Number(rawStart))) : 0;
  const message = { ...(payload || {}), action: "launch", mode: payload?.action || "play", start };
  if (payload?.subtitles?.some((track) => track.inlineVtt)) {
    message.subtitles = payload.subtitles.map((track) => ({ ...track }));
    return fitSubtitleMessage(message, message.subtitles);
  }
  return message;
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
        resolve(response || { ok: false, error: "empty host response", code: "HOST_ERROR", command: [] });
      });
    } catch (err) {
      resolve({ ok: false, error: String(err.message || err), code: "HOST_ERROR", command: [] });
    }
  });
}

function bgLog(msg) {
  try { console.log('[' + new Date().toISOString() + '] ' + msg); } catch { /* ignore */ }
}

// A sniffed HLS URL can be signed and already dead by the time the user clicks
// (the page's own player rotates a fresh copy while it plays). Probe the
// selected stream with the captured headers before planning, and re-read the
// live player once if the CDN answers 401/403/404.
const FRESHNESS_TIMEOUT_MS = 2000;
const STALE_STREAM_STATUS = new Set([401, 403, 404]);
// A URL captured seconds ago is still the page's own request; probing it again
// costs one full CDN round trip (up to 2 s) on the click path for no new
// information. The host planner probes the same URL before spawning mpv anyway,
// so a dead fresh capture still falls back instead of launching a 403.
const FRESH_CAPTURE_SKIP_MS = 8000;
// A URL that carries its own expiry (exp, hdnts, KEY2, X-Amz-Expires, JWT)
// must be refreshed from the tab before it dies, not launched as a 403.
const TOKEN_REFRESH_HORIZON_MS = 12000;
// Do not spend a near-expiry token on a speculative prewarm probe.
const TOKEN_PREWARM_HORIZON_MS = 15000;

// Tokenized proxy manifests (FebBox / hls.shegu.net style) sign the URL for the
// page's own player. Every extension probe (liveness, pre-resolve, prepare hint,
// click freshness) spends one use of that signature before mpv asks for it, so
// a URL that just answered 206 can 403 on the launch request. When the capture
// already carries the browser's Origin/Referer/User-Agent, trust it: mpv is the
// first HTTP client to touch the manifest and the host promotes it to rung 0.
const SIGNED_STREAM_QUERY_RE = /^(?:key\d+|sign|signature|token|expires?|expiry|hdnts|policy|sig|auth|auth_key|hash)$/i;

function hasSignedQueryParams(value) {
  try {
    const parsed = new URL(String(value));
    for (const name of parsed.searchParams.keys()) {
      if (SIGNED_STREAM_QUERY_RE.test(name)) return true;
    }
  } catch { /* not a parseable URL */ }
  return false;
}

function isSignedStreamUrl(value) {
  try {
    const parsed = new URL(String(value));
    // Proxy manifests (hls.shegu.net/m3u8_proxy/<id>/video) sign the URL without
    // a .m3u8 path, so the extension has to accept them or a pre-launch probe
    // spends the single-use token before mpv ever asks for the playlist.
    const proxy = PROXY_VIDEO_RE.test(String(value)) || PROXY_AUDIO_RE.test(String(value));
    if (!/\.m3u8$/i.test(parsed.pathname) && !proxy) return false;
    return hasSignedQueryParams(value);
  } catch { /* not a parseable URL */ }
  return false;
}

function hasCapturedBrowserHeaders(candidate) {
  const names = new Set(Object.keys((candidate && candidate.headers) || {}).map((name) => name.toLowerCase()));
  return names.has("origin") && names.has("referer") && names.has("user-agent");
}

function observedResponseStatus(candidate) {
  const raw = candidate && (candidate.status !== undefined && candidate.status !== null
    ? candidate.status
    : candidate.response && candidate.response.status);
  const status = Number(raw);
  return Number.isFinite(status) && status >= 200 && status < 400;
}

function skipPreLaunchProbe(candidate) {
  // A verified rung already passed a liveness/playability probe (or came from
  // the page's live player). Probing it again on the click path is one more
  // round trip before mpv can start, so treat it like a signed manifest.
  if (candidate && (candidate.verified === true || candidate.liveBoosted === true)) return true;
  if (candidate?.kind === "youtube-extracted" && isYoutubeMediaUrl(candidate.url)) return true;
  if (!candidate || !isSignedStreamUrl(candidate.url) || !hasCapturedBrowserHeaders(candidate)) return false;
  // Never promote a backfilled, never-answered candidate blind: that is how a
  // stale sign got handed to mpv and came back 403 in about two seconds.
  return realHeaderCount(candidate.headers) > 0 || observedResponseStatus(candidate);
}

function freshnessHeaders(candidate) {
  // Candidates store real HTTP header names (Referer, Cookie, ...), not the
  // logical keys manifestFetchHeaders expects, so forward them as they are.
  const raw = candidate && candidate.headers && typeof candidate.headers === "object"
    ? candidate.headers : {};
  const headers = {};
  for (const [name, value] of Object.entries(raw)) {
    if (typeof value === "string" && value) headers[name] = value;
  }
  const has = (wanted) => Object.keys(headers).some((name) => name.toLowerCase() === wanted);
  if (!has("user-agent")) headers["User-Agent"] = navigator.userAgent;
  // Ask for one byte: a manifest is small, a media playlist segment is not.
  if (!has("range")) headers.Range = "bytes=0-0";
  return headers;
}

async function probeStreamUrl(candidate) {
  const url = candidate && typeof candidate.url === "string" ? candidate.url : "";
  if (!url) return { ok: false, status: 0, stale: false, skipped: true };
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return { ok: false, status: 0, stale: false, skipped: true };
    }
  } catch {
    return { ok: false, status: 0, stale: false, skipped: true };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FRESHNESS_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: "GET",
      credentials: "include",
      cache: "no-store",
      headers: freshnessHeaders(candidate),
      signal: controller.signal,
    });
    const status = Number(res && res.status) || 0;
    // 416 means the URL is alive and only refused the 1-byte range.
    if (res && (res.ok || status === 416)) return { ok: true, status, stale: false };
    return { ok: false, status, stale: STALE_STREAM_STATUS.has(status) };
  } catch (error) {
    return { ok: false, status: 0, stale: false, error: String((error && error.name) || error) };
  } finally {
    clearTimeout(timer);
  }
}

// The tab's player knows which URL still works: prefer the one that is actually
// playing, then the longest. Header and query values stay in memory only.
function liveCandidateFromState(state, frameId) {
  const videos = Array.isArray(state && state.videos) ? state.videos : [];
  return videos
    .filter((v) => v && !v.ended && (!Number.isInteger(frameId) || v.frameId === frameId))
    .map((v) => v.url ? v : { url: v.src, paused: v.paused, frameId: v.frameId,
      currentTime: v.currentTime, duration: v.duration })
    .filter((v) => /^https?:\/\//i.test(v.url) && !isProbeNoise(v.url) && !isAudioCandidateItem(v))
    .sort((a, b) => {
      if ((a.paused === false) !== (b.paused === false)) return Number(b.paused === false) - Number(a.paused === false);
      const playing = (Number(b.currentTime) > 0 ? 1 : 0) - (Number(a.currentTime) > 0 ? 1 : 0);
      if (playing !== 0) return playing;
      return (Number(b.duration) || 0) - (Number(a.duration) || 0);
    })[0] || null;
}

function knownFrameIds(state, preferredFrameId = null) {
  const frameIds = new Set([0]);
  const addFrame = (raw) => {
    const id = Number(raw);
    if (Number.isInteger(id) && id >= 0) frameIds.add(id);
  };
  addFrame(preferredFrameId);
  addFrame(state.nowPlaying?.frameId);
  addFrame(state.mseFrameId);
  for (const frame of state.frameGraph.values()) addFrame(frame.frameId);
  if (state.frameResources && typeof state.frameResources.keys === "function") {
    for (const frameId of state.frameResources.keys()) addFrame(frameId);
  }
  for (const video of state.videos || []) addFrame(video && video.frameId);
  if (state.requestMeta && typeof state.requestMeta.values === "function") {
    for (const meta of state.requestMeta.values()) addFrame(meta && meta.frameId);
  }
  return frameIds;
}

function raceDeadline(promise, ms) {
  let timer = null;
  return Promise.race([
    Promise.resolve(promise).then((value) => ({ settled: true, value }), () => ({ settled: true, value: null })),
    new Promise((resolve) => { timer = setTimeout(() => resolve({ settled: false, value: null }), ms); }),
  ]).then((result) => {
    if (timer) clearTimeout(timer);
    return result;
  });
}

const CLICK_TARGETED_MS = 100;
const CLICK_DISCOVERY_MS = 250;

// Click-time discovery (WP-09): one targeted read within 100 ms when the
// frame is known; on absence one bounded read-only 250 ms all-frame sweep.
// Late replies from an expired phase are discarded, never pushed.
async function discoverClickVideos(tabId, preferredFrameId = null) {
  if (!Number.isInteger(tabId) || tabId < 0) return null;
  const state = getState(tabId);
  const frameIds = knownFrameIds(state, preferredFrameId);
  const videos = [];
  let phase = 0;
  const readFrame = async (frameId, myPhase) => {
    try {
      const res = await chrome.tabs.sendMessage(tabId, { type: "getVideoState" }, { frameId });
      if (myPhase !== phase || !Array.isArray(res?.videos)) return false;
      if (typeof res.doc === "string" && res.doc) {
        touchFrameGraph(state, { frameId, doc: res.doc, route: Number.isInteger(res.route) ? res.route : undefined });
      }
      for (const item of res.videos) {
        if (item && typeof item === "object") {
          videos.push({
            ...item, frameUrl: res.frameUrl || item.frameUrl, frameId,
            ...(res.doc ? { doc: res.doc, route: res.route } : {}),
          });
        }
      }
      return true;
    } catch { return false; }
  };
  const runPhase = async (work, ms) => {
    const myPhase = ++phase;
    const result = await raceDeadline(work(myPhase), ms);
    if (!result.settled) phase += 1;
    return result.settled;
  };
  if (Number.isInteger(preferredFrameId) && preferredFrameId >= 0) {
    await runPhase((myPhase) => readFrame(preferredFrameId, myPhase), CLICK_TARGETED_MS);
    if (videos.length) return { videos };
  }
  // One bounded sweep: read every known frame, reconnect frames with no
  // answering script once, and re-read — all inside the same 250 ms budget
  // and still without any playback mutation.
  await runPhase(async (myPhase) => {
    const frames = [...frameIds];
    const answered = await Promise.all(frames.map(async (frameId) => (await readFrame(frameId, myPhase)) ? frameId : null));
    const missing = frames.filter((frameId) => !answered.includes(frameId));
    if (!missing.length) return;
    let injectedFrames = [];
    try { injectedFrames = await injectTabContentScripts(tabId); } catch { injectedFrames = []; }
    const retryFrames = new Set([...missing,
      ...injectedFrames.filter((frameId) => !frameIds.has(frameId))]);
    await Promise.all([...retryFrames].map((frameId) => readFrame(frameId, myPhase)));
  }, CLICK_DISCOVERY_MS);
  return videos.length ? { videos } : null;
}

async function getTabVideoState(tabId, preferredFrameId = null) {
  if (!Number.isInteger(tabId) || tabId < 0) return null;
  const state = getState(tabId);
  const frameIds = knownFrameIds(state, preferredFrameId);
  const videos = [];
  const readFrame = async (frameId) => {
    try {
      const res = await chrome.tabs.sendMessage(tabId, { type: "getVideoState" }, { frameId });
      if (!Array.isArray(res?.videos)) return false;
      if (typeof res.doc === "string" && res.doc) {
        touchFrameGraph(state, { frameId, doc: res.doc, route: Number.isInteger(res.route) ? res.route : undefined });
      }
      for (const item of res.videos) {
        if (item && typeof item === "object") {
          videos.push({
            ...item, frameUrl: res.frameUrl || item.frameUrl, frameId,
            ...(res.doc ? { doc: res.doc, route: res.route } : {}),
          });
        }
      }
      return true;
    } catch { return false; }
  };
  const missing = (await Promise.all([...frameIds].map(async (frameId) =>
    (await readFrame(frameId)) ? null : frameId))).filter((frameId) => frameId !== null);
  if (missing.length) {
    const injectedFrames = await injectTabContentScripts(tabId);
    const retryFrames = new Set([...missing, ...injectedFrames.filter((frameId) => !frameIds.has(frameId))]);
    await Promise.all([...retryFrames].map(readFrame));
  }
  return videos.length ? { videos } : null;
}

function mergeLiveCandidate(tabId, current, live) {
  // A live replacement can move to a different CDN. Never replay the
  // previous origin's headers or cached manifest against the new address.
  if (current && safeOrigin(current.url) !== safeOrigin(live.url)) current = null;
  if (current?.url !== live.url && current) {
    current = { ...current };
    delete current.manifestBody;
    delete current.playUrl;
  }
  const tabStateEntry = tabId > 0 ? getState(tabId) : null;
  const capturedHeaders = tabStateEntry && tabStateEntry.requestHeaders.get(live.url);
  const baseHeaders = (live.headers && Object.keys(live.headers).length ? live.headers : null) ||
    (capturedHeaders && Object.keys(capturedHeaders).length ? capturedHeaders : null) ||
    (current && current.headers) || {};
  const baseAudioHeaders = (live.audioHeaders && Object.keys(live.audioHeaders).length ? live.audioHeaders : null) ||
    (current && current.audioHeaders) || {};
  return {
    ...(current || {}),
    ...live,
    url: live.url,
    kind: live.kind || (current && current.kind) || undefined,
    headers: baseHeaders,
    audioUrl: live.audioUrl || (current && current.audioUrl) || "",
    audioHeaders: baseAudioHeaders,
    frameId: live.frameId != null ? live.frameId : (current && current.frameId != null ? current.frameId : null),
    capturedAt: Date.now(),
    verified: true,
  };
}

// Returns { pageLaunch: true } when the only remaining rung is the page itself.
// Mutates payload.candidates only when a fresher URL really replaced the stale
// one, so the plan message never carries a URL that was just rejected.
async function refreshStaleCandidate(payload) {
  const source = payload && typeof payload === "object" ? payload : {};
  const candidates = Array.isArray(source.candidates) ? source.candidates : [];
  if (source.action !== "play" || !candidates.length) return { checked: false, pageLaunch: false };
  const selected = candidates[0];
  if (!selected || selected.kind === "page" || selected.url === source.pageUrl) {
    return { checked: false, pageLaunch: false };
  }
  // A signed URL with a known deadline is refreshed from the live player even
  // when it was captured seconds ago: freshness of the capture says nothing
  // about the lifetime of the token inside it.
  const horizonMs = remainingTokenHorizonMs(selected.url, Date.now());
  if (horizonMs != null && horizonMs <= TOKEN_REFRESH_HORIZON_MS) {
    const nearTabId = Number.isInteger(source.tabId) ? source.tabId : 0;
    const state = nearTabId > 0 ? await getTabVideoState(nearTabId, selected.frameId) : null;
    const live = liveCandidateFromState(state, selected.frameId);
    if (live?.paused === false) return { player: live };
    if (live && live.url && live.url !== selected.url) {
      const next = mergeLiveCandidate(nearTabId, selected, live);
      source.candidates = [next, ...candidates.slice(1).filter((item) => item && item.url !== next.url)];
      bgLog("stream freshness: near-expiry token replaced by the live player URL");
      return { checked: true, refreshed: true, nearExpiry: true, pageLaunch: false };
    }
    if (source.pageUrl && isYtdlPage(source.pageUrl)) {
      bgLog("stream freshness: near-expiry token, falling back to the page rung");
      return { checked: true, refreshed: false, nearExpiry: true, pageLaunch: true };
    }
    // No live copy yet: keep the captured URL rather than spending it on a
    // probe. The host planner still gates it before mpv starts.
    return { checked: true, refreshed: false, nearExpiry: true, pageLaunch: false };
  }
  const capturedAt = Number(selected.capturedAt) || 0;
  if (capturedAt > 0 && Date.now() - capturedAt < FRESH_CAPTURE_SKIP_MS) {
    return { checked: false, skipped: "fresh", pageLaunch: false };
  }
  if (skipPreLaunchProbe(selected)) {
    return { checked: false, skipped: "signed", pageLaunch: false };
  }
  const probe = await probeStreamUrl(selected);
  if (!probe.stale) return { checked: true, pageLaunch: false, status: probe.status };
  // Dead link: keep it out of the ladder and ask the player for its current one.
  selected.verified = false;
  const tabId = Number.isInteger(source.tabId) ? source.tabId : 0;
  const state = tabId > 0 ? await getTabVideoState(tabId, selected.frameId) : null;
  const live = liveCandidateFromState(state, selected.frameId);
  if (live?.paused === false) return { player: live };
  if (live && live.url !== selected.url) {
    const next = mergeLiveCandidate(tabId, selected, live);
    source.candidates = [next, ...candidates.slice(1).filter((item) => item && item.url !== next.url)];
    const recheck = await probeStreamUrl(next);
    if (!recheck.stale) {
      bgLog("stream freshness: stale candidate replaced by the live player URL");
      return { checked: true, pageLaunch: false, refreshed: true, status: recheck.status };
    }
  }
  if (source.pageUrl && isYtdlPage(source.pageUrl)) {
    bgLog("stream freshness: stale candidate, falling back to the page rung");
    return { checked: true, pageLaunch: true, refreshed: false, status: probe.status };
  }
  return { checked: true, pageLaunch: false, refreshed: false, status: probe.status };
}

// A signed manifest can die between the click-time probe and mpv's first
// request (the page's own player rotates its copy, the CDN expires the token).
// The host then reports a 403 and the click fails even though the tab is still
// playing. Ask the tab for the URL it is using right now and relaunch once.
const STALE_LAUNCH_FAILURE_RE = /\b(?:401|403|404)\b|forbidden|expired|token|stale/i;

function isStaleLaunchFailure(result) {
  if (!result || result.ok !== false) return false;
  return STALE_LAUNCH_FAILURE_RE.test(String(result.error || "") + " " + String(result.code || ""));
}

// A cold launch can become a live transfer during a freshness check or
// startup retry. Re-enter through arm so it cannot open a second audible player.
async function launchRefreshedPlayer(source, live) {
  const tab = await chrome.tabs.get(source.tabId).catch(() => null);
  if (!tab || (tab.url !== source.pageUrl && live.frameId === 0)) return ownershipFailure();
  const candidate = mergeLiveCandidate(tab.id, source.candidates?.[0], live);
  const out = await launch(tab, live.url, "play", {
    candidate, sampledTabId: tab.id, player: { ...live, src: live.url },
    subtitlesDisabled: source.subtitlesDisabled, selectedAudioTrack: source.selectedAudioTrack,
    selectedSubtitleUrl: source.subtitles?.find((track) => track.selected)?.url,
  });
  return out.result;
}

async function retryWithLiveCandidate(payload) {
  const source = payload && typeof payload === "object" ? payload : {};
  if (source.liveRetry === true) return null;
  const tabId = Number.isInteger(source.tabId) ? source.tabId
    : Number.isInteger(source.intent && source.intent.tabId) ? source.intent.tabId : 0;
  if (tabId <= 0) return null;
  const currentList = Array.isArray(source.candidates) ? source.candidates
    : (source.intent && Array.isArray(source.intent.candidates) ? source.intent.candidates : []);
  const current = currentList[0] || null;
  const state = await getTabVideoState(tabId, current && current.frameId);
  const live = liveCandidateFromState(state, current?.frameId);
  if (live?.paused === false) return launchRefreshedPlayer(source, live);
  if (!live || typeof live.url !== "string" || !live.url) return null;
  if (current && current.url === live.url) return null;
  const next = mergeLiveCandidate(tabId, current, live);
  bgLog("launch retry: planned URL died, retrying the tab's live player URL");
  return launchPlanDispatch({
    ...source,
    action: "play",
    url: live.url,
    liveRetry: true,
    // The retry must keep the launch's identity: a plan message keeps its title
    // on intent.title, and the live candidate may not carry an audioUrl yet.
    title: source.title || (source.intent && source.intent.title) || "",
    audioUrl: next.audioUrl || source.audioUrl || "",
    candidates: [next, ...currentList.filter((item) => item && item.url && item.url !== next.url)],
  });
}

// Card S4b: build the launchPlan message consumed by native-host protocol.js
// validateLaunchPlan (action, intent, prefs).
function buildLaunchPlanMessage(payload) {
  const source = payload && typeof payload === "object" ? payload : {};
  const cleanCandidate = (candidate) => {
    if (!candidate || typeof candidate.url !== "string" || !candidate.url || isProbeNoise(candidate.url)) return null;
    let href;
    try {
      const parsed = new URL(candidate.url);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
      href = parsed.href;
    } catch {
      return null;
    }
    // Candidate headers are already proper HTTP names (Referer, Cookie, ...);
    // pass them through after cleaning, do not re-map them as logical keys.
    // MAIN-world captures may arrive with no headers at all, so backfill the
    // three always-safe request headers from the candidate frame / page URL.
    const rawHeaders = requestHeaderMap(backfillStreamHeaders(
      candidate.headers, href,
      typeof candidate.frameUrl === "string" ? candidate.frameUrl : "",
      typeof source.pageUrl === "string" ? source.pageUrl : "",
    ));
    const headers = {};
    for (const [name, value] of Object.entries(rawHeaders)) {
      const key = String(name).slice(0, 80);
      if (!/^[A-Za-z0-9-]+$/.test(key) || typeof value !== "string" || !value) continue;
      headers[key] = value.slice(0, 4000);
    }
    // The video candidate already knows its paired audio playlist (FebBox-style
    // split HLS). Dropping it here forced the host to rediscover audio from a
    // candidate list that excludes audio-only streams, so the plan had no audio.
    let audioUrl = "";
    if (typeof candidate.audioUrl === "string" && candidate.audioUrl && !isProbeNoise(candidate.audioUrl)) {
      try {
        const parsed = new URL(candidate.audioUrl);
        if (parsed.protocol === "http:" || parsed.protocol === "https:") audioUrl = parsed.href;
      } catch { /* keep it unpaired rather than send a malformed URL */ }
    }
    const audioHeaders = {};
    for (const [name, value] of Object.entries(candidate.audioHeaders && typeof candidate.audioHeaders === "object" ? candidate.audioHeaders : {})) {
      const key = String(name).slice(0, 80);
      if (!/^[A-Za-z0-9-]+$/.test(key) || typeof value !== "string" || !value) continue;
      audioHeaders[key] = value.slice(0, 4000);
    }
    return {
      url: href,
      kind: String(candidate.kind || candidate.streamType || "stream").slice(0, 40),
      // The planned launch opens a temp master or a signed manifest, so mpv has
      // no page title of its own to show. Carry it through the plan.
      title: typeof candidate.title === "string" ? candidate.title.slice(0, 300) : "",
      // Split-audio matching on the host prefers the track the page is playing
      // and a same-renderer name, so both have to survive the payload.
      language: typeof candidate.language === "string" ? candidate.language.slice(0, 40) : "",
      name: typeof candidate.name === "string" ? candidate.name.slice(0, 200) : "",
      ...(candidate.isVideoOnly === true ? { isVideoOnly: true } : {}),
      headers,
      audioUrl,
      audioHeaders,
      // A browser-captured manifest lets the host plan without re-fetching it.
      ...(typeof candidate.manifestBody === "string" && candidate.manifestBody.length > 0 &&
        candidate.manifestBody.length <= 262144 ? { manifestBody: candidate.manifestBody } : {}),
      capturedAt: Number.isFinite(Number(candidate.capturedAt)) ? Number(candidate.capturedAt) : 0,
      frameId: Number.isInteger(candidate.frameId) ? candidate.frameId : null,
      staticScore: Number.isFinite(Number(candidate.score)) ? Math.round(Number(candidate.score)) : 0,
      // The host skips the click-time probe race only for a candidate that
      // is both live and already verified, so both verdicts must travel.
      liveBoosted: candidate.liveBoosted === true,
      verified: candidate.verified === true,
      ...(candidate.evidence && typeof candidate.evidence === "object" &&
        Number.isInteger(Number(candidate.evidence.ageMs)) && Number(candidate.evidence.ageMs) >= 0 &&
        (candidate.evidence.status === 200 || candidate.evidence.status === 206) &&
        Number.isInteger(Number(candidate.evidence.qualityEpoch)) &&
        ["response", "element", "graph"].includes(candidate.evidence.origin)
        ? {
          evidence: {
            ageMs: Number(candidate.evidence.ageMs),
            status: candidate.evidence.status,
            advancing: candidate.evidence.advancing === true,
            paired: candidate.evidence.paired === true,
            qualityEpoch: Number(candidate.evidence.qualityEpoch),
            origin: candidate.evidence.origin,
          },
        } : {}),
      ...(candidate.readEvidence && typeof candidate.readEvidence === "object" &&
        Number.isInteger(Number(candidate.readEvidence.fullResponses)) &&
        Number.isInteger(Number(candidate.readEvidence.ageMs))
        ? {
          readEvidence: {
            fullResponses: Number(candidate.readEvidence.fullResponses),
            complete: candidate.readEvidence.complete === true,
            ageMs: Number(candidate.readEvidence.ageMs),
          },
        } : {}),
      ...(Array.isArray(candidate.childReads) ? {
        childReads: candidate.childReads.slice(0, 2)
          .filter((child) => child && typeof child.url === "string" && child.url &&
            Number.isInteger(Number(child.fullResponses)) && Number.isInteger(Number(child.ageMs)))
          .map((child) => ({
            url: String(child.url),
            fullResponses: Number(child.fullResponses),
            complete: child.complete === true,
            ageMs: Number(child.ageMs),
          })),
      } : {}),
    };
  };
  // Dispatch installs an explicit page rung when there is no usable capture.
  const candidates = (Array.isArray(source.candidates) ? source.candidates : [])
    .map(cleanCandidate)
    .filter(Boolean)
    .slice(0, 50);
  // Page <track> subtitles (including same-origin frames) and HLS subtitle
  // renditions need to travel with the intent. stream-plan.js pairs them with
  // the selected variant, so they must not be left in the thin fallback only.
  const cleanSubtitle = (raw) => {
    if (!raw || typeof raw.url !== "string" || !raw.url) return null;
    let href;
    try {
      const parsed = new URL(raw.url);
      const inline = parsed.protocol === "blob:" && typeof raw.inlineVtt === "string" &&
        raw.inlineVtt.startsWith("WEBVTT\n") && raw.inlineVtt.length <= 262144;
      if (!inline && parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
      href = parsed.href;
    } catch {
      return null;
    }
    const kind = String(raw.kind || "subtitles").toLowerCase() === "captions" ? "captions" : "subtitles";
    const headers = {};
    for (const [name, value] of Object.entries(raw.headers && typeof raw.headers === "object" ? raw.headers : {})) {
      const key = String(name).slice(0, 80);
      if (!/^[A-Za-z0-9-]+$/.test(key) || typeof value !== "string" || !value) continue;
      headers[key] = value.slice(0, 4000);
    }
    return {
      url: href,
      kind,
      ...(raw.selected ? { selected: true } : {}),
      ...(typeof raw.inlineVtt === "string" && raw.inlineVtt.startsWith("WEBVTT\n") && raw.inlineVtt.length <= 262144
        ? { inlineVtt: raw.inlineVtt } : {}),
      language: String(raw.language || raw.srclang || "").slice(0, 20),
      srclang: String(raw.srclang || raw.language || "").slice(0, 20),
      label: String(raw.label || raw.name || "").slice(0, 80),
      headers,
    };
  };
  const sourceTracks = Array.isArray(source.subtitles) ? source.subtitles : [];
  const checkedBlob = sourceTracks.find((track) => track?.selected && track.url?.startsWith("blob:"));
  const subtitles = sourceTracks.map(cleanSubtitle)
    .filter(Boolean)
    .slice(0, 20);
  const now = source.nowPlaying && typeof source.nowPlaying === "object" ? source.nowPlaying : null;
  const height = Number(source.height) || Number(now && now.height) || 0;
  // Keep the thin launch payload alongside the intent: the host falls back to
  // yt-dlp when the plan finds nothing, and that fallback needs url/headers.
  // nowPlaying is dropped because a frame URL can carry tokens; the intent has
  // the cleaned copy the plan needs.
  const fallbackPayload = buildThinLaunchMessage({ ...source, subtitles: undefined });
  delete fallbackPayload.nowPlaying;
  // The intent already carries each captured manifest once, and the thin
  // fallback never reads a body, so do not ship a second copy of up to 256 KB.
  if (Array.isArray(fallbackPayload.candidates)) {
    fallbackPayload.candidates = fallbackPayload.candidates.map((candidate) => {
      if (!candidate || typeof candidate !== "object" || !("manifestBody" in candidate)) return candidate;
      const thinCandidate = { ...candidate };
      delete thinCandidate.manifestBody;
      return thinCandidate;
    });
  }
  const message = {
    ...fallbackPayload,
    action: "launchPlan",
    intent: {
      pageUrl: typeof source.pageUrl === "string" ? source.pageUrl : "",
      tabId: Number.isInteger(source.tabId) ? source.tabId : null,
      playerArchetype: knownPlayerArchetype(source.playerArchetype),
      title: typeof source.title === "string" ? source.title.slice(0, 300) : "",
      candidates,
      tracks: subtitles,
      ...(checkedBlob || subtitles.some((track) => track.selected) ? { requestSelectedCues: true } : {}),
      ...(checkedBlob ? { pendingCaption: { url: checkedBlob.url.slice(0, 2048),
        language: String(checkedBlob.language || "").slice(0, 20), label: String(checkedBlob.label || "").slice(0, 80) } } : {}),
      currentTime: Number.isFinite(Number(source.startTime)) ? Math.max(0, Number(source.startTime)) : 0,
      duration: Number.isFinite(Number(source.duration)) ? Math.max(0, Number(source.duration)) : 0,
      nowPlaying: now ? {
        height: Number(now.height) || 0,
        duration: Number(now.duration) || 0,
        currentTime: Math.max(0, Number(now.currentTime) || 0),
        subLang: String(now.subLang || "").slice(0, 20),
      } : null,
    },
    prefs: { maxHeight: Number.isFinite(height) && height > 0 ? Math.round(height) : 0 },
  };
  return fitSubtitleMessage(message, subtitles);
}

function canWatchLateSubtitles(payload, planMessage) {
  const intent = planMessage && planMessage.intent;
  const plannedSubtitles = Array.isArray(intent?.subs) ? intent.subs : intent?.tracks;
  if (!payload || payload.action !== "play" || payload.forcePageUrl ||
      payload.subtitlesDisabled === true || !Array.isArray(payload.subtitles) || payload.subtitles.length ||
      !Array.isArray(plannedSubtitles) || plannedSubtitles.length ||
      isYoutubeVideoPage(payload.pageUrl) || isYoutubeMediaUrl(payload.url)) return false;
  const candidates = Array.isArray(intent.candidates) ? intent.candidates : [];
  if (!candidates.length || candidates.some((candidate) => isYoutubeMediaUrl(candidate.url))) return false;
  return Number.isInteger(candidates[0].frameId);
}

function sendLateSubtitleBatch(watch, subtitles) {
  if (!watch || watch.cancelled || Date.now() > watch.expiresAt || !watch.started ||
      !watch.port || !watch.launchId || !subtitles.length) return false;
  try {
    watch.port.postMessage({
      action: "attachLateSubtitles",
      launchId: watch.launchId,
      tabId: watch.tabId,
      frameId: watch.frameId,
      subtitles: subtitles.slice(0, 8),
    });
    return true;
  } catch {
    cancelLateSubtitleWatch(watch);
    return false;
  }
}

function cancelLateSubtitleWatch(expected = null, frameId = null) {
  const byTab = Number.isInteger(expected);
  const watch = byTab ? activeLateSubtitleWatch : (expected || activeLateSubtitleWatch);
  if (!watch || watch.cancelled || (byTab && watch.tabId !== expected) ||
      (byTab && Number.isInteger(frameId) && watch.frameId !== frameId) ||
      (!byTab && expected && activeLateSubtitleWatch !== expected)) return false;
  watch.cancelled = true;
  if (watch.timer) clearTimeout(watch.timer);
  if (activeLateSubtitleWatch === watch) activeLateSubtitleWatch = null;
  try {
    const pending = chrome.tabs.sendMessage(watch.tabId, {
      type: "stopLateSubtitleCapture", watchId: watch.id,
    }, { frameId: watch.frameId });
    if (pending && typeof pending.catch === "function") pending.catch(() => {});
  } catch { /* the frame may already be gone */ }
  if (watch.port && watch.launchId) {
    try {
      watch.port.postMessage({ action: "cancelLateSubtitles", launchId: watch.launchId,
        tabId: watch.tabId, frameId: watch.frameId });
    } catch { /* the native port is already closed */ }
  }
  return true;
}

function armLateSubtitleWatch(payload, planMessage) {
  const candidate = planMessage?.intent?.candidates?.[0];
  if (!canWatchLateSubtitles(payload, planMessage) || !Number.isInteger(payload.tabId) ||
      !Number.isInteger(candidate?.frameId)) return null;
  cancelLateSubtitleWatch();
  const watch = {
    id: "late-sub-" + Date.now() + "-" + (++lateSubtitleWatchSeq),
    tabId: payload.tabId,
    frameId: candidate.frameId,
    pageUrl: payload.pageUrl || "",
    createdAt: Date.now(),
    expiresAt: Date.now() + LATE_SUBTITLE_WATCH_MS,
    started: false,
    launchId: "",
    port: null,
    cancelled: false,
    busy: false,
    needsScan: false,
    seen: new Set(),
    preparing: new Set(),
    lastTry: new Map(),
    pending: [],
    timer: null,
  };
  activeLateSubtitleWatch = watch;
  watch.timer = setTimeout(() => cancelLateSubtitleWatch(watch), LATE_SUBTITLE_WATCH_MS);
  if (watch.timer && typeof watch.timer.unref === "function") watch.timer.unref();
  try {
    const pending = chrome.tabs.sendMessage(watch.tabId, {
      type: "startLateSubtitleCapture", watchId: watch.id, durationMs: LATE_SUBTITLE_WATCH_MS,
    }, { frameId: watch.frameId });
    Promise.resolve(pending).then((reply) => {
      if (activeLateSubtitleWatch !== watch || watch.cancelled) return;
      if (!reply || reply.ok !== true) {
        cancelLateSubtitleWatch(watch);
        return;
      }
      void dispatchLateSubtitles(watch.tabId, watch.frameId);
    }).catch(() => {
      cancelLateSubtitleWatch(watch);
    });
  } catch {
    cancelLateSubtitleWatch(watch);
  }
  return watch;
}

async function dispatchLateSubtitles(tabId, frameId) {
  const watch = activeLateSubtitleWatch;
  if (!watch || watch.cancelled || watch.tabId !== tabId || watch.frameId !== frameId ||
      Date.now() > watch.expiresAt) return;
  if (watch.busy) {
    watch.needsScan = true;
    return;
  }
  watch.busy = true;
  try {
    const state = getState(tabId);
    const candidates = (state.subs || []).filter((sub) => sub && sub.url && sub.frameId === frameId).slice(0, 20);
    const ready = [];
    const maxReady = watch.started ? candidates.length : Math.max(0, 8 - watch.pending.length);
    for (const sub of candidates) {
      if (ready.length >= maxReady) break;
      if (watch.cancelled || activeLateSubtitleWatch !== watch) break;
      const key = subtitleStorageKey(sub.url);
      if (watch.seen.has(key) || watch.preparing.has(key)) continue;
      const lastTry = Number(watch.lastTry.get(key)) || 0;
      if (Date.now() - lastTry < 500) continue;
      watch.lastTry.set(key, Date.now());
      watch.preparing.add(key);
      try {
        let candidate = { ...sub, selected: false };
        if (/^blob:/i.test(candidate.url)) {
          candidate.inlineVtt = await globalThis.browserSubtitleCues(tabId, {
            ...candidate, frameId, selected: false,
          });
          if (!candidate.inlineVtt) continue;
        } else {
          const frameUrl = candidate.frameUrl || frameGraphFor(state, frameId)?.origin || "";
          const rawHeaders = state.requestHeaders.get(candidate.url) || candidate.headers || {};
          const headers = backfillStreamHeaders(rawHeaders, candidate.url, frameUrl, watch.pageUrl);
          const cookie = await cookiesForUrl(candidate.url);
          if (cookie && !Object.keys(headers).some((name) => name.toLowerCase() === "cookie")) {
            headers.Cookie = cookie;
          }
          candidate = { ...candidate, headers };
        }
        if (watch.cancelled || activeLateSubtitleWatch !== watch) break;
        const cleaned = buildLaunchPlanMessage({ tabId, pageUrl: watch.pageUrl, subtitles: [candidate] })
          ?.intent?.tracks?.[0];
        if (!cleaned) continue;
        watch.seen.add(key);
        ready.push(cleaned);
      } finally {
        watch.preparing.delete(key);
      }
    }
    if (ready.length) {
      if (watch.started) {
        for (let offset = 0; offset < ready.length; offset += 8) {
          if (!sendLateSubtitleBatch(watch, ready.slice(offset, offset + 8))) break;
        }
      } else {
        watch.pending.push(...ready);
      }
    }
  } catch { /* late captions are best effort and never disturb playback */ }
  finally {
    watch.busy = false;
    if (watch.needsScan && !watch.cancelled) {
      watch.needsScan = false;
      void dispatchLateSubtitles(tabId, frameId);
    }
  }
}

// WP-24: MAX_LAUNCH_EVENTS now lives in shared/launch-status.js with the reducer.

// Worker-RAM trace display (WP-03): host bridge-stage marks for the attempt
// currently on display, plus the last 8 attempts per tab. Stale or
// out-of-order frames (older epoch, or a different attempt/launch than the
// displayed one) never move the display.
const HOST_TRACE_STAGES = new Set([
  "received", "plan", "spawn", "loaded", "seekSent", "seekSettled", "audioReady",
  "captionReady", "motion", "revealed", "ended",
]);
let displayedTrace = null;
const traceHistories = new Map();
let copyCommandRam = null;
const COPY_COMMAND_TTL_MS = 60000;

function beginDisplayedTrace(launchId) {
  if (!launchId || !displayedTrace || displayedTrace.launchId === launchId) return;
  displayedTrace = { attemptId: displayedTrace.attemptId, launchId, epoch: displayedTrace.epoch, marks: [] };
}

// WP-19: pending acknowledged controls by requestId, settled by the launch
// port listener (negotiated replies and legacy bridgeControl results alike).
const pendingBridgeControls = new Map();
// WP-22: pending finishReturn requests by requestId, settled by the launch
// port listener before the negotiated-reply skip (raw posts are not client
// requests, so their replies must still settle here in both modes).
const pendingFinishReturns = new Map();
let bridgeReturn2Advertised = false;
// Negotiated hello features for the current launch session. The V2 popup
// panel, mirror forwarding and bridge controls exist only when the
// matching feature was actually negotiated; a V1 (legacy) launch keeps
// the V1 picker and return flow and never caches bridge-state snapshots.
let bridgeNegotiatedFeatures = [];

function setBridgeNegotiatedFeatures(features) {
  bridgeNegotiatedFeatures = Array.isArray(features) ? features.slice() : [];
  bridgeReturn2Advertised = bridgeNegotiatedFeatures.includes("return2");
}

function bridgeFeature(name) {
  return bridgeNegotiatedFeatures.includes(name);
}
// WP-21: bridge-view subscribers (popup ports) and per-tab forward throttle.
const bridgeViewSubscribers = new Map();
const bridgeViewTabState = new Map();

function bridgeStatusFor(tabId) {
  const helper = globalThis.EnhancedMpvBridge;
  const nowMs = Date.now();
  const state2 = bridgeFeature("state2");
  const fresh = state2
    ? (helper && typeof helper.freshStateSnapshot === "function"
      ? helper.freshStateSnapshot(bridgeStateCache, nowMs)
      : (bridgeStateCache && nowMs - bridgeStateCache.receivedAt <= 3500 ? bridgeStateCache.state : null))
    : null;
  const ageMs = helper && typeof helper.stateSnapshotAgeMs === "function"
    ? helper.stateSnapshotAgeMs(bridgeStateCache, nowMs)
    : (bridgeStateCache ? Math.max(0, nowMs - bridgeStateCache.receivedAt) : null);
  let candidateCount = 0;
  try {
    const tabState = getState(tabId);
    candidateCount = tabState && Array.isArray(tabState.videos) ? tabState.videos.length : 0;
  } catch { candidateCount = 0; }
  if (!candidateCount && launchStatus && launchStatus.planned) {
    candidateCount = 1 + (Number(launchStatus.planned.fallbackCount) || 0);
  }
  const returnOwnerForTab = returnOwners.get(tabId);
  return {
    connected: Boolean(state2 && (activeLaunchPort || fresh)),
    candidateCount,
    state: fresh,
    ageMs,
    state2,
    control2: bridgeFeature("control2"),
    tracks2: bridgeFeature("tracks2"),
    code: fresh ? "OK" : "STATE_UNAVAILABLE",
    // WP-22: return affordances enable only when return2 was advertised;
    // an uncertain finish keeps the owner for the explicit Resume here.
    return2: Boolean(returnOwnerForTab?.return2 || bridgeReturn2Advertised),
    returnUncertain: returnOwnerForTab?.returnUncertain === true,
    ...(returnOwnerForTab?.returnUncertain === true && returnOwnerForTab.returnResume
      ? { resume: returnOwnerForTab.returnResume } : {}),
  };
}

function notifyBridgeView(tabId, force = false) {
  if (!Number.isInteger(tabId)) return;
  const view = bridgeStatusFor(tabId);
  const snap = view.state;
  const nowMs = Date.now();
  const resumeId = view.resume?.returnId || null;
  const flagsChanged = (sub) => sub.lastReturn2 !== view.return2 ||
    sub.lastReturnUncertain !== view.returnUncertain || sub.lastResumeId !== resumeId;
  for (const [port, sub] of bridgeViewSubscribers) {
    if (sub.tabId !== tabId) continue;
    // WP-23: return flag changes publish immediately even at one revision.
    // A forced publish (CONFLICT resync) bypasses the throttle entirely.
    const isDiscrete = force || (snap && snap.revision !== sub.lastRevision) || flagsChanged(sub);
    if (!isDiscrete && nowMs - sub.lastSentAt < 1000) continue;
    try {
      port.postMessage({ type: "view", ...view });
      sub.lastSentAt = nowMs;
      if (snap) sub.lastRevision = snap.revision;
      sub.lastReturn2 = view.return2;
      sub.lastReturnUncertain = view.returnUncertain;
      sub.lastResumeId = resumeId;
    } catch { /* popup closed */ }
  }
  // Forward to the exact return-owner frame only (WP-21 step 2).
  const owner = returnOwners.get(tabId);
  if (owner && owner.doc && snap) {
    const last = bridgeViewTabState.get(tabId) || {};
    const isDiscrete = snap.revision !== last.revision ||
      last.return2 !== view.return2 || last.returnUncertain !== view.returnUncertain ||
      last.resumeId !== resumeId;
    if (isDiscrete || nowMs - (last.at || 0) >= 1000) {
      bridgeViewTabState.set(tabId, {
        at: nowMs, revision: snap.revision,
        return2: view.return2, returnUncertain: view.returnUncertain, resumeId,
      });
      try {
        const sent = chrome.tabs.sendMessage(tabId, {
          type: "bridgeMirror", doc: owner.doc, route: owner.route, id: owner.id, state: snap,
          return2: view.return2 === true, returnUncertain: view.returnUncertain === true,
        }, { frameId: owner.frameId });
        if (sent && typeof sent.catch === "function") sent.catch(() => {});
      } catch { /* frame gone */ }
    }
  }
}

function bridgeControlSenderOk(sender) {
  try {
    return Boolean(sender && chrome.runtime && sender.id === chrome.runtime.id &&
      typeof sender.url === "string" &&
      sender.url.startsWith(chrome.runtime.getURL("")));
  } catch {
    return false;
  }
}

function runBridgeControl(request) {
  const hostDeadlineMs = request.op === "position" ? 2500
    : request.op === "audio" || request.op === "caption" || request.op === "quality" ? 3200
      : 800;
  // WP-20 B1: track ops get one 3200 ms client deadline from dispatch,
  // inclusive of rollback — no extra 250 ms. Other ops keep WP-19 timing.
  const isTrackOp = request.op === "audio" || request.op === "caption" ||
    request.op === "quality";
  // WP-23 (WP-22 timing amendment): one 10450 ms outer deadline for return
  // from dispatch — 4000 pre-pause + 4500 host watchdog + 700 exit + 1000
  // local confirmation + 250 messaging margin, each phase failing promptly.
  const timeoutMs = request.op === "return" ? 10450
    : isTrackOp ? 3200 : hostDeadlineMs + 250;
  if (!bridgeFeature("control2")) {
    return Promise.resolve({ ok: false, code: "UNSUPPORTED", data: null });
  }
  const port = activeLaunchPort;
  if (!port || typeof port.postMessage !== "function") {
    return Promise.resolve({ ok: false, code: "SUPERSEDED", data: null });
  }
  const identity = bridgeStateCache && bridgeStateCache.state ? bridgeStateCache.state : {};
  const hostMsg = {
    action: "bridgeControl",
    tabId: request.tabId,
    launchId: bridgeStateCache?.launchId ||
      (launchStatus && launchStatus.launchId) || undefined,
    attemptId: identity.attemptId || undefined,
    epoch: identity.epoch,
    requestId: request.requestId,
    revision: request.revision,
    op: request.op,
    value: request.value,
  };
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const entry = {
      resolve, timer: null, op: request.op, requestId: request.requestId, startedAt,
      deadlineAt: startedAt + timeoutMs,
      nativeResult: null, localDone: false, appliedUnconfirmed: false, driverTxn: null,
    };
    entry.timer = setTimeout(() => {
      if (pendingBridgeControls.get(request.requestId) !== entry) return;
      pendingBridgeControls.delete(request.requestId);
      const code = entry.op === "return" && entry.appliedUnconfirmed && !entry.localDone
        ? "RETURN_UNCERTAIN" : "NOT_CONFIRMED";
      resolve({ ok: false, code, data: null });
    }, timeoutMs);
    pendingBridgeControls.set(request.requestId, entry);
    try {
      port.postMessage(hostMsg);
    } catch {
      clearTimeout(entry.timer);
      pendingBridgeControls.delete(request.requestId);
      resolve({ ok: false, code: "SUPERSEDED", data: null });
    }
  });
}

// WP-18: accept a bridge-state snapshot only for the current launch owner,
// validated by identity, epoch and strictly increasing seq (bridge-session
// helper when present, an inline equivalent otherwise).
function recordBridgeState(message) {
  if (!message || message.event !== "bridge-state") return;
  // A V1 session never caches or forwards V2 snapshots, even if a stray
  // frame arrives on the legacy port.
  if (!bridgeFeature("state2")) return;
  const currentLaunchId = launchStatus && typeof launchStatus.launchId === "string"
    ? launchStatus.launchId : null;
  if (currentLaunchId && message.launchId && message.launchId !== currentLaunchId) return;
  const helper = globalThis.EnhancedMpvBridge;
  if (helper && typeof helper.acceptStateSnapshot === "function") {
    const before = bridgeStateCache;
    bridgeStateCache = helper.acceptStateSnapshot(bridgeStateCache, message, Date.now());
    if (bridgeStateCache !== before) {
      notifyBridgeView(launchStatus && Number.isInteger(launchStatus.tabId)
        ? launchStatus.tabId : bridgeStateCache?.state?.tabId);
    }
    return;
  }
  const state = message.state;
  if (!state || typeof state !== "object") return;
  // WP-20 B2: preserve the host-owned pending flag; missing/malformed is false.
  state.pendingRenderedChange = state.pendingRenderedChange === true;
  const launchId = typeof message.launchId === "string" ? message.launchId : state.launchId;
  if (typeof launchId !== "string" || !launchId) return;
  const epoch = Number(state.epoch);
  const seq = Number(state.seq);
  if (!Number.isSafeInteger(epoch) || !Number.isSafeInteger(seq) || seq < 1) return;
  if (bridgeStateCache && bridgeStateCache.launchId === launchId) {
    if (epoch < bridgeStateCache.epoch) return;
    if (epoch === bridgeStateCache.epoch && seq <= bridgeStateCache.seq) return;
  }
  bridgeStateCache = { launchId, epoch, seq, state, receivedAt: Date.now() };
  notifyBridgeView(launchStatus && Number.isInteger(launchStatus.tabId)
    ? launchStatus.tabId : undefined);
}

if (chrome.runtime && chrome.runtime.onConnect &&
    typeof chrome.runtime.onConnect.addListener === "function") {
  chrome.runtime.onConnect.addListener((port) => {
    if (!port || port.name !== "bridge-view") return;
    let urlOk = false;
    try {
      urlOk = Boolean(port.sender && typeof port.sender.url === "string" &&
        port.sender.url.startsWith(chrome.runtime.getURL("popup.html")));
    } catch { urlOk = false; }
    if (!urlOk) return;
    if (port.onMessage && typeof port.onMessage.addListener === "function") {
      port.onMessage.addListener((msg) => {
        if (!msg || msg.type !== "watch" || !Number.isInteger(msg.tabId)) return;
        const others = [...bridgeViewSubscribers.values()]
          .filter((s) => s.tabId === msg.tabId && s.port !== port).length;
        if (others >= 4) return;
        const sub = { port, tabId: msg.tabId, lastSentAt: 0, lastRevision: null };
        bridgeViewSubscribers.set(port, sub);
        try {
          port.postMessage({ type: "view", ...bridgeStatusFor(msg.tabId) });
          sub.lastSentAt = Date.now();
          sub.lastRevision = bridgeStateCache?.state?.revision ?? null;
        } catch { /* popup closed */ }
      });
    }
    if (port.onDisconnect && typeof port.onDisconnect.addListener === "function") {
      port.onDisconnect.addListener(() => { bridgeViewSubscribers.delete(port); });
    }
  });
}

function recordHostTrace(frame) {
  if (!frame || !HOST_TRACE_STAGES.has(frame.stage)) return;
  const epoch = Number.isInteger(frame.epoch) && frame.epoch >= 1 ? frame.epoch : 1;
  const attemptId = typeof frame.attemptId === "string" ? frame.attemptId : null;
  const launchId = typeof frame.launchId === "string" ? frame.launchId : null;
  const shown = displayedTrace;
  if (shown) {
    if (epoch < shown.epoch) return;
    if (attemptId && shown.attemptId && attemptId !== shown.attemptId) return;
    if (launchId && shown.launchId && launchId !== shown.launchId) return;
  }
  const current = shown || { attemptId, launchId, epoch, marks: [] };
  if (shown && epoch > shown.epoch) current.epoch = epoch;
  if (!current.attemptId && attemptId) current.attemptId = attemptId;
  if (!current.launchId && launchId) current.launchId = launchId;
  displayedTrace = current;
  if (current.marks.some((m) => m.stage === frame.stage) || current.marks.length >= 32) return;
  const mark = {
    stage: frame.stage,
    ms: Number.isFinite(Number(frame.ms)) && Number(frame.ms) > 0 ? Math.floor(Number(frame.ms)) : 0,
    code: typeof frame.code === "string" ? frame.code : "UNAVAILABLE",
  };
  current.marks.push(mark);
  const tabId = launchStatus && Number.isInteger(launchStatus.tabId) ? launchStatus.tabId : null;
  if (tabId !== null) {
    let hist = traceHistories.get(tabId);
    if (!hist) { hist = []; traceHistories.set(tabId, hist); }
    const key = (current.attemptId || "") + "|" + (current.launchId || "") + "|" + current.epoch;
    let attempt = hist.find((a) => a.key === key);
    if (!attempt) {
      attempt = { key, marks: [] };
      hist.push(attempt);
      while (hist.length > 8) hist.shift();
    }
    if (!attempt.marks.some((m) => m.stage === mark.stage) && attempt.marks.length < 32) {
      attempt.marks.push({ ...mark });
    }
  }
  emitLaunchStatus({
    ...launchStatus,
    trace: {
      attemptId: current.attemptId,
      launchId: current.launchId,
      epoch: current.epoch,
      stage: mark.stage,
      ms: mark.ms,
      code: mark.code,
      stages: current.marks.map((m) => m.stage),
    },
  });
}
// Coordinated with the host: an eligible YouTube launch may spend 8500 ms
// joining an in-flight extraction before the player even spawns, so the
// browser port timeout must outlive that permitted work plus the spawn and
// started reply. The handoff variant additionally covers the host's
// 12000 ms aligning watchdog (handoff-session ALIGNING_TIMEOUT_MS).
const LAUNCH_PORT_TIMEOUT_MS = 10000;
const LAUNCH_HANDOFF_TIMEOUT_MS = 16000;

// WP-24: status projection/reduction lives in shared/launch-status.js,
// loaded before this worker via importScripts (packaging) or preloaded by
// VM harnesses. These same-name proxies delegate to it; there is no inline
// duplicate reducer.
let launchStatusHelper = null;
function getLaunchStatusHelper() {
  if (launchStatusHelper) return launchStatusHelper;
  const api = globalThis.EnhancedMpvLaunchStatus;
  if (!api || typeof api.create !== "function") {
    throw new Error("EnhancedMpvLaunchStatus helper not loaded");
  }
  launchStatusHelper = api.create({
    diagnosticUrlParts: typeof diagnosticUrlParts === "function" ? diagnosticUrlParts : undefined,
    diagnosticStderrTail: typeof diagnosticStderrTail === "function" ? diagnosticStderrTail : undefined,
  });
  return launchStatusHelper;
}

function launchStatusBase(planMessage) {
  return getLaunchStatusHelper().launchStatusBase(planMessage);
}

// Normalizes one host event into a status patch (shared/launch-status.js).
// eslint-disable-next-line no-unused-vars -- retained same-name proxy (WP-24 contract).
function launchStatusEvent(event, at) {
  return getLaunchStatusHelper().launchStatusEvent(event, at);
}

function applyLaunchEvent(status, event, at) {
  return getLaunchStatusHelper().applyLaunchEvent(status, event, at);
}

function emitLaunchStatus(next) {
  // The pause notes survive every status replacement, so the stored status and
  // the popup both carry them.
  const merged = launchHandoffNotes
    ? { ...next, handoff: { ...(next.handoff || {}), ...launchHandoffNotes } }
    : next;
  launchStatus = merged;
  try {
    if (chrome.storage && chrome.storage.session) chrome.storage.session.set({ launchStatus: merged });
  } catch { /* session storage is best effort */ }
  try {
    if (chrome.runtime && typeof chrome.runtime.sendMessage === "function") {
      const sent = chrome.runtime.sendMessage({ type: "launchStatus", status: merged });
      if (sent && typeof sent.catch === "function") sent.catch(() => {});
    }
  } catch { /* popup may not be open */ }
  return merged;
}

function recordLaunchEvent(event) {
  return emitLaunchStatus(applyLaunchEvent(launchStatus, event, Date.now()));
}

// A finished player session leaves no launch-specific evidence behind. An
// expired signed URL must not become rung 0 of the next click, a hot-attach
// marker would silence the next split-audio attach, and a cached liveness
// verdict would keep that same dead URL "verified" for the worker's lifetime.
function pruneTabAfterLaunch(tabId, eventName, exitCode = null) {
  if (!Number.isInteger(tabId) || tabId < 0) return;
  clearTabHotAttached(tabId);
  const state = tabState.get(tabId);
  if (!state) return;
  const urls = [...(state.videos || []), ...(state.audioStreams || [])]
    .map((item) => item && item.url)
    .filter(Boolean);
  // Feed the per-host scorer memory from the session that just ended.
  const launchedUrl = state.lastLaunch && state.lastLaunch.url;
  const outcomeUrl = launchedUrl || urls[0] || "";
  const cleanEnd = eventName === "ended" && (exitCode == null || Number(exitCode) === 0);
  if (outcomeUrl) recordSiteOutcome(outcomeUrl, cleanEnd);
  clearTabLivenessCache(urls);
  if (urls.length) void nativeSend({ action: "invalidatePrepare", urls: urls.slice(0, 8) });
  const videos = Array.isArray(state.videos) ? state.videos : [];
  const pruned = videos.filter((video) => {
    if (!video || typeof video.url !== "string" || !video.url) return false;
    if (video.failedAt) return false;
    const horizon = remainingTokenHorizonMs(video.url, Date.now());
    return !(horizon != null && horizon <= 0);
  });
  if (pruned.length !== videos.length) {
    state.videos = pruned.sort((a, b) => (b.score || 0) - (a.score || 0));
  }
  // A clean end (mpv exited through eof/quit) finishes the launch telemetry; a
  // failure keeps it so the popup can still explain what went wrong.
  if (eventName === "ended" && (exitCode == null || Number(exitCode) === 0)) state.lastLaunch = null;
  void persist(tabId);
}

function handleLateSubtitleLaunchEvent(watch, port, message) {
  if (!watch || watch.cancelled || activeLateSubtitleWatch !== watch) return;
  if (message.event === "started") {
    if (message.thin === true || typeof message.launchId !== "string" ||
        message.frameId !== watch.frameId) {
      cancelLateSubtitleWatch(watch);
      return;
    }
    watch.started = true;
    watch.launchId = message.launchId;
    watch.port = port;
    watch.expiresAt = Date.now() + LATE_SUBTITLE_WATCH_MS;
    if (watch.timer) clearTimeout(watch.timer);
    watch.timer = setTimeout(() => cancelLateSubtitleWatch(watch), LATE_SUBTITLE_WATCH_MS);
    if (watch.timer && typeof watch.timer.unref === "function") watch.timer.unref();
    try {
      const pending = chrome.tabs.sendMessage(watch.tabId, {
        type: "extendLateSubtitleCapture", watchId: watch.id,
        durationMs: LATE_SUBTITLE_WATCH_MS,
      }, { frameId: watch.frameId });
      if (pending && typeof pending.catch === "function") pending.catch(() => {});
    } catch { /* the frame may have navigated */ }
    if (watch.pending.length) {
      const pending = watch.pending.splice(0, 8);
      sendLateSubtitleBatch(watch, pending);
    }
    void dispatchLateSubtitles(watch.tabId, watch.frameId);
  } else if (message.event === "failover" || message.event === "failed" || message.event === "ended") {
    cancelLateSubtitleWatch(watch);
  }
}

function bindHandoffSource(message, handoff, source) {
  message.action = "launchHandoff";
  if (handoff.loader) message.handoffLoader = true;
  // The element answered the pause before this player spawned: no live position
  // is coming, so the host reveals at the first ready frame instead of holding
  // the window minimized for an alignment a stopped page never provides.
  if (handoff.holdPaused === true) {
    message.handoffPaused = true;
    setLaunchHandoff({ reveal: "first-frame" });
  } else if (handoff.holdDeferred) {
    // The element is still playing; the loader reveal at the first ready
    // frame pauses it at handoff instead of revealing beside live playback.
    setLaunchHandoff({ reveal: "first-frame" });
  }
  message.handoffRate = handoff.rate;
  message.handoffSource = source;
  delete message.url;
  if (handoff.feeder) {
    message.handoffFeeder = true;
    message.intent.currentTime = 0;
    message.start = 0;
  }
}

// The pause outcome travels with the launch status so "Copy diagnostics" names
// why a page kept playing: auto-play, an acknowledged hold, a refused hold or a
// tab-wide fallback pause. Notes are kept aside because the status object is
// replaced once the host port opens.
let launchHandoffNotes = null;

function setLaunchHandoff(info) {
  launchHandoffNotes = { ...(launchHandoffNotes || {}), ...info };
  // The live benchmark runs this file in a bare sandbox with no launch status.
  if (typeof launchStatus !== "undefined" && launchStatus && typeof launchStatus === "object") {
    launchStatus.handoff = { ...(launchStatus.handoff || {}), ...info };
  }
}

function currentLaunchHandoff() {
  if (launchHandoffNotes) return launchHandoffNotes;
  if (typeof launchStatus === "undefined" || !launchStatus) return null;
  return launchStatus.handoff ? launchStatus.handoff : null;
}

// Auto-Play off is the one setting that may leave the page playing behind mpv.
function mayPausePage(handoff, options = {}) {
  return options.autoPlay !== false && (!handoff || handoff.autoPlay !== false);
}

// Every non-relay launch replaces this tab's playback, so the page has to stop
// before the host spawns its player. An armed handoff pauses its own element and
// reports the outcome (holdPaused/pagePaused); a launch with no handoff at all (a
// stale sample, a refused arm) pauses the tab here instead of leaving the page
// playing behind mpv for the whole plan.
async function pausePageForLaunch(tabId, handoff, options = {}) {
  if (!mayPausePage(handoff, options)) return "auto-play";
  if (handoff) {
    // Deferred YouTube page launches stay unpaused until the first frame;
    // the loader handoff pauses the element then, not at click time.
    if (handoff.holdDeferred && !handoff.pageHold) return "deferred";
    if (handoff.holdPaused === true) return "acknowledged";
    if (handoff.pagePaused === true) return "tab-paused";
    // The hold handler pauses the tab itself when the frame refuses, so a
    // pending hold must not block the plan on a frame that never answers. The
    // frame itself answers in a few milliseconds, so wait for that bounded
    // answer: the launch must record the same outcome the hold promise reports
    // and reveal at the first frame instead of aligning to a stopped page.
    if (handoff.pageHold) {
      await awaitPendingHold(handoff);
      if (handoff.holdPaused === true) return "acknowledged";
      if (handoff.pagePaused === true) return "tab-paused";
      return "handoff-pending";
    }
    return "no-element";
  }
  // A link opened for its own sake (context menu on another page) never takes
  // this tab's playback, so it leaves the page alone. Everything else takes the
  // tab over and stops whatever plays there, even when the last probe still
  // reports paused (the stale sample behind this report).
  if (options.takeOverTab === false) return "not-owning";
  if (!Number.isInteger(tabId) || tabId < 0) return "no-tab";
  const quieted = await quietOtherMedia(tabId);
  setLaunchHandoff({ tabPaused: quieted });
  bgLog("launch pause fallback tab=" + tabId + " handoff=" + Boolean(handoff));
  return quieted ? "tab-paused" : "quiet-failed";
}

// A hold the frame never answers would otherwise leave the page running: once
// the player has started, pause the tab unless the element already acknowledged.
// Only a launch that owns this tab's playback is allowed to (a link opened for
// its own sake is not), and Auto-Play off never pauses.
async function pausePageAfterStart(tabId, handoff) {
  if (!Number.isInteger(tabId) || tabId < 0) return;
  // A deferred YouTube page launch keeps playing until the first frame;
  // spawning the player alone must not quiet the tab.
  if (handoff?.holdDeferred && !handoff.pageHold) return;
  if (handoff && (handoff.holdPaused === true || handoff.pagePaused === true)) return;
  const planned = currentLaunchHandoff();
  if (!planned || planned.ownsTab !== true) return;
  await quietOtherMedia(tabId);
  if (handoff) handoff.pagePaused = true;
  setLaunchHandoff({ tabPaused: true });
}

// Extraction can take seconds. Pause the armed element once, keep rollback
// available, and reuse its acknowledgment when mpv is ready to reveal. The
// forced path runs before any non-relay launch, so an MSE page that fell back
// to its page or a direct URL never keeps streaming behind mpv. A muted relay
// feeder is unmuted and paused by the same frame request.
function holdPageHandoff(handoff, message, force = false) {
  // A deferred YouTube page launch keeps the browser playing until mpv's
  // first frame; only the first-frame handler may start the hold now. The
  // loader sample at the host's unlocked offer reuses the same hold.
  if (handoff.holdDeferred && message?.event !== "first-frame") return;
  const coldPage = force || (message.event === "planned" && !handoff.feeder);
  const pageFailover = message.event === "failover" && message.pageFallback && message.handoffEligible;
  if ((!coldPage && !pageFailover) || handoff.autoPlay === false || handoff.pageHold || handoff.sampled) {
    if (coldPage || pageFailover) {
      // A repeat forced hold used to rewrite a settled note as "pending", so
      // diagnostics claimed the pause was outstanding after it was acknowledged.
      const known = String((launchHandoffNotes && launchHandoffNotes.hold) || "");
      if (known !== "paused" && known !== "auto-play" && !known.startsWith("refused")) {
        setLaunchHandoff({ hold: handoff.autoPlay === false ? "auto-play"
          : handoff.holdPaused === true ? "paused" : handoff.pageHold ? "pending" : "sampled" });
      }
    }
    return;
  }
  const fromFeeder = handoff.feeder === true;
  if (fromFeeder) handoff.feeder = false;
  const kind = String(message.primary?.kind || "").toLowerCase();
  // Extractor/page rungs need the loader path; a direct stream keeps the
  // normal sample/commit alignment even though the element was paused early.
  if (message.event === "failover" || fromFeeder || kind === "page" || kind === "ytdlp") {
    handoff.loader = true;
  }
  setLaunchHandoff({ hold: "requested" });
  handoff.pageHold = handoff.frame("hold").then((state) => {
    if (state?.ok && state.paused === true && Number.isFinite(state.position)) {
      handoff.holdPaused = true;
      setLaunchHandoff({ hold: "paused" });
      return state;
    }
    handoff.holdPaused = false;
    // The frame refused the hold (the player swapped its source or restarted),
    // so ownership is gone: fall back to a plain tab-wide pause. A page that
    // keeps playing through the whole cold launch is unpaused background
    // audio behind the player that replaced it. Release before the pause so a
    // port opened since then is not torn down as HANDOFF_CANCELLED.
    handoff.pagePaused = true;
    setLaunchHandoff({
      hold: state?.reason ? "refused:" + String(state.reason).slice(0, 18) : "refused",
      tabPaused: true,
    });
    handoff.release("cancel");
    if (handoff.tabId != null) void quietOtherMedia(handoff.tabId);
    return state;
  });
}

// A pending hold is answered by the frame, not by the port. Await it briefly so
// the launch records the same outcome diagnostics already shows as "paused".
async function awaitPendingHold(handoff) {
  if (!handoff || handoff.holdPaused === true) return handoff?.holdPaused === true;
  if (!handoff.pageHold) return false;
  let timer = null;
  try {
    await Promise.race([handoff.pageHold,
      new Promise((resolve) => { timer = setTimeout(resolve, HANDOFF_HOLD_WAIT_MS); })]);
  } finally {
    if (timer) clearTimeout(timer);
  }
  return handoff.holdPaused === true;
}

// Only one frame sample can be in flight. Align in mpv time, but retain
// browser time for persistence and return. The browser owns the pause.
async function sampleHandoff(handoff, message, control) {
  handoff.busy = true;
  handoff.sampled = true;
  try {
    const offset = handoff.offset || 0;
    const target = message.position + offset;
    let loader = handoff.loader || message.stage === "unlocked" || message.advancing !== true || !Number.isFinite(target);
    let state;
    if (!loader) {
      state = await handoff.frame(handoff.feeder ? "sampleFeeder" : "sample", target);
      if (!handoff.current()) return;
      if (state?.ok && state.paused !== true && Number.isFinite(state.position) && handoff.corrections++ < 2) {
        const lead = handoff.feeder ? 0 : 0.06 * (handoff.rate || 1);
        control("align", { position: Math.max(0, state.position - offset + lead) });
        return;
      }
      loader = !state?.ok || state.paused !== true;
    }
    if (loader) {
      // The same element must positively acknowledge the pause (or feeder
      // mute) even when the clocks cannot be aligned. Never launch twice.
      state = await (handoff.pageHold || handoff.frame(handoff.feeder ? "holdFeeder" : "hold"));
      if (!handoff.current()) return;
    }
    if (!state?.ok || state.paused !== true || !Number.isFinite(state.position)) {
      handoff.release("cancel");
      return;
    }
    handoff.position = state.position;
    handoff.committing = true;
    control(loader ? "loader" : "commit", { position: Math.max(0, state.position - offset),
      muted: state.muted === true, volume: state.volume });
  } catch { handoff.release("cancel"); }
  finally { handoff.busy = false; }
}

function beginHandoff(tabId, frameId, src) {
  const id = generateId();
  const boundNode = frameGraphFor(getState(tabId), frameId);
  const boundDoc = boundNode && typeof boundNode.doc === "string" && boundNode.doc ? boundNode.doc : null;
  const boundRoute = boundNode && Number.isInteger(boundNode.route) ? boundNode.route : null;
  const frame = async (op, position, rate) => {
    // Validate the bound generation before dispatch: a reused frame with a
    // new document must never receive a delayed hold for the old element.
    if (boundDoc) {
      const current = frameGraphFor(getState(tabId), frameId);
      if (!current || current.doc !== boundDoc) return { ok: false, code: "FRAME_CHANGED" };
    }
    const msg = { type: "playbackHandoff", op, id, src: owner.src, position, rate };
    const helper = globalThis.EnhancedMpvBridge;
    if (boundDoc && helper && typeof helper.sendOwned === "function") {
      const r = await helper.sendOwned(
        { tabId, frameId, doc: boundDoc, route: boundRoute }, msg, 5000);
      if (r.ok || r.value) return r.value;
      return { ok: false, code: r.code };
    }
    const reply = await chrome.tabs.sendMessage(tabId, msg, { frameId }).catch(() => null);
    if (reply && boundDoc && reply.doc && reply.doc !== boundDoc) {
      return { ok: false, code: "FRAME_CHANGED" };
    }
    return reply;
  };
  const owner = {
    id, src, frameId, tabId, doc: boundDoc, route: boundRoute,
    frame, corrections: 0, busy: false, committing: false,
    current: () => pendingHandoffs.get(tabId) === owner,
    release(op) {
      if (!owner.current()) return;
      pendingHandoffs.delete(tabId);
      if (op === "finish") returnOwners.set(tabId, owner);
      void frame(op);
      if (op === "cancel") owner.stop?.();
    },
  };
  pendingHandoffs.set(tabId, owner);
  return owner;
}

// tabs.sendMessage without a frameId resolves with the FIRST frame that answers,
// so any subframe ack used to swallow frame 0's pause and the player kept
// streaming behind mpv (a YouTube player lives in frame 0 only). Ask frame 0 and
// judge the outcome on its answer alone; sibling frames are quieted afterwards.
async function quietOtherMedia(tabId) {
  if (!Number.isInteger(tabId) || tabId < 0) return false;
  const quiet = async (target) => {
    try {
      return await chrome.tabs.sendMessage(tabId, { type: "quietOtherMedia" }, target);
    } catch {
      // A tab can predate the current content script, or the frame is gone.
      return null;
    }
  };
  const launching = await quiet({ frameId: 0 });
  const handled = Boolean(launching && launching.ok === true &&
    (launching.handled === true || Number(launching.paused) > 0));
  if (handled) {
    // A subframe player (an embedded trailer or a floating preview) goes quiet
    // too, but its answer never decides whether frame 0 stopped: enumerate the
    // known sibling frames once, unique ascending, each targeted.
    const state = getState(tabId);
    const siblings = [...new Set(
      [...state.frameGraph.keys()].map((key) => Number(key))
        .filter((id) => Number.isInteger(id) && id > 0),
    )].sort((a, b) => a - b).slice(0, 32);
    for (const siblingId of siblings) void quiet({ frameId: siblingId });
    return true;
  }
  try {
    const feeder = activeMseTabs.get(tabId);
    await chrome.scripting.executeScript({
      target: { tabId, frameIds: [0] },
      args: [feeder && feeder.frameId === 0 ? (feeder.src || "") : ""],
      func: (keepSrc) => {
        for (const media of document.querySelectorAll("video, audio")) {
          if (keepSrc && (media.currentSrc || media.src) === keepSrc) continue;
          if (!media.paused && !media.muted) media.pause();
        }
      },
    });
  } catch { /* Restricted frames cannot be controlled. */ }
  return false;
}

// Opens the connectNative launch port and resolves as soon as playback has
// started (or failed). The port stays open across playback so host events keep
// updating the stored status, and is closed on ended/failed.
function openLaunchPort(planMessage, retryPayload = null, mseAttempt = null, lateWatch = null, handoff = null, bridgeSession = null) {
  const plannedTabId = planMessage && planMessage.intent && Number.isInteger(planMessage.intent.tabId)
    ? planMessage.intent.tabId
    : null;
  return new Promise((resolve) => {
    let port = null;
    let settled = false;
    let sawEvent = false;
    let nativeLaunchId = null;
    let captionRequested = false;
    const captionRequestIds = new Set();
    const page = Number.isInteger(plannedTabId) ? getState(plannedTabId) : null;
    let timer = null;
    const settle = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };
    const session = bridgeSession && typeof bridgeSession === "object" && bridgeSession.port
      ? bridgeSession : null;
    if (session) session.adopted = true;
    const negotiated = Boolean(session && session.negotiated && session.client);
    const bridgeClient = negotiated ? session.client : null;
    // The popup panel and controls follow this launch's negotiated
    // features only; a legacy session clears any earlier advertisement.
    setBridgeNegotiatedFeatures(negotiated ? session.features : []);
    // WP-22: the reversible return driver for this launch. While a finish is
    // in flight the port (and the return owner) are retained until its reply
    // flushes; an uncertain finish keeps the owner for Resume here.
    const return2 = Boolean(negotiated && session && Array.isArray(session.features) &&
      session.features.includes("return2"));
    let returnTxnWorker = null;
    let portClosePending = false;
    const closePortNow = () => {
      if (lateWatch && activeLateSubtitleWatch === lateWatch) cancelLateSubtitleWatch(lateWatch);
      if (bridgeClient) setBridgeNegotiatedFeatures([]);
      if (activeLaunchPort === port) activeLaunchPort = null;
      if (handoff && returnOwners.get(plannedTabId) === handoff &&
          handoff.returnUncertain !== true) forgetBrowserReturn(plannedTabId);
      try { if (mseAttempt?.closeRelay) mseAttempt.closeRelay(); } catch { /* already closed */ }
      try { if (bridgeClient) bridgeClient.dispose(); } catch { /* already closed */ }
      try { if (port) port.disconnect(); } catch { /* already closed */ }
    };
    const closePort = () => {
      if (returnTxnWorker?.stage === "finishing") { portClosePending = true; return; }
      closePortNow();
    };
    const finishReturnRequest = (txn, outcome) => new Promise((resolve) => {
      const requestId = generateId();
      const entry = { resolve, timer: null };
      entry.timer = setTimeout(() => {
        if (pendingFinishReturns.get(requestId) === entry) {
          pendingFinishReturns.delete(requestId);
          resolve({ ok: false, code: "RETURN_UNCERTAIN", data: null });
        }
      }, txn.deadlineAt ? Math.max(1, txn.deadlineAt - Date.now()) : 6500);
      pendingFinishReturns.set(requestId, entry);
      txn.finishRequestId = requestId;
      try {
        port.postMessage({
          action: "finishReturn", requestId,
          launchId: txn.launchId || (handoff && handoff.launchId),
          attemptId: txn.state?.attemptId || undefined,
          epoch: txn.state?.epoch,
          returnId: txn.returnId, outcome,
        });
      } catch {
        clearTimeout(entry.timer);
        pendingFinishReturns.delete(requestId);
        resolve({ ok: false, code: "RETURN_UNCERTAIN", data: null });
      }
    });
    const handleReturnStart = (message) => {
      if (!return2) return;
      const expectedLaunchId = nativeLaunchId || (handoff && handoff.launchId);
      if (!message.launchId || !expectedLaunchId || message.launchId !== expectedLaunchId) return;
      const returnId = message.returnId;
      if (typeof returnId !== "string" || !returnId) return;
      if (returnTxnWorker?.returnId === returnId) return;
      const owner = returnOwners.get(plannedTabId);
      const state = message.state && typeof message.state === "object" ? message.state : {};
      if (!owner || (handoff && owner !== handoff)) {
        void finishReturnRequest({ returnId, state, launchId: message.launchId }, "rejected");
        return;
      }
      owner.return2 = true;
      // WP-23: adopt the in-flight return caller (if any) so its 10450 ms
      // outer deadline caps every later phase without restarting the clock.
      let callerEntry = null;
      for (const entry of pendingBridgeControls.values()) {
        if (entry.op === "return" && !entry.driverTxn) { callerEntry = entry; break; }
      }
      const txn = {
        returnId, state, owner, stage: "preparing", offsetApplied: false, finishRequestId: null,
        launchId: message.launchId, localDone: false,
        deadlineAt: callerEntry ? callerEntry.deadlineAt : Date.now() + 10450,
        callerEntry,
      };
      if (callerEntry) callerEntry.driverTxn = txn;
      const remainingMs = () => txn.deadlineAt - Date.now();
      returnTxnWorker = txn;
      const sendReturnOp = async (op, timeoutMs, opState) => {
        const msg = { type: "playbackHandoff", op, id: owner.id, returnId, state: opState };
        const helper = globalThis.EnhancedMpvBridge;
        if (owner.doc && helper && typeof helper.sendOwned === "function") {
          const r = await helper.sendOwned(
            { tabId: plannedTabId, frameId: owner.frameId, doc: owner.doc, route: owner.route },
            msg, timeoutMs).catch(() => null);
          if (r && (r.ok || r.value)) return r.value;
          return { ok: false, code: (r && r.code) || "RETURN_REFUSED" };
        }
        let timer = null;
        try {
          const reply = await Promise.race([
            chrome.tabs.sendMessage(plannedTabId, msg, { frameId: owner.frameId }),
            new Promise((_, reject) => {
              timer = setTimeout(() => reject(new Error("return op timeout")), timeoutMs);
            }),
          ]);
          if (reply && owner.doc && reply.doc && reply.doc !== owner.doc) {
            return { ok: false, code: "FRAME_CHANGED" };
          }
          return reply || { ok: false, code: "RETURN_REFUSED" };
        } catch {
          return { ok: false, code: "RETURN_TIMEOUT" };
        } finally {
          if (timer) clearTimeout(timer);
        }
      };
      const settleReject = async () => {
        txn.stage = "aborting";
        await sendReturnOp("abortReturn", Math.max(1, Math.min(1000, remainingMs())), state).catch(() => null);
        txn.stage = "finishing";
        await finishReturnRequest(txn, "rejected");
        if (returnTxnWorker === txn) returnTxnWorker = null;
        if (portClosePending) { portClosePending = false; closePortNow(); }
      };
      void (async () => {
        const prepState = { ...state };
        const offset = owner.feeding ? Number(owner.offset) || 0 : 0;
        if (offset && !txn.offsetApplied) {
          prepState.position = (Number(state.position) || 0) + offset;
          txn.offsetApplied = true;
        }
        const prep = await sendReturnOp("prepareReturn", 300, prepState);
        if (returnTxnWorker !== txn) return;
        if (!prep?.ok) { await settleReject(); return; }
        txn.stage = "applying";
        const applied = await sendReturnOp("applyReturn",
          Math.max(1, Math.min(3400, remainingMs())), prepState);
        if (returnTxnWorker !== txn) return;
        if (!applied?.ok) { await settleReject(); return; }
        txn.stage = "finishing";
        if (callerEntry) callerEntry.appliedUnconfirmed = true;
        const fin = await finishReturnRequest(txn, "applied");
        if (returnTxnWorker !== txn) return;
        if (fin?.ok) {
          txn.stage = "confirming";
          const remaining = remainingMs();
          let localOk = false;
          if (remaining > 0) {
            const confirmedReply = await sendReturnOp("confirmReturn",
              Math.min(1000, remaining), prepState);
            localOk = confirmedReply?.ok === true;
          }
          txn.localDone = localOk;
          if (callerEntry) {
            callerEntry.localDone = localOk;
            callerEntry.appliedUnconfirmed = false;
            if (localOk && callerEntry.nativeResult?.ok) {
              pendingBridgeControls.delete(callerEntry.requestId);
              clearTimeout(callerEntry.timer);
              callerEntry.resolve(callerEntry.nativeResult);
            }
          }
          if (!localOk) {
            owner.returnUncertain = true;
            owner.returnId = returnId;
            owner.returnState = prepState;
            owner.returnResume = {
              launchId: message.launchId, attemptId: state.attemptId || null,
              epoch: state.epoch, returnId,
            };
            if (returnTxnWorker === txn) returnTxnWorker = null;
            notifyBridgeView(plannedTabId);
            if (portClosePending) { portClosePending = false; closePortNow(); }
            return;
          }
          delete owner.returnUncertain;
          delete owner.returnId;
          delete owner.returnState;
          delete owner.returnResume;
          if (returnOwners.get(plannedTabId) === owner) returnOwners.delete(plannedTabId);
          if (returnTxnWorker === txn) returnTxnWorker = null;
          notifyBridgeView(plannedTabId);
          if (portClosePending) { portClosePending = false; closePortNow(); }
          return;
        }
        // Uncertain: the element stays muted and the owner is retained for
        // the explicit Resume here action; never confirmReturn into doubt.
        txn.stage = "uncertain";
        owner.returnUncertain = true;
        owner.returnId = returnId;
        owner.returnState = prepState;
        owner.returnResume = {
          launchId: message.launchId, attemptId: state.attemptId || null,
          epoch: state.epoch, returnId,
        };
        if (returnTxnWorker === txn) returnTxnWorker = null;
        notifyBridgeView(plannedTabId);
        if (portClosePending) { portClosePending = false; closePortNow(); }
      })().catch(() => {});
    };
    try {
      port = session ? session.port : chrome.runtime.connectNative(HOST);
    } catch (error) {
      settle({ portFailed: true, error: String((error && error.message) || error) });
      return;
    }
    if (!port || typeof port.postMessage !== "function") {
      settle({ portFailed: true, error: "connectNative returned no port" });
      return;
    }
    activeLaunchPort = port;
    if (handoff) {
      handoff.stop = () => {
        const error = "Playback stayed in the browser. Try again when playback is steady.";
        if (activeLaunchPort === port) {
          recordLaunchEvent({ event: "failed", launchId: handoff.launchId, code: "HANDOFF_CANCELLED", reason: error });
        }
        if (handoff.launchId) {
          try { port.postMessage({ action: "handoffControl", op: "cancel", launchId: handoff.launchId }); } catch { /* closed */ }
        }
        closePort();
        settle({ result: { ok: false, code: "HANDOFF_CANCELLED", error } });
      };
    }
    const stopOwnedLaunch = () => {
      settle({ result: { ok: false, error: "MSE relay closed", code: "MSE_RELAY_CLOSED", command: [] } });
      closePort();
    };
    if (mseAttempt) mseAttempt.stopLaunch = stopOwnedLaunch;
    emitLaunchStatus(launchStatusBase(planMessage));
    if (port.onMessage && typeof port.onMessage.addListener === "function") {
      port.onMessage.addListener((message) => {
        if (mseAttempt?.cancelled || !message || typeof message !== "object") return;
        // WP-22: finishReturn replies are raw posts settled here first.
        if (message.reply === "finishReturn") {
          const pendingFinish = message.requestId
            ? pendingFinishReturns.get(message.requestId) : null;
          if (pendingFinish) {
            pendingFinishReturns.delete(message.requestId);
            clearTimeout(pendingFinish.timer);
            pendingFinish.resolve({
              ok: message.ok === true,
              code: typeof message.code === "string" ? message.code : "RETURN_REFUSED",
              data: message.data ?? null,
            });
          }
          return;
        }
        if (message.event === "bridge-reset") {
          // WP-23: accept only the bound epoch advancing by exactly one, from
          // this launch. A non-returnable reset revokes return authority;
          // CONTROL_LOST first quiets the parked element without unmuting it.
          const expectedLaunchId = nativeLaunchId || (handoff && handoff.launchId);
          if (expectedLaunchId && message.launchId === expectedLaunchId) {
            const helper = globalThis.EnhancedMpvBridge;
            let accepted = null;
            if (helper && typeof helper.acceptBridgeReset === "function") {
              accepted = helper.acceptBridgeReset(bridgeStateCache, message, Date.now());
            } else {
              const epoch = Number(message.epoch);
              const previousEpoch = Number(message.previousEpoch);
              const cacheOk = !bridgeStateCache || bridgeStateCache.epoch === previousEpoch;
              accepted = cacheOk && Number.isSafeInteger(epoch) &&
                Number.isSafeInteger(previousEpoch) && epoch === previousEpoch + 1
                ? {
                  accepted: true, returnable: message.returnable === true, epoch,
                  cache: {
                    launchId: message.launchId, epoch, seq: 0, state: null, receivedAt: Date.now(),
                  },
                }
                : { accepted: false };
            }
            if (accepted && accepted.accepted) {
              bridgeStateCache = accepted.cache;
              const owner = returnOwners.get(plannedTabId);
              if (owner && message.code === "CONTROL_LOST") {
                try {
                  void chrome.tabs.sendMessage(plannedTabId, { type: "quietOtherMedia" },
                    { frameId: owner.frameId }).catch(() => null);
                } catch { /* frame already gone */ }
              }
              if (!accepted.returnable && owner && owner.returnUncertain !== true) {
                forgetBrowserReturn(plannedTabId);
              }
              notifyBridgeView(plannedTabId);
            }
          }
          return;
        }
        // V2 replies were demultiplexed by the bridge client listener, which
        // registered first; they never settle the launch as legacy results.
        // Raw bridgeControl posts (runBridgeControl) are not client requests,
        // so their pending entries still settle here in negotiated mode.
        if (negotiated && typeof message.reply === "string" &&
            !(message.reply === "bridgeControl" && message.requestId &&
              pendingBridgeControls.has(message.requestId))) return;
        if (message.bridgeControl || message.reply === "bridgeControl") {
          const pending = message.requestId
            ? pendingBridgeControls.get(message.requestId) : null;
          if (pending) {
            const result = {
              ok: message.ok === true,
              code: typeof message.code === "string" ? message.code : "NOT_CONFIRMED",
              data: message.data ?? null,
            };
            // A revision CONFLICT means the caller's snapshot is stale:
            // push the current view immediately so subscribers resync
            // instead of steering from the old revision again.
            if (result.code === "CONFLICT" && plannedTabId != null) {
              notifyBridgeView(plannedTabId, true);
            }
            // WP-23: a return caller succeeds only when the native result
            // and the local confirmation have both landed, in either order.
            if (pending.op === "return" && pending.driverTxn && result.ok && !pending.localDone) {
              pending.nativeResult = result;
            } else {
              pendingBridgeControls.delete(message.requestId);
              clearTimeout(pending.timer);
              pending.resolve(result);
            }
          }
          return;
        }
        if (message.event === "bridge-stage") {
          recordHostTrace(message);
          return;
        }
        if (message.event === "bridge-state") {
          recordBridgeState(message);
          return;
        }
        if (message.event === "planned") beginDisplayedTrace(message.launchId);
        if (message.event === "planned") nativeLaunchId = message.launchId;
        if (message.event === "caption-request") {
          if (!nativeLaunchId || message.launchId !== nativeLaunchId) return;
          const cuesOnly = message.mode === "cues-only";
          if (cuesOnly) {
            if (!message.requestId || captionRequestIds.has(message.requestId)) return;
            captionRequestIds.add(message.requestId);
          } else {
            if (captionRequested) return;
            captionRequested = true;
          }
          const selected = (retryPayload?.subtitles || planMessage.intent?.tracks || []).find((track) => track.selected);
          const current = () => page && getState(plannedTabId) === page && activeLaunchPort === port;
          void (async () => {
            let inlineVtt = "";
            if (selected && current()) {
              inlineVtt = cuesOnly
                ? await cachedSubtitleCues(plannedTabId, selected)
                : await globalThis.browserSubtitleCues(plannedTabId, selected);
            }
            if (!current()) inlineVtt = "";
            if (inlineVtt && new TextEncoder().encode(inlineVtt).length > 262144) inlineVtt = "";
            const reply = { action: "browserCaptionReply", launchId: nativeLaunchId, inlineVtt };
            if (cuesOnly) reply.requestId = message.requestId;
            if (new TextEncoder().encode(JSON.stringify(reply)).length > 1024 * 1024) reply.inlineVtt = "";
            try { port.postMessage(reply); } catch { /* launch ended */ }
          })().catch(() => {});
          return;
        }
        if (handoff && message.handoffReply) {
          if (!message.ok) handoff.release("cancel");
          return;
        }
        if (return2 && message.event === "return-start") {
          handleReturnStart(message);
          return;
        }
        if (handoff && message.event === "handoff") {
          if (!message.launchId || message.launchId !== handoff.launchId) return;
          if (message.stage === "recovered") {
            if (activeLaunchPort === port && returnOwners.get(plannedTabId) === handoff) {
              emitLaunchStatus({ ...launchStatus, state: "playing", canReturn: true, updatedAt: Date.now() });
            }
            return;
          }
          if (message.stage === "return-request") {
            if (return2) return; // WP-22: the host transaction drives beginReturn.
            if (returnOwners.get(plannedTabId) === handoff) {
              port.postMessage({ action: "handoffControl", op: "beginReturn", launchId: handoff.launchId });
            }
            return;
          }
          if (message.stage === "return") {
            if (return2) return; // WP-22: return-start drives the content ops.
            const resume = returnOwners.get(plannedTabId) === handoff && Number.isFinite(message.position)
              ? handoff.frame("return", message.position + (handoff.offset || 0), message.rate) : Promise.resolve(null);
            void resume.then((state) => {
              if (state?.ok && page?.nowPlaying?.frameId === handoff.frameId) {
                page.nowPlaying.paused = false;
                page.nowPlaying.currentTime = message.position + (handoff.offset || 0);
                schedulePersist(plannedTabId);
              }
              try { port.postMessage({ action: "handoffControl", op: state?.ok ? "returned" : "returnFailed",
                launchId: handoff.launchId }); } catch { /* player exited */ }
            });
            return;
          }
          if (!handoff.current()) return;
          const control = (op, data = {}) => port.postMessage({
            action: "handoffControl", op, launchId: handoff.launchId, ...data,
          });
          if (message.stage === "committed" && handoff.committing) {
            if (mseAttempt) { mseAttempt.keepHandoff = false; mseAttempt.fallbackPending = false; }
            try { control("finish"); } catch { handoff.release("cancel"); return; }
            if (page?.nowPlaying?.frameId === handoff.frameId) {
              page.nowPlaying.paused = !handoff.feeder;
              page.nowPlaying.currentTime = handoff.position;
              schedulePersist(plannedTabId);
            }
            if (activeLaunchPort === port) emitLaunchStatus({ ...launchStatus, state: "playing", canReturn: true, updatedAt: Date.now() });
            handoff.release("finish");
            void quietOtherMedia(plannedTabId);
            settle({ result: { ok: true, planned: true, code: "OK", command: [] } });
          } else if (message.stage === "cancelled") handoff.release("cancel");
          else if (!handoff.busy && (message.stage === "unlocked" ||
              (message.stage === "position" && !handoff.committing))) {
            void sampleHandoff(handoff, message, control);
          }
          return;
        }
        if (typeof message.event === "string") {
          if (handoff?.current()) {
            if (message.event === "planned") handoff.launchId = message.launchId;
            if (handoff.launchId && message.launchId && message.launchId !== handoff.launchId) return;
            holdPageHandoff(handoff, message);
            if (message.event === "first-frame") {
              // Deferred YouTube page launches pause the armed element only
              // now, at mpv's first frame; the loader sample reuses this hold.
              if (handoff.holdDeferred && !handoff.pageHold && !handoff.sampled &&
                  handoff.holdPaused !== true) {
                holdPageHandoff(handoff, message, true);
              }
              handleLateSubtitleLaunchEvent(lateWatch, port, message);
              if (activeLaunchPort === port) {
                const framed = applyLaunchEvent(launchStatus, message, Date.now());
                emitLaunchStatus({ ...framed, state: "aligning" });
              }
              return;
            }
            const unsafeFailover = message.event === "failover" && (!message.handoffEligible || handoff.sampled);
            if (unsafeFailover) {
              handoff.release("cancel");
              return;
            }
          }
          if (message.event === "failover" && handoff && !message.handoffEligible &&
              message.launchId === handoff.launchId && returnOwners.get(plannedTabId) === handoff) {
            forgetBrowserReturn(plannedTabId);
          }
          sawEvent = true;
          handleLateSubtitleLaunchEvent(lateWatch, port, message);
          const status = recordLaunchEvent(message);
          if (message.event === "started") {
            session?.traceMark?.("revealAck");
            if (retryPayload?.loaderOnly && activeLaunchPort === port) void quietOtherMedia(plannedTabId);
            // A frame that never answered its hold must not keep streaming
            // behind the player that just started.
            if (!mseAttempt && activeLaunchPort === port) void pausePageAfterStart(plannedTabId, handoff);
            if (!mseAttempt && !handoff) settle({ result: { ok: true, error: null, code: "OK", pid: Number(message.pid) || null, planned: true, command: [] } });
          } else if (message.event === "first-frame") {
            settle({ result: { ok: true, error: null, code: "OK", planned: true, firstFrameMs: status.firstFrameMs, command: [] } });
          } else if (message.event === "failed") {
            const wasSettled = settled;
            // A relay that fails before the transfer commits is allowed to
            // fall back to its page. Keep the handoff alive for that retry; a
            // loss after the player was ours rolls the browser back instead.
            if (mseAttempt && handoff && !wasSettled) mseAttempt.fallbackPending = true;
            closePort();
            if (mseAttempt) stopMseRelay(plannedTabId, mseAttempt);
            pruneTabAfterLaunch(plannedTabId, "failed");
            const failure = { ok: false, error: message.reason || "launch failed", code: message.code || "LAUNCH_FAILED", command: [] };
            settle({ result: failure });
            // The port settles at "started", so a manifest that dies later
            // (403 after the page rotated its signed URL) only shows up here.
            // Ask the tab for the URL it is playing now and relaunch once.
            // A failure before "started" is retried by launchPlanDispatch so
            // the two paths never relaunch twice.
            if (wasSettled && !handoff && !mseAttempt && planMessage.liveRetry !== true && isStaleLaunchFailure(failure)) {
              void retryWithLiveCandidate(retryPayload || planMessage).catch(() => {});
            }
          } else if (message.event === "ended") {
            closePort();
            if (mseAttempt) stopMseRelay(plannedTabId, mseAttempt);
            pruneTabAfterLaunch(plannedTabId, "ended",
              Number.isFinite(Number(message.code)) ? Number(message.code) : null);
            if ((mseAttempt || handoff) && !settled) {
              settle({ result: { ok: false, error: "Player ended before transfer", code: "PLAN_NO_FRAME", command: [] } });
            } else {
              settle({ result: { ok: status.state !== "failed", error: null, code: status.code || "OK", planned: true, command: [] } });
            }
          }
          return;
        }
        if (message.lateSubtitleReply === true) {
          if (message.ok === false) cancelLateSubtitleWatch(lateWatch);
          return;
        }
        // The host's final framed reply arrives after mpv exits.
        if (message.ok === false) {
          closePort();
          settle({ result: { ok: false, error: message.error || "launch failed", code: message.code || "LAUNCH_FAILED", command: [] } });
        }
      });
    }
    if (port.onDisconnect && typeof port.onDisconnect.addListener === "function") {
      port.onDisconnect.addListener(() => {
        if (lateWatch && (lateWatch.port === port || activeLateSubtitleWatch === lateWatch)) {
          cancelLateSubtitleWatch(lateWatch);
        }
        if (mseAttempt?.stopLaunch === stopOwnedLaunch) mseAttempt.stopLaunch = null;
        if (handoff && returnOwners.get(plannedTabId) === handoff &&
            handoff.returnUncertain !== true) forgetBrowserReturn(plannedTabId);
        const lastError = chrome.runtime && chrome.runtime.lastError ? chrome.runtime.lastError.message : null;
        if (activeLaunchPort === port) activeLaunchPort = null;
        if (mseAttempt) stopMseRelay(plannedTabId, mseAttempt);
        if (mseAttempt?.cancelled) return;
        const pending = launchStatus && (launchStatus.state === "planning" || launchStatus.state === "planned" || launchStatus.state === "starting");
        if (!settled) {
          if (!sawEvent) settle({ portFailed: true, error: lastError || "native host disconnected" });
          else settle({ result: { ok: false, error: lastError || "native host disconnected", code: "HOST_DISCONNECTED", command: [] } });
        } else if (pending) {
          // The provider port vanished while the player was still ours: that is a
          // lost host, not a clean end of playback.
          recordLaunchEvent({ event: "ended", code: null, cause: "host-lost" });
          pruneTabAfterLaunch(plannedTabId, "host-lost");
        }
        // Own the fallback only while launchPlanDispatch is retrying. Once the
        // initial relay attempt has settled, a disconnect is a real rollback.
        if (!(mseAttempt && mseAttempt.keepHandoff && mseAttempt.fallbackPending)) {
          handoff?.release("cancel");
        }
      });
    }
    timer = setTimeout(() => {
      if (lateWatch) cancelLateSubtitleWatch(lateWatch);
      closePort();
      settle({ result: { ok: false, error: "native host did not respond", code: "HOST_TIMEOUT", command: [] } });
      handoff?.release("cancel");
    }, handoff ? LAUNCH_HANDOFF_TIMEOUT_MS : LAUNCH_PORT_TIMEOUT_MS);
    if (timer && timer.unref) timer.unref();
    try {
      if (negotiated) {
        const attemptId = mseAttempt && mseAttempt.attemptId ? mseAttempt.attemptId : generateId();
        const preMs = Math.min(16000, Math.max(0,
          Math.round(Date.now() - (Number(session.gestureAt) || Date.now()))));
        const selectionFrameId = mseAttempt?.frameId ?? handoff?.frameId ??
          planMessage.intent?.candidates?.[0]?.frameId ?? 0;
        const selectionState = Number.isInteger(plannedTabId) ? getState(plannedTabId) : null;
        const selectionNode = selectionState ? frameGraphFor(selectionState, selectionFrameId) : null;
        planMessage.bridge = {
          version: 2, attemptId, preMs,
          selection: {
            frameId: Number.isInteger(selectionFrameId) ? selectionFrameId : 0,
            route: selectionNode && Number.isInteger(selectionNode.route) ? selectionNode.route : 1,
            qualityEpoch: selectionState ? (Number(selectionState.qualityEpoch) || 0) : 0,
          },
        };
        session.traceMark?.("sent");
        if (Array.isArray(session.traceMarks)) {
          for (const m of session.traceMarks) {
            try {
              port.postMessage({ event: "bridge-stage", attemptId, epoch: 1, stage: m.stage, ms: m.ms, code: m.code });
            } catch { /* launch ended */ }
          }
        }
        bridgeClient.claim(planMessage);
      } else {
        session?.traceMark?.("sent");
        port.postMessage(planMessage);
      }
    } catch (error) {
      closePort();
      settle({ portFailed: true, error: String((error && error.message) || error) });
    }
  });
}

function hasRelayableCandidate(payload) {
  const list = Array.isArray(payload && payload.candidates) ? payload.candidates : [];
  return list.some((c) => c && typeof c.url === "string" && /^https?:\/\//i.test(c.url) &&
    String(c.kind || "").toLowerCase() !== "page");
}

// The hook can append the first keyframe while the native pipe is still
// starting. Queue only a bounded prefix from the selected frame, in order.
function forwardMseChunk(entry, chunk) {
  if (entry.attemptId && chunk.attemptId !== entry.attemptId) return false;
  if (entry.negotiatedPort) {
    if (!entry.queue) return false;
    void entry.queue.accept({ ...chunk, attemptId: entry.attemptId }).catch(() => {});
    return true;
  }
  if (!entry.token) {
    if (!Number.isInteger(entry.frameId) || !chunk.dataBase64 || entry.prefix.length >= 32 ||
        entry.prefixSize + chunk.dataBase64.length > 4 * 1024 * 1024) return false;
    entry.prefix.push(chunk);
    entry.prefixSize += chunk.dataBase64.length;
    return true;
  }
  try {
    entry.port.postMessage({ action: "mseChunk", token: entry.token, ...chunk });
    return true;
  } catch { return false; }
}

function sendMseStop(tabId, frameId, attemptId = null) {
  // Stops are always frame-targeted: an unresolved frame never broadcasts a
  // mutation into sibling frames.
  if (!Number.isInteger(frameId)) return;
  try {
    const pending = chrome.tabs.sendMessage(tabId,
      { type: "mseStop", ...(attemptId ? { attemptId } : {}) }, { frameId });
    if (pending && typeof pending.catch === "function") pending.catch(() => {});
  } catch { /* tab gone */ }
}

const MSE_LAUNCH_CANCELLED = Symbol("MSE launch cancelled");

function stopMseRelay(tabId, expected = null) {
  const entry = activeMseTabs.get(tabId);
  if (expected && entry !== expected) return;
  if (!entry) return;
  activeMseTabs.delete(tabId);
  entry.prefix.length = 0;
  try { entry.queue?.close(); } catch { /* already closed */ }
  entry.cancelled = !expected;
  entry.abort();
  sendMseStop(tabId, entry.frameId, entry.attemptId || null);
  try { entry.port?.disconnect(); } catch { /* already closed */ }
  if (entry.cancelled) entry.stopLaunch?.();
}

// Last-resort click path: a DRM-free MediaSource player that exposes no
// manifest at all. The hook hands over its init segments, mpv opens the loopback
// relay as a progressive stream, and the tee stays armed until the port closes.
// Returns null whenever the normal plan path should be used instead.
async function tryMseFallbackLaunch(tabId, payload, handoff = null, bridgeSession = null) {
  if (!Number.isInteger(tabId) || tabId < 0) return null;
  if (!payload || (payload.action && payload.action !== "play")) return null;
  stopMseRelay(tabId);
  if (payload.forcePageUrl || hasRelayableCandidate(payload)) return null;
  const state = getState(tabId);
  if (!state || state.mse !== true) return null;
  if (typeof chrome.runtime.connectNative !== "function") return null;
  const activeFrameId = handoff ? handoff.frameId : Number.isInteger(payload.frameId) ? payload.frameId
    : (Number.isInteger(state.mseFrameId) ? state.mseFrameId
      : (Array.isArray(state.videos) && state.videos[0] && Number.isInteger(state.videos[0].frameId) ? state.videos[0].frameId : null));
  // An unknown MSE origin takes the ordinary ladder/page path: no relay is
  // started, stopped, or fed from an unbound frame.
  if (!Number.isInteger(activeFrameId)) return null;
  let abort;
  const aborted = new Promise((resolve) => { abort = () => resolve(null); });
  const attempt = { frameId: activeFrameId, port: null, token: null, cancelled: false, abort, prefix: [], prefixSize: 0,
    attemptId: generateId(), src: handoff ? handoff.src : "",
    keepHandoff: Boolean(handoff), fallbackPending: false };
  activeMseTabs.set(tabId, attempt);
  const ownsRelay = () => activeMseTabs.get(tabId) === attempt;
  const cleanup = () => stopMseRelay(tabId, attempt);
  let hook = null;
  if (handoff) {
    // Start the host process while the frame collects its init buffers.
    try { attempt.port = chrome.runtime.connectNative(HOST); } catch { cleanup(); return null; }
  }
  hook = await Promise.race([
    aborted, chrome.tabs.sendMessage(tabId,
      { type: "mseStart", attemptId: attempt.attemptId, ...(handoff ? { src: handoff.src } : {}) },
      { frameId: activeFrameId }).catch(() => null),
  ]);
  if (!ownsRelay()) return MSE_LAUNCH_CANCELLED;
  const tracks = hook?.ok === true && hook.hasDrm !== true && Array.isArray(hook.tracks) ? hook.tracks.slice(0, 4) : [];
  if (!tracks.length) {
    cleanup();
    return null;
  }
  const negotiatedRelay = Boolean(bridgeSession && bridgeSession.negotiated && bridgeSession.client &&
    Array.isArray(bridgeSession.features) && bridgeSession.features.includes("mse2"));
  let ready = null;
  if (negotiatedRelay) {
    if (attempt.port && attempt.port !== bridgeSession.port) {
      try { attempt.port.disconnect(); } catch { /* already closed */ }
      attempt.port = null;
    }
    const opened = await bridgeSession.client.request("relayOpen",
      { attemptId: attempt.attemptId, tracks }, 5000).catch(() => null);
    if (!opened?.ok || !opened.data?.videoRelayUrl) {
      cleanup();
      return null;
    }
    ready = {
      videoRelayUrl: String(opened.data.videoRelayUrl),
      audioRelayUrl: opened.data.audioRelayUrl ? String(opened.data.audioRelayUrl) : "",
    };
    attempt.negotiatedPort = bridgeSession.port;
    const appendHelper = globalThis.EnhancedMpvBridge;
    if (appendHelper && typeof appendHelper.createAppendQueue === "function") {
      attempt.queue = appendHelper.createAppendQueue({
        ordered: false,
        now: Date.now,
        push: async (meta, buffer) => {
          const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
          const sliceCount = Math.max(1, Math.ceil(bytes.length / (256 * 1024)));
          let lastStatus = "accepted";
          for (let index = 0; index < sliceCount; index++) {
            const slice = bytes.subarray(index * 256 * 1024, (index + 1) * 256 * 1024);
            let bin = "";
            for (let off = 0; off < slice.length; off += 0x8000) {
              bin += String.fromCharCode.apply(null, slice.subarray(off, off + 0x8000));
            }
            const r = await bridgeSession.client.request("relayPart", {
              attemptId: attempt.attemptId, kind: meta.kind, append: meta.append,
              index, count: sliceCount, dataBase64: btoa(bin),
            }, 5000).catch(() => null);
            const status = r?.data?.status || (r?.ok ? "buffered" : "dropped");
            try {
              await chrome.tabs.sendMessage(tabId, {
                type: "mseCredit", kind: meta.kind, append: meta.append, index, status,
              }, { frameId: attempt.frameId });
            } catch { /* frame gone */ }
            lastStatus = r?.ok ? status : "dropped";
            if (!r?.ok) break;
          }
          return { status: lastStatus === "dropped" ? "dropped" : "accepted" };
        },
      });
    }
    attempt.closeRelay = () => {
      try {
        bridgeSession.port.postMessage({
          action: "relayClose", requestId: generateId(), attemptId: attempt.attemptId,
        });
      } catch { /* port already closed */ }
    };
  }
  if (!ready) {
  try {
    attempt.port ||= chrome.runtime.connectNative(HOST);
  } catch {
    cleanup();
    return null;
  }
  const port = attempt.port;
  if (!port || typeof port.postMessage !== "function") {
    cleanup();
    return null;
  }
  const handshake = new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), MSE_START_TIMEOUT_MS);
    if (timer.unref) timer.unref();
    void aborted.then(() => finish(null));
    if (port.onMessage && typeof port.onMessage.addListener === "function") {
      port.onMessage.addListener((message) => {
        if (!ownsRelay() || !message || typeof message !== "object") return;
        if (message.ok === true && typeof message.token === "string" && message.token) {
          finish({
            token: message.token,
            videoRelayUrl: String(message.videoRelayUrl || ""),
            audioRelayUrl: String(message.audioRelayUrl || ""),
          });
          return;
        }
        if (message.ok === false) finish(null);
      });
    }
    if (port.onDisconnect && typeof port.onDisconnect.addListener === "function") {
      port.onDisconnect.addListener(() => {
        attempt.port = null;
        cleanup();
      });
    }
    try {
      port.postMessage({ action: "mseStart", tracks });
    } catch {
      finish(null);
    }
  });
  ready = await handshake;
  // Legacy two-port relay: only the narrow locally generated URL shape with
  // endpoint equality to the handshake token is accepted.
  const relayShape = /^http:\/\/127\.0\.0\.1:\d+\/([0-9a-f]+)\/(video|audio)$/;
  const videoShape = ready?.videoRelayUrl ? relayShape.exec(ready.videoRelayUrl) : null;
  const audioShape = ready?.audioRelayUrl ? relayShape.exec(ready.audioRelayUrl) : null;
  if (!ready?.videoRelayUrl || !videoShape || videoShape[1] !== ready.token ||
      (ready.audioRelayUrl && (!audioShape || audioShape[1] !== ready.token))) {
    if (attempt.cancelled) return MSE_LAUNCH_CANCELLED;
    cleanup();
    return null;
  }
  }
  if (attempt.cancelled) return MSE_LAUNCH_CANCELLED;
  if (!ownsRelay() || !ready?.videoRelayUrl) {
    cleanup();
    return null;
  }
  attempt.token = ready.token;
  for (const chunk of attempt.prefix.splice(0)) {
    if (!forwardMseChunk(attempt, chunk)) { cleanup(); return null; }
  }
  const relayPayload = {
    ...payload,
    url: ready.videoRelayUrl,
    audioUrl: ready.audioRelayUrl || "",
    headers: {},
    audioHeaders: {},
    candidates: [{
      url: ready.videoRelayUrl,
      kind: "progressive",
      type: "mp4",
      frameId: attempt.frameId,
      headers: {},
      // A relay URL must not be probed: the request would steal the init
      // segment from the player and the response is raw fragmented MP4, not a
      // sniffable manifest. liveBoosted + verified is the planner's skip gate.
      liveBoosted: true,
      verified: true,
      score: 1,
      ...(ready.audioRelayUrl ? { audioUrl: ready.audioRelayUrl, audioHeaders: {} } : {}),
    }],
  };
  // The relay lives on loopback: legacy plans opt in by shape (above), while
  // a negotiated lease admits its exact endpoints host-side with no flag.
  const planMessage = { ...buildLaunchPlanMessage(relayPayload), requirePlan: true,
    ...(negotiatedRelay ? {} : { allowLoopback: true }) };
  if (!planMessage.intent || !planMessage.intent.candidates.length) {
    cleanup();
    return null;
  }
  if (handoff) {
    if (!handoff.current()) { cleanup(); return MSE_LAUNCH_CANCELLED; }
    handoff.feeder = true;
    handoff.offset = Number.isFinite(hook.offset) ? hook.offset : 0;
    bindHandoffSource(planMessage, handoff, ready.videoRelayUrl);
  }
  const outcome = await openLaunchPort(planMessage, payload, attempt, null, handoff,
    negotiatedRelay ? bridgeSession : null);
  if (attempt.cancelled) return MSE_LAUNCH_CANCELLED;
  if (!outcome || !outcome.result || !outcome.result.ok) {
    cleanup();
    return (outcome && outcome.result) || null;
  }
  return outcome.result;
}

async function recoverCapturedLadder(payload) {
  if (!payload || payload.forcePageUrl || hasRelayableCandidate(payload) || !Number.isInteger(payload.tabId)) return payload;
  const state = getState(payload.tabId);
  if (!state.mse || !state.videos?.some(isDisplayVideo)) return payload;
  const tab = { id: payload.tabId, url: payload.pageUrl };
  const player = Number.isInteger(payload.frameId) ? { frameId: payload.frameId, src: state.nowPlaying?.playerSrc } : null;
  const refreshed = await buildPayload(tab, tab.url, { ...payload, player,
    selectedSubtitleUrl: payload.subtitles?.find((sub) => sub.selected)?.url });
  if (payload.subtitles?.length) refreshed.subtitles = payload.subtitles;
  return { ...payload, ...refreshed };
}

async function launchPlanDispatch(payload, handoff = null, launchOptions = {}) {
  cancelLateSubtitleWatch();
  launchHandoffNotes = null;
  const youtube = isYoutubeVideoPage(payload.pageUrl);
  const playable = payload.candidates?.some((item) => item.kind !== "page" && item.kind !== "ytdlp" &&
    !isAudioCandidateItem(item) && !isProbeNoise(item.url) &&
    !((item.isVideoOnly || item.kind === "hls-video-only") && !item.audioUrl));
  const pageRoute = payload.forcePageUrl || ((youtube || isYtdlPage(payload.pageUrl)) && !playable);
  const live = payload?.nowPlaying?.paused === false;
  if (live && !handoff && !payload.loaderOnly) return ownershipFailure();
  if (pageRoute) {
    stopMseRelay(payload.tabId);
    if (handoff) holdPageHandoff(handoff, { event: "planned", primary: { kind: "page" } });
  }
  // A signed URL captured earlier can already be dead: check it at click time
  // and swap in the tab's live copy before the plan is built.
  if (!pageRoute) payload = await recoverCapturedLadder(payload);
  const mseResult = pageRoute || payload.loaderOnly ? null
    : await tryMseFallbackLaunch(payload && payload.tabId, payload, handoff, launchOptions.bridgeSession || null);
  if (mseResult === MSE_LAUNCH_CANCELLED) {
    handoff?.release("cancel");
    return { ok: false, error: "Launch superseded", code: "LAUNCH_SUPERSEDED", command: [] };
  }
  if (mseResult?.ok) return mseResult;
  if (mseResult) {
    // A relay that died after its handshake still owns a muted browser feeder.
    // Recover the page's live ladder and run the normal non-relay launch; the
    // forced hold below flips that feeder to paused before mpv is spawned.
    if (!handoff || !handoff.current() || mseResult.code === "HANDOFF_CANCELLED") {
      handoff?.release("cancel");
      return mseResult;
    }
    payload = await recoverCapturedLadder(payload);
  }
  const freshness = handoff || pageRoute || payload.loaderOnly ? {} : await refreshStaleCandidate(payload);
  if (freshness.player) return launchRefreshedPlayer(payload, freshness.player);
  const planMessage = buildLaunchPlanMessage(payload);
  planMessage.requirePlan = true;
  if (pageRoute || freshness.pageLaunch || !planMessage.intent.candidates.length) {
    const page = { url: payload.pageUrl, kind: "page", start: payload.startTime };
    // Any eligible extractor page can consume a completed background resolve,
    // including an explicit page route (forcePageUrl only rejects captured
    // media URLs) and a page whose own track is language-tagged. Explicit
    // non-default audio still needs a fresh extraction, so skip the cache.
    if (explicitAudioSelection(payload.selectedAudioTrack) === false &&
        prewarmPageUrl(payload.pageUrl)) {
      planMessage.usePrewarm = true;
    }
    planMessage.ladder = [page];
    planMessage.intent.candidates = [{ ...page, frameId: handoff?.frameId ?? payload.frameId ?? null }];
  }
  if (typeof chrome.runtime.connectNative !== "function") {
    return { ok: false, code: "HOST_DISCONNECTED", error: "Connect the native host and try again." };
  }
  let lateWatch = null;
  if (canWatchLateSubtitles(payload, planMessage)) {
    planMessage.intent.allowLateSubtitles = true;
    lateWatch = armLateSubtitleWatch(payload, planMessage);
  }
  let handoffCandidate = null;
  if (handoff) {
    if (!handoff.current()) return { ok: false, code: "LAUNCH_SUPERSEDED" };
    const candidate = planMessage.intent.candidates.find((item) => item.url === handoff.src) ||
      planMessage.intent.candidates.find((item) => item.frameId === handoff.frameId);
    if (!candidate) {
      handoff.release("cancel");
      return { ok: false, code: "HANDOFF_CANCELLED", error: "The selected frame changed." };
    }
    // Any launch that does not use the MSE relay owns the browser element.
    // Pause (or unmute then pause) before the host spawns its player.
    holdPageHandoff(handoff, { event: "planned", primary: planMessage.intent.candidates[0] }, true);
    handoffCandidate = candidate;
  }
  // A launch with no handoff (no live sample, a stale arm) still replaces this
  // tab's playback, so the page is paused here instead of left playing behind
  // mpv for the whole plan.
  const ownsTab = launchOptions.takeOverTab !== false && mayPausePage(handoff, launchOptions);
  let pauseReason = await pausePageForLaunch(payload.tabId, handoff, launchOptions);
  launchOptions.traceMark?.("hold");
  // A hold refused while the pause was running still paused the tab, so that
  // launch continues; only a handoff released by someone else is superseded.
  if (handoff && handoff.pagePaused === true) pauseReason = "tab-paused";
  setLaunchHandoff({ pause: pauseReason, ownsTab });
  bgLog("launch pause=" + pauseReason + " tab=" + String(payload.tabId) + " handoff=" + Boolean(handoff));
  // Waiting out the hold means a refusal can land before the port exists, so the
  // end-of-stream teardown that used to catch it never opens. The frame is gone
  // either way: a refused hold has already paused the tab, and there is no owner
  // left to hand the player to.
  if (handoff && !handoff.current()) {
    return { ok: false, code: "HANDOFF_CANCELLED", error: "The selected frame changed." };
  }
  // Bind after the pause outcome is known: an acknowledged hold tells the host
  // to reveal at the first ready frame instead of aligning to a stopped page.
  if (handoff && handoffCandidate) bindHandoffSource(planMessage, handoff, handoffCandidate.url);
  const outcome = await openLaunchPort(planMessage, payload, null, lateWatch, handoff,
    launchOptions.bridgeSession || null);
  if (handoff) {
    if (!outcome?.result?.ok) handoff.release("cancel");
    return outcome.result || { ok: false, code: "HOST_DISCONNECTED", error: "Reconnect the native host and try again." };
  }
  if (outcome && outcome.portFailed) {
    if (lateWatch) cancelLateSubtitleWatch(lateWatch);
    return { ok: false, code: "HOST_DISCONNECTED", error: "Reconnect the native host and try again." };
  }
  if (outcome && isStaleLaunchFailure(outcome.result)) {
    if (lateWatch) cancelLateSubtitleWatch(lateWatch);
    const retried = await retryWithLiveCandidate(payload);
    if (retried) return retried;
  }
  return outcome.result;
}

function getLaunchStatus() {
  return launchStatus;
}

// Persist tab state to storage
async function persist(tabId) {
  const state = getState(tabId);
  const durable = {
    ...state,
    // Restore uses savedAt to expire what belongs to a previous worker/tab.
    savedAt: Date.now(),
    videos: (state.videos || []).slice(0, MAX_CANDIDATES_PER_TAB),
    audioStreams: (state.audioStreams || []).slice(0, MAX_CANDIDATES_PER_TAB),
    requestHeaders: Object.fromEntries(state.requestHeaders || []),
    requestMeta: Object.fromEntries(state.requestMeta || []),
    segmentEvidence: Object.fromEntries(state.segmentEvidence || []),
    frameResources: Object.fromEntries(state.frameResources || []),
    frameGraph: Object.fromEntries([...state.frameGraph].map(([key, node]) => {
      const saved = { ...node };
      // Live title ownership uses exact URLs and document revisions. A worker
      // restart gets fresh evidence from the content scripts.
      delete saved.mediaTitle;
      delete saved.youtubeTitle;
      delete saved.titleCapture;
      return [key, saved];
    })),
    adUrls: [...(state.adUrls || [])],
  };
  try {
    await chrome.storage.session.set({ ["tab:" + tabId]: durable });
  } catch { /* keep cookies and request headers out of persistent local storage */ }
  updateBadge(tabId);
}

// Thin host startup on extension load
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
  if (options && (options.url || options.videoId)) {
    return nativeSend({ action: "prewarm", ...options });
  }
  return { ok: true, skipped: true, reason: "thin_host", command: [] };
}

const probeInjections = new Map();

function injectTabContentScripts(tabId) {
  if (!Number.isInteger(tabId) || tabId < 0) return Promise.resolve([]);
  if (!probeInjections.has(tabId)) {
    const inject = async () => {
      const target = { tabId, allFrames: true };
      try {
        await chrome.scripting.executeScript({
          target, world: "MAIN", files: ["media-hook.js", "content-extractor.js"], injectImmediately: true,
        });
      } catch { /* The isolated probe can still see ordinary media elements. */ }
      try {
        const frames = await chrome.scripting.executeScript({
          target, files: ["shared/player-taxonomy.js", "content.js"], injectImmediately: true,
        });
        return (frames || []).map((frame) => frame.frameId).filter(Number.isInteger);
      } catch { return []; }
    };
    probeInjections.set(tabId, inject().finally(() => probeInjections.delete(tabId)));
  }
  return probeInjections.get(tabId);
}

async function injectOpenTabs() {
  try {
    const tabs = await chrome.tabs.query({});
    await Promise.allSettled(tabs.filter(tab => Number.isInteger(tab.id)).map(tab => {
      if (tab.active) void maybePrewarmPageUrl(tab.id, tab.url);
      return injectTabContentScripts(tab.id);
    }));
  } catch { /* browser startup may not have tabs available yet */ }
}

async function registerId() {
  const res = await nativeSend({ action: "register_id", extensionId: chrome.runtime.id });
  try {
    await chrome.storage.local.set({ linkStatus: { ...res, id: chrome.runtime.id, at: Date.now() } });
  } catch {
    void 0;
  }
  return res;
}

function redactPayload(payload) {
  return { action: payload.action, tabId: payload.tabId, headerNames: Object.keys(payload.headers || {}) };
}

function ownershipFailure() {
  return { ok: false, code: "HANDOFF_CANCELLED", error: "The selected browser player changed." };
}

function playerScoreTuple(v, selected, now) {
  return [!v.paused, v.src === selected?.url, v.frameId === selected?.frameId,
    v.frameId === now?.frameId, !v.muted, Number(v.area) || 0, Number(v.readyState) || 0];
}

function rankPlayers(videos, selected, now) {
  const pool = videos.filter((v) => !v.ended && typeof v.paused === "boolean" &&
    !isProbeNoise(v.src) && !isAudioCandidateItem({ ...v, url: v.src }));
  return pool.sort((a, b) => {
    const left = playerScoreTuple(a, selected, now);
    const right = playerScoreTuple(b, selected, now);
    for (let i = 0; i < left.length; i++) {
      const diff = Number(right[i]) - Number(left[i]);
      if (diff) return diff;
    }
    return a.frameId - b.frameId;
  });
}

function selectPlayer(videos, selected, now) {
  return rankPlayers(videos, selected, now)[0];
}

// Two distinct elements with the same source in the same frame and identical
// ranking criteria cannot be told apart: the click fails NO_PLAYER rather
// than arming an arbitrary one.
function tiedPlayers(videos, selected, now) {
  const ranked = rankPlayers(videos, selected, now);
  if (ranked.length < 2) return false;
  const [first, second] = ranked;
  if (!first.src || first.src !== second.src) return false;
  if (first.frameId !== second.frameId) return false;
  const left = playerScoreTuple(first, selected, now);
  const right = playerScoreTuple(second, selected, now);
  return left.every((value, index) => Number(value) === Number(right[index]));
}

async function launch(tab, url, action, extra) {
  const gestureAt = Date.now();
  cancelLateSubtitleWatch();
  await sessionRestorePromise;
  if (tab && Number.isInteger(tab.id)) flushPersist(tab.id);
  const settings = chrome.storage.sync.get(["extension", "autoPlay"]);
  // Auto-Play off leaves the page playing by design, so the pre-launch pause
  // needs the setting even when no handoff was armed for this click.
  const autoPlayEnabled = Promise.resolve(settings)
    .then((config) => !config || config.autoPlay !== false).catch(() => true);
  // Per-click credential map: exact URLs coalesce to one read for this
  // click, started together with discovery below.
  const credentialMap = new Map();
  const credentialForUrl = (targetUrl) => {
    const key = String(targetUrl || "");
    if (!key) return Promise.resolve("");
    if (!credentialMap.has(key)) {
      credentialMap.set(key, Promise.resolve().then(() => cookiesForUrl(key)).catch(() => ""));
    }
    return credentialMap.get(key);
  };
  if (extra?.candidate?.url) void credentialForUrl(extra.candidate.url);
  const playing = action === "play" && Number.isInteger(tab?.id);
  const browserTraceMarks = [];
  const browserTraceSeen = new Set();
  const markBrowserTrace = (stage, code = "OK") => {
    if (browserTraceSeen.has(stage) || browserTraceMarks.length >= 32) return;
    browserTraceSeen.add(stage);
    browserTraceMarks.push({ stage, ms: Math.max(0, Math.round(Date.now() - gestureAt)), code });
  };
  if (playing) markBrowserTrace("gesture");
  const request = playing ? ++playRequest : playRequest;
  if (playing) forgetBrowserReturn(tab.id);
  if (playing) for (const pending of pendingHandoffs.values()) pending.release("cancel");
  let owner = null;
  const sample = extra?.sampledTabId === tab?.id ? extra?.player : null;
  const sampled = sample?.frameId === 0 && sample.frameUrl && sample.frameUrl !== tab.url ? null : sample;
  const state = tab ? getState(tab.id) : null;
  // A background capture can arrive after the popup's first render.
  let candidate = extra?.automaticVideo ? null : extra?.candidate;
  if (extra?.automaticVideo) url = tab.url;
  if (candidate && (isProbeNoise(candidate.url) || isAudioCandidateItem(candidate))) candidate = null;
  let loaderOnly = false;
  const confirmedSample = sampled?.paused === false && sampled.src && captureFrameId(sampled) !== null &&
    !isProbeNoise(sampled.src) && !isAudioCandidateItem({ ...sampled, url: sampled.src });
  const discovery = playing && !confirmedSample ? discoverClickVideos(tab.id, candidate?.frameId).catch(() => null) : null;
  // V2 negotiation starts with the gesture, concurrently with discovery.
  // Only an explicit boolean extension.bridgeV2 enables it (the constant
  // above is the default), and a missing helper keeps the legacy path. A
  // failed or old hello disconnects the unused port and downgrades to one
  // fresh legacy port; a plan is never retried after it was posted.
  const bridgeSession = playing ? (async () => {
    const enabled = await Promise.resolve(settings)
      .then((config) => typeof config?.extension?.bridgeV2 === "boolean"
        ? config.extension.bridgeV2 : BRIDGE_V2_DEFAULT)
      .catch(() => BRIDGE_V2_DEFAULT);
    const helper = globalThis.EnhancedMpvBridge;
    if (!enabled || !helper || typeof helper.createClient !== "function" ||
        typeof chrome.runtime.connectNative !== "function") return null;
    let sessionPort;
    try { sessionPort = chrome.runtime.connectNative(HOST); } catch { return null; }
    if (!sessionPort || typeof sessionPort.postMessage !== "function") {
      try { sessionPort?.disconnect?.(); } catch { /* already closed */ }
      return null;
    }
    let sessionClient;
    try { sessionClient = helper.createClient(sessionPort); } catch {
      try { sessionPort.disconnect(); } catch { /* already closed */ }
      return null;
    }
    const hello = await sessionClient.request("bridgeHello", { version: 2 }, 150).catch(() => null);
    const negotiatedHello = hello && hello.reply === "bridgeHello" && hello.ok === true &&
      hello.data && hello.data.version === 2 && Array.isArray(hello.data.features) &&
      hello.data.features.includes("events");
    if (negotiatedHello) {
      const session = {
        port: sessionPort, client: sessionClient, negotiated: true, adopted: false,
        features: Array.isArray(hello.data.features) ? hello.data.features.slice() : [],
      };
      negotiatedBridgePort = sessionPort;
      setBridgeNegotiatedFeatures(session.features);
      const warmPageUrl = extra?.pageUrl || tab?.url || url;
      if (session.features.includes("resolve2") && warmPageUrl) {
        void sessionClient.request("warmPage", {
          pageUrl: warmPageUrl, selectedAudioTrack: extra?.selectedAudioTrack || null,
          height: 0, holderId: tab?.id ?? "shared",
        }, 500).catch(() => null);
      }
      // WP-17: this launch gesture is the approved foreground intent; ask
      // the host to prime one hidden idle player for the claim that follows.
      // The host rechecks keepWarm and live-player state itself.
      if (session.features.includes("prime2")) {
        void sessionClient.request("primePlayer", {}, 500).catch(() => null);
      }
      return session;
    }
    setBridgeNegotiatedFeatures([]);
    try { sessionClient.dispose(); } catch { /* already closed */ }
    try { sessionPort.disconnect(); } catch { /* already closed */ }
    let legacyPort;
    try { legacyPort = chrome.runtime.connectNative(HOST); } catch { return null; }
    return legacyPort && typeof legacyPort.postMessage === "function"
      ? { port: legacyPort, client: null, negotiated: false, adopted: false } : null;
  })() : null;
  const discardBridgeSession = async () => {
    const session = bridgeSession ? await bridgeSession.catch(() => null) : null;
    if (session && negotiatedBridgePort === session.port) negotiatedBridgePort = null;
    if (!session || session.adopted) return;
    setBridgeNegotiatedFeatures([]);
    try { session.client?.dispose(); } catch { /* already closed */ }
    try { session.port?.disconnect(); } catch { /* already closed */ }
  };
  let player;
  let independentLink = false;
  const takeover = (async () => {
    if (!playing) return null;
    const videos = (await discovery)?.videos || [];
    if (discovery) markBrowserTrace("discovery");
    const now = state.nowPlaying;
    if (!confirmedSample && tiedPlayers(videos, candidate, now)) {
      return { ok: false, code: "NO_PLAYER", error: "Multiple matching players in one frame." };
    }
    player = confirmedSample ? sampled : selectPlayer(videos, candidate, now) || selectPlayer(sampled ? [sampled] : [], candidate, now);
    // Context-menu links can target unrelated media. Only transfer a page or a
    // stream selected for this player, never an arbitrary link in its tab.
    if (!candidate && !sampled && url && url !== tab.url && url !== player?.src && url !== now?.playerSrc) {
      player = null;
      independentLink = true;
      return null;
    }
    if ((!player || player.paused && now?.frameId !== player.frameId) && now?.paused === false) {
      const src = now.playerSrc || frameGraphFor(state, now.frameId)?.activeVideo?.url;
      player = { ...now, src, caption: now.caption, frameId: captureFrameId(now) ?? captureFrameId(candidate) };
    }
    if (request !== playRequest) return null;
    if (!player) return null;
    if (captureFrameId(player) === null) {
      // No fallback to frame zero for unknown ownership: without an exact
      // frame there is nothing safe to arm or hold.
      if (captureFrameId(now) !== null) player = { ...player, frameId: captureFrameId(now) };
      else if (captureFrameId(candidate) !== null) player = { ...player, frameId: captureFrameId(candidate) };
      else return null;
    }
    if (player.paused !== false) {
      observePlayback(state, { currentTime: player.currentTime, duration: player.duration, paused: true,
        caption: player.caption, playerSrc: player.src, subLang: player.subLang, audioLang: player.audioLang }, player);
      return null;
    }
    const config = await settings;
    const reserve = !player.src || config.extension?.seamlessHandoff === false;
    if (request !== playRequest) return null;
    const pageUrl = (player.frameId > 0 && /^https?:\/\//i.test(player.frameUrl) && !extra?.forcePageUrl)
      ? player.frameUrl : tab.url;
    const automaticPage = !candidate && (isYoutubeVideoPage(pageUrl) ||
      (isYtdlPage(pageUrl) && !/^https?:\/\//i.test(player.src) &&
        !state.videos.some((video) => readyCapture(state, video, player, pageUrl, extra?.selectedAudioTrack))));
    const page = extra?.forcePageUrl || candidate?.type === "ytdlp" || candidate?.kind === "page" ||
      candidate?.url === pageUrl || automaticPage;
    if (candidate && !page && candidate.url !== player.src && captureFrameId(candidate) !== null &&
        candidate.frameId !== player.frameId) return ownershipFailure();
    owner = beginHandoff(tab.id, player.frameId, player.src);
    let reply = await owner.frame(reserve ? "reserve" : "arm");
    if (reply == null && owner.current()) {
      await injectTabContentScripts(tab.id);
      if (owner.current()) reply = await owner.frame("reserve");
    } else if (!reply?.ok && !reply?.protected && !reserve && owner.current()) {
      // A player can replace its blob between the popup sample and the click.
      owner.src = "";
      reply = await owner.frame("reserve");
    }
    if (!owner.current()) return null;
    if (!reply?.ok) {
      owner.release("cancel");
      owner = null;
      if (reply?.protected) return { ok: false, code: "DRM", error: "The selected video is protected." };
      // A stale telemetry snapshot can outlive the DOM element. Keep the
      // supervised page/stream plan and never advertise an unowned return.
      loaderOnly = true;
      return { position: player.currentTime, duration: player.duration };
    }
    owner.loader = reserve || reply.loader === true || !owner.src;
    // A YouTube page launch keeps the browser playing until mpv's first
    // frame: the loader reveal pauses the armed element at handoff instead
    // of freezing it at click time while extraction runs. The speculative
    // background prewarm keeps its own paused gate; this only defers the
    // click-time hold for the armed page route.
    if (page && isYoutubeVideoPage(pageUrl)) {
      owner.holdDeferred = true;
      owner.loader = true;
    }
    owner.autoPlay = config.autoPlay !== false;
    owner.src = reply.src || player.src;
    owner.rate = reply.rate;
    player = { ...player, src: owner.src, frameUrl: reply.frameUrl || player.frameUrl,
      caption: reply.caption || player.caption || (now?.frameId === player.frameId && now.caption) };
    observePlayback(state, { ...(now?.frameId === player.frameId ? now : {}), paused: false,
      playerSrc: player.src, currentTime: reply.position, duration: reply.duration,
      caption: player.caption, frameUrl: player.frameUrl }, player);
    if (!page && !extra?.forcePageUrl && /^https?:\/\//i.test(player.src) &&
        (!candidate || candidate.url === player.src)) {
      const known = state.videos.find((v) => v.url === player.src);
      candidate = { kind: classifyStreamCandidate(player.src), score: SCORE_PROGRESSIVE,
        ...known, ...candidate, url: player.src, frameId: player.frameId };
    }
    if (page) holdPageHandoff(owner, { event: "planned", primary: { kind: "page" } });
    return reply;
  })();
  let startTime = extra && extra.startTime;
  let duration = extra && extra.duration;
  let startTimeSource = extra && extra.startTimeSource;
  const probeStart = startTime == null && (!extra || extra.start == null) && !startTimeSource &&
    tab && Number.isInteger(tab.id) && tab.id >= 0;
  const videoStateTask = probeStart && !confirmedSample
    ? discovery || discoverClickVideos(tab.id, candidate?.frameId).catch(() => null)
    : Promise.resolve(null);
  let payload;
  try {
    const [videoState, ack] = await Promise.all([videoStateTask, takeover]);
    if ((playing && request !== playRequest) || (owner && !owner.current())) {
      await discardBridgeSession();
      return { result: { ok: false, code: "LAUNCH_SUPERSEDED" } };
    }
    if (ack?.ok === false) {
      emitLaunchStatus({ ...launchStatusBase({ intent: { tabId: tab.id } }), state: "failed",
        error: ack.error, code: ack.code });
      await discardBridgeSession();
      return { result: ack };
    }
    if ((owner || loaderOnly || !startTimeSource) && Number.isFinite(ack?.position)) {
      startTime = ack.position;
      duration = ack.duration;
      startTimeSource = "frame acknowledgment";
    }
    if (probeStart && !startTimeSource) {
      const videos = Array.isArray(videoState && videoState.videos) ? videoState.videos : [];
      const activeVideo = videos
        .filter((v) => v && !v.ended && Number.isFinite(Number(v.currentTime)) && Number(v.currentTime) > 0)
        .sort((a, b) => (Number(b.duration) || 0) - (Number(a.duration) || 0))[0];
      if (activeVideo) {
        startTime = Number(activeVideo.currentTime);
        duration = Number(activeVideo.duration) || 0;
        startTimeSource = "getVideoState";
      }
    }
    const negotiatedForPayload = bridgeSession ? await bridgeSession.catch(() => null) : null;
    payload = await buildPayload(tab, url, {
      settings, action,
      bridgeV2: Boolean(negotiatedForPayload?.negotiated),
      candidate, player,
      selectedAudioTrack: extra && extra.selectedAudioTrack,
      selectedSubtitleUrl: extra?.explicitSubtitle === false && player?.caption ? "" : extra?.selectedSubtitleUrl,
      subtitlesDisabled: extra && extra.subtitlesDisabled === true,
      forcePageUrl: extra && extra.forcePageUrl === true,
      startTime,
      start: extra && extra.start,
      duration,
      startTimeSource,
      userAgent: extra && extra.userAgent,
      credentialForUrl,
    });
    // A muted preview may start between discovery and payload construction.
    if (playing && !owner && !independentLink && (loaderOnly || payload.nowPlaying?.paused === false)) {
      payload.loaderOnly = true;
    }
    if (independentLink && !payload.candidates.some((item) => item.url === url)) {
      payload.pageUrl = url;
      payload.forcePageUrl = true;
    }
    if (independentLink && payload.nowPlaying) {
      // The unrelated tab can supply a resolution preference only.
      const { width, height } = payload.nowPlaying;
      payload.nowPlaying = { width, height };
      delete payload.frameId;
    }
  } catch (err) {
    await takeover;
    owner?.release("cancel");
    await discardBridgeSession();
    throw err;
  }
  if (state) state.lastLaunch = { time: Date.now(), url: payload.url };
  if (playing && (request !== playRequest || (owner && !owner.current()))) {
    await discardBridgeSession();
    return { result: { ok: false, code: "LAUNCH_SUPERSEDED" } };
  }
  const dispatchStartedAt = Date.now();
  bgLog("launch dispatch begin action=" + payload.action + " candidate=" + String(payload.candidateId || "unknown"));
  let result = null;

  if (payload.action === "play") {
    try {
      const resolvedSession = bridgeSession ? await bridgeSession.catch(() => null) : null;
      if (resolvedSession) {
        resolvedSession.traceMark = markBrowserTrace;
        resolvedSession.traceMarks = browserTraceMarks;
        resolvedSession.gestureAt = gestureAt;
      }
      result = await launchPlanDispatch(payload, owner,
        { autoPlay: await autoPlayEnabled, takeOverTab: !independentLink,
          bridgeSession: resolvedSession, traceMark: markBrowserTrace });
    }
    finally {
      if (owner?.current()) owner.release("cancel");
      await discardBridgeSession();
    }
  } else if (payload.action === "queue") {
    // The plan path always starts playback, so queueing keeps the thin host.
    result = await nativeSend(buildThinLaunchMessage(payload));
  } else {
    result = await nativeSend(payload);
  }
  bgLog("launch dispatch result ok=" + Boolean(result && result.ok) + " code=" +
    String(result && result.code || "unknown") + " elapsed=" + (Date.now() - dispatchStartedAt) + "ms");
  await takeover;
  if (result?.code === "LAUNCH_SUPERSEDED") return { payload, result };
  const summaryStage = browserTraceMarks.length
    ? browserTraceMarks[browserTraceMarks.length - 1].stage
    : (displayedTrace && displayedTrace.marks.length
      ? displayedTrace.marks[displayedTrace.marks.length - 1].stage : "gesture");
  const at = Date.now();
  copyCommandRam = { at, data: { payload: redactPayload(payload), result, at } };
  await chrome.storage.local.set({
    lastLaunch: {
      at,
      tabId: Number.isInteger(payload.tabId) ? payload.tabId : (tab && Number.isInteger(tab.id) ? tab.id : null),
      ok: Boolean(result && result.ok),
      code: typeof (result && result.code) === "string" ? result.code : "UNAVAILABLE",
      stage: summaryStage,
    },
  });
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
  forgetBrowserReturn(tabId);
  pendingHandoffs.get(tabId)?.release("cancel");
  cancelLateSubtitleWatch(tabId);
  const closing = tabState.get(tabId);
  if (closing) {
    clearTabLivenessCache([...(closing.videos || []), ...(closing.audioStreams || [])]
      .map((item) => item && item.url)
      .filter(Boolean));
  }
  clearTabHotAttached(tabId);
  tabState.delete(tabId);
  stopMseRelay(tabId);
  manifestBodyCache.delete(tabId);
  liveTraffic.delete(tabId);
  chunkManifestMap.delete(tabId);
  clearPrepareHint(tabId);
  clearYoutubePrewarmTimer(tabId);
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
  // The tab is gone, so its speculative worker has no consumer. Cancel it
  // without invalidating a cache entry another tab may still use.
  void cancelPrewarmForTab(tabId);
});

const PREWARM_REFRESH_MS = 5 * 60 * 1000;
const PREWARM_MAX_PAGES = 200;
const PREWARM_URLS_PER_TAB = 6;
const prewarmedPages = new Map();
const prewarmPagesInFlight = new Set();
const prewarmPageTokens = new Map();
const prewarmUrlsByTab = new Map();
const prewarmCancelByTab = new Map();

function youtubeVideoIdFromUrl(value) {
  try {
    const url = new URL(value);
    if (url.hostname === "youtu.be") return url.pathname.split("/").filter(Boolean)[0] || null;
    if (!/(^|\.)youtube(?:-nocookie)?\.com$/i.test(url.hostname)) return null;
    return url.searchParams.get("v") || url.pathname.match(/^\/(?:shorts|live|embed)\/([^/?]+)/)?.[1] || null;
  } catch {
    return null;
  }
}

// The extension only needs a stable local key; the host hashes the same shape
// into its cache file name. Fragments and campaign parameters never identify
// different media.
function normalizePrewarmPageUrl(value) {
  const videoId = youtubeVideoIdFromUrl(value);
  if (videoId) return "youtube:" + videoId;
  try {
    const url = new URL(value);
    if (!/^https?:$/i.test(url.protocol)) return "";
    url.hash = "";
    for (const key of [...url.searchParams.keys()]) {
      if (/^(?:utm_.+|fbclid|gclid|igshid|si|feature|pp|ref|ref_src)$/i.test(key)) url.searchParams.delete(key);
    }
    url.hostname = url.hostname.toLowerCase().replace(/^www\./, "");
    url.searchParams.sort();
    return url.toString();
  } catch {
    return "";
  }
}

const PREWARM_PAGE_PATTERNS = [
  ["vimeo.com", /^\/(?:\d+|channels\/[^/]+\/\d+|groups\/[^/]+\/videos\/\d+|showcase\/\d+\/video\/\d+)(?:\/|$)/i],
  ["twitch.tv", /^\/(?:videos\/\d+|[\w-]+\/(?:video\/\d+|clip\/[\w-]+)|clip\/[\w-]+)(?:\/|$)/i],
  ["reddit.com", /^\/r\/[^/]+\/comments\/[\w-]+/i],
  ["x.com", /^\/[^/]+\/status(?:es)?\/\d+/i],
  ["twitter.com", /^\/[^/]+\/status(?:es)?\/\d+/i],
  ["tiktok.com", /^\/(?:@[^/]+\/video\/\d+|v\/\d+|embed\/\d+)(?:\/|$)/i],
  ["instagram.com", /^\/(?:p|reel|reels|tv)\/[\w-]+/i],
  ["dailymotion.com", /^\/video\/[\w-]+/i],
  ["bilibili.com", /^\/video\/(?:bv[\w]+|av\d+)/i],
  ["soundcloud.com", /^\/[\w-]+\/[\w-]+/i],
  ["nicovideo.jp", /^\/watch\/(?:sm|nm|so)?\d+/i],
  ["niconico.jp", /^\/watch\/(?:sm|nm|so)?\d+/i],
];

// A watch page is the only thing worth extracting ahead of a click. Channel,
// search, home and feed URLs stay cold so a normal browsing tab never spawns
// yt-dlp.
function prewarmPageUrl(value) {
  const raw = String(value || "").trim();
  if (!raw || !isYtdlPage(raw)) return "";
  let url;
  try {
    url = new URL(raw);
  } catch {
    return "";
  }
  if (!/^https?:$/i.test(url.protocol) || youtubeVideoIdFromUrl(raw)) return raw;
  const host = url.hostname.replace(/^www\./, "").toLowerCase();
  if (host === "vm.tiktok.com" || host === "vt.tiktok.com" || host === "dai.ly") {
    return url.pathname.replace(/\/+$/, "") ? raw : "";
  }
  const path = url.pathname.replace(/\/+$/, "");
  if (!path || path === "/") return "";
  if (host === "soundcloud.com" && /^\/(?:discover|stream|you|charts|upload|search|tags)(?:\/|$)/i.test(path)) {
    return "";
  }
  for (const [suffix, pattern] of PREWARM_PAGE_PATTERNS) {
    if ((host === suffix || host.endsWith("." + suffix)) && pattern.test(path)) return raw;
  }
  return "";
}

function prewarmUrlSharedByOtherTab(tabId, url) {
  for (const [otherTabId, urls] of prewarmUrlsByTab) {
    if (otherTabId !== tabId && urls.has(url)) return true;
  }
  return false;
}

function cancelPrewarmForTab(tabId, { invalidate = false } = {}) {
  const urls = prewarmUrlsByTab.get(tabId);
  prewarmUrlsByTab.delete(tabId);
  const previous = prewarmCancelByTab.get(tabId) || Promise.resolve();
  const next = previous.catch(() => null).then(async () => {
    for (const url of urls || []) {
      // Another tab still shows this page: its worker and its completed entry
      // belong to that tab now, so closing this one kills neither.
      if (prewarmUrlSharedByOtherTab(tabId, url)) continue;
      const key = normalizePrewarmPageUrl(url);
      if (key) {
        prewarmedPages.delete(key);
        prewarmPagesInFlight.delete(key);
        prewarmPageTokens.delete(key);
      }
      await nativeSend({ action: "cancelPrewarm", url, ...(invalidate ? { invalidate: true } : {}) });
    }
  });
  prewarmCancelByTab.set(tabId, next);
  void next.finally(() => {
    if (prewarmCancelByTab.get(tabId) === next) prewarmCancelByTab.delete(tabId);
  });
  return next;
}

async function maybePrewarmPageUrl(tabId, url, { force = false } = {}) {
  const page = prewarmPageUrl(url);
  if (!page) return { ok: true, skipped: true, reason: "not_media_page" };
  const key = normalizePrewarmPageUrl(page);
  if (!key) return { ok: true, skipped: true, reason: "not_media_page" };
  const owned = Number.isInteger(tabId) && tabId >= 0;
  if (owned) {
    const pendingCancel = prewarmCancelByTab.get(tabId);
    if (pendingCancel) await pendingCancel.catch(() => null);
    // Record the page before the dedupe return: closing this tab must not
    // cancel a worker another tab is still showing the same page for.
    let urls = prewarmUrlsByTab.get(tabId);
    if (!urls) prewarmUrlsByTab.set(tabId, urls = new Set());
    urls.add(page);
    while (urls.size > PREWARM_URLS_PER_TAB) urls.delete(urls.values().next().value);
  }
  let leaseAcquired = false;
  if (!force) {
    const decision = await intentDecision(tabId);
    if (decision.level !== "warm" && decision.level !== "click") {
      return { ok: true, skipped: true, reason: "no_intent" };
    }
    if (warmLease) {
      if (!warmLease.tryStart(key, owned ? tabId : "shared")) {
        return { ok: true, skipped: true, reason: "warm_leased" };
      }
      leaseAcquired = true;
    }
  }
  if (!force && (prewarmPagesInFlight.has(key) || (prewarmedPages.get(key) || 0) > Date.now())) {
    if (leaseAcquired) warmLease.release(owned ? tabId : "shared");
    return { ok: true, skipped: true, reason: "already_warm" };
  }
  const token = {};
  prewarmPageTokens.set(key, token);
  prewarmPagesInFlight.add(key);
  prewarmedPages.delete(key);
  prewarmedPages.set(key, Date.now() + PREWARM_REFRESH_MS);
  while (prewarmedPages.size > PREWARM_MAX_PAGES) {
    prewarmedPages.delete(prewarmedPages.keys().next().value);
  }
  const videoId = youtubeVideoIdFromUrl(page);
  bgLog("thin prewarm page=" + (videoId || key.slice(0, 10)));
  try {
    const res = await nativeSend({ action: "prewarm", url: page, ...(videoId ? { videoId } : {}) });
    if ((!res || !res.ok) && prewarmPageTokens.get(key) === token) prewarmedPages.delete(key);
    if (!res || !res.ok) {
      bgLog("thin prewarm failed key=" + key.slice(0, 10) + " error=" + String((res && res.error) || "unknown"));
    }
    return res;
  } finally {
    if (leaseAcquired) warmLease.release(owned ? tabId : "shared");
    if (prewarmPageTokens.get(key) === token) {
      prewarmPageTokens.delete(key);
      prewarmPagesInFlight.delete(key);
    }
  }
}

chrome.tabs.onActivated?.addListener(({ tabId }) => {
  void chrome.tabs.get(tabId).then((tab) => maybePrewarmPageUrl(tabId, tab?.url)).catch(() => {});
});

// A reload (F5 / location.reload) reports status "loading" for the URL the tab
// already shows. It starts a new document, exactly like a cross-origin hop.
function isHardReload(tabId, change) {
  if (!change || change.status !== "loading" || !change.url) return false;
  const current = getState(tabId).page && getState(tabId).page.url;
  if (!current) return false;
  const stem = (value) => String(value || "").split("#")[0];
  return stem(change.url) === stem(current);
}

function isRealNavigation(tabId, change) {
  if (change.status === "loading" && change.url) return true;
  return change.status === "complete" && change.favIconUrl === undefined &&
    Boolean(change.url) && change.url !== getState(tabId).page.url;
}

function navigationResetReason(tabId, change) {
  if (isHardReload(tabId, change)) return "hard-reload";
  const current = getState(tabId).page && getState(tabId).page.url;
  return current && safeOrigin(current) !== safeOrigin(change.url)
    ? "cross-origin-navigation"
    : "full-navigation";
}

chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
  if (isRealNavigation(tabId, change)) {
    cancelLateSubtitleWatch(tabId);
    // The document is gone, so its telemetry is gone with it. Only a same-origin
    // pushState (spaNavigate) keeps nowPlaying/lastLaunch alive.
    const previous = getState(tabId);
    resetTabState(tabId, { reason: navigationResetReason(tabId, change), preserveTelemetry: null });
    const state = getState(tabId);
    state.titleResetAt = Date.now();
    state.previousTitleDocuments = Object.fromEntries([...previous.frameGraph].map(([frameId, frame]) =>
      [frameId, frame.titleCapture?.documentStartedAt || previous.previousTitleDocuments?.[frameId] || 0]));
  }
  const tabUrl = (change && change.url) || (tab && tab.url) || "";
  if (tabUrl) {
    void maybePrewarmPageUrl(tabId, tabUrl);
  }
  if (change.title) {
    const s = getState(tabId);
    s.page.title = meaningfulMediaTitle(change.title);
  }
});

chrome.storage.sync.get("extension", (data) => {
  void data;
});
