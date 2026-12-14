"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const net = require("net");
const https = require("https");
const http = require("http");
const { spawnSync } = require("child_process");

const { convertSubtitle, isStoryboardVtt, hasBrowserCues, hasInlineVtt, vttToSrt } = require("./vtt-converter");
const { tempSubDir, ensureDir, configDir } = require("./config");
const {
  isSafeUrl,
  redirectTarget,
  redirectHeaders,
  sanitizeTitle,
  normalizeHeaderMap,
} = require("./sanitizer");
const { FAST_START_OPTIONS } = require("./mpv-options");
const { isWindows } = require("./platform");


const TEMP_SUB_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const OWNED_SUBTITLE_RE = /^web-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\.[a-zA-Z0-9-]{1,8}\.(?:srt|ass|ssa)$/;

// Cached mpv binary path - resolved once at startup, never re-probed on hot path
let cachedMpvBin = null;

function which(cmd) {
  const probe = isWindows() ? "where" : "which";
  const r = spawnSync(probe, [cmd], { encoding: "utf8", windowsHide: true });
  if (r.status !== 0) return null;
  const line = (r.stdout || "").split(/\r?\n/).find(Boolean);
  return line || null;
}

function cleanStaleTempSubs(dir = tempSubDir()) {
  try {
    if (!fs.existsSync(dir)) return;
    const now = Date.now();
    for (const name of fs.readdirSync(dir)) {
      if (!OWNED_SUBTITLE_RE.test(name)) continue;
      const full = path.join(dir, name);
      try {
        const st = fs.lstatSync(full);
        if (st.isFile() && now - st.mtimeMs > TEMP_SUB_MAX_AGE_MS) fs.unlinkSync(full);
      } catch {
        // skip unreadable entry
      }
    }
  } catch {
    // best effort - never block playback on cleanup
  }
}

// Resolve mpv binary path ONCE at startup, cache in memory
function resolveMpvBin() {
  if (cachedMpvBin && fs.existsSync(cachedMpvBin)) return cachedMpvBin;
  
  const local = process.env.LOCALAPPDATA || "";
  const preferred = isWindows()
    ? path.join(local, "EnhancedMPV", "enhanced-mpv.exe")
    : "";
  if (preferred && fs.existsSync(preferred) && isNativeMpv(preferred)) {
    cachedMpvBin = preferred;
    return cachedMpvBin;
  }
  const legacyPreferred = isWindows()
    ? path.join(local, "Programs", "EnhancedMPV", "enhanced-mpv.exe")
    : "";
  if (legacyPreferred && fs.existsSync(legacyPreferred) && isNativeMpv(legacyPreferred)) {
    cachedMpvBin = legacyPreferred;
    return cachedMpvBin;
  }

  const env = process.env.MPV_PATH;
  if (env && fs.existsSync(env) && isNativeMpv(env)) {
    cachedMpvBin = env;
    return cachedMpvBin;
  }

  const found = [
    which("enhanced-mpv.exe"), which("enhanced-mpv"), which("mpv.exe"), which("mpv"),
  ]
    .find((candidate) => candidate && isNativeMpv(candidate) && !/\.com$/i.test(candidate));
  if (found) {
    cachedMpvBin = found;
    return cachedMpvBin;
  }
  
  if (isWindows()) {
    const local = process.env.LOCALAPPDATA || "";
    const pf = process.env.ProgramFiles || "C:\\Program Files";
    const pf86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
    const guesses = [
      path.join(local, "Programs", "EnhancedMPV", "enhanced-mpv.exe"),
      path.join(local, "Programs", "mpv", "mpv.exe"),
      path.join(local, "Programs", "mpv", "enhanced-mpv.exe"),
      path.join(local, "Microsoft", "WinGet", "Links", "mpv.exe"),
      path.join(local, "Microsoft", "WinGet", "Links", "enhanced-mpv.exe"),
      path.join(pf, "mpv", "mpv.exe"),
      path.join(pf86, "mpv", "mpv.exe"),
      "C:\\mpv\\mpv.exe",
      "C:\\mpv\\mpv.com",
    ];
    for (const p of guesses) {
      if (p && fs.existsSync(p)) {
        cachedMpvBin = p;
        return cachedMpvBin;
      }
    }
  }
  
  const guesses = ["/usr/bin/mpv", "/usr/local/bin/mpv", "/opt/homebrew/bin/mpv",
    "/Applications/mpv.app/Contents/MacOS/mpv", "/var/lib/flatpak/exports/bin/io.mpv.Mpv",
    path.join(require("os").homedir(), ".local/share/flatpak/exports/bin/io.mpv.Mpv")];
  const foundUnix = guesses.find((p) => fs.existsSync(p));
  if (foundUnix) {
    cachedMpvBin = foundUnix;
    return cachedMpvBin;
  }
  
  return null;
}

function downloadBuffer(url, headers, timeoutMs, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (!isSafeUrl(url)) {
      reject(new Error("unsafe subtitle url"));
      return;
    }
    const lib = url.startsWith("https:") ? https : http;
    const req = lib.get(url, { headers: headers || {}, timeout: timeoutMs || 10000 }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        let next;
        try {
          next = redirectTarget(url, res.headers.location, redirects);
        } catch {
          reject(new Error("unsafe redirect target"));
          return;
        }
        downloadBuffer(next, redirectHeaders(headers, url, next), timeoutMs, redirects + 1).then(resolve, reject);
        return;
      }
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error("download failed: " + res.statusCode));
        return;
      }
      const chunks = [];
      let total = 0;
      res.on("data", (c) => {
        total += c.length;
        if (total > 2 * 1024 * 1024) {
          req.destroy();
          reject(new Error("subtitle response too large"));
          return;
        }
        chunks.push(c);
      });
      res.on("end", () => resolve(Buffer.concat(chunks)));
    });
    req.on("timeout", () => {
      req.destroy();
      reject(new Error("timeout"));
    });
    req.on("error", reject);
  });
}

// YouTube throttles bursts of caption fetches per IP: the same signed
// /api/timedtext URL answered 429, 200 and 429 again within 1.5 s on one machine,
// so a single attempt lost every subtitle of the launch. Retry a throttled or
// cue-less reply a few times with a bounded backoff before dropping the track.
const SIDECAR_RETRY_DELAYS_MS = [250, 900, 2000];

function retryableSidecarFailure(error) {
  const message = String((error && error.message) || "");
  if (/^download failed: (?:429|5\d\d)$/.test(message)) return true;
  if (message === "timeout") return true;
  return Boolean(error && typeof error.code === "string");
}

function sidecarPause(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

// A launch re-fetches the same signed timedtext URLs its page already carried, and
// repeated clicks hit the same throttle. Keep the converted cue text of the last
// few successful sidecars for this host process so a second click in the same
// session still shows captions while YouTube answers 429.
const SIDECAR_TEXT_CACHE_MAX = 8;
const sidecarTextCache = new Map();

function cachedSidecarText(url) {
  const key = String(url || "");
  if (!key || !sidecarTextCache.has(key)) return "";
  // Refresh the insertion order so the bounded map evicts the coldest entry.
  const text = sidecarTextCache.get(key);
  sidecarTextCache.delete(key);
  sidecarTextCache.set(key, text);
  return text;
}

function rememberSidecarText(url, text) {
  const key = String(url || "");
  if (!key || typeof text !== "string" || !text.trim()) return;
  sidecarTextCache.delete(key);
  sidecarTextCache.set(key, text);
  while (sidecarTextCache.size > SIDECAR_TEXT_CACHE_MAX) {
    sidecarTextCache.delete(sidecarTextCache.keys().next().value);
  }
}

// One fixed token per skip so a launch log can say why a caption never became
// a sidecar without echoing a URL, a query string, a header or a body.
function subtitleSkipReason(error) {
  const message = String((error && error.message) || "");
  const status = /^download failed: (\d{3})$/.exec(message);
  if (status) return "http-status " + status[1];
  if (message === "timeout") return "timeout";
  if (message.startsWith("unsafe")) return "unsafe-url";
  const code = error && typeof error.code === "string" ? error.code : "";
  if (/^[A-Z0-9_]{2,32}$/.test(code)) return "network " + code;
  return "network unknown";
}

function langFromSub(sub, index) {
  const lang = String(sub.language || sub.lang || "und")
    .replace(/[^a-zA-Z0-9-]/g, "")
    .slice(0, 8) || "und";
  return lang || ("trk" + index);
}

// Preserve .ass/.ssa extensions when convertSubtitle leaves ASS/SSA text
// untouched; writing [Script Info]/[Events] into .srt breaks mpv's demuxer.
function subtitleExtension(text, url) {
  const lower = String(url || "").toLowerCase();
  const body = String(text || "");
  if (/\.ssa(?:$|[?#])/i.test(lower)) return ".ssa";
  if (/\.ass(?:$|[?#])/i.test(lower) || /^\[(?:Script Info|Events)\]/im.test(body)) {
    return ".ass";
  }
  return ".srt";
}

async function materializeSubtitles(payload,
  { download = downloadBuffer, retryDelaysMs = SIDECAR_RETRY_DELAYS_MS } = {}) {
  const subs = Array.isArray(payload.subtitles) ? payload.subtitles : [];
  const dir = tempSubDir();
  ensureDir(dir);
  // Optional and diagnostic only: a throwing callback must never change what
  // reaches the player, and an absent one keeps the old behavior exactly.
  const notifySkip = typeof payload.onSkip === "function" ? payload.onSkip : null;
  const report = (reason) => {
    if (!notifySkip) return;
    try {
      notifySkip(reason);
    } catch {
      // diagnostics never break playback
    }
  };
  const downloaded = await Promise.all(subs.map(async (sub, i) => {
    const inline = hasBrowserCues(sub);
    const canRefresh = sub?.selected === true && typeof payload.requestCues === "function";
    const browserTrack = typeof sub?.url === "string" && sub.url.startsWith("blob:");
    if (!(browserTrack && (inline || canRefresh)) && !isSafeUrl(sub?.url)) {
      report("unsafe-url");
      return null;
    }
    try {
      let text = "";
      let fromBrowser = inline;
      const hasDialogue = (body) => /^(?:\s*\d+:)?\s*\d{1,2}:\d{2}[.,]\d+\s+-->[^\n]+\n\s*\S/m.test(body) ||
        /^Dialogue\s*:.+,\s*\S.*$/im.test(body);
      let converted = "";
      if (!browserTrack) {
        const inherited = isSafeUrl(payload.url) ? redirectHeaders(payload.headers || {}, payload.url, sub.url) : payload.headers;
        const headers = {};
        for (const { name, value } of normalizeHeaderMap({ ...inherited, ...sub.headers }).values()) {
          headers[name] = value;
        }
        // A caption that already materialized in this session needs no request:
        // the signed URL is the same one the last launch carried.
        const cached = cachedSidecarText(sub.url);
        if (cached) {
          text = cached;
          converted = cached;
        }
        for (let attempt = 0; cached === ""; attempt++) {
          const delay = retryDelaysMs[attempt];
          let failure = null;
          try {
            text = (await download(sub.url, headers, 3000)).toString("utf8");
            converted = convertSubtitle(text, sub.url);
          } catch (error) {
            failure = error;
          }
          // Only a throttled fetch or a cue-less 200 is worth another request;
          // a storyboard, a refused URL or a page body stays refused.
          const retry = delay !== undefined && !hasInlineVtt(sub) && (failure
            ? retryableSidecarFailure(failure)
            : !hasDialogue(converted) && !converted.trim().startsWith("<") && !isStoryboardVtt(text));
          if (delay === undefined || !retry) {
            if (failure && !hasInlineVtt(sub) && !canRefresh) throw failure;
            break;
          }
          await sidecarPause(delay);
        }
        fromBrowser = hasInlineVtt(sub) && (!hasDialogue(converted) || isStoryboardVtt(text));
      }
      if (fromBrowser) {
        text = sub.inlineVtt;
        converted = vttToSrt(text);
      }
      if (canRefresh && (!hasDialogue(converted) || isStoryboardVtt(text))) {
        const live = await payload.requestCues();
        if (hasInlineVtt({ inlineVtt: live })) {
          text = live;
          converted = vttToSrt(live);
          fromBrowser = true;
        }
      }
      if (isStoryboardVtt(text)) {
        report("storyboard");
        return null;
      }
      // A throttled timedtext reply can be an empty 200. Writing it as a sidecar
      // would give sid=auto a blank track to select instead of no track at all.
      if (!hasDialogue(converted)) {
        report("empty");
        return null;
      }
      if (!fromBrowser && isSafeUrl(sub.url)) rememberSidecarText(sub.url, converted);
      const lang = langFromSub(sub, i);
      const ext = fromBrowser ? ".srt" : subtitleExtension(converted, sub.url);
      const dest = path.join(dir, "web-" + crypto.randomUUID() + "." + lang + ext);
      const resolved = path.resolve(dest);
      if (!resolved.startsWith(path.resolve(dir) + path.sep)) return null;
      fs.writeFileSync(resolved, converted, "utf8");
      return resolved;
    } catch (error) {
      // skip failed subtitle
      report(subtitleSkipReason(error));
    }
    return null;
  }));
  return downloaded.filter(Boolean);
}

function resolveYtdlFormat(payload, cfg) {
  const raw = String(payload.ytdlFormat || cfg.ytdlFormat || "").trim();
  if (raw && raw !== "best" && raw !== "bestvideo*+bestaudio/best") {
    const clean = raw.replace(/[^\w*+./<>=?[\]-]/g, "");
    if (clean) return clean;
  }
  const q = String(payload.quality || cfg.videoQuality || "").trim().toLowerCase();
  const height = /^(2160|4k|uhd)$/.test(q) ? "2160"
    : /^(1440|2k|qhd)$/.test(q) ? "1440"
      : /^(1080|fhd|fullhd)$/.test(q) ? "1080"
        : /^(720|hd)$/.test(q) ? "720"
          : /^\d{3,4}$/.test(q) ? q
            : "2160";
  // Reliable format: bestvideo + bestaudio without container restriction to avoid
  // audio-only or broken streams on newer YouTube videos.
  // Prefer non-AV1 codecs for hardware decode compatibility.
  return "bestvideo[height<=" + height + "][vcodec!*=av01]+bestaudio/bestvideo[height<=1080]+bestaudio/best";
}

function isNativeMpv(bin) {
  const value = String(bin || "");
  // Split on both separators so Windows paths are recognised on every host OS.
  const base = value.split(/[\\/]/).pop();
  return /^(?:(?:enhanced-)?mpv(?:\.exe|\.com)?|io\.mpv\.Mpv|mpv(?:[-.][a-z0-9._-]+)?\.AppImage)$/i.test(base)
    && !/(^|[\\/])mpv\.net([\\/]|$)/i.test(value);
}

// Resume only from a real mid-playback position: > 3 s in, a finite duration
// over 15 s, and at least 10 s before the end. Returns whole seconds or 0.
function resumeStart(startTime, duration) {
  const s = Number(startTime);
  const d = Number(duration);
  if (!Number.isFinite(s) || !Number.isFinite(d)) return 0;
  if (s > 3 && d > 15 && s < d - 10) return Math.floor(s);
  return 0;
}

function connectIpc(target) {
  return isWindows() ? net.connect(target) : net.connect({ path: target });
}

let ipcRequestSeq = 0;

// Send one JSON IPC command and resolve with its reply. mpv broadcasts events
// to every client, so the reply is matched by request_id instead of taking
// whatever line arrives first.
function sendIpc(command, target, timeoutMs) {
  return new Promise((resolve, reject) => {
    const requestId = 1000 + (++ipcRequestSeq % 1000000);
    const sock = connectIpc(target);
    let buf = "";
    let settled = false;
    const done = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.end();
      sock.destroy();
      if (err) reject(err);
      else resolve(value);
    };
    const timer = setTimeout(() => done(new Error("ipc timeout")), timeoutMs || 500);
    sock.on("connect", () => sock.write(JSON.stringify({ command, request_id: requestId }) + "\n"));
    sock.on("data", (d) => {
      buf += d.toString("utf8");
      const lines = buf.split("\n");
      buf = lines.pop() || "";
      for (const line of lines) {
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        if (message && message.request_id === requestId) {
          done(null, message);
          return;
        }
      }
    });
    sock.on("error", (err) => done(err));
  });
}

function sendScriptMessage(message, target, timeoutMs, ...args) {
  return sendIpc(["script-message", message, ...args], target, timeoutMs || 300);
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === "EPERM");
  }
}

// Guard against PID reuse: only treat a recorded PID as ours when the process
// image is still an mpv binary.
function processLooksLikeMpv(pid, deps = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  const platform = deps.platform || process.platform;
  const run = deps.spawnSync || spawnSync;
  try {
    if (platform === "linux") {
      const exe = (deps.readlinkSync || fs.readlinkSync)("/proc/" + pid + "/exe");
      return isNativeMpv(exe.replace(/ \(deleted\)$/, ""));
    }
    if (platform === "win32") {
      const r = run("tasklist", ["/FI", "PID eq " + pid, "/FO", "CSV", "/NH"], { encoding: "utf8", windowsHide: true, timeout: 2000 });
      const name = ((r.stdout || "").match(/^"([^"]+)"/m) || [])[1] || "";
      return isNativeMpv(name);
    }
    const r = run("ps", ["-p", String(pid), "-o", "comm="], { encoding: "utf8", timeout: 2000 });
    return isNativeMpv((r.stdout || "").trim());
  } catch {
    return false;
  }
}

function launchLogPath() {
  return path.join(configDir(), "last-launch.log");
}

const LAUNCH_LOG_MAX_BYTES = 256 * 1024;

function appendLaunchLog(text) {
  try {
    ensureDir(configDir());
    const p = launchLogPath();
    try {
      if (fs.statSync(p).size > LAUNCH_LOG_MAX_BYTES) fs.writeFileSync(p, "", "utf8");
    } catch {
      // no existing log yet
    }
    fs.appendFileSync(p, text + "\n", "utf8");
  } catch {
    // never block playback on logging
  }
}

function publicCommand(mpvBin, args) {
  // Sensitive URL arguments keep only their path shape: query strings and
  // fragments (where signed tokens live) never reach logs or copy output.
  const stripUrlQuery = (value) => {
    if (!/^[a-z][a-z\d+.-]*:\/\//i.test(value)) return value;
    const cut = value.search(/[?#]/);
    return cut > 0 ? value.slice(0, cut) : value;
  };
  return [mpvBin].concat(args.map((a) => {
    if (typeof a !== "string") return a;
    const lower = a.toLowerCase();
    if (lower.startsWith("--http-header-fields=")) {
      return "--http-header-fields=<redacted>";
    }
    if (lower.startsWith("--user-agent=")) return "--user-agent=<redacted>";
    if (lower.startsWith("--referrer=")) return "--referrer=<redacted>";
    if (lower.startsWith("--demuxer-lavf-o=headers=")) {
      return a.replace(/=headers=.*/, "=headers=<redacted>");
    }
    const eq = a.indexOf("=");
    if (a.startsWith("--") && eq > 2) return a.slice(0, eq + 1) + stripUrlQuery(a.slice(eq + 1));
    return stripUrlQuery(a);
  }));
}

function redactStderr(text) {
  return String(text)
    .replace(/((?:cookie|authorization|proxy-authorization|referer|user-agent)\s*:\s*)[^\r\n]*/gi, "$1<redacted>")
    .replace(/((?:cookie|authorization|proxy-authorization|referer|user-agent)\s*=\s*)[^,\r\n]*/gi, "$1<redacted>")
    .replace(/--demuxer-lavf-o=headers=[^\s]*/gi, "--demuxer-lavf-o=headers=<redacted>");
}

function mediaDisplayTitle(value) {
  if (typeof value !== "string") return "";
  // eslint-disable-next-line no-control-regex -- mpv receives one line of plain text.
  const title = sanitizeTitle(value.replace(/[\u0000-\u001f\u007f]/g, " ")).replace(/\s+/gu, " ").trim();
  if (!title || /^(?:[a-z][a-z\d+.-]*:\/\/|blob:|data:|[a-z]:[\\/]|[\\/]|\.{1,2}[\\/])/i.test(title) ||
      /^(?:www\.|\S+\.(?:m3u8|mpd|m4s|mp4|mkv|webm|mov|ts)(?:[?#]|$))/i.test(title)) return "";
  return title;
}

const PER_FILE_OPTIONS = new Set([
  "http-header-fields",
  "force-media-title",
  "ytdl",
  "ytdl-format",
  "ytdl-raw-options",
  "sub-auto",
  "sid",
  "resume-playback",
  "demuxer-lavf-analyzeduration",
  "demuxer-lavf-probesize",
  "cache",
  "cache-secs",
  "demuxer-max-bytes",
  "demuxer-readahead-secs",
  "hls-bitrate",
  "cache-pause-initial",
]);

function loadfilePlan(args) {
  const options = {
    ytdl: "yes",
    "http-header-fields": "",
    "audio-file": "",
    "force-media-title": "",
    sid: "auto",
    "resume-playback": "no",
    ...FAST_START_OPTIONS,
  };
  let profile = null;
  let lavfAppend = null;
  const audioFiles = [];
  const subFiles = [];
  for (const a of args.slice(0, -1)) {
    const m = /^--([a-z0-9-]+)=(.*)$/is.exec(a);
    if (!m) continue;
    const [, key, value] = m;
    if (PER_FILE_OPTIONS.has(key)) options[key] = value;
    else if (key === "audio-file") audioFiles.push(value);
    else if (key === "sub-file") subFiles.push(value);
    else if (key === "profile") profile = value;
    else if (key === "demuxer-lavf-o-append") lavfAppend = value;
  }
  // -append takes one item verbatim, so URLs containing ':' survive (the
  // plain list options split on the platform path separator).
  if (audioFiles.length) options["audio-files-append"] = audioFiles[0];
  if (subFiles.length) options["sub-files-append"] = subFiles[0];
  return { options, audioFiles, subFiles, profile, lavfAppend };
}

// Replace (or append to) the playlist of a running mpv over IPC:
 //   loadfile <url> <mode> -1 { start, headers, audio, subs, ... }
 // then unpause (keep-open-pause leaves the old file paused at EOF). Every
 // track travels with the playlist entry, so queued items keep theirs too.
 // Rejects when mpv refuses the command (e.g. mpv < 0.38 without the index
 // argument) so the caller can fall back to a clean respawn.
async function loadFileIpc(url, mode, startTime, target, extra) {
    const opts = extra || {};
    const options = { ...(opts.options || {}) };
    const title = mediaDisplayTitle(opts.title ?? options["force-media-title"]);
    options["force-media-title"] = title;
    // Popup/content.js already validate resume positions (>3s, >15s duration, <duration-10s).
    // Only apply resumeStart filter for context-menu / auto-intercept launches that bypass popup.
    const start = (opts.startTimeSource && opts.startTimeSource !== "none") ? Math.floor(startTime) : resumeStart(startTime, opts.duration);
    // Always explicit: an unset start would inherit a CLI --start from the
    // original spawn or let watch-later resume override the browser position.
    options.start = start > 0 ? String(start) : "none";

    // 1. Open window immediately: force-window=yes and focus before loadfile.
    //    Guaranteed IPC execution order with JSON reply verification
    await sendIpc(["set_property", "force-window", "yes"], target, 300);
    await sendIpc(["set_property", "pause", false], target, 300);
    await sendIpc(["set_property", "window-minimized", false], target, 300);

    // 2. Bring the window forward before loading. Arm the loader after loadfile
    //    is accepted so replacing a prewarmed file cannot clean it up first.
    await sendScriptMessage("enhanced-mpv-focus", target, 300);

    // Playlists may carry signed URLs and per-entry headers. Log only the
    // form sent and the outcome, even when mpv echoes an argument in an error.
    const logMode = ["replace", "append", "append-play"].includes(mode) ? mode : "other";
    const sendLoad = async (form, command) => {
      let reply;
      let outcome = "transport-error";
      try {
        reply = await sendIpc(command, target, 3000);
        outcome = reply?.error === "success" ? "accepted" : "rejected";
      } finally {
        appendLaunchLog("[" + new Date().toISOString() + "] loadfile mode=" + logMode +
          " form=" + form + " outcome=" + outcome);
      }
      return reply;
    };
    let r = await sendLoad("indexed", ["loadfile", url, mode, -1, options]).catch(() => null);
    if (!r || r.error !== "success") {
      if (String(r?.error).includes("invalid parameter")) {
        r = await sendLoad("legacy", ["loadfile", url, mode, options]).catch(() => null);
        if (!r || r.error !== "success") {
          throw new Error("ipc loadfile rejected (no index)");
        }
      } else {
        throw new Error("ipc loadfile rejected");
      }
    }
    if (mode === "replace") {
      // A play event can precede or follow the reply. The loader only applies
      // the hint to the new playlist entry, even if another item starts first.
      const entryId = r.data?.playlist_entry_id ??
        (await sendIpc(["get_property", "playlist/0/id"], target, 300).catch(() => null))?.data;
      if (Number.isSafeInteger(entryId)) {
        await sendScriptMessage("enhanced-mpv-loading", target, 300, title, String(entryId)).catch(() => {});
      }
      await sendIpc(["set_property", "pause", false], target, 500).catch(() => {});
    }
    return true;
  }

// Only the primitives every launch path shares live here. The daemon-era
// launcher (play/fastDispatch/buildArgs/spawnMpv/pid file/global IPC probe and
// the relay helpers) is gone: launchThin and launchPlanned own the process
// lifecycle through players.js now.
module.exports = {
  mediaDisplayTitle,
  findMpv: resolveMpvBin,
  resolveMpvBin,
  isNativeMpv,
  resumeStart,
  resolveYtdlFormat,
  materializeSubtitles,
  subtitleSkipReason,
  cleanStaleTempSubs,
  launchLogPath,
  appendLaunchLog,
  sendIpc,
  isProcessAlive,
  processLooksLikeMpv,
  loadFileIpc,
  loadfilePlan,
  publicCommand,
  redactStderr,
};
