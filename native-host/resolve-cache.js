"use strict";

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn, spawnSync } = require("child_process");
const { readConfig, configDir } = require("./config");
const {
  DEFAULT_YTDL_EXTRACTOR_ARGS,
  DEFAULT_YTDL_SLANGS,
  LAVF_ALLOW_ALL_EXTENSIONS,
  buildPerFileOptions,
  buildYtdlRawOptions,
  normalizeYtdlExtractorArgs,
  readaheadRampSeconds,
  ytdlHookScriptOpt,
} = require("./mpv-options");
const {
  isSafeUrl,
  isSafeLocalPath,
  sanitizeTitle,
  launchHeaders,
  ytdlSupported,
} = require("./sanitizer");
const { videoIdFromUrl, chooseFormats } = require("./youtube-resolver");
const { mediaDisplayTitle } = require("./mpv-launcher");

// Card O5-3a: prefer the unpacked yt-dlp that install.ps1 provisions, so an
// onedir build loads without a PATH entry. Windows only; other platforms keep
// the YT_DLP_PATH-then-PATH order. env, platform and existsSync are injectable
// so unit tests never probe the real filesystem.
function unpackedYtDlpPath(env = process.env, platform = process.platform, unpackedDir = "") {
  if (platform !== "win32") return "";
  const configured = String(unpackedDir || "").trim();
  const base = configured || (env && env.LOCALAPPDATA
    ? path.join(env.LOCALAPPDATA, "EnhancedMPV", "yt-dlp") : "");
  if (!base) return "";
  const candidate = path.join(base, "yt-dlp.exe");
  return isSafeLocalPath(candidate) ? candidate : "";
}

function resolveYtDlpBinary(options = {}) {
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const existsSyncFn = options.existsSync || fs.existsSync;
  const configured = env && env.YT_DLP_PATH;
  if (configured) return configured;
  const unpacked = unpackedYtDlpPath(env, platform, options.unpackedDir);
  if (unpacked) {
    try {
      if (existsSyncFn(unpacked)) return unpacked;
    } catch {
      // An unreadable probe must fall back to PATH, never fail the launch.
    }
  }
  return "yt-dlp";
}

const EXPIRY_MARGIN_MS = 60 * 1000;
const FALLBACK_TTL_MS = 30 * 60 * 1000;
const DEFAULT_TTL_MS = 4 * 60 * 60 * 1000;
const EXTRACTOR_FAILURE_TTL_MS = 60 * 60 * 1000;
const EXTRACTOR_FAILURES_FILE = "extractor-failures.json";
const MAX_ENTRIES = 64;
const PREWARM_TIMEOUT_MS = 30 * 1000;
const IN_FLIGHT_WAIT_MS = 1500;
// A click may join an in-flight prewarm only this long. Eligible YouTube
// launches get the full extraction budget: a typical yt-dlp run lands inside
// it, while the bound keeps a slow extractor from holding the click hostage.
// Generic extractor pages keep the shorter join so their page rung starts fast.
const PREWARM_GENERIC_JOIN_MS = 2000;
const PREWARM_YOUTUBE_JOIN_MS = 8500;
const LOCK_STALE_MS = 35 * 1000;
const POLL_INTERVAL_MS = 50;
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const DEFAULT_YTDLP_FORMAT = "bestvideo[height<=2160][vcodec!*=av01]+bestaudio/bestvideo[height<=1080]+bestaudio/best";
const DIRECT_STREAM_RE = /\.(m3u8|mpd|mp4|mkv|webm)(?:$|[?#])/i;

function defaultCacheDir(
  env = process.env,
  platform = process.platform,
  homedir = os.homedir(),
  tmpdir = os.tmpdir()
) {
  if (env && env.ENHANCED_MPV_CACHE_DIR) {
    return env.ENHANCED_MPV_CACHE_DIR;
  }
  if (platform === "win32") {
    const base = (env && env.LOCALAPPDATA) || tmpdir;
    return path.join(base, "enhanced-mpv", "resolve-cache");
  }
  if (platform === "darwin") {
    return path.join(homedir, "Library", "Caches", "enhanced-mpv", "resolve-cache");
  }
  const xdg = (env && env.XDG_CACHE_HOME) || path.join(homedir, ".cache");
  return path.join(xdg, "enhanced-mpv", "resolve-cache");
}

function sanitizeVideoId(id) {
  const s = String(id || "").trim();
  return /^[a-zA-Z0-9_-]{1,64}$/.test(s) ? s : null;
}

function extractVideoId(input) {
  const raw = String(input || "").trim();
  if (!raw) return null;
  if (/^https?:\/\//i.test(raw)) {
    return sanitizeVideoId(videoIdFromUrl(raw));
  }
  return sanitizeVideoId(raw);
}

// The prewarm cache must also cover extractor sites that have no video id in
// their URL (Vimeo, Twitch, Reddit, ...). One URL, one key: strip only
// fragments and campaign parameters that never identify different media.
const PREWARM_DROP_PARAM_RE =
  /^(?:utm_.+|fbclid|gclid|igshid|si|feature|pp|ref|ref_src)$/i;

function normalizePrewarmUrl(input) {
  const raw = String(input || "").trim();
  if (!raw) return "";
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return raw;
  }
  if (!/^https?:$/i.test(parsed.protocol)) return "";
  parsed.hash = "";
  const drop = [];
  for (const key of parsed.searchParams.keys()) {
    if (PREWARM_DROP_PARAM_RE.test(key)) drop.push(key);
  }
  for (const key of drop) parsed.searchParams.delete(key);
  parsed.hostname = parsed.hostname.toLowerCase().replace(/^www\./, "");
  parsed.searchParams.sort();
  return parsed.toString();
}

// YouTube keeps its video id so the existing cache files and canonical page
// URLs stay valid. Every other supported extractor page gets a stable hashed
// key. Direct media URLs are never prewarm pages.
function prewarmKey(input) {
  const raw = String(input || "").trim();
  if (!raw) return null;
  const videoId = extractVideoId(raw);
  if (videoId) return videoId;
  if (!/^https?:\/\//i.test(raw) || !isSafeUrl(raw) || !ytdlSupported(raw)) return null;
  if (DIRECT_STREAM_RE.test(raw)) return null;
  const normalized = normalizePrewarmUrl(raw);
  if (!normalized) return null;
  return "u_" + crypto.createHash("sha256").update(normalized).digest("hex").slice(0, 40);
}

function canonicalYouTubeUrl(input, videoId) {
  if (input && /^https?:\/\//i.test(String(input)) && isSafeUrl(input)) {
    return String(input).trim();
  }
  return "https://www.youtube.com/watch?v=" + videoId;
}

function entryPath(cacheDir, videoId) {
  const safeId = sanitizeVideoId(videoId);
  if (!safeId) throw new Error("Invalid video id");
  return path.join(cacheDir, safeId + ".json");
}

function lockPath(cacheDir, videoId) {
  const safeId = sanitizeVideoId(videoId);
  if (!safeId) throw new Error("Invalid video id");
  return path.join(cacheDir, safeId + ".lock");
}

function extractUrlExpiryMs(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") return 0;
  try {
    const parsed = new URL(rawUrl);
    const q = parsed.searchParams.get("expire");
    if (q && /^\d+$/.test(q)) {
      return Number(q) * 1000;
    }
    const match = /\/expire\/(\d+)(?:\/|$)/.exec(parsed.pathname);
    if (match && match[1]) {
      return Number(match[1]) * 1000;
    }
  } catch {
    // Ignore malformed URLs
  }
  return 0;
}

function computeExpiresAt(urls, options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const ttlMs = Number.isFinite(options.ttlMs) && options.ttlMs > 0 ? options.ttlMs : DEFAULT_TTL_MS;
  const fallbackTtlMs = Number.isFinite(options.fallbackTtlMs) && options.fallbackTtlMs > 0
    ? options.fallbackTtlMs
    : FALLBACK_TTL_MS;
  const marginMs = Number.isFinite(options.marginMs) && options.marginMs >= 0
    ? options.marginMs
    : EXPIRY_MARGIN_MS;

  const list = Array.isArray(urls) ? urls : [urls];
  const expiries = [];
  for (const url of list) {
    const exp = extractUrlExpiryMs(url);
    if (exp > 0) expiries.push(exp);
  }
  if (expiries.length > 0) {
    return Math.min(Math.min(...expiries) - marginMs, now + ttlMs);
  }
  return now + Math.min(fallbackTtlMs, ttlMs);
}

function isEntryValid(entry, now = Date.now(), ttlMs = DEFAULT_TTL_MS) {
  if (!entry || typeof entry !== "object") return false;
  if (!isSafeUrl(entry.videoUrl)) return false;
  if (entry.audioUrl && !isSafeUrl(entry.audioUrl)) return false;
  const expiresAt = Number(entry.expiresAt);
  if (!Number.isFinite(expiresAt) || expiresAt <= now) return false;
  const stamp = Number(entry.updatedAt || entry.createdAt || 0);
  if (stamp > 0 && stamp + ttlMs <= now) return false;
  return true;
}

function shouldInvalidateStatus(status) {
  const code = Number(status);
  return code === 403 || code === 410;
}

function extractorFailuresPath(cacheDir) {
  return path.join(cacheDir, EXTRACTOR_FAILURES_FILE);
}

function readExtractorFailures(options = {}) {
  const cacheDir = options.cacheDir || defaultCacheDir();
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const ttlMs = Number.isFinite(options.failureTtlMs) && options.failureTtlMs > 0
    ? options.failureTtlMs
    : EXTRACTOR_FAILURE_TTL_MS;
  const raw = readJsonSafe(extractorFailuresPath(cacheDir));
  if (!raw || typeof raw !== "object") return {};
  const active = {};
  for (const [key, failedAt] of Object.entries(raw)) {
    const stamp = Number(failedAt);
    if (key && Number.isFinite(stamp) && stamp + ttlMs > now) {
      active[key] = stamp;
    }
  }
  return active;
}

function isExtractorFailed(extractorArgs, options = {}) {
  const clean = normalizeYtdlExtractorArgs(extractorArgs);
  if (!clean) return false;
  const failures = readExtractorFailures(options);
  return Object.hasOwn(failures, clean);
}

function recordExtractorFailure(extractorArgs, options = {}) {
  const clean = normalizeYtdlExtractorArgs(extractorArgs);
  if (!clean) return;
  const cacheDir = options.cacheDir || defaultCacheDir();
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const failures = readExtractorFailures({ ...options, cacheDir, now });
  failures[clean] = now;
  try {
    atomicWriteJson(extractorFailuresPath(cacheDir), failures);
  } catch {
    // Best-effort persistence in read-only environments
  }
}

function clearExtractorFailures(options = {}) {
  const cacheDir = options.cacheDir || defaultCacheDir();
  unlinkQuiet(extractorFailuresPath(cacheDir));
}

function buildExtractorFallbackOrder(configuredArgs) {
  let raw = configuredArgs;
  if (raw === undefined) {
    try {
      raw = readConfig().ytdlExtractorArgs;
    } catch {
      raw = DEFAULT_YTDL_EXTRACTOR_ARGS;
    }
    if (raw === undefined) {
      raw = DEFAULT_YTDL_EXTRACTOR_ARGS;
    }
  }
  const clean = normalizeYtdlExtractorArgs(raw);
  return clean ? [clean, null] : [null];
}

function getExtractorCandidates(options = {}) {
  const order = buildExtractorFallbackOrder(options.ytdlExtractorArgs);
  const active = order.filter((entry) => entry === null || !isExtractorFailed(entry, options));
  return active.length > 0 ? active : [null];
}

function getActiveExtractorArgs(options = {}) {
  return getExtractorCandidates(options)[0] || null;
}

function buildYtDlpArgs(pageUrl, options = {}) {
  const format = String(options.ytdlFormat || DEFAULT_YTDLP_FORMAT).trim() || DEFAULT_YTDLP_FORMAT;
  const extractorArgs = options.extractorArgs !== undefined
    ? (normalizeYtdlExtractorArgs(options.extractorArgs) || null)
    : getActiveExtractorArgs(options);
  const args = [
    "-J",
    "--simulate",
    "--no-playlist",
    "--no-warnings",
    // An end user may have no Deno, or a Deno too old for the current yt-dlp
    // challenge solver. Listing both runtimes lets yt-dlp pick whichever is
    // usable instead of failing the extraction outright.
    "--js-runtimes", "deno,node",
  ];
  if (extractorArgs) {
    args.push("--extractor-args", extractorArgs);
  }
  args.push("-f", format, pageUrl);
  return args;
}

function sanitizeHeaderMap(raw) {
  if (!raw || typeof raw !== "object") return {};
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    const key = String(k).replace(/[^\w-]/g, "");
    if (!key || /^(host|connection|content-length)$/i.test(key)) continue;
    if (v != null && String(v).trim() !== "") {
      out[key] = String(v).replace(/[\r\n\0]/g, "").slice(0, 4000);
    }
  }
  return out;
}

// A prewarmed -J dump already carries the caption tracks. Keeping their URLs in
// the cache lets a warm click play the pre-resolved media URL again without
// losing automatic subtitles: 8057eb7 handed mpv the watch page on every warm
// hit so ytdl_hook could find captions, which cost a full extraction per click.
const SUBTITLE_LANG_RANK = (language) => {
  const lang = String(language || "").toLowerCase();
  if (lang === "en") return 0;
  if (lang === "en-us") return 1;
  if (lang === "en-gb") return 2;
  return 3;
};

function sanitizeSubtitleTracks(raw) {
  const out = [];
  for (const item of Array.isArray(raw) ? raw : []) {
    if (!item || !isSafeUrl(item.url)) continue;
    out.push({
      url: item.url,
      language: String(item.language || "").slice(0, 20),
      name: sanitizeTitle(item.name || "").slice(0, 80),
    });
    if (out.length >= 4) break;
  }
  return out;
}

// English only, matching the shipped sub-langs=en.*; one rendition per language
// (yt-dlp lists every format for the same language), vtt/srt only.
function pickCaptionTracks(info) {
  const out = [];
  const seen = new Set();
  for (const pool of [info && info.subtitles, info && info.automatic_captions]) {
    if (!pool || typeof pool !== "object") continue;
    for (const [language, entries] of Object.entries(pool)) {
      const lang = String(language || "").toLowerCase();
      if (lang && lang !== "en" && !/^en[-_]/.test(lang)) continue;
      if (!Array.isArray(entries)) continue;
      for (const entry of entries) {
        if (!entry || !isSafeUrl(entry.url)) continue;
        const ext = String(entry.ext || "").toLowerCase();
        if (ext && ext !== "vtt" && ext !== "srt") continue;
        if (seen.has(lang)) break;
        seen.add(lang);
        out.push({ url: entry.url, language: String(language || ""), name: sanitizeTitle(entry.name || "").slice(0, 80) });
        break;
      }
    }
  }
  return out.sort((a, b) => SUBTITLE_LANG_RANK(a.language) - SUBTITLE_LANG_RANK(b.language)).slice(0, 4);
}

function parseYtDlpOutput(stdout, pageUrl, options = {}) {
  const text = String(stdout || "").trim();
  if (!text) return null;

  if (text.startsWith("{")) {
    let info;
    try {
      info = JSON.parse(text);
    } catch {
      return null;
    }
    if (!info || typeof info !== "object") return null;

    if (options.selectedAudioTrack && Array.isArray(info.formats) && info.formats.length > 0) {
      const chosen = chooseFormats(info, options.height, { selectedAudioTrack: options.selectedAudioTrack });
      if (chosen.length > 0 && isSafeUrl(chosen[0].url)) {
        const audioUrl = chosen[0].audioUrl && isSafeUrl(chosen[0].audioUrl) ? chosen[0].audioUrl : null;
        return {
          videoId: sanitizeVideoId(info.id) || extractVideoId(pageUrl),
          pageUrl,
          videoUrl: chosen[0].url,
          audioUrl,
          headers: sanitizeHeaderMap(chosen[0].headers || info.http_headers),
          audioHeaders: sanitizeHeaderMap(chosen[0].headers || info.http_headers),
          title: sanitizeTitle(info.title || "").trim(),
          duration: Number.isFinite(Number(info.duration)) ? Number(info.duration) : 0,
          subtitles: pickCaptionTracks(info),
        };
      }
      if (options.requireAudioLanguageMatch) {
        return null;
      }
    }

    const rf = Array.isArray(info.requested_formats) ? info.requested_formats : [];
    if (rf.length >= 2) {
      const videoFmt = rf.find((f) => f && f.vcodec && f.vcodec !== "none") || rf[0];
      const audioFmt = rf.find((f) => f && f.acodec && f.acodec !== "none" && (!f.vcodec || f.vcodec === "none")) || rf[1];
      if (!videoFmt || !isSafeUrl(videoFmt.url)) return null;
      const audioUrl = audioFmt && audioFmt !== videoFmt && isSafeUrl(audioFmt.url) ? audioFmt.url : null;
      return {
        videoId: sanitizeVideoId(info.id) || extractVideoId(pageUrl),
        pageUrl,
        videoUrl: videoFmt.url,
        audioUrl,
        headers: sanitizeHeaderMap(videoFmt.http_headers || info.http_headers),
        audioHeaders: sanitizeHeaderMap((audioFmt && audioFmt.http_headers) || info.http_headers),
        title: sanitizeTitle(info.title || "").trim(),
        duration: Number.isFinite(Number(info.duration)) ? Number(info.duration) : 0,
        subtitles: pickCaptionTracks(info),
      };
    }

    const single = rf[0] || info;
    if (!single || !isSafeUrl(single.url)) return null;
    return {
      videoId: sanitizeVideoId(info.id) || extractVideoId(pageUrl),
      pageUrl,
      videoUrl: single.url,
      audioUrl: null,
      headers: sanitizeHeaderMap(single.http_headers || info.http_headers),
      audioHeaders: {},
      title: sanitizeTitle(info.title || "").trim(),
      duration: Number.isFinite(Number(info.duration)) ? Number(info.duration) : 0,
      subtitles: pickCaptionTracks(info),
    };
  }

  const lines = text.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  if (lines.length === 0 || !isSafeUrl(lines[0])) return null;
  const audioUrl = lines[1] && isSafeUrl(lines[1]) ? lines[1] : null;
  return {
    videoId: extractVideoId(pageUrl),
    pageUrl,
    videoUrl: lines[0],
    audioUrl,
    headers: {},
    audioHeaders: {},
    title: "",
    duration: 0,
    subtitles: [],
  };
}

function uniqueIpcPipe(pid = process.pid, seq = 0, platform = process.platform, tmpdir = os.tmpdir()) {
  const suffix = seq > 0 ? String(pid) + "-" + String(seq) : String(pid);
  if (platform === "win32") {
    return "\\\\.\\pipe\\enhanced-mpv-" + suffix;
  }
  const name = "enhanced-mpv-" + suffix + ".sock";
  const socket = path.join(tmpdir, name);
  return Buffer.byteLength(socket) < 104 ? socket : path.join("/tmp", name);
}

function computeStartSeconds(start, duration, startTimeSource) {
  const s = Number(start);
  if (!Number.isFinite(s) || s <= 0) return 0;
  const whole = Math.floor(s);
  if (whole <= 0) return 0;
  const d = Number(duration);
  if (Number.isFinite(d) && d > 15 && whole >= d - 10) {
    return 0;
  }
  if (!startTimeSource && Number.isFinite(d) && d > 0 && whole <= 3) {
    return 0;
  }
  return whole;
}

function buildLaunchArgs({
  playUrl,
  audioUrl = null,
  headersPayload = {},
  title = "",
  startTime = 0,
  duration = 0,
  startTimeSource = null,
  useYtdl = false,
  ytdlFormat = DEFAULT_YTDLP_FORMAT,
  ytdlExtractorArgs = undefined,
  subtitleLangs = DEFAULT_YTDL_SLANGS,
  cacheDir = undefined,
  ipcPipe,
  profile = "",
  configDir = "",
  readaheadRamp = false,
  startReadaheadSecs = null,
  ytdlPath = null,
  ytdlpUnpackedDir = "",
  subtitleFiles = [],
}) {
  // Same builder as the probe and the planned ladder: one header list, deduped,
  // browser-only metadata dropped.
  const joinedHeaders = launchHeaders(headersPayload).fields;
  const safeAudio = audioUrl && isSafeUrl(audioUrl) ? audioUrl : "";
  const cleanTitle = mediaDisplayTitle(title);
  const start = computeStartSeconds(startTime, duration, startTimeSource);

  // Card O5-2: override the shared fast-start value instead of adding a second
  // flag, or the later --demuxer-readahead-secs=10 would win on the CLI.
  const rampStart = readaheadRampSeconds({ readaheadRamp, startReadaheadSecs });
  const perFile = buildPerFileOptions({
    start: start > 0 ? "+" + String(start) : "none",
    "http-header-fields": joinedHeaders,
    ytdl: useYtdl ? "yes" : "no",
    "audio-file": safeAudio,
    "force-media-title": cleanTitle,
    ...(rampStart ? { "demuxer-readahead-secs": rampStart } : {}),
  });

  const args = [
    "--force-window=immediate",
    "--no-terminal",
    "--keep-open=yes",
  ];
  if (ipcPipe) {
    args.push("--input-ipc-server=" + ipcPipe);
  }
  if (configDir && isSafeLocalPath(configDir)) {
    args.push("--config-dir=" + configDir);
  }
  if (profile && /^[a-zA-Z0-9._-]+$/.test(profile)) {
    args.push("--profile=" + profile);
  }
  for (const [key, val] of Object.entries(perFile)) {
    if (val === "" || (key === "start" && val === "none")) continue;
    args.push("--" + key + "=" + val);
  }
  // Disguised HLS segment extensions must work on every site, not only when
  // a separate audio track is paired. -append keeps the mpv.conf lavf list.
  args.push("--demuxer-lavf-o-append=" + LAVF_ALLOW_ALL_EXTENSIONS);
  if (useYtdl) {
    // Card O5-3a: mpv's own ytdl_hook must spawn the binary the host resolved.
    // A plain --script-opts= is safe here: thin launches add no ladder flag.
    const activeYtdlPath = ytdlPath !== null && ytdlPath !== undefined
      ? ytdlPath
      : resolveYtDlpBinary({ unpackedDir: ytdlpUnpackedDir });
    const hookOpt = ytdlHookScriptOpt(activeYtdlPath);
    if (hookOpt) args.push("--script-opts=" + hookOpt);
    const activeExtractorArgs = ytdlExtractorArgs === null
      ? null
      : getActiveExtractorArgs({ cacheDir, ytdlExtractorArgs });
    const slangs = String(subtitleLangs || DEFAULT_YTDL_SLANGS).trim() || DEFAULT_YTDL_SLANGS;
    args.push("--ytdl-format=" + String(ytdlFormat || DEFAULT_YTDLP_FORMAT));
    args.push("--ytdl-raw-options=" + buildYtdlRawOptions({
      subtitleLangs: slangs,
      extractorArgs: activeExtractorArgs,
    }));
    args.push("--sub-auto=fuzzy");
    args.push("--slang=" + slangs);
    args.push("--sid=auto");
  }
  // Sidecar subtitles materialized by the host: local files only, one flag each.
  if (Array.isArray(subtitleFiles)) {
    for (const file of subtitleFiles) {
      if (typeof file === "string" && isSafeLocalPath(file)) args.push("--sub-file=" + file);
    }
  }
  args.push("--resume-playback=no");
  args.push(playUrl);
  return args;
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function atomicWriteJson(filePath, data) {
  const dir = path.dirname(filePath);
  ensureDir(dir);
  const tmp = filePath + ".tmp." + process.pid + "." + crypto.randomUUID();
  try {
    fs.writeFileSync(tmp, JSON.stringify(data), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {
      // ignore cleanup errors
    }
    throw err;
  }
}

function unlinkQuiet(filePath) {
  try {
    fs.unlinkSync(filePath);
  } catch (err) {
    if (!err || err.code !== "ENOENT") {
      // best effort
    }
  }
}

// The disposable cache can be copied independently of the user's profile.
// Publish a fully written per-user key atomically, including on simultaneous
// first runs of the detached resolver and the native messaging host.
function resolverKey() {
  const dir = configDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const keyFile = path.join(dir, "resolver.key");
  try { return fs.readFileSync(keyFile); } catch (error) { if (error.code !== "ENOENT") throw error; }
  const tmp = keyFile + "." + crypto.randomUUID();
  try {
    fs.writeFileSync(tmp, crypto.randomBytes(32), { flag: "wx", mode: 0o600 });
    try { fs.linkSync(tmp, keyFile); } catch (error) { if (error.code !== "EEXIST") throw error; }
    return fs.readFileSync(keyFile);
  } finally { unlinkQuiet(tmp); }
}

function storeResolved(file, entry) {
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", resolverKey(), nonce);
  cipher.setAAD(Buffer.from(path.basename(file)));
  const data = Buffer.concat([cipher.update(JSON.stringify(entry), "utf8"), cipher.final()]);
  atomicWriteJson(file, { version: 1, sealed: Buffer.concat([nonce, cipher.getAuthTag(), data]).toString("base64") });
}

function readResolved(file) {
  const raw = readJsonSafe(file);
  if (!raw) return null;
  try {
    if (raw.version === 1 && typeof raw.sealed === "string") {
      const data = Buffer.from(raw.sealed, "base64");
      const cipher = crypto.createDecipheriv("aes-256-gcm", resolverKey(), data.subarray(0, 12));
      cipher.setAAD(Buffer.from(path.basename(file)));
      cipher.setAuthTag(data.subarray(12, 28));
      return JSON.parse(Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]).toString("utf8"));
    }
    // Migrate previously resolved URLs without forcing a new extraction.
    if (!raw.videoUrl) return null;
    storeResolved(file, raw);
    return raw;
  } catch { return null; }
}

function pruneCache(cacheDir, options = {}) {
  const maxEntries = Number.isFinite(options.maxEntries) && options.maxEntries > 0
    ? options.maxEntries
    : MAX_ENTRIES;
  const ttlMs = Number.isFinite(options.ttlMs) && options.ttlMs > 0
    ? options.ttlMs
    : DEFAULT_TTL_MS;
  const now = Number.isFinite(options.now) ? options.now : Date.now();

  if (!fs.existsSync(cacheDir)) return { removed: 0, remaining: 0 };

  let files;
  try {
    files = fs.readdirSync(cacheDir);
  } catch {
    return { removed: 0, remaining: 0 };
  }

  let removed = 0;
  const valid = [];

  for (const name of files) {
    if (!name.endsWith(".json") || name.includes(".tmp.") || name === EXTRACTOR_FAILURES_FILE) continue;
    const full = path.join(cacheDir, name);
    const entry = readResolved(full);
    if (!isEntryValid(entry, now, ttlMs)) {
      unlinkQuiet(full);
      removed += 1;
      continue;
    }
    valid.push({
      filePath: full,
      lastUsedAt: Number(entry.lastUsedAt || entry.updatedAt || entry.createdAt || 0),
    });
  }

  if (valid.length > maxEntries) {
    valid.sort((a, b) => a.lastUsedAt - b.lastUsedAt);
    const excess = valid.length - maxEntries;
    for (let i = 0; i < excess; i++) {
      unlinkQuiet(valid[i].filePath);
      removed += 1;
    }
  }

  return { removed, remaining: Math.max(0, valid.length - Math.max(0, valid.length - maxEntries)) };
}

function readEntry(videoId, options = {}) {
  const safeId = sanitizeVideoId(videoId);
  if (!safeId) return null;
  const cacheDir = options.cacheDir || defaultCacheDir();
  const ttlMs = Number.isFinite(options.ttlMs) && options.ttlMs > 0 ? options.ttlMs : DEFAULT_TTL_MS;
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const file = entryPath(cacheDir, safeId);
  const entry = readResolved(file);
  if (!entry) return null;
  if (!isEntryValid(entry, now, ttlMs)) {
    unlinkQuiet(file);
    return null;
  }
  return entry;
}

function writeEntry(videoId, data, options = {}) {
  const safeId = sanitizeVideoId(videoId);
  if (!safeId) throw new Error("Invalid video id");
  if (!data || !isSafeUrl(data.videoUrl)) throw new Error("Invalid cached video URL");
  if (data.audioUrl && !isSafeUrl(data.audioUrl)) throw new Error("Invalid cached audio URL");

  const cacheDir = options.cacheDir || defaultCacheDir();
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const ttlMs = Number.isFinite(options.ttlMs) && options.ttlMs > 0 ? options.ttlMs : DEFAULT_TTL_MS;
  const expiresAt = Number.isFinite(data.expiresAt) && data.expiresAt > 0
    ? data.expiresAt
    : computeExpiresAt([data.videoUrl, data.audioUrl], {
      now,
      ttlMs,
      fallbackTtlMs: options.fallbackTtlMs,
      marginMs: options.marginMs,
    });

  const record = {
    videoId: safeId,
    pageUrl: data.pageUrl || canonicalYouTubeUrl(null, safeId),
    videoUrl: data.videoUrl,
    audioUrl: data.audioUrl || null,
    headers: sanitizeHeaderMap(data.headers),
    audioHeaders: sanitizeHeaderMap(data.audioHeaders),
    subtitles: sanitizeSubtitleTracks(data.subtitles),
    title: sanitizeTitle(data.title || ""),
    duration: Number.isFinite(Number(data.duration)) ? Number(data.duration) : 0,
    createdAt: Number(data.createdAt) || now,
    updatedAt: now,
    lastUsedAt: now,
    expiresAt,
  };

  storeResolved(entryPath(cacheDir, safeId), record);
  pruneCache(cacheDir, {
    maxEntries: options.maxEntries,
    ttlMs,
    now,
  });
  return record;
}

function deleteEntry(videoId, options = {}) {
  const safeId = sanitizeVideoId(videoId);
  if (!safeId) return false;
  const cacheDir = options.cacheDir || defaultCacheDir();
  const file = entryPath(cacheDir, safeId);
  const existed = fs.existsSync(file);
  unlinkQuiet(file);
  return existed;
}

function isPidAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === "EPERM");
  }
}

function readLock(videoId, options = {}) {
  const safeId = sanitizeVideoId(videoId);
  if (!safeId) return null;
  const cacheDir = options.cacheDir || defaultCacheDir();
  return readJsonSafe(lockPath(cacheDir, safeId));
}

function isLockStale(lock, now = Date.now(), staleMs = LOCK_STALE_MS, pidAliveFn = isPidAlive) {
  if (!lock || typeof lock !== "object") return true;
  const startedAt = Number(lock.startedAt || 0);
  if (!Number.isFinite(startedAt) || now - startedAt > staleMs) {
    return true;
  }
  if (lock.state === "running" && lock.pid && !pidAliveFn(lock.pid)) {
    return true;
  }
  return false;
}

function acquireLock(videoId, meta = {}, options = {}) {
  const safeId = sanitizeVideoId(videoId);
  if (!safeId) throw new Error("Invalid video id");
  const cacheDir = options.cacheDir || defaultCacheDir();
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const staleMs = Number.isFinite(options.lockStaleMs) ? options.lockStaleMs : LOCK_STALE_MS;
  const pidAliveFn = options.pidAliveFn || isPidAlive;
  const file = lockPath(cacheDir, safeId);
  ensureDir(cacheDir);

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(file, "wx", 0o600);
      try {
        const payload = {
          videoId: safeId,
          startedAt: now,
          state: meta.state || "starting",
          pid: meta.pid || null,
        };
        fs.writeFileSync(fd, JSON.stringify(payload), "utf8");
      } finally {
        fs.closeSync(fd);
      }
      return { acquired: true, lockFile: file };
    } catch (err) {
      if (!err || err.code !== "EEXIST") throw err;
      const existing = readJsonSafe(file);
      if (!isLockStale(existing, now, staleMs, pidAliveFn)) {
        return { acquired: false, lockFile: file, existing };
      }
      unlinkQuiet(file);
    }
  }
  return { acquired: false, lockFile: file, existing: readJsonSafe(file) };
}

function updateLock(videoId, meta = {}, options = {}) {
  const safeId = sanitizeVideoId(videoId);
  if (!safeId) return;
  const cacheDir = options.cacheDir || defaultCacheDir();
  const file = lockPath(cacheDir, safeId);
  try {
    atomicWriteJson(file, { videoId: safeId, startedAt: meta.startedAt, state: meta.state, pid: meta.pid, ytdlpPid: meta.ytdlpPid });
  } catch {
    // best effort
  }
}

function releaseLock(videoId, options = {}) {
  const safeId = sanitizeVideoId(videoId);
  if (!safeId) return;
  const cacheDir = options.cacheDir || defaultCacheDir();
  unlinkQuiet(lockPath(cacheDir, safeId));
}

function hasActiveLock(videoId, options = {}) {
  const safeId = sanitizeVideoId(videoId);
  if (!safeId) return false;
  const cacheDir = options.cacheDir || defaultCacheDir();
  const file = lockPath(cacheDir, safeId);
  if (!fs.existsSync(file)) return false;
  const lock = readJsonSafe(file);
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const staleMs = Number.isFinite(options.lockStaleMs) ? options.lockStaleMs : LOCK_STALE_MS;
  if (isLockStale(lock, now, staleMs, options.pidAliveFn || isPidAlive)) {
    unlinkQuiet(file);
    return false;
  }
  return true;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForInFlight(videoId, waitMs = IN_FLIGHT_WAIT_MS, options = {}) {
  const deadline = Date.now() + waitMs;
  const pollMs = Number.isFinite(options.pollMs) && options.pollMs > 0 ? options.pollMs : POLL_INTERVAL_MS;
  // User cancellation (an aborted signal or a disconnected launch port) ends
  // the join on the next poll instead of waiting out the extraction.
  const isCancelled = () => {
    try {
      return (options.signal && options.signal.aborted === true) ||
        (typeof options.isCancelled === "function" && options.isCancelled() === true);
    } catch {
      return false;
    }
  };
  while (Date.now() < deadline) {
    if (isCancelled()) return null;
    const entry = readEntry(videoId, options);
    if (entry) return entry;
    if (!hasActiveLock(videoId, options)) {
      return isCancelled() ? null : readEntry(videoId, options);
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await sleep(Math.min(pollMs, remaining));
  }
  return isCancelled() ? null : readEntry(videoId, options);
}

function prewarmJoinMs(input) {
  const raw = typeof input === "string" ? input : String((input && (input.url || input.pageUrl)) || "");
  return extractVideoId(raw) ? PREWARM_YOUTUBE_JOIN_MS : PREWARM_GENERIC_JOIN_MS;
}

// A click that finds a running prewarm joins its lock instead of starting a
// second extraction. The wait is bounded so a slow extractor cannot hold the
// launch; callers fall back to the page URL (and a fresh yt-dlp) on timeout.
async function waitForPrewarmEntry(input, options = {}) {
  const key = prewarmKey(input);
  if (!key) return null;
  const entry = readEntry(key, options);
  if (entry) return entry;
  if (!hasActiveLock(key, options)) return null;
  const waitMs = Number.isFinite(options.inFlightWaitMs) ? options.inFlightWaitMs : IN_FLIGHT_WAIT_MS;
  return waitForInFlight(key, waitMs, options);
}

function killProcessTree(child, platform = process.platform) {
  if (!child) return;
  if (platform === "win32" && child.pid) {
    try {
      spawnSync("taskkill", ["/T", "/F", "/PID", String(child.pid)], {
        windowsHide: true,
        stdio: "ignore",
        timeout: 3000,
      });
    } catch {
      // fall through to child.kill
    }
  }
  try {
    child.kill("SIGKILL");
  } catch {
    // process already exited
  }
}

function terminatePid(pid, platform = process.platform) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  // Windows needs taskkill /T so a detached worker's yt-dlp grandchild dies
  // with it; SIGKILL alone only ends the worker.
  let killed = false;
  if (platform === "win32") {
    try {
      const result = spawnSync("taskkill", ["/T", "/F", "/PID", String(num)], {
        windowsHide: true,
        stdio: "ignore",
        timeout: 3000,
      });
      killed = Boolean(result && result.status === 0);
    } catch {
      // fall through to process.kill
    }
  }
  try {
    process.kill(num, "SIGKILL");
    return true;
  } catch {
    // taskkill already ended it: the pid is gone, which is the goal.
    return killed;
  }
}

// Navigation or tab close makes a speculative extraction worthless. Kill the
// worker and its yt-dlp child, then release the lock so a new page can start
// without waiting out LOCK_STALE_MS. A completed entry is left alone: another
// tab may still use it and it is bounded by its own expiry.
function cancelPrewarm(input, options = {}) {
  const key = prewarmKey(input);
  if (!key) return { ok: true, error: null, code: "OK", cancelled: false, command: [] };
  const cacheDir = options.cacheDir || defaultCacheDir();
  const lock = readLock(key, { ...options, cacheDir });
  const invalidated = options.invalidate === true ? deleteEntry(key, { ...options, cacheDir }) : false;
  if (!lock) {
    return { ok: true, error: null, code: "OK", cancelled: false, invalidated, command: [] };
  }
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const staleMs = Number.isFinite(options.lockStaleMs) ? options.lockStaleMs : LOCK_STALE_MS;
  if (isLockStale(lock, now, staleMs, options.pidAliveFn || isPidAlive)) {
    releaseLock(key, { ...options, cacheDir });
    return { ok: true, error: null, code: "OK", cancelled: false, invalidated, command: [] };
  }
  const killPid = options.killPid || ((pid) => terminatePid(pid, options.platform));
  let killed = 0;
  for (const pid of [lock.ytdlpPid, lock.pid]) {
    if (!pid) continue;
    try {
      if (killPid(pid) === true) killed += 1;
    } catch {
      // A process that already exited is not a failure.
    }
  }
  releaseLock(key, { ...options, cacheDir });
  return { ok: true, error: null, code: "OK", cancelled: true, killed, invalidated, command: [] };
}

function runSingleYtDlp(pageUrl, rawArgs, options = {}) {
  const spawnFn = options.spawn || spawn;
  const timeoutMs = Number(process.env.ENHANCED_MPV_PREWARM_TIMEOUT_MS) ||
    options.timeoutMs ||
    PREWARM_TIMEOUT_MS;
  const bin = options.ytDlpPath || resolveYtDlpBinary({
    env: options.env,
    platform: options.platform,
    existsSync: options.existsSync,
    unpackedDir: options.ytdlpUnpackedDir,
  });
  const isJsRunner = /\.(?:mjs|cjs|js)$/i.test(bin);
  const spawnBin = isJsRunner ? process.execPath : bin;
  const args = isJsRunner ? [bin, ...rawArgs] : rawArgs;

  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnFn(spawnBin, args, {
        detached: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      reject(err);
      return;
    }

    if (typeof options.onChild === "function") {
      options.onChild(child);
    }

    let stdout = "";
    let stderr = "";
    let settled = false;
    const maxOutputBytes = Number(options.maxOutputBytes) > 0
      ? Number(options.maxOutputBytes) : MAX_OUTPUT_BYTES;
    const timer = setTimeout(() => {
      killProcessTree(child);
      const err = new Error("yt-dlp prewarm timed out after " + timeoutMs + " ms");
      err.code = "YTDLP_TIMEOUT";
      finish(err);
    }, timeoutMs);
    const finish = (err, parsed) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (options.signal) options.signal.removeEventListener?.("abort", onAbort);
      if (err) reject(err);
      else resolve(parsed);
    };
    const onAbort = () => {
      killProcessTree(child);
      const err = new Error("yt-dlp aborted");
      err.code = "ABORTED";
      finish(err);
    };
    if (options.signal) {
      if (options.signal.aborted) {
        onAbort();
        return;
      }
      options.signal.addEventListener?.("abort", onAbort, { once: true });
    }

    if (child.stdout) {
      child.stdout.on("data", (chunk) => {
        stdout += chunk.toString("utf8");
        if (Buffer.byteLength(stdout) > maxOutputBytes) {
          killProcessTree(child);
          const err = new Error("yt-dlp output exceeded limit");
          err.code = "YTDLP_OVERFLOW";
          finish(err);
        }
      });
    }
    if (child.stderr) {
      child.stderr.on("data", (chunk) => {
        if (stderr.length < 4096) stderr += chunk.toString("utf8");
      });
    }
    child.on("error", (err) => finish(err));
    child.on("close", (code) => {
      if (code !== 0) {
        const err = new Error("yt-dlp exited with code " + code + (stderr ? ": " + stderr.trim() : ""));
        err.code = "YTDLP_EXIT";
        finish(err);
        return;
      }
      const parsed = parseYtDlpOutput(stdout, pageUrl, options);
      if (!parsed) {
        const languageLost = Boolean(
          options.requireAudioLanguageMatch &&
          parseYtDlpOutput(stdout, pageUrl, { ...options, requireAudioLanguageMatch: false })
        );
        const err = new Error(languageLost
          ? "yt-dlp output lost requested audio language info"
          : "yt-dlp returned no playable URL");
        err.code = languageLost ? "LANGUAGE_INFO_LOST" : "NO_PLAYABLE_URL";
        finish(err);
        return;
      }
      finish(null, parsed);
    });
  });
}

async function resolveWithYtDlp(pageUrl, options = {}) {
  const candidates = options.extractorArgs !== undefined
    ? [normalizeYtdlExtractorArgs(options.extractorArgs) || null]
    : getExtractorCandidates(options);

  let lastErr = null;
  for (let i = 0; i < candidates.length; i++) {
    const extractorArgs = candidates[i];
    const hasFallback = i + 1 < candidates.length;
    const rawArgs = buildYtDlpArgs(pageUrl, { ...options, extractorArgs });
    try {
      return await runSingleYtDlp(pageUrl, rawArgs, {
        ...options,
        requireAudioLanguageMatch: Boolean(extractorArgs && hasFallback && options.selectedAudioTrack),
      });
    } catch (err) {
      lastErr = err;
      if (/429|too many requests|throttl|rate.?limit/i.test(String(err?.message || ""))) {
        const throttled = new Error("extract throttled");
        throttled.code = "EXTRACT_FAILED";
        throttled.throttled = true;
        throw throttled;
      }
      if (err?.code === "YTDLP_OVERFLOW") {
        const overflow = new Error("extract output overflow");
        overflow.code = "EXTRACT_FAILED";
        overflow.overflow = true;
        throw overflow;
      }
      if (extractorArgs && err.code !== "LANGUAGE_INFO_LOST") {
        recordExtractorFailure(extractorArgs, options);
      }
      if (!hasFallback) {
        throw err;
      }
    }
  }
  throw lastErr || new Error("yt-dlp failed");
}

function workerCommandArgs(videoId, pageUrl, cacheDir) {
  const isNodeExec = /[\\/]node(?:\.exe)?$/i.test(process.execPath);
  const workerArgs = [
    "--resolve-worker",
    "--video-id", videoId,
    "--url", pageUrl,
    "--cache-dir", cacheDir,
  ];
  return isNodeExec ? [__filename, ...workerArgs] : workerArgs;
}

const inFlightPrewarms = new Map();

async function prewarm(urlOrId, options = {}) {
  const raw = String(urlOrId || "").trim();
  const videoId = extractVideoId(raw);
  const cacheKey = prewarmKey(raw);
  if (!cacheKey) {
    return { ok: true, error: null, code: "OK", skipped: true, reason: "not_eligible", command: [] };
  }
  const cacheDir = options.cacheDir || defaultCacheDir();
  // Claim the key synchronously, before any await or fs work in this
  // process, so concurrent cold calls share one worker even when the
  // file lock's recorded pid soon looks dead (gone or reused).
  const flightKey = JSON.stringify([path.resolve(cacheDir), cacheKey]);
  if (inFlightPrewarms.has(flightKey)) {
    return {
      ok: true,
      error: null,
      code: "OK",
      inFlight: true,
      deduped: true,
      ...(videoId ? { videoId } : {}),
      cacheKey,
      command: [],
    };
  }
  inFlightPrewarms.set(flightKey, true);
  try {
    return await prewarmCold(urlOrId, options);
  } finally {
    inFlightPrewarms.delete(flightKey);
  }
}

async function prewarmCold(urlOrId, options = {}) {
  const raw = String(urlOrId || "").trim();
  const videoId = extractVideoId(raw);
  const cacheKey = prewarmKey(raw);
  if (!cacheKey) {
    return { ok: true, error: null, code: "OK", skipped: true, reason: "not_eligible", command: [] };
  }
  const cacheDir = options.cacheDir || defaultCacheDir();
  const existing = readEntry(cacheKey, { ...options, cacheDir });
  if (existing) {
    return {
      ok: true,
      error: null,
      code: "OK",
      cached: true,
      alreadyWarm: true,
      ...(videoId ? { videoId } : {}),
      cacheKey,
      expiresAt: existing.expiresAt,
      command: [],
    };
  }

  const pageUrl = canonicalYouTubeUrl(raw, videoId || cacheKey);
  const startedAt = Date.now();
  const lock = acquireLock(cacheKey, { state: "starting", pageUrl }, { ...options, cacheDir, now: startedAt });
  if (!lock.acquired) {
    return {
      ok: true,
      error: null,
      code: "OK",
      inFlight: true,
      deduped: true,
      ...(videoId ? { videoId } : {}),
      cacheKey,
      command: [],
    };
  }

  if (typeof options.resolveFn === "function") {
    try {
      const resolved = await options.resolveFn(pageUrl, cacheKey);
      if (resolved && isSafeUrl(resolved.videoUrl)) {
        const saved = writeEntry(cacheKey, { ...resolved, pageUrl }, { ...options, cacheDir });
        return {
          ok: true,
          error: null,
          code: "OK",
          cached: true,
          ...(videoId ? { videoId } : {}),
          cacheKey,
          expiresAt: saved.expiresAt,
          command: [],
        };
      }
      return { ok: false, error: "prewarm resolve returned no URL", code: "RESOLVE_FAILED", cacheKey, command: [] };
    } finally {
      releaseLock(cacheKey, { cacheDir });
    }
  }

  const spawnFn = options.spawn || spawn;
  try {
    const child = spawnFn(process.execPath, workerCommandArgs(cacheKey, pageUrl, cacheDir), {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: process.env,
    });
    updateLock(cacheKey, {
      videoId: cacheKey,
      pageUrl,
      startedAt,
      state: "running",
      pid: child.pid || null,
    }, { cacheDir });
    if (typeof child.unref === "function") {
      child.unref();
    }
    return {
      ok: true,
      error: null,
      code: "OK",
      started: true,
      inFlight: true,
      ...(videoId ? { videoId } : {}),
      cacheKey,
      workerPid: child.pid || null,
      command: [],
    };
  } catch (err) {
    releaseLock(cacheKey, { cacheDir });
    return {
      ok: false,
      error: String((err && err.message) || err),
      code: "PREWARM_FAILED",
      cacheKey,
      command: [],
    };
  }
}

async function resolveLaunchSource(msg, options = {}) {
  const pageUrl = msg && msg.url ? String(msg.url).trim() : "";
  const videoId = extractVideoId(pageUrl);
  const cacheKey = prewarmKey(pageUrl);
  const cacheDir = options.cacheDir || defaultCacheDir();
  const candidates = Array.isArray(msg?.candidates) ? msg.candidates : [];
  const matching = candidates.find((candidate) => candidate?.url === pageUrl) ||
    (videoId && msg?.candidateId && candidates.find((candidate) => candidate?.id === msg.candidateId));
  const currentTitle = mediaDisplayTitle(matching?.title);
  const fallbackTitle = mediaDisplayTitle(msg?.title);

  if (!cacheKey) {
    const isDirect = DIRECT_STREAM_RE.test(pageUrl) || !ytdlSupported(pageUrl);
    return {
      videoId: null,
      cacheKey: null,
      playUrl: pageUrl,
      audioUrl: msg && isSafeUrl(msg.audioUrl) ? msg.audioUrl : null,
      headersPayload: msg || {},
      title: currentTitle || fallbackTitle,
      duration: Number(msg && msg.duration) || 0,
      useYtdl: !isDirect,
      cacheHit: false,
      inFlightWaited: false,
    };
  }

  const failedStatus = msg && (msg.failedStatus ?? msg.httpStatus);
  if (shouldInvalidateStatus(failedStatus) || (msg && msg.forceRefresh === true)) {
    deleteEntry(cacheKey, { ...options, cacheDir });
    return {
      videoId,
      cacheKey,
      playUrl: pageUrl,
      audioUrl: null,
      headersPayload: {},
      title: currentTitle || fallbackTitle,
      duration: Number(msg && msg.duration) || 0,
      useYtdl: true,
      cacheHit: false,
      inFlightWaited: false,
      invalidated: true,
    };
  }

  let entry = readEntry(cacheKey, { ...options, cacheDir });
  let inFlightWaited = false;
  if (!entry && hasActiveLock(cacheKey, { ...options, cacheDir })) {
    inFlightWaited = true;
    const waitMs = Number.isFinite(options.inFlightWaitMs) ? options.inFlightWaitMs : IN_FLIGHT_WAIT_MS;
    entry = await waitForInFlight(cacheKey, waitMs, { ...options, cacheDir });
  }

  if (entry) {
    const cachedSubtitles = sanitizeSubtitleTracks(entry.subtitles);
    // Fast path: the prewarmed direct media URL plus any caption tracks the
    // same dump captured, so no yt-dlp runs at click time. Browser-captured
    // subtitles are added independently by launchThin.
    if (!videoId || cachedSubtitles.length) {
      return {
        videoId,
        cacheKey,
        playUrl: entry.videoUrl,
        audioUrl: entry.audioUrl || null,
        headersPayload: entry.headers ? { headers: entry.headers } : {},
        ...(cachedSubtitles.length ? { subtitles: cachedSubtitles } : {}),
        title: currentTitle || mediaDisplayTitle(entry.title) || fallbackTitle,
        duration: Number(msg && msg.duration) || Number(entry.duration) || 0,
        useYtdl: false,
        cacheHit: true,
        inFlightWaited,
      };
    }
    // A cached YouTube entry holds a direct googlevideo.com media URL, which
    // carries no captionTracks. Hand yt-dlp the watch page instead so the
    // caption-capable clients resolve subtitles with the media. Non-YouTube
    // extractors keep the direct URL because a second extraction would defeat
    // the prewarm and their browser captions travel separately.
    return {
      videoId,
      cacheKey,
      playUrl: pageUrl,
      audioUrl: null,
      headersPayload: {},
      title: currentTitle || mediaDisplayTitle(entry.title) || fallbackTitle,
      duration: Number(msg && msg.duration) || Number(entry.duration) || 0,
      useYtdl: true,
      cacheHit: true,
      inFlightWaited,
    };
  }

  deleteEntry(cacheKey, { ...options, cacheDir });
  return {
    videoId,
    cacheKey,
    playUrl: pageUrl,
    audioUrl: null,
    headersPayload: {},
    title: currentTitle || fallbackTitle,
    duration: Number(msg && msg.duration) || 0,
    useYtdl: true,
    cacheHit: false,
    inFlightWaited,
  };
}

function readFlagArg(argv, flag) {
  const idx = argv.indexOf(flag);
  return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : "";
}

async function runWorkerFromArgv(argv = process.argv) {
  const videoId = sanitizeVideoId(readFlagArg(argv, "--video-id"));
  const rawUrl = readFlagArg(argv, "--url");
  const cacheDir = readFlagArg(argv, "--cache-dir") || defaultCacheDir();
  if (!videoId || !isSafeUrl(rawUrl)) {
    process.exit(1);
    return;
  }

  const startedAt = Date.now();
  try {
    const resolved = await resolveWithYtDlp(rawUrl, {
      cacheDir,
      onChild: (ytChild) => {
        updateLock(videoId, {
          videoId,
          pageUrl: rawUrl,
          startedAt,
          state: "running",
          pid: process.pid,
          ytdlpPid: ytChild.pid || null,
        }, { cacheDir });
      },
    });
    if (resolved && isSafeUrl(resolved.videoUrl)) {
      writeEntry(videoId, { ...resolved, pageUrl: rawUrl }, { cacheDir });
    }
  } catch (err) {
    if (process.env.ENHANCED_MPV_WORKER_DEBUG === "1") {
      console.error("resolve-worker error:", err);
    }
    // Miss falls back to ytdl=yes on launch
  } finally {
    releaseLock(videoId, { cacheDir });
  }
}

if (require.main === module && process.argv.includes("--resolve-worker")) {
  runWorkerFromArgv(process.argv).catch(() => process.exit(1));
}

module.exports = {
  EXPIRY_MARGIN_MS,
  FALLBACK_TTL_MS,
  DEFAULT_TTL_MS,
  EXTRACTOR_FAILURE_TTL_MS,
  EXTRACTOR_FAILURES_FILE,
  MAX_ENTRIES,
  PREWARM_TIMEOUT_MS,
  IN_FLIGHT_WAIT_MS,
  PREWARM_GENERIC_JOIN_MS,
  PREWARM_YOUTUBE_JOIN_MS,
  prewarmJoinMs,
  LOCK_STALE_MS,
  DEFAULT_YTDLP_FORMAT,
  DEFAULT_YTDL_EXTRACTOR_ARGS,
  defaultCacheDir,
  unpackedYtDlpPath,
  resolveYtDlpBinary,
  sanitizeVideoId,
  extractVideoId,
  normalizePrewarmUrl,
  prewarmKey,
  canonicalYouTubeUrl,
  entryPath,
  lockPath,
  extractUrlExpiryMs,
  computeExpiresAt,
  isEntryValid,
  shouldInvalidateStatus,
  readExtractorFailures,
  isExtractorFailed,
  recordExtractorFailure,
  clearExtractorFailures,
  buildExtractorFallbackOrder,
  getExtractorCandidates,
  getActiveExtractorArgs,
  buildYtDlpArgs,
  parseYtDlpOutput,
  uniqueIpcPipe,
  computeStartSeconds,
  buildLaunchArgs,
  atomicWriteJson,
  pruneCache,
  readEntry,
  writeEntry,
  deleteEntry,
  readLock,
  isLockStale,
  acquireLock,
  updateLock,
  releaseLock,
  hasActiveLock,
  waitForInFlight,
  waitForPrewarmEntry,
  terminatePid,
  cancelPrewarm,
  resolveWithYtDlp,
  prewarm,
  readJsonSafe,
  resolveLaunchSource,
  runWorkerFromArgv,
};
