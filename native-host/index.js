"use strict";

const fs = require("fs");
const path = require("path");
const { spawn, spawnSync } = require("child_process");
const { encodeMessage, createFramer, sanitizeEvent, validateLaunchPlan,
  synthesizedMasterPath } = require("./protocol");
const { buildPlan, sweepSynthesizedMasters } = require("./stream-plan");
const { findMpv, appendLaunchLog, publicCommand, resolveYtdlFormat, sendIpc, isProcessAlive, processLooksLikeMpv, loadFileIpc, loadfilePlan, materializeSubtitles } = require("./mpv-launcher");
const players = require("./players");
const relay = require("./stream-relay");
const { readConfig, writeConfig, configDir, ensureDir, DEFAULTS } = require("./config");
const { isSafeUrl, launchHeaders, sharedHeaderPromotion, promotedHeaderValues, globalHeaderArgs,
  joinHeaderFields, ytdlSupported, isLoopbackUrl } = require("./sanitizer");
const { LAVF_IO_OPTION_LIST, buildScriptOptsValue, buildYtdlRawOptions,
  readaheadRampSeconds } = require("./mpv-options");
const { parseFilename } = require("./filename-parser");
const { convertSubtitle } = require("./vtt-converter");
const { isWindows, isMacOS } = require("./platform");
const resolveCache = require("./resolve-cache");
const prepareCache = require("./prepare-cache");
const { openIpcSession } = require("./ipc-batch");
const strategyRouter = require("./origin-strategy");
const taxonomy = require("../browser-extension/shared/player-taxonomy.js");

// Bounded, anonymized launch telemetry: feature vectors and outcomes only. No
// URL, header, cookie or token is ever written; the offline calibrator reads it.
const MAX_TELEMETRY_RECORDS = 2000;
const TELEMETRY_FILE = "launch-telemetry.jsonl";

function launchTelemetryPath(deps = {}) {
  if (typeof deps.telemetryPath === "string" && deps.telemetryPath) return deps.telemetryPath;
  if (deps.writeTelemetry !== true) return "";
  return path.join((deps.configDir || configDir)(), TELEMETRY_FILE);
}

function appendLaunchTelemetry(record, deps = {}) {
  const target = launchTelemetryPath(deps);
  if (!target || !record || typeof record !== "object") return null;
  try {
    ensureDir(path.dirname(target));
    fs.appendFileSync(target, JSON.stringify(record) + "\n", { encoding: "utf8", mode: 0o600 });
    const text = fs.readFileSync(target, "utf8");
    const lines = text.split("\n").filter(Boolean);
    if (lines.length > MAX_TELEMETRY_RECORDS) {
      fs.writeFileSync(target, lines.slice(-MAX_TELEMETRY_RECORDS).join("\n") + "\n",
        { encoding: "utf8", mode: 0o600 });
    }
  } catch {
    // Telemetry is an optimization; it must never change a launch result.
  }
  return target;
}

const HOST_NAME = "com.enhanced.mpv.host";

function buildRegistryKeys(hostName = HOST_NAME) {
  const chromium = [
    "HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\" + hostName,
    "HKCU\\Software\\Chromium\\NativeMessagingHosts\\" + hostName,
    "HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\" + hostName,
    "HKCU\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts\\" + hostName,
  ];
  const firefox = "HKCU\\Software\\Mozilla\\NativeMessagingHosts\\" + hostName;
  return {
    chromium,
    firefox,
    all: [...chromium, firefox],
  };
}

function buildManifestPaths({
  hostName = HOST_NAME,
  execDir = path.dirname(process.execPath),
  userConfigDir = configDir(),
  moduleDir = __dirname,
} = {}) {
  const dirs = [
    path.join(execDir, "manifests"),
    path.join(userConfigDir, "native-messaging"),
    path.join(moduleDir, "manifests"),
  ];
  const chromium = [];
  const firefox = [];
  for (const dir of dirs) {
    chromium.push(path.join(dir, hostName + ".chrome.json"));
    chromium.push(path.join(dir, "chrome.json"));
    firefox.push(path.join(dir, hostName + ".firefox.json"));
    firefox.push(path.join(dir, "firefox.json"));
  }
  return { chromium, firefox };
}

const CHROME_REG_KEYS = buildRegistryKeys().chromium;

function writeOut(obj) {
  const buf = encodeMessage(obj);
  fs.writeSync(1, buf);
}

// Where a Native Messaging manifest for Chromium may live: next to the compiled
// host, in the legacy install.ps1 folder, or inside the source checkout.
function manifestCandidates() {
  return buildManifestPaths().chromium;
}

function registryManifestPaths() {
  if (!isWindows()) return [];
  const out = [];
  for (const key of CHROME_REG_KEYS) {
    const r = spawnSync("reg", ["query", key, "/ve"], { encoding: "utf8", windowsHide: true });
    if (r.status !== 0 || !r.stdout) continue;
    const m = /REG_SZ\s+(\S.*?)\s*$/m.exec(r.stdout);
    if (m && m[1]) out.push(m[1].trim());
  }
  return out;
}

function readManifest(file) {
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function manifestHasOrigin(file, origin) {
  const data = readManifest(file);
  return Boolean(data && Array.isArray(data.allowed_origins) && data.allowed_origins.includes(origin));
}

function linkOneManifest(file, origin) {
  const data = readManifest(file);
  if (!data) return false;
  if (!Array.isArray(data.allowed_origins)) data.allowed_origins = [];
  if (data.allowed_origins.includes(origin)) return true;
  data.allowed_origins.push(origin);
  try {
    fs.writeFileSync(file, JSON.stringify(data, null, 2), "utf8");
    return true;
  } catch {
    return false;
  }
}

function psQuote(value) {
  return "'" + String(value).replace(/'/g, "''") + "'";
}

// Native OS Yes/No dialog. Fails closed: if the platform helper is missing, the
// session is non-interactive, or anything errors, we return false and leave the
// Native Messaging manifest untouched.
function confirmWithOS(message, title) {
  try {
    if (isWindows()) {
      const script = [
        "Add-Type -AssemblyName System.Windows.Forms;",
        "$r=[System.Windows.Forms.MessageBox]::Show(" + psQuote(message) + "," + psQuote(title) +
          ",[System.Windows.Forms.MessageBoxButtons]::YesNo,[System.Windows.Forms.MessageBoxIcon]::Warning);",
        "if($r -eq [System.Windows.Forms.DialogResult]::Yes){exit 0}else{exit 1}",
      ].join(" ");
      const r = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", script], { windowsHide: true, timeout: 120000 });
      return r.status === 0;
    }
    if (isMacOS()) {
      const script = "display dialog " + JSON.stringify(message) + " with title " + JSON.stringify(title) +
        ' buttons {"Cancel", "Link"} default button "Link" cancel button "Cancel"';
      const r = spawnSync("osascript", ["-e", script], { timeout: 120000 });
      return r.status === 0;
    }
    const zenity = spawnSync("zenity", ["--title", title, "--question", "--text", message, "--ok-label=Link", "--cancel-label=Cancel"], { timeout: 120000 });
    if (zenity.error || zenity.status === null) {
      const kdialog = spawnSync("kdialog", ["--title", title, "--warningyesno", message, "--yes-label", "Link", "--no-label", "Cancel"], { timeout: 120000 });
      return kdialog.status === 0;
    }
    return zenity.status === 0;
  } catch {
    return false;
  }
}

// Idempotently write "chrome-extension://<id>/" into every discovered Chromium
// Native Messaging manifest so the user never has to paste their extension id.
// The id is validated strictly and the user must confirm through a native OS
// prompt before any manifest is modified.
function registerId(extensionId) {
  const id = String(extensionId || "")
    .trim()
    .replace(/^chrome-extension:\/\//, "")
    .replace(/\/$/, "");
  if (!/^[a-p]{32}$/.test(id)) {
    return { ok: false, error: "invalid extension id", code: "BAD_ID", command: [] };
  }
  const origin = "chrome-extension://" + id + "/";
  const targets = [...new Set([...registryManifestPaths(), ...manifestCandidates()])];
  const existing = targets.filter((file) => fs.existsSync(file));

  // Already linked everywhere: nothing to modify, so skip the prompt entirely.
  if (existing.length > 0 && existing.every((file) => manifestHasOrigin(file, origin))) {
    try {
      writeConfig({ extensionId: id });
    } catch {
      // non-fatal
    }
    return { ok: true, error: null, code: "OK", extensionId: id, updated: existing, command: [] };
  }

  const ok = confirmWithOS(
    "Link this browser extension to Enhanced MPV?\n\n" +
      "Extension ID: " + id + "\n\n" +
      "This adds \"" + origin + "\" to the Native Messaging manifest so the " +
      "extension can launch mpv. Only continue if you started this yourself.",
    "Enhanced MPV — Register browser extension"
  );
  if (!ok) {
    return { ok: false, error: "registration declined", code: "DECLINED", extensionId: id, updated: [], command: [] };
  }

  const updated = [];
  for (const file of targets) {
    if (linkOneManifest(file, origin)) updated.push(file);
  }
  try {
    writeConfig({ extensionId: id });
  } catch {
    // non-fatal: linking still succeeded where it could
  }
  return {
    ok: updated.length > 0,
    error: updated.length ? null : "no native messaging manifest found",
    code: updated.length ? "OK" : "NO_MANIFEST",
    extensionId: id,
    updated,
    command: [],
  };
}

// Loopback MSE relays started by an `mseStart` action, keyed by their token so
// `mseChunk`/`mseStop` can address them on the same native port.
const activeMseRelays = new Map();

// A native port can disappear (browser closed, host restarted) without an
// mseStop. Every loopback server this process owns must still be closed so a
// stale relay never keeps the process or a port alive.
function closeAllMseRelays() {
  for (const entry of activeMseRelays.values()) {
    try { entry.close(); } catch { /* already closed */ }
  }
  activeMseRelays.clear();
}

async function handle(msg, deps = {}) {
  if (!msg || typeof msg !== "object") {
    return { ok: false, error: "invalid payload", code: "BAD_URL", command: [] };
  }
  const action = msg.action || "play";
  switch (action) {
    case "getConfig":
      return { ok: true, error: null, code: "OK", config: readConfig(), command: [] };
    case "setConfig":
      return { ok: true, error: null, code: "OK", config: writeConfig(msg.config || {}), command: [] };
    case "parseFilename":
      return { ok: true, error: null, code: "OK", parsed: parseFilename(msg.filename || msg.url), command: [] };
    case "convertVtt":
      return { ok: true, error: null, code: "OK", srt: convertSubtitle(msg.text || "", msg.url || ""), command: [] };
    case "doctor":
      return require("./doctor").collectReport();
    case "register_id":
      return registerId(msg.extensionId);
    case "queue":
      return launchThin({ ...msg, action: "launch", mode: "queue" });
    case "play":
    case "playNow":
      // One launcher: play is the thin launch that owns window reuse, the
      // registry and cleanup, instead of the old daemon-era fast dispatch.
      return launchThin({ ...msg, action: "launch", mode: "play" });
    case "attachAudio":
      return attachAudioToPlayer(msg, deps);
    case "prewarm":
      return resolveCache.prewarm(msg.url || msg.videoId, msg);
    case "prepare":
      return prepareStreams(msg, deps);
    case "invalidatePrepare": {
      // The extension dropped this page (reload, cross-origin hop, player
      // closed). Prepared entries for its now-stale manifests must go too.
      const invalidated = (deps.prepareCache || prepareCache).invalidatePrepared(
        Array.isArray(msg.urls) ? msg.urls : [],
        deps.cacheDir ? { cacheDir: deps.cacheDir } : {},
      );
      return { ok: true, error: null, code: "OK", invalidated, command: [] };
    }
    case "launch":
      return launchThin(msg);
    case "launchPlan":
      // The real router is injected only at the host entry point. Unit tests
      // and embedded callers pass their own fake, so a test run can never touch
      // the user's ~/.enhanced-mpv profile.
      return launchPlanned(msg, deps.emit || writeOut, {
        originStrategy: deps.originStrategy || strategyRouter,
        ...deps,
      });
    case "copyCommand":
      return launchThin({ ...msg, action: "launch", mode: "play" });
    case "mseStart": {
      const mseRelay = await relay.startMseStreamRelay({
        tracks: msg.tracks || [],
        onClose: (t) => activeMseRelays.delete(t),
      });
      activeMseRelays.set(mseRelay.token, mseRelay);
      return {
        ok: true,
        error: null,
        code: "OK",
        token: mseRelay.token,
        videoRelayUrl: mseRelay.videoRelayUrl,
        audioRelayUrl: mseRelay.audioRelayUrl,
        command: [],
      };
    }
    case "mseChunk": {
      const token = String(msg.token || "");
      const entry = activeMseRelays.get(token);
      if (!entry || typeof msg.dataBase64 !== "string" || !msg.dataBase64) {
        return { ok: false, error: "mse relay not found", code: "BAD_STATE", command: [] };
      }
      if (typeof entry.isClosed === "function" && entry.isClosed()) {
        activeMseRelays.delete(token);
        return { ok: false, error: "mse relay closed", code: "BAD_STATE", command: [] };
      }
      const pushed = entry.pushChunk(msg.kind === "audio" ? "audio" : "video", Buffer.from(msg.dataBase64, "base64"));
      if (!pushed) {
        activeMseRelays.delete(token);
        return { ok: false, error: "mse relay closed", code: "BAD_STATE", command: [] };
      }
      return { ok: true, error: null, code: "OK", command: [] };
    }
    case "mseStop": {
      const token = String(msg.token || "");
      const entry = activeMseRelays.get(token);
      if (entry) {
        entry.close();
        activeMseRelays.delete(token);
      }
      return { ok: true, error: null, code: "OK", command: [] };
    }
    default:
      if (msg.url) {
        const mode = action === "queue" ? "queue" : "play";
        return launchThin({ ...msg, action: "launch", mode });
      }
      return { ok: false, error: "unknown action", code: "BAD_URL", command: [] };
  }
}

let launchSeq = 0;

const NEW_WINDOW_MODES = new Set(["new", "new-window", "newwindow"]);

// Keep only the origin and path: query strings and fragments can carry
// signed tokens or cookies, and this file must never hold secrets.
function pageUrlForState(raw) {
  try {
    const parsed = new URL(String(raw));
    return parsed.origin + parsed.pathname;
  } catch {
    return "";
  }
}

async function livePlayerState(state, deps = {}) {
  if (!state) return false;
  const ipcSend = deps.sendIpc || sendIpc;
  const check = {
    isProcessAlive: deps.isProcessAlive || isProcessAlive,
    processLooksLikeMpv: deps.processLooksLikeMpv || processLooksLikeMpv,
  };
  if (!players.isLive(state, check)) return false;
  try {
    const reply = await ipcSend(["get_property", "pid"], state.pipe, 500);
    return Boolean(reply && reply.error === "success");
  } catch {
    return false;
  }
}

// Sidecars for a reused window: the fresh-spawn path carries --sub-file instead.
async function attachSubtitleFiles(files, pipe, deps = {}) {
  if (!Array.isArray(files) || !files.length) return 0;
  const ipcSend = deps.sendIpc || sendIpc;
  let attached = 0;
  for (const file of files) {
    // materializeSubtitles names sidecars "web-<uuid>.<lang>.srt"; passing the
    // language here keeps mpv's track list and the auto-selection ranked.
    const m = String(file).match(/\.([a-zA-Z0-9-]+)\.srt$/i);
    const lang = m ? m[1] : "";
    try {
      await ipcSend(["sub-add", file, "auto", lang, lang || "YouTube"], pipe, 900);
      attached += 1;
    } catch {
      // A missing sidecar must not stop playback.
    }
  }
  return attached;
}

function playerWindowVisible(pid) {
  if (!isWindows()) return true;
  const script = [
    "Add-Type -TypeDefinition @'",
    "using System; using System.Runtime.InteropServices;",
    "public static class EnhancedMpvWindowProbe {",
    "  delegate bool EnumWindowsProc(IntPtr hwnd, IntPtr lParam);",
    "  [DllImport(\"user32.dll\")] static extern bool EnumWindows(EnumWindowsProc callback, IntPtr lParam);",
    "  [DllImport(\"user32.dll\")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);",
    "  [DllImport(\"user32.dll\")] static extern bool IsWindowVisible(IntPtr hwnd);",
    "  [DllImport(\"user32.dll\")] static extern bool IsIconic(IntPtr hwnd);",
    "  public static bool HasVisibleWindow(uint wantedPid) { bool found = false; EnumWindows((hwnd, unused) => { uint pid; GetWindowThreadProcessId(hwnd, out pid); if (pid == wantedPid && IsWindowVisible(hwnd) && !IsIconic(hwnd)) { found = true; return false; } return true; }, IntPtr.Zero); return found; }",
    "}",
    "'@; if ([EnhancedMpvWindowProbe]::HasVisibleWindow(" + Number(pid) + ")) { exit 0 } else { exit 1 }",
  ].join("\n");
  try {
    const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
      windowsHide: true,
      timeout: 3000,
    });
    return result.status === 0;
  } catch {
    return false;
  }
}

async function closeHiddenPlayer(state, deps = {}) {
  const ipcSend = deps.sendIpc || sendIpc;
  try {
    await ipcSend(["quit"], state.pipe, 500);
  } catch {
    // A hidden player may not answer IPC; terminate only its recorded mpv PID.
  }
  const alive = deps.isProcessAlive || isProcessAlive;
  for (let attempt = 0; attempt < 5; attempt++) {
    if (!alive(state.pid)) return;
    await sleep(100);
  }
  try {
    if (isWindows()) {
      spawnSync("taskkill", ["/F", "/T", "/PID", String(state.pid)], { windowsHide: true, timeout: 3000 });
    } else {
      process.kill(state.pid, "SIGKILL");
    }
  } catch {
    // The process may have exited between the liveness check and the kill.
  }
}

async function raisePlayerWindow(pipe, deps = {}) {
  const ipcSend = deps.sendIpc || sendIpc;
  try {
    await ipcSend(["script-message", "bring-to-front"], pipe, 300);
    const ontop = await ipcSend(["get_property", "ontop"], pipe, 300);
    if (ontop && ontop.error === "success" && ontop.data === false) {
      await ipcSend(["set_property", "ontop", true], pipe, 300);
      await ipcSend(["set_property", "ontop", false], pipe, 300);
    }
  } catch {
    // Best effort: the window is visible, just possibly behind another app.
  }
}

// YouTube exposes up to 16 timedtext renditions. A click arrives through a
// one-shot sendNativeMessage launch, and the host exits as soon as that reply is
// written, so only sidecars passed on mpv's command line survive. Rank the
// user's languages first, fetch a small slice before the spawn, and let only a
// genuinely slow host fall back to the post-load IPC attach.
const THIN_SUBTITLE_LIMIT = 3;
const THIN_SUBTITLE_BUDGET_MS = 1500;

// One greppable line per thin (page-URL) launch: did the click find a warm
// entry, did it wait on an in-flight prewarm, and how long the resolve took.
function formatThinResolveLog(resolved, resolveMs) {
  const ms = Number.isFinite(Number(resolveMs)) && Number(resolveMs) > 0 ? Math.round(Number(resolveMs)) : 0;
  const source = resolved || {};
  return "thin resolve cacheHit=" + Boolean(source.cacheHit) + " ytdl=" + Boolean(source.useYtdl) +
    " inFlightWaited=" + Boolean(source.inFlightWaited) + " resolve_ms=" + ms;
}

async function launchThin(msg, deps = {}) {
  if (!msg || typeof msg !== "object" || !isSafeUrl(msg.url)) {
    return { ok: false, error: "Rejected URL", code: "BAD_URL", command: [] };
  }
  const cfgReader = deps.readConfig || readConfig;
  const cfg = cfgReader();
  const spawnFn = deps.spawn || spawn;
  const cacheResolver = deps.resolveLaunchSource || resolveCache.resolveLaunchSource;
  const queue = msg.mode === "queue" || msg.action === "queue";
  const newWindow = !queue && NEW_WINDOW_MODES.has(String(cfg.launchMode || "replace").toLowerCase());
  // A plan fallback must own a fresh player: attaching to the recorded
  // instance turns the launch into a loadfile handoff whose host can exit code 0
  // while the recorded player keeps running, which reads as "ended".
  const reusePlayer = msg.noReuse !== true && msg.reuse !== false;
  const registryFile = players.registryPath(deps);
  const launchNumber = ++launchSeq;
  const ipcPipe = resolveCache.uniqueIpcPipe(process.pid, launchNumber);
  const launchId = "thin-" + process.pid + "-" + launchNumber;

  let resolved;
  let resolveStartedAt = 0;
  try {
    const cacheOptions = { ...(deps.cacheOptions || {}) };
    if (cacheOptions.ytdlpUnpackedDir === undefined) cacheOptions.ytdlpUnpackedDir = cfg.ytdlpUnpackedDir;
    // A click that lands while a prewarm worker is still running must not
    // inherit the worker's full 20 s in-flight wait: 1.5 s is enough for a
    // resolve that is already nearly done, and a cold click spawns immediately.
    if (cacheOptions.inFlightWaitMs === undefined) cacheOptions.inFlightWaitMs = 1500;
    resolveStartedAt = Date.now();
    resolved = await cacheResolver(msg, cacheOptions);
  } catch {
    resolved = {
      videoId: resolveCache.extractVideoId(msg.url),
      playUrl: msg.url,
      audioUrl: null,
      headersPayload: {},
      title: msg.title || "",
      duration: Number(msg.duration) || 0,
      useYtdl: true,
      cacheHit: false,
      inFlightWaited: false,
    };
  }

  if (resolved.videoId) {
    appendLaunchLog("[" + new Date().toISOString() + "] " +
      formatThinResolveLog(resolved, resolveStartedAt ? Date.now() - resolveStartedAt : 0));
  }

  // Sidecar subtitles are materialized before the launch so a fresh player can
  // carry --sub-file and a reused one can sub-add them after loadfile.
  // A warm YouTube cache hit carries the caption tracks captured with the
  // prewarmed media URL, so the fast direct-URL launch keeps automatic
  // English subtitles without making mpv re-run yt-dlp.
  const candidateSubtitles = Array.isArray(msg.subtitles) && msg.subtitles.length
    ? msg.subtitles
    : (Array.isArray(resolved.subtitles) ? resolved.subtitles : []);
  const thinPreferred = preferredSubLangSet({ prefs: { subtitleLangs: cfg.subtitleLangs } });
  const pendingSubtitles = candidateSubtitles
    .filter((sub) => sub && typeof sub.url === "string" && sub.url)
    .slice()
    .sort((a, b) => subtitleRank(a, thinPreferred) - subtitleRank(b, thinPreferred))
    .slice(0, THIN_SUBTITLE_LIMIT);
  let subtitleFiles = [];
  let subtitlePromise = null;
  const subtitleSkips = [];
  if (pendingSubtitles.length) {
    // The launch log is the only evidence a maintainer has when captions go
    // missing, so every skipped sidecar reports a fixed reason token.
    const logThin = deps.appendLaunchLog || appendLaunchLog;
    const logLine = (text) => {
      try {
        logThin(text);
      } catch {
        // never block playback on logging
      }
    };
    // Fetching sidecars normally takes a few dozen ms. The budget is deliberately
    // larger than a click: a file that misses it can only be sub-add'ed over IPC
    // later, and on a one-shot launch the host has already exited by then.
    subtitlePromise = Promise.resolve()
      .then(() => (deps.materializeSubtitles || materializeSubtitles)({
        subtitles: pendingSubtitles,
        headers: msg.headers,
        onSkip: (reason) => subtitleSkips.push(String(reason)),
      }))
      .then((files) => (Array.isArray(files) ? files : []))
      .catch(() => []);
    // This timer must stay ref'd: Promise.race against an unref'd timer can
    // leave the event loop empty mid-await (no other ref'd handle), which ends
    // the process with "Promise resolution is still pending".
    let raceTimer = null;
    const raced = await Promise.race([
      subtitlePromise,
      new Promise((resolve) => {
        raceTimer = setTimeout(() => resolve(null), THIN_SUBTITLE_BUDGET_MS);
      }),
    ]).finally(() => {
      if (raceTimer) clearTimeout(raceTimer);
    });
    if (raced === null) {
      void (async () => {
        try {
          const files = await subtitlePromise;
          logLine("subtitle-sidecar late: " + files.length + " of " + pendingSubtitles.length);
          if (!files.length) return;
          await waitForPlanIpc(ipcPipe, { ...deps, ipcWaitMs: 2500 });
          // ytdl_hook init can outlast the subtitle budget: sub-add before
          // file-loaded is dropped, so wait for the track list to exist.
          await waitForPlanFileLoaded(ipcPipe, { ...deps, fileLoadedWaitMs: 6000 });
          await attachSubtitleFiles(files, ipcPipe, deps);
        } catch {
          // Late subtitles are a nicety; playback already started without them.
        }
      })();
    } else {
      subtitleFiles = raced;
      const skipCounts = new Map();
      for (const reason of subtitleSkips) skipCounts.set(reason, (skipCounts.get(reason) || 0) + 1);
      for (const [reason, count] of skipCounts) {
        logLine("subtitle-sidecar skipped: " + reason + " x" + count);
      }
      // A warm hit launches the direct media URL with ytdl=no, so captions come
      // only from these sidecars. If every download failed (for example a
      // throttled timedtext reply), mpv would play with no subtitles at all;
      // hand the page URL back to ytdl_hook, which resolves captions itself.
      if (!raced.length && resolved.cacheHit && resolved.useYtdl === false
        && pendingSubtitles.length && msg.url) {
        resolved = {
          ...resolved,
          playUrl: msg.url,
          audioUrl: null,
          headersPayload: {},
          useYtdl: true,
        };
        logLine("subtitle-fallback: ytdl_hook (0 of " + pendingSubtitles.length + " sidecars)");
      }
    }
  }

  const startTime = msg.start !== undefined ? msg.start : msg.startTime;
  const args = resolveCache.buildLaunchArgs({
    playUrl: resolved.playUrl,
    audioUrl: resolved.audioUrl,
    headersPayload: resolved.headersPayload,
    title: resolved.title,
    startTime,
    duration: resolved.duration,
    startTimeSource: msg.startTimeSource,
    useYtdl: resolved.useYtdl,
    ytdlFormat: resolveYtdlFormat(msg, cfg),
    ytdlExtractorArgs: msg.ytdlExtractorArgs !== undefined ? msg.ytdlExtractorArgs : cfg.ytdlExtractorArgs,
    subtitleLangs: cfg.subtitleLangs,
    cacheDir: deps.cacheOptions && deps.cacheOptions.cacheDir,
    ipcPipe,
    profile: msg.profile || msg.mpvProfile || "",
    configDir: msg.configDir || "",
    readaheadRamp: cfg.readaheadRamp === true,
    startReadaheadSecs: cfg.startReadaheadSecs,
    ytdlPath: planYtdlPath(cfg, deps),
    ytdlpUnpackedDir: cfg.ytdlpUnpackedDir,
    subtitleFiles,
  });

  // One lock covers "choose a player, retire the rest, spawn and record" so two
  // launches cannot both spawn (or both attach to) the same window.
  const outcome = await players.withLock(registryFile, async () => {
    const registry = players.readRegistry(registryFile);
    const recorded = reusePlayer && !newWindow ? players.newestLive(registry, deps) : null;
    if (recorded) {
      if (await livePlayerState(recorded, deps)) {
        const isVisible = deps.isPlayerWindowVisible || playerWindowVisible;
        if (isVisible(recorded.pid)) {
          const ipcLoader = deps.loadFileIpc || loadFileIpc;
          try {
            await ipcLoader(resolved.playUrl, queue ? "append" : "replace", startTime, recorded.pipe, {
              duration: resolved.duration,
              startTimeSource: msg.startTimeSource,
              title: resolved.title,
              options: loadfilePlan(args).options,
            });
            if (!queue) {
              await raisePlayerWindow(recorded.pipe, deps);
              players.updateLaunch(registry, recorded.id, { pageUrl: pageUrlForState(msg.url) });
              players.writeRegistry(registryFile, registry);
              if (subtitleFiles.length) {
                await waitForPlanFileLoaded(recorded.pipe, { ...deps, fileLoadedWaitMs: 6000 });
                await attachSubtitleFiles(subtitleFiles, recorded.pipe, deps);
              } else if (subtitlePromise) {
                // Same wait as a fresh spawn, but on the reused player's pipe.
                // This is awaited on purpose: a one-shot launch exits the host
                // right after the reply, so a background attach would die first.
                const reusePipe = recorded.pipe;
                try {
                  const files = await subtitlePromise;
                  if (files.length) {
                    await waitForPlanFileLoaded(reusePipe, { ...deps, fileLoadedWaitMs: 6000 });
                    await attachSubtitleFiles(files, reusePipe, deps);
                  }
                } catch {
                  // Late subtitles are a nicety; playback already started.
                }
              }
            }
            return {
              ok: true,
              error: null,
              code: "OK",
              pid: recorded.pid,
              ipcPipe: recorded.pipe,
              reused: true,
              queued: queue,
              cacheHit: Boolean(resolved.cacheHit),
              ytdl: Boolean(resolved.useYtdl),
              inFlightWaited: Boolean(resolved.inFlightWaited),
              command: [],
            };
          } catch (err) {
            appendLaunchLog("[" + new Date().toISOString() + "] player reuse failed, spawning a new window: " +
              String((err && err.message) || err));
          }
        } else {
          await (deps.closeHiddenPlayer || closeHiddenPlayer)(recorded, deps);
        }
      }
      players.removeLaunch(registry, recorded.id);
    }

    // Retire every recorded player this launch is not deliberately keeping.
    // launchMode "new" keeps the existing window by design. The retire runs
    // beside the spawn (and is awaited right after it) so the user does not wait
    // out a taskkill timeout on a dead screen.
    const retireTask = players.retireAll(registry, {
      ...deps,
      keepIds: newWindow ? registry.launches.map((entry) => entry.id) : [],
    });

    const mpvFinder = deps.findMpv || findMpv;
    const mpvBin = mpvFinder();
    if (!mpvBin) {
      await retireTask.catch(() => {});
      players.writeRegistry(registryFile, registry);
      return { ok: false, error: "mpv was not found on PATH", code: "MPV_NOT_FOUND", command: [] };
    }

    let child;
    try {
      child = spawnFn(mpvBin, args, {
        detached: true,
        stdio: "ignore",
        windowsHide: false,
        shell: false,
        env: process.env,
      });
    } catch (err) {
      await retireTask.catch(() => {});
      players.writeRegistry(registryFile, registry);
      return {
        ok: false,
        error: String((err && err.message) || err),
        code: "LAUNCH_FAILED",
        ipcPipe,
        command: publicCommand(mpvBin, args),
      };
    }
    await retireTask.catch(() => {});
    if (typeof child.unref === "function") {
      child.unref();
    }
    if (Number.isInteger(child.pid) && child.pid > 0) {
      players.recordLaunch(registry, {
        id: launchId,
        pid: child.pid,
        pipe: ipcPipe,
        kind: "thin",
        pageUrl: pageUrlForState(msg.url),
        startedAt: new Date().toISOString(),
      });
    }
    players.writeRegistry(registryFile, registry);
    return {
      ok: true,
      error: null,
      code: "OK",
      pid: child.pid || null,
      ipcPipe,
      reused: false,
      queued: queue,
      cacheHit: Boolean(resolved.cacheHit),
      ytdl: Boolean(resolved.useYtdl),
      inFlightWaited: Boolean(resolved.inFlightWaited),
      command: publicCommand(mpvBin, args),
    };
  }, deps);
  return outcome;
}

// Card S4a: launch-port path. The ladder is loaded as an mpv playlist with
// per-entry options, the host stays alive while mpv runs, and lifecycle events
// are framed on stdout for the extension's connectNative port.
const PLAN_IPC_TIMEOUT_MS = 5000;
const PLAN_EVENT_PREFIX = "ENHANCED_EVENT ";
// A load failure can leave mpv momentarily idle between ladder rungs. Give
// stream-controller.lua time to advance before treating idle as "ladder over".
const PLAN_IDLE_QUIT_GRACE_MS = 1500;
const PLAN_STDERR_MAX_LINES = 8;
// Split audio is attached only after video playback starts; this bounds how long
// that background attach may wait for a first frame.
const PLAN_AUDIO_WAIT_MS = 5000;
// A plan player that is alive but never renders a frame must not hold the
// launch port open; after this deadline the host retries via launchThin.
const PLAN_NO_FRAME_TIMEOUT_MS = 12000;

// Telemetry labels are a fixed shape (a short lowercase word, optionally one
// short token such as "exit 1" or "no frame"). Anything else, such as a stderr
// fragment that could carry a URL, becomes "other".
function sanitizeTelemetryLabel(value) {
  if (typeof value !== "string" || !value) return "";
  const label = value.toLowerCase().trim();
  return /^[a-z][a-z0-9-]{0,23}(?: [a-z0-9-]{1,12})?$/.test(label) ? label : "other";
}
// Before the thin fallback spawns, the planned player is killed and given this
// long to actually exit, so its force-window=immediate window cannot linger
// beside the new player (FebBox left pid 13384 dark on screen).
const PLAN_RETIRE_TIMEOUT_MS = 1500;
// A standby pipe that does not answer a pid query within this window is not
// worth waiting for: a cold mpv spawn answers in about the same time.
const STANDBY_REUSE_TIMEOUT_MS = 400;
const STALL = Symbol("plan-no-frame");

// Verified-Primary Contract: a synthesized master is a temporary local file in
// os.tmpdir(). Keep every file this host creates in one registry so a process
// exit or a retired planned player removes it even if the TTL timer never runs.
const synthesizedMasterFiles = new Set();
let synthesizedMasterExitHookInstalled = false;

function unlinkSynthesizedMaster(localPath) {
  try { fs.unlinkSync(localPath); } catch { /* already gone */ }
}

function cleanupSynthesizedMasters() {
  for (const localPath of synthesizedMasterFiles) unlinkSynthesizedMaster(localPath);
  synthesizedMasterFiles.clear();
}

function registerSynthesizedMasterCleanup(localPath, ttlMs) {
  const safe = synthesizedMasterPath(localPath);
  if (!safe) return "";
  synthesizedMasterFiles.add(safe);
  if (!synthesizedMasterExitHookInstalled) {
    synthesizedMasterExitHookInstalled = true;
    process.once("exit", cleanupSynthesizedMasters);
  }
  const ttl = Number(ttlMs);
  if (Number.isFinite(ttl) && ttl > 0) {
    const timer = setTimeout(() => {
      synthesizedMasterFiles.delete(safe);
      unlinkSynthesizedMaster(safe);
    }, ttl);
    if (typeof timer.unref === "function") timer.unref();
  }
  return safe;
}

function releaseSynthesizedMasters(localPaths) {
  for (const localPath of (Array.isArray(localPaths) ? localPaths : [localPaths])) {
    const safe = synthesizedMasterPath(localPath);
    if (!safe) continue;
    synthesizedMasterFiles.delete(safe);
    unlinkSynthesizedMaster(safe);
  }
}

function isSynthesizedEntry(entry) {
  return String((entry && entry.kind) || "").toLowerCase() === "hls-synthesized";
}

function synthesizedMasterPathsForPlan(plan) {
  const entries = [plan && plan.primary, ...((plan && plan.fallbacks) || [])];
  return entries
    .filter(isSynthesizedEntry)
    .map((entry) => entry.localPath || entry.url)
    .filter(Boolean);
}

// A generated master is a local file this host owns, so pointing its variant
// URI at a relay is a rewrite rather than a re-synthesis. Returns false when the
// file never referenced the source (nothing was changed).
function rewriteSynthesizedMasterUri(localPath, fromUrl, toUrl) {
  try {
    const before = fs.readFileSync(localPath, "utf8");
    const lines = before.split(/\r?\n/);
    let replaced = false;
    const next = lines.map((line) => {
      if (line.trim() !== fromUrl) return line;
      replaced = true;
      return toUrl;
    });
    if (!replaced) return false;
    fs.writeFileSync(localPath, next.join("\n"), "utf8");
    return true;
  } catch {
    return false;
  }
}

// A pending deadline must never keep the host process (and the launch port)
// alive on its own.
function sleepUnref(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, Math.max(0, ms));
    if (timer.unref) timer.unref();
  });
}

// Polls that a caller awaits are in-flight work: they must keep the event loop
// alive until they settle. Unref'ing these waits let Node drain the loop while
// a launch (or its test) was still awaiting the poll, which surfaced as
// "Promise resolution is still pending" and cancelled tests on Node 20 CI.
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

// mpv stderr can contain signed URLs and header values. Keep only the error
// text that explains a failed load, with credentials and URLs removed.
function redactMpvStderr(text) {
  return String(text || "")
    .replace(/https?:\/\/[^\s"'<>]+/gi, "[url]")
    .replace(/(cookie|authorization|token|signature|key|secret)=[^\s,;]+/gi, "$1=[redacted]")
    .replace(/([?&][^=&\s]*(?:key|token|sig|sign|auth|secret)[^=&\s]*=)[^&\s]+/gi, "$1[redacted]")
    .replace(/[\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 600);
}

function isHlsEntry(entry) {
  const kind = String((entry && entry.kind) || "").toLowerCase();
  return kind === "hls-media" || kind === "hls-master" || kind === "hls-synthesized";
}

function planEntryStartSeconds(entry) {
  const start = Number(entry && entry.start);
  return Number.isFinite(start) && start > 0 ? start : 0;
}

// A per-file --http-header-fields list replaces the process-wide one installed
// by planLaunchArgs for that file only (mpv 0.42: the file's requests carried
// the per-file list, not the global one). The promoted Origin lives in that
// global list so audio-add / sub-add sub-demuxers inherit it, so a rung that
// still has fields of its own must repeat Origin here, or every request for
// that file — nested HLS segments included — loses it. Referer and User-Agent
// use --referrer / --user-agent and are unaffected by this list.
function perFileHeaderFields(headers) {
  const origin = headers.map.get("origin");
  if (!origin || !headers.fields || !headers.promoted.includes("origin")) return headers.fields;
  return joinHeaderFields([origin.name + ": " + origin.value, ...headers.lines]);
}

// mpv shows this string in its title bar and OSC instead of the temp
// enhanced-mpv-<hex>.m3u8 name. Clamp it: a page title must never carry
// newlines, control characters or a path-looking string into the command line.
function sanitizeTitle(value) {
  const clean = String(value == null ? "" : value)
    // eslint-disable-next-line no-control-regex -- control characters are exactly what must be stripped
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return clean.slice(0, 200);
}

function planEntryOptions(entry, cfg = null, promote = [], promotedValues = null) {
  // One header truth: the same builder the probe and the thin launcher use.
  // Promoted names are installed once as global flags and left out here, unless
  // this rung carries a different value (then it keeps its own per-file copy).
  const headers = launchHeaders(entry, { promote, promotedValues });
  const startSeconds = planEntryStartSeconds(entry);
  // A ladder rung's loadfile happens before the HLS proxy playlist has a
  // duration, so an entry-level start is dropped. launchPlanned seeks over IPC
  // once file-loaded has given mpv the manifest duration.
  const deferHlsStart = startSeconds > 0 && isHlsEntry(entry);
  // Only a page-URL rung is meant for mpv's ytdl_hook; direct HLS/MP4 rungs
  // must not be re-resolved by ytdl_hook (it rejects m3u8_proxy-style URLs).
  const pageEntry = String((entry && entry.kind) || "").toLowerCase() === "page";
  const options = {
    // Every value must be a string: mpv rejects a JSON array with "invalid
    // parameter" and refuses the whole loadfile, so the header list uses the
    // same escaped, comma-joined form as the CLI.
    ytdl: pageEntry ? "yes" : "no",
    "resume-playback": "no",
    start: startSeconds > 0 && !deferHlsStart ? "+" + String(startSeconds) : "none",
  };
  const rampStart = readaheadRampSeconds(cfg);
  if (rampStart) options["demuxer-readahead-secs"] = rampStart;
  const fields = perFileHeaderFields(headers);
  if (fields) options["http-header-fields"] = fields;
  // A planned launch opens a signed manifest or an os.tmpdir() master, so mpv
  // would caption the window with that URL/file name. Carry the page title.
  const title = sanitizeTitle(entry && entry.title);
  if (title) options["force-media-title"] = title;
  // Split audio is attached with audio-add after file-loaded. Passing
  // audio-files here as well makes mpv open the external HLS audio playlist a
  // second time and can fail the loadfile.
  return options;
}

// The HLS start seek is best effort and now runs behind "started": a manifest
// that never reports a duration must cost 2.5 s at most after file-loaded, not
// the 4 s it used to add to every dead rung before the launch was even reported.
const PLAN_HLS_DURATION_TIMEOUT_MS = 2500;
const PLAN_HLS_DURATION_POLL_MS = 100;

// Apply an HLS start timestamp only after the manifest duration is known:
// mpv parses the nested proxy playlist during file-loaded, and a seek issued
// from the loadfile options is discarded before that point. Polling duration
// over IPC is the file-loaded signal; a live stream that never reports one is
// left at its live edge.
async function seekPlannedHlsStart(entry, target, deps = {}) {
  const start = planEntryStartSeconds(entry);
  if (!start || !isHlsEntry(entry)) return { sought: false, reason: "not-needed" };
  const ipcSend = deps.sendIpc || sendIpc;
  const waitMs = Number.isFinite(Number(deps.hlsDurationWaitMs))
    ? Math.max(0, Number(deps.hlsDurationWaitMs)) : PLAN_HLS_DURATION_TIMEOUT_MS;
  const pollMs = Math.max(10, Number(deps.hlsDurationPollMs) || PLAN_HLS_DURATION_POLL_MS);
  const deadline = Date.now() + waitMs;
  let wait = Math.min(75, pollMs);
  let duration = 0;
  for (;;) {
    try {
      const reply = await ipcSend(["get_property", "duration"], target, 500);
      duration = Number(reply && reply.data);
    } catch {
      duration = 0;
    }
    if (Number.isFinite(duration) && duration > 0) break;
    if (Date.now() >= deadline) return { sought: false, reason: "duration-unknown" };
    await sleep(wait);
    wait = Math.min(wait * 2, 300);
  }
  if (start >= duration) return { sought: false, reason: "past-end", duration };
  try {
    const reply = await ipcSend(["seek", start, "absolute+exact"], target, 900);
    return { sought: Boolean(reply && reply.error === "success"), duration };
  } catch {
    return { sought: false, reason: "seek-failed", duration };
  }
}


// Card O5-3a: the planned player spawns yt-dlp through ytdl_hook for page
// rungs, so hand it the same binary the host resolved. A bare "yt-dlp" is the
// hook's default and is left out; stream-controller-ladder=1 always stays.
function planYtdlPath(cfg, deps = {}) {
  const resolveBin = deps.resolveYtDlpBinary || resolveCache.resolveYtDlpBinary;
  try {
    return resolveBin({
      unpackedDir: cfg && cfg.ytdlpUnpackedDir,
      env: deps.env,
      platform: deps.platform,
      existsSync: deps.existsSync,
    });
  } catch {
    return "";
  }
}

// A page-URL launch is resolved by mpv's ytdl_hook, so the caption options must
// reach yt-dlp there too: mpv.conf carries a copy, but a CLI value replaces it
// and keeps an older config from silently disabling write-subs.
function planYtdlRawOptions(cfg, entry) {
  const kind = String((entry && entry.kind) || "").toLowerCase();
  const url = String((entry && entry.url) || "");
  if (kind !== "page" && !ytdlSupported(url)) return "";
  return buildYtdlRawOptions({
    subtitleLangs: (cfg && cfg.subtitleLangs) || "",
    extractorArgs: cfg && cfg.ytdlExtractorArgs,
  });
}

function planLaunchArgs(ipcPipe, extraArgs = [], primary = null, cfg = null, deps = {}) {
  const rampStart = readaheadRampSeconds(cfg);
  const scriptOpts = buildScriptOptsValue({ ladder: true, ytdlPath: planYtdlPath(cfg, deps) });
  const slangs = String((cfg && cfg.subtitleLangs) || "").trim();
  const ytdlRawOptions = planYtdlRawOptions(cfg, primary);
  return [
    "--force-window=immediate",
    // --no-terminal suppresses every mpv log line on Windows (mpv.exe writes
    // its terminal log to the piped stdout, not stderr), so a failed launch
    // reported stderrTail: []. Keep the terminal writer on, strip colour and
    // the status line, and let the host capture error lines from either pipe.
    "--terminal=yes",
    "--no-msg-color",
    "--term-status-msg=",
    // The whole ladder is passed on the command line (see the spawn below), so
    // mpv has a file before the first IPC command and a next entry if the
    // primary is rejected. idle=yes keeps a rejected rung from ending the whole
    // playlist: with idle=no a 403 primary exits mpv in ~100 ms and fails the
    // launch. A finished session is quit by the host poll, which reports
    // code 0 / cause quit instead of the failed rung's exit code.
    "--idle=yes",
    "--input-ipc-server=" + ipcPipe,
    "--sid=auto",
    "--sub-auto=fuzzy",
    // Process-wide, not per-file: mpv.conf enables resume-playback, and a
    // planned launch always carries its own start (or none), so a watch-later
    // remembered position must never override the rung it is playing.
    "--resume-playback=no",
    ...(slangs ? ["--slang=" + slangs] : []),
    ...(ytdlRawOptions ? ["--ytdl-raw-options=" + ytdlRawOptions] : []),
    "--script-opts=" + scriptOpts,
    ...(rampStart ? ["--demuxer-readahead-secs=" + rampStart] : []),
    "--msg-level=ffmpeg=error,demux=error,cplayer=warn",
    // rw_timeout/reconnect bound a stalled CDN read; allowed_extensions=ALL
    // accepts disguised HLS segments on every site, not just known proxies.
    // Append one pair per flag: a plain --demuxer-lavf-o= replaces mpv.conf's
    // http_persistent/fflags list, and a comma-packed -append value is kept as
    // one unparsed item.
    ...LAVF_IO_OPTION_LIST.map((option) => "--demuxer-lavf-o-append=" + option),
    // A synthesized master is a local playlist whose child playlists and
    // segments are remote. mpv refuses that shape unless unsafe playlists are
    // allowed, and ffmpeg needs both file (the master) and http(s) (its
    // children) in the protocol whitelist. cache-pause-initial=no and
    // http_persistent=1 keep Keyframe 1 immediate and reuse TLS connections.
    ...(isSynthesizedEntry(primary) ? [
      "--load-unsafe-playlists=yes",
      "--cache-pause-initial=no",
      "--demuxer-lavf-o-append=http_persistent=1",
      "--demuxer-lavf-o-append=protocol_whitelist=file,http,https,tcp,tls,crypto",
    ] : []),
    // Promoted headers are installed exactly once here and removed from every
    // per-file list, so mpv never sends a duplicate Referer/User-Agent.
    ...globalHeaderArgs(primary, deps.promote || []),
    ...(Array.isArray(extraArgs) ? extraArgs.filter((a) => typeof a === "string" && !a.includes("\0")) : []),
  ];
}

// Only these options belong in the spawn-time per-file group. mpv 0.42 accepts
// other option names inside --{ ... --} without an error, but they are not
// file-local, so they either leak into every file or are silently dropped; a
// spawn-time group is also the wrong place for anything the whole session needs
// (headers, readahead, resume), which planLaunchArgs installs once.
const PRIMARY_GROUP_OPTIONS = new Set(["start", "ytdl", "force-media-title", "http-header-fields"]);

// mpv applies a per-file option group (--{ ... --}) only to the files passed
// inside it, so the primary URL must sit between the markers: with the URL after
// --}, mpv discards every option in the group (mpv 0.42: --start=7 and
// --force-media-title=GROUPED were ignored, and took effect once the URL moved
// inside). Passing the rungs at spawn time is also what keeps a rejected entry
// from ending the session: the next one is already in the playlist.
function planPrimaryArgs(entry, cfg = null, promote = [], promotedValues = null) {
  if (!entry || !entry.url) return [];
  const options = planEntryOptions(entry, cfg, promote, promotedValues);
  const flags = [];
  for (const [key, value] of Object.entries(options)) {
    if (!PRIMARY_GROUP_OPTIONS.has(key)) continue;
    flags.push("--" + key + "=" + value);
  }
  return ["--{", entry.url, ...flags, "--}"];
}

async function waitForPlanIpc(target, deps = {}) {
  const injected = deps.ipcSession && typeof deps.ipcSession.send === "function"
    ? (command, _target, timeoutMs) => deps.ipcSession.send(command, timeoutMs)
    : null;
  const ipcSend = deps.sendIpc || injected || sendIpc;
  const waitMs = Number.isFinite(Number(deps.ipcWaitMs))
    ? Math.max(0, Number(deps.ipcWaitMs)) : PLAN_IPC_TIMEOUT_MS;
  const pollMs = Math.max(10, Number(deps.pollMs) || 75);
  const deadline = Date.now() + waitMs;
  let wait = Math.min(75, pollMs);
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      await ipcSend(["get_property", "idle-active"], target, 600);
      return;
    } catch (error) {
      lastError = error;
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await sleep(Math.min(wait, remaining));
      wait = Math.min(wait * 2, 300);
    }
  }
  throw lastError || new Error("mpv IPC did not become ready");
}

// sub-add must land after file-loaded: the primary's track list (and sid=auto)
// only exists once the file is open, and an add issued during the load can be
// ignored, which reads as "no subtitles". Bounded, best effort, never fatal.
// Cold HLS opens can take ~6 s, so wait up to 9 s for file-loaded before
// letting seek/sub-add time out early; the Lua pre-load stall (4.5 s) fails a
// dead rung over in parallel.
const PLAN_FILE_LOADED_TIMEOUT_MS = 9000;
const PLAN_FILE_LOADED_POLL_MS = 50;

async function waitForPlanFileLoaded(target, deps = {}) {
  const ipcSend = deps.sendIpc || sendIpc;
  const waitMs = Number.isFinite(Number(deps.fileLoadedWaitMs))
    ? Math.max(0, Number(deps.fileLoadedWaitMs)) : PLAN_FILE_LOADED_TIMEOUT_MS;
  const pollMs = Math.max(10, Number(deps.fileLoadedPollMs) || PLAN_FILE_LOADED_POLL_MS);
  const deadline = Date.now() + waitMs;
  let wait = Math.min(75, pollMs);
  for (;;) {
    try {
      // `file-loaded` is an mpv *event*, not a property: get_property answered
      // "property not found" and this wait exited on the first poll, so sub-add
      // fired into an empty track list. idle-active=false plus a filename is the
      // readable equivalent of the same moment.
      const idle = await ipcSend(["get_property", "idle-active"], target, 500);
      if (idle && idle.error && idle.error !== "success") return false;
      if (idle && idle.data === false) {
        const file = await ipcSend(["get_property", "filename"], target, 500);
        if (file && typeof file.data === "string" && file.data.length > 0) return true;
      }
    } catch {
      return false;
    }
    if (Date.now() >= deadline) return false;
    await sleep(wait);
    wait = Math.min(wait * 2, 300);
  }
}

// JSON-IPC writes are independently framed, so independent sub-add calls can
// overlap. Four at a time keeps the pipe busy without flooding mpv.
async function mapPool(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const k = next++;
      out[k] = await fn(items[k], k);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

// Planned subtitle materialization is bounded: a page can expose dozens of
// renditions (and duplicates), but only a handful are ever shown. Prepare at
// most 16 while mpv starts, attach at most 8, and rank the user's languages
// first so the cap never drops the track they asked for.
const MAX_MATERIALIZE_SUBTITLES = 16;
const MAX_ATTACHED_SUBTITLES = 8;

// Sidecar metadata is often "und" even when the text is not. Read the first
// cues, strip timestamps/tags/numbers, and classify by script first, then by
// common words. Only a clear winner is reported so a stray line is not labelled.
function detectSubtitleLanguage(filePath) {
  try {
    const fd = fs.openSync(filePath, "r");
    let raw = "";
    try {
      const buf = Buffer.alloc(2048);
      const read = fs.readSync(fd, buf, 0, 2048, 0);
      raw = buf.slice(0, read).toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
    const text = raw
      .replace(/\d{1,2}:\d{2}:\d{2}[,.]\d{3}\s*-->\s*\d{1,2}:\d{2}:\d{2}[,.]\d{3}/g, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/\b\d+\b/g, " ");
    if (/[\u3040-\u30ff]/.test(text)) return "ja";
    if (/[\uac00-\ud7af]/.test(text)) return "ko";
    if (/[\u4e00-\u9fff]/.test(text)) return "zh";
    if (/[\u0400-\u04ff]/.test(text)) return "ru";
    if (/[\u0600-\u06ff]/.test(text)) return "ar";
    const lower = text.toLowerCase();
    const patterns = {
      en: /\b(?:the|and|you|that|was|for|are|with|this|have|not|what)\b/g,
      es: /\b(?:que|los|las|una|por|con|para|como|pero|est[aá]|eso|sobre)\b/g,
      fr: /\b(?:les|des|une|que|est|pour|dans|pas|vous|nous|avec|sur)\b/g,
      de: /\b(?:der|die|das|und|ist|nicht|ich|ein|sie|wir|mit|auf)\b/g,
      pt: /\b(?:que|n[ãa]o|uma|para|com|por|mais|como|mas|isso|voc[êe])\b/g,
      it: /\b(?:che|non|una|per|con|sono|come|della|questo|anche)\b/g,
    };
    let bestLang = "und";
    let bestCount = 0;
    let secondCount = 0;
    for (const [lang, re] of Object.entries(patterns)) {
      const hits = (lower.match(re) || []).length;
      if (hits > bestCount) {
        secondCount = bestCount;
        bestCount = hits;
        bestLang = lang;
      } else if (hits > secondCount) {
        secondCount = hits;
      }
    }
    return bestCount >= 2 && bestCount > secondCount ? bestLang : "und";
  } catch {
    return "und";
  }
}

function preferredSubLangSet(msg, deps = {}) {
  const msgPrefs = msg && msg.prefs && msg.prefs.subtitleLangs;
  const cfg = deps.config && typeof deps.config === "object" ? deps.config : null;
  const raw = msgPrefs || deps.subtitleLangs || (cfg && cfg.subtitleLangs) ||
    DEFAULTS.subtitleLangs || "en,en-US,en-GB";
  const set = new Set();
  for (const part of String(raw).split(",")) {
    const clean = part.trim().toLowerCase();
    if (!clean) continue;
    set.add(clean);
    const base = clean.split(/[-_]/)[0];
    if (base) set.add(base);
  }
  return set;
}

// 0 = a language the user asked for, 1 = a known language or label,
// 2 = unlabeled "und". A stable sort keeps the page order inside each rank.
function subtitleRank(sub, preferred) {
  const lang = String((sub && sub.language) || "").toLowerCase();
  const base = lang.split(/[-_]/)[0];
  if (lang && (preferred.has(lang) || preferred.has(base))) return 0;
  if ((lang && lang !== "und") || (sub && sub.label)) return 1;
  return 2;
}

async function preparePlannedSubtitles(msg, subs, deps = {}) {
  if (!Array.isArray(subs) || !subs.length) return [];
  const materialize = deps.materializeSubtitles || materializeSubtitles;
  const preferred = preferredSubLangSet(msg, deps);
  const candidates = subs
    .filter((sub) => sub && sub.url)
    .slice()
    .sort((a, b) => subtitleRank(a, preferred) - subtitleRank(b, preferred))
    .slice(0, MAX_MATERIALIZE_SUBTITLES);
  const materialized = await mapPool(candidates, 4, async (sub) => {
    const files = await materialize({
      subtitles: [sub],
      headers: { ...((msg && msg.headers) || {}), ...((sub && sub.headers) || {}) },
    });
    return (Array.isArray(files) ? files : []).map((file) => {
      let lang = String(sub.language || "").trim();
      if (!lang || lang.toLowerCase() === "und") lang = detectSubtitleLanguage(file);
      return { file, sub: { ...sub, language: lang || "und" } };
    });
  });
  return materialized.flat();
}

// Planned launches load a ladder over IPC, so --sub-file cannot be used. Fetch
// each validated subtitle with the page headers, convert it to UTF-8 SRT and
// attach the local file with sub-add. Header values never enter a log or event.
async function attachPlannedSubtitles(msg, subs, target, deps = {}) {
  if (!Array.isArray(subs) || !subs.length) return [];
  try {
    const ipcSend = deps.sendIpc || sendIpc;
    const preferred = preferredSubLangSet(msg, deps);
    // The planned path starts this promise before the spawn; reuse it instead
    // of materializing every sidecar a second time after file-loaded.
    const prepared = deps.preparedSubsPromise || preparePlannedSubtitles(msg, subs, deps);
    const pending = (await prepared)
      .filter((item) => item && item.file && item.sub)
      .slice()
      .sort((a, b) => subtitleRank(a.sub, preferred) - subtitleRank(b.sub, preferred))
      .slice(0, MAX_ATTACHED_SUBTITLES);
    if (!pending.length) return [];
    const prefSub = pending.find((item) =>
      item.sub.language && String(item.sub.language).toLowerCase() !== "und");
    if (prefSub) {
      await ipcSend(["script-message-to", "smart_sub_manager", "set-sub-pref",
        String(prefSub.sub.language).slice(0, 20)], target, 500).catch(() => {});
    }
    // Attach every file through a small pool: N subs cost ceil(N/4) round trips.
    const attached = [];
    await mapPool(pending, 4, async (item, idx) => {
      const subLang = String(item.sub.language || "und").trim() || "und";
      const subTitle = item.sub.label || (subLang.toLowerCase() !== "und"
        ? subLang.toUpperCase() + " (auto)"
        : "External #" + (idx + 1));
      try {
        await ipcSend(["sub-add", item.file, "auto", subLang, subTitle], target, 900);
        attached.push(item.file);
      } catch { /* a missing sub must not stop playback */ }
    });
    // "auto" only selects a track when nothing else is selected yet, and the
    // track list can settle after the add. Prefer a track in the configured
    // languages; if the player auto-picked some other external track, move it.
    if (attached.length) {
      try {
        const current = await ipcSend(["get_property", "sid"], target, 500);
        const sid = current && current.data;
        const listing = await ipcSend(["get_property", "track-list"], target, 700);
        const tracks = listing && Array.isArray(listing.data) ? listing.data : [];
        const external = tracks.filter((track) => track && track.type === "sub" && track.external);
        const attachedFiles = new Set(attached.map((file) =>
          path.normalize(String(file)).toLowerCase()));
        const isAttached = (track) => {
          const filename = track["external-filename"] || track.externalFilename;
          if (!filename) return true;
          return attachedFiles.has(path.normalize(String(filename)).toLowerCase());
        };
        const wantedTrack = (track) => {
          const lang = String((track && track.lang) || "").toLowerCase();
          const base = lang.split(/[-_]/)[0];
          return Boolean(lang && (preferred.has(lang) || (base && preferred.has(base))));
        };
        const currentTrack = external.find((track) => String(track.id) === String(sid));
        const currentWanted = currentTrack ? wantedTrack(currentTrack) : false;
        if (sid === "no" || sid == null || !currentWanted) {
          const best = external.find((track) => isAttached(track) && wantedTrack(track));
          if (best && best.id !== undefined && String(best.id) !== String(sid)) {
            await ipcSend(["set_property", "sid", best.id], target, 500);
          }
        }
      } catch { /* an unselected track must not fail the launch */ }
    }
    return attached;
  } catch {
    return [];
  }
}

// Split HLS audio: per-file audio-files options do not reliably initialise the
// nested HLS demuxer in mpv 0.42. Once loadfile has been issued, attach each
// paired audio playlist over the same IPC pipe, the way sub-add attaches subs.
// URLs are validated first and never logged; the global header flags already
// installed by planLaunchArgs cover these nested audio requests too.
// With a persistent IPC session the planned-audio hint and every audio-add ride
// in ONE pipelined batchSend write; without one, the same commands fall back to
// serial one-shot IPC round-trips in the same order.
async function attachPlannedAudio(audioFiles, target, deps = {}) {
  if (!Array.isArray(audioFiles) || !audioFiles.length) return [];
  const wanted = audioFiles
    .map((audio) => audio && audio.url)
    .filter((url) => url && isSafeUrl(url));
  if (!wanted.length) return [];
  const hintUrl = deps.plannedAudioHint && isSafeUrl(deps.plannedAudioHint)
    ? deps.plannedAudioHint : wanted[0];
  if (deps.ipcSession && typeof deps.ipcSession.batchSend === "function") {
    let replies;
    try {
      replies = await deps.ipcSession.batchSend([
        ["script-message-to", "stream_controller", "planned-audio", hintUrl],
        ...wanted.map((url) => ["audio-add", url, "select"]),
      ], 2500);
    } catch (error) {
      // Report the reason (redacted, never the URL) into launch diagnostics: a
      // silent failure here is exactly the "video with no sound" symptom.
      if (typeof deps.onAudioError === "function") deps.onAudioError(error);
      return [];
    }
    const attached = [];
    wanted.forEach((url, index) => {
      // batchSend restores the caller's order; index 0 is the hint reply.
      const reply = Array.isArray(replies) ? replies[index + 1] : null;
      if (reply && reply.error && reply.error !== "success") {
        if (typeof deps.onAudioError === "function") {
          deps.onAudioError(new Error(String(reply.error)));
        }
      } else {
        attached.push(url);
      }
    });
    return attached;
  }
  const ipcSend = deps.sendIpc || sendIpc;
  try {
    await ipcSend(["script-message-to", "stream_controller", "planned-audio", hintUrl], target, 400);
  } catch { /* the hint is best effort and must never block the attach */ }
  const attached = [];
  for (const url of wanted) {
    try {
      await ipcSend(["audio-add", url, "select"], target, 2500);
      attached.push(url);
    } catch (error) {
      // Report the reason (redacted, never the URL) into launch diagnostics: a
      // silent failure here is exactly the "video with no sound" symptom.
      if (typeof deps.onAudioError === "function") deps.onAudioError(error);
    }
  }
  return attached;
}

// Hot-attach a paired audio playlist to whichever player the registry says is
// live. There is no second IPC endpoint to guess at any more.
async function attachAudioToPlayer(msg, deps = {}) {
  const url = msg && msg.audioUrl;
  if (!url || !isSafeUrl(url)) {
    return { ok: false, error: "Rejected URL", code: "BAD_URL", command: [] };
  }
  const registryFile = players.registryPath(deps);
  const live = players.newestLive(players.readRegistry(registryFile), {
    isProcessAlive: deps.isProcessAlive || isProcessAlive,
    processLooksLikeMpv: deps.processLooksLikeMpv || processLooksLikeMpv,
  });
  if (!live) {
    return { ok: false, error: "no live player", code: "NO_PLAYER", command: [] };
  }
  try {
    await (deps.sendIpc || sendIpc)(["audio-add", url, "select"], live.pipe, 2500);
    return { ok: true, error: null, code: "OK", pid: live.pid, ipcPipe: live.pipe, command: [] };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err), code: "AUDIO_ATTACH_FAILED", command: [] };
  }
}

// A thin fallback is spawned detached and unref'd. Once launchPlanned returns,
// nothing would keep this native-messaging host (or its port) alive, so the
// port used to close ~13 ms after "started" and the extension recorded a false
// "ended (code 0)" while mpv was still playing. Hold the session until the
// fallback player itself exits, then report the end once.
async function holdFallbackPlayer(fallback, deps = {}) {
  const pid = Number(fallback && fallback.pid);
  if (!fallback || fallback.ok !== true || !Number.isInteger(pid) || pid <= 0) return;
  const alive = deps.isProcessAlive || isProcessAlive;
  const pollMs = Math.max(20, Number(deps.fallbackPollMs) || 1000);
  // This wait is in-flight work: an unref'd timer lets the event loop drain
  // while the host still awaits the fallback (Node 20 CI cancelled the test
  // with "Promise resolution is still pending"). deps.sleep lets tests avoid
  // the real wall-clock poll.
  while (alive(pid)) {
    await (deps.sleep ? deps.sleep(pollMs) : sleep(pollMs));
  }
}

// Card S5: prepare. Spawns a short-lived detached worker that probes the top
// three candidates; the click path then reads only non-secret cache data.
// Bounded standby sequence: one pipe per pre-warmed player, unique per host run.
let standbySeq = 0;

// Lazy prewarm: while the user is actively watching, the extension asks the
// host to have one hidden, idling mpv ready so the next click only needs a
// loadfile over its pipe instead of a cold spawn. Every failure is silent; the
// click still takes the normal launch path.
async function prewarmStandbyPlayer(msg, deps = {}) {
  const cfg = deps.config || readConfig();
  if (cfg.keepWarm === false) return { ok: false, error: null, skipped: "disabled", command: [] };
  if (!msg || msg.prewarmPlayer !== true) return { ok: false, error: null, skipped: "not_requested", command: [] };
  const registryFile = players.registryPath(deps);
  const mpvBin = (deps.findMpv || findMpv)();
  if (!mpvBin) return { ok: false, error: null, skipped: "no_mpv", command: [] };
  const standbyPipe = deps.standbyPipe || resolveCache.uniqueIpcPipe(process.pid, ++standbySeq);
  // A reused standby must be option-identical to a cold spawn: the same subtitle
  // auto-selection and the same lavf fast-start appends, or a warm click would
  // play without subtitles and without the bounded probesize/analyzeduration
  // and the disguised-extension allow-list.
  const slangs = String((cfg && cfg.subtitleLangs) || "").trim();
  let spawnError = null;
  const result = await players.withLock(registryFile, async () => {
    const registry = players.readRegistry(registryFile);
    // Any live player (thin, planned or standby) already serves the next click.
    if (players.newestLive(registry, deps)) return { ok: true, error: null, reused: true, command: [] };
    let child;
    try {
      child = (deps.spawn || spawn)(mpvBin, [
        "--force-window=no",
        "--idle=yes",
        "--no-terminal",
        "--input-ipc-server=" + standbyPipe,
        "--resume-playback=no",
        "--sid=auto",
        "--sub-auto=fuzzy",
        ...(slangs ? ["--slang=" + slangs] : []),
        ...LAVF_IO_OPTION_LIST.map((option) => "--demuxer-lavf-o-append=" + option),
        // A reused standby can be handed a host-owned hls-synthesized master in
        // os.tmpdir(); allow that playlist shape and let ffmpeg read the local
        // master plus its remote children after the IPC loadfile.
        "--load-unsafe-playlists=yes",
        "--demuxer-lavf-o-append=protocol_whitelist=file,http,https,tcp,tls,crypto",
        "--script-opts=" + buildScriptOptsValue({ ladder: true, ytdlPath: planYtdlPath(cfg, deps) }),
      ], {
        stdio: "ignore",
        windowsHide: true,
        shell: false,
        detached: true,
      });
      if (child && typeof child.unref === "function") child.unref();
    } catch (error) {
      spawnError = error;
      return { ok: false, error: String((error && error.message) || error), command: [] };
    }
    if (!Number.isInteger(child.pid) || child.pid <= 0) return { ok: false, error: null, skipped: "no_pid", command: [] };
    players.recordLaunch(registry, {
      id: "standby-" + child.pid,
      pid: child.pid,
      pipe: standbyPipe,
      kind: "standby",
      pageUrl: pageUrlForState((msg && (msg.pageUrl || msg.url)) || ""),
      startedAt: new Date().toISOString(),
    });
    players.writeRegistry(registryFile, registry);
    return { ok: true, error: null, standbyPid: child.pid, command: [] };
  }, deps);
  if (spawnError) {
    appendLaunchLog("[" + new Date().toISOString() + "] standby prewarm failed: " +
      String((spawnError && spawnError.message) || spawnError));
  }
  return result;
}

// Reuse a pre-warmed standby over its existing pipe: set the window up and hand
// it the whole ladder as one replace plus appends. The session is handed back on
// success because the launch is supervised through it afterwards; it is only
// closed here when the batch is rejected, and null tells the caller to fall
// through to a normal spawn.
async function reuseStandbyPlayer(options) {
  const { standby, ladderEntries, plan, cfg, deps, promoteValues = {} } = options;
  const openSession = deps.openIpcSession || openIpcSession;
  let session = null;
  try {
    session = openSession(standby.pipe, deps.ipcBatch || {});
    const pidReply = await session.send(["get_property", "pid"], STANDBY_REUSE_TIMEOUT_MS);
    if (!pidReply || pidReply.error !== "success") throw new Error("standby pid query failed");
    // The standby was spawned without this launch's global header flags. Set
    // the promotable session headers before loadfile so the initial manifest
    // and every nested HLS child playlist inherit them.
    const promotedCommands = [];
    if (promoteValues["user-agent"]) {
      promotedCommands.push(["set_property", "user-agent", promoteValues["user-agent"]]);
    }
    if (promoteValues.referer) {
      promotedCommands.push(["set_property", "referrer", promoteValues.referer]);
    }
    const commands = [
      ["set_property", "force-window", "yes"],
      ...promotedCommands,
      ["set_property", "title", sanitizeTitle(plan.primary.title) || "Enhanced MPV"],
      ...ladderEntries.map((rung, index) => [
        "loadfile",
        rung.url,
        index === 0 ? "replace" : "append",
        -1,
        planEntryOptions(rung, cfg, [], null),
      ]),
    ];
    const replies = await session.batchSend(commands, STANDBY_REUSE_TIMEOUT_MS);
    const failed = (replies || []).some((reply) => !reply || reply.error !== "success");
    if (failed) throw new Error("standby loadfile rejected");
    return { pid: standby.pid, pipe: standby.pipe, session };
  } catch {
    if (session) {
      try { session.close(); } catch { /* already closed */ }
    }
    return null;
  }
}

// A reused standby is not this host's child: it has no stdio pipes and no exit
// event, so the session is supervised over its IPC instead. The contract is the
// same as a spawned player (started -> first-frame -> ended) and the launch port
// stays open until this returns, so background.js never sees the port close
// while it is still in "starting". Subtitles, the HLS resume seek and the paired
// audio are attached here because the standby was spawned without them.
async function superviseStandbyPlayback(options) {
  const { session, standby, plan, msg, deps, startedAt, send, preparedSubsPromise, subtitleLangs } = options;
  const audioFiles = Array.isArray(options.audioFiles)
    ? options.audioFiles
    : (plan.primary && Array.isArray(plan.primary.audioFiles) ? plan.primary.audioFiles : []);
  const ipcSend = (command) => {
    try {
      return Promise.resolve(session.send(command, 500)).catch(() => null);
    } catch {
      return Promise.resolve(null);
    }
  };
  const attachDeps = { sendIpc: (command) => ipcSend(command), ipcSession: session };
  if (preparedSubsPromise) attachDeps.preparedSubsPromise = preparedSubsPromise;
  if (subtitleLangs !== undefined) attachDeps.subtitleLangs = subtitleLangs;
  if (typeof deps.materializeSubtitles === "function") attachDeps.materializeSubtitles = deps.materializeSubtitles;
  if (Number.isFinite(Number(deps.hlsDurationWaitMs))) attachDeps.hlsDurationWaitMs = Number(deps.hlsDurationWaitMs);
  if (Number.isFinite(Number(deps.hlsDurationPollMs))) attachDeps.hlsDurationPollMs = Number(deps.hlsDurationPollMs);
  // A reused standby gets a fresh loadfile right before this runs. Subtitles and
  // paired audio must not attach to the file mpv is still tearing down, so give
  // the new load a bounded moment to answer file-loaded first.
  if (typeof session.waitForFileLoadedEvent === "function") {
    try {
      await Promise.race([
        session.waitForFileLoadedEvent().catch(() => null),
        sleep(1500),
      ]);
    } catch { /* ignore */ }
  }
  try {
    // Only a planned resume point needs the seek; a live rung has no start.
    await Promise.all([
      seekPlannedHlsStart(plan.primary, standby.pipe, attachDeps),
      Array.isArray(plan.subs) && plan.subs.length
        ? attachPlannedSubtitles(msg, plan.subs, standby.pipe, attachDeps)
        : Promise.resolve([]),
    ]);
  } catch {
    // A resume seek or a subtitle must never block or fail playback.
  }
  try {
    if (audioFiles.length) {
      await attachPlannedAudio(audioFiles, standby.pipe, attachDeps);
    }
  } catch {
    // A missing audio track must not end the session; the in-player ladder
    // supervisor still repairs or fails the rung over.
  }

  const pollMs = Math.max(75, Number(deps.pollMs) || 250);
  const stallMs = Number.isFinite(Number(deps.noFrameTimeoutMs))
    ? Math.max(0, Number(deps.noFrameTimeoutMs)) : PLAN_NO_FRAME_TIMEOUT_MS;
  const graceMs = Number.isFinite(Number(deps.idleQuitGraceMs))
    ? Number(deps.idleQuitGraceMs) : PLAN_IDLE_QUIT_GRACE_MS;
  const alive = deps.isProcessAlive || isProcessAlive;
  const deadline = Date.now() + stallMs;
  let firstFrameMs = null;
  let lastProgressAt = Date.now();
  let idleStreak = 0;
  let cause = "";
  for (;;) {
    await sleep(pollMs);
    let running = false;
    try { running = alive(standby.pid) === true; } catch { running = false; }
    if (!running) {
      cause = firstFrameMs === null ? "exit" : "eof";
      break;
    }
    const timeReply = await ipcSend(["get_property", "time-pos"]);
    const position = Number(timeReply && timeReply.data);
    if (firstFrameMs === null && Number.isFinite(position) && position > 0) {
      firstFrameMs = Math.max(0, Date.now() - startedAt);
      lastProgressAt = Date.now();
      send("first-frame", { ms: firstFrameMs });
    }
    if (firstFrameMs === null) {
      if (stallMs > 0 && Date.now() >= deadline) { cause = "no-frame"; break; }
      continue;
    }
    // Same grace window as a spawned player: the in-player ladder supervisor can
    // still be advancing rungs, so idle is only accepted twice in a row.
    if (Date.now() - lastProgressAt >= graceMs) {
      const idleReply = await ipcSend(["get_property", "idle-active"]);
      if (idleReply && idleReply.data === true) {
        idleStreak += 1;
        if (idleStreak >= 2) { cause = "quit"; break; }
      } else {
        idleStreak = 0;
      }
    }
  }
  return { firstFrameMs, cause };
}

function prepareStreams(msg, deps = {}) {
  const startedAt = Date.now();
  const validated = validateLaunchPlan(msg, { allowLoopback: deps.allowLoopback === true });
  if (!validated.ok) return { ok: false, error: validated.error, code: "BAD_PLAN", command: [] };
  // A prepare hint is the only moment the host learns the user is actively
  // watching, so it is also where a standby player is pre-spawned.
  void prewarmStandbyPlayer(msg, deps).catch(() => {});
  const cfg = deps.config || readConfig();
  if (cfg.prepareStreams === false) {
    return { ok: true, error: null, code: "OK", skipped: true, reason: "disabled", command: [] };
  }
  const options = { ...(deps.prepareOptions || {}), allowLoopback: validated.allowLoopback };
  if (options.synthesizedMasterTtlMs === undefined) options.synthesizedMasterTtlMs = cfg.synthesizedMasterTtlMs;
  if (options.verifiedPrimary === undefined) options.verifiedPrimary = cfg.verifiedPrimary !== false;
  if (options.verifySegmentFetch === undefined) options.verifySegmentFetch = cfg.verifySegmentFetch !== false;
  if (options.spawn === undefined) delete options.spawn;
  const top = validated.intent.candidates.slice(0, prepareCache.MAX_PREPARED);
  if (top.length && top.every((candidate) => prepareCache.isPreparedFresh(candidate.url, options))) {
    return { ok: true, error: null, code: "OK", cached: true, prepared: top.length, command: [] };
  }
  try {
    const spawned = prepareCache.spawnPrepareWorker(validated.intent, validated.prefs, {
      ...options,
      spawn: deps.spawnPrepare || options.spawn,
    });
    appendLaunchLog("[" + new Date().toISOString() + "] prepare started candidates=" + top.length +
      " hint_ms=" + (Date.now() - startedAt));
    return {
      ok: true,
      error: null,
      code: "OK",
      started: true,
      candidates: top.length,
      workerPid: spawned.workerPid,
      command: [],
    };
  } catch (error) {
    appendLaunchLog("[" + new Date().toISOString() + "] prepare skipped: " + String((error && error.message) || error));
    return { ok: true, error: null, code: "OK", skipped: true, reason: "spawn_failed", command: [] };
  }
}

// The plan message may carry no top-level url (an intent-only build), so the
// click's page URL from the intent is what the thin fallback launches.
function thinFallbackMessage(msg, validated, plan) {
  if (msg && isSafeUrl(msg.url)) return msg;
  const pageUrl = validated && validated.intent && validated.intent.pageUrl;
  // A fallback launch must keep the launch's identity. The plan keeps the page
  // title on the intent, so without this copy the retry showed the raw .m3u8 in
  // the titlebar; the paired split-audio playlist travels too, or the retry
  // plays a silent rung.
  const fallbackTitle = sanitizeTitle((msg && msg.title) ||
    (validated && validated.intent && validated.intent.title) ||
    (plan && plan.primary && plan.primary.title) || "");
  const primaryAudio = plan && plan.primary && Array.isArray(plan.primary.audioFiles)
    ? plan.primary.audioFiles[0] : null;
  const fallbackAudio = (msg && isSafeUrl(msg.audioUrl))
    ? msg.audioUrl
    : (primaryAudio && isSafeUrl(primaryAudio.url) ? primaryAudio.url : "");
  const fallbackExtras = {
    ...(fallbackTitle ? { title: fallbackTitle } : {}),
    ...(fallbackAudio ? { audioUrl: fallbackAudio } : {}),
    ...(primaryAudio && primaryAudio.headers ? { audioHeaders: primaryAudio.headers } : {}),
  };
  // With no top-level URL, retry the original manifest rather than only the
  // page: launchThin owns header handling and its own HLS/yt-dlp heuristics.
  const rawUrl = plan && plan.primary && (plan.primary.sourceUrl || plan.primary.url);
  if (rawUrl && isSafeUrl(rawUrl)) {
    return { ...(msg || {}), action: "launch", url: rawUrl, pageUrl, ...fallbackExtras };
  }
  if (pageUrl && isSafeUrl(pageUrl)) {
    return { ...(msg || {}), action: "launch", url: pageUrl, pageUrl, ...fallbackExtras };
  }
  // Last rung: the top captured stream URL (highest static score) is still a
  // playable target even when neither the click payload nor the page URL is
  // usable. launchThin owns its own header/yt-dlp handling for that URL.
  const candidates = (validated && validated.intent && validated.intent.candidates) || [];
  const top = candidates
    .filter((candidate) => candidate && isSafeUrl(candidate.url))
    .sort((a, b) => (Number(b.staticScore) || 0) - (Number(a.staticScore) || 0))[0];
  if (top) {
    return { ...(msg || {}), action: "launch", url: top.url, pageUrl, ...fallbackExtras };
  }
  return null;
}

// A planned player can still own a force-window=immediate window when the
// launch fails. Kill the tree (taskkill /T /F on Windows) and wait briefly for
// the process to exit so a dark orphan window never sits on screen.
async function retirePlannedChild(child, exited, timeoutMs, deps = {}) {
  if (!child) return;
  try { child.kill(); } catch { /* already gone */ }
  const alive = deps.isProcessAlive || isProcessAlive;
  const pid = Number(child.pid);
  const stillAlive = () => {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try { return alive(pid) === true; } catch { return false; }
  };
  // A bare child.kill() can leave a yt-dlp child (and the window it wrote to)
  // behind on Windows; take the whole tree by pid while it is still alive.
  if (stillAlive()) {
    try { (deps.killPid || players.killPid)(pid, deps); } catch { /* already gone */ }
  }
  const waitMs = Number.isFinite(Number(timeoutMs))
    ? Math.max(0, Number(timeoutMs)) : PLAN_RETIRE_TIMEOUT_MS;
  await Promise.race([exited || Promise.resolve(), sleep(waitMs)]);
}

async function launchPlanned(msg, emit = () => {}, deps = {}) {
  const startedAt = Date.now();
  const strategy = deps.originStrategy === false ? null : (deps.originStrategy || null);
  const cfg = deps.config || (deps.readConfig || readConfig)();
  const validated = validateLaunchPlan(msg, { allowLoopback: deps.allowLoopback === true });
  // One id for this launch: every event carries it so a superseded session's
  // late event can be ignored by the extension.
  const planLaunchNumber = ++launchSeq;
  const plannedId = "planned-" + process.pid + "-" + planLaunchNumber;
  const events = [];
  const emitEvent = (event) => {
    if (!event) return;
    events.push(event);
    try { emit(event); } catch { /* a closed port must not stop playback */ }
  };
  const send = (name, data) => emitEvent(sanitizeEvent(
    { event: name, launchId: plannedId, ...(data || {}) },
    { allowLoopback: validated.allowLoopback },
  ));
  // Every plan fallback is a fresh player: no player.json attach/handoff, and
  // the port stays open for as long as that player runs.
  const startThinFallback = (fallbackMsg) =>
    (deps.launchThin || launchThin)({ ...fallbackMsg, noReuse: true }, deps);
  const finishThinFallback = async (fallback) => {
    await holdFallbackPlayer(fallback, deps);
    // No exit code is observable for a detached fallback player; the host
    // session ends while the player keeps running, so it is a quit, not an eof.
    send("ended", { cause: "quit", thin: true });
  };

  if (!validated.ok) {
    // Safety: even a rejected plan must not leave the user without a window.
    const fallbackMsg = thinFallbackMessage(msg, validated, null);
    if (fallbackMsg) {
      const fallback = await startThinFallback(fallbackMsg);
      if (fallback.ok) {
        send("started", { pid: fallback.pid, thin: true });
        await finishThinFallback(fallback);
        return { ...fallback, planned: false, events };
      }
    }
    send("failed", { reason: validated.error, code: "BAD_PLAN" });
    return { ok: false, error: validated.error, code: "BAD_PLAN", events, command: [] };
  }

  let plan = null;
  let planSource = "probe";
  if (validated.ladder.length) {
    plan = { primary: validated.ladder[0], fallbacks: validated.ladder.slice(1), reasons: [] };
    planSource = "ladder";
  } else {
    // Warm cache only supplies probe results; buildPlan is the sole planner.
    const prepared = prepareCache.preparedResults(validated.intent, validated.prefs, deps.prepareOptions || {});
    if (prepared.length) planSource = "prepare";
    plan = await (deps.buildPlan || buildPlan)(validated.intent, validated.prefs, {
      // config.pageRung only turns the last rung off; the planner defaults on.
      pageRung: cfg.pageRung !== false,
      allowLoopback: validated.allowLoopback,
      // Verified-Primary Contract flags are config-driven, and a test/embedded
      // caller can still override them through deps.planOptions.
      verifiedPrimary: cfg.verifiedPrimary !== false,
      verifySegmentFetch: cfg.verifySegmentFetch !== false,
      synthesizedMasterTtlMs: cfg.synthesizedMasterTtlMs,
      originStrategy: strategy,
      ...(deps.planOptions || {}),
      prepared,
    });
    if (plan && Array.isArray(plan.probes) && plan.probes.some((result) => result && result.probeSkipped)) {
      planSource = "signed";
    }
  }
  appendLaunchLog("[" + new Date().toISOString() + "] plan decision source=" + planSource +
    " decision_ms=" + (Date.now() - startedAt) +
    " candidates=" + validated.intent.candidates.length +
    " primary=" + (plan && plan.primary ? "yes" : "no") +
    " fallbacks=" + (plan && Array.isArray(plan.fallbacks) ? plan.fallbacks.length : 0));

  // The page title travels inside the plan (protocol keeps it on the intent),
  // so a rung the planner built itself still gets a readable window title.
  const intentTitle = sanitizeTitle(validated.intent.title);
  if (intentTitle && plan && plan.primary && !plan.primary.title) plan.primary.title = intentTitle;

  // Never spawn mpv with an empty playlist. A null/URL-less primary exits
  // ~10 ms later with code 0, which the extension reports as a crash. The
  // thin path keeps the window alive (or fails with a real reason).
  if (!plan || !plan.primary || !plan.primary.url) {
    send("planned", {
      primary: null,
      fallbackCount: (plan && plan.fallbacks ? plan.fallbacks.length : 0),
      reasons: (plan && plan.reasons) || ["No playable stream"],
    });
    // Safety: a failed plan must never leave the user without a window.
    const fallbackMsg = thinFallbackMessage(msg, validated, plan);
    if (!fallbackMsg) {
      send("failed", { reason: "no playable stream and no page URL to fall back to", code: "BAD_URL" });
      return { ok: false, error: "no playable stream and no page URL to fall back to", code: "BAD_URL", events, command: [] };
    }
    const fallback = await startThinFallback(fallbackMsg);
    if (fallback.ok) {
      send("started", { pid: fallback.pid, thin: true });
      await finishThinFallback(fallback);
    } else {
      send("failed", { reason: fallback.error, code: fallback.code, thin: true });
    }
    return { ...fallback, planned: false, events };
  }

  // Strategy memory is keyed by the origin that actually serves the stream and
  // by the arm that leads the ladder. The planner already wrote both fields;
  // a ladder supplied by the extension falls back to classifying its primary.
  let strategyOutcome = null;
  if (strategy) {
    try {
      const hostname = (plan && plan.strategyHost) || strategyRouter.hostnameForPlan(plan);
      const arm = (plan && plan.strategyArm) || strategyRouter.armForEntry(plan && plan.primary);
      if (hostname && arm) strategyOutcome = { hostname, arm };
    } catch {
      strategyOutcome = null;
    }
  }
  const telemetryFeatures = () => {
    const primary = (plan && plan.primary) || {};
    let cdnArchetype = "";
    try {
      cdnArchetype = taxonomy.classifyCdnArchetype(
        primary.effectiveUrl || primary.sourceUrl || primary.url || "",
        primary.headers || {},
        primary.manifestText || "",
      ).cdn;
    } catch {
      cdnArchetype = "";
    }
    return {
      cdnArchetype: String(cdnArchetype || "").slice(0, 40),
      playerArchetype: String((validated.intent && validated.intent.playerArchetype) || "unknown").slice(0, 40),
      targetHeight: Math.max(0, Math.round(Number(validated.prefs && validated.prefs.maxHeight) || 0)),
    };
  };
  // Keep one telemetry row per launch, but teach each arm its own outcome.
  const recordStrategyOutcome = (firstFrame, firstFrameMs, audioOk, winningFallback) => {
    const features = telemetryFeatures();
    const failoverCount = failoverTargets.size;
    const actualHeight = Number(observed.height) || 0;
    const failedRung = Array.isArray(rungs) ? rungs.find((rung) => rung && rung.failed) : null;
    const record = {
      at: Date.now(),
      firstFrame: firstFrame === true,
      firstFrameMs: Number.isFinite(Number(firstFrameMs)) ? Math.max(0, Math.min(60000, Math.round(Number(firstFrameMs)))) : 0,
      audioOk: !firstFrame || audioOk !== false,
      failoverCount,
      actualHeight,
      targetHeight: features.targetHeight,
      heightRatio: features.targetHeight > 0 ? Math.round(Math.min(1, actualHeight / features.targetHeight) * 1000) / 1000 : 0,
      cdnArchetype: features.cdnArchetype,
      playerArchetype: features.playerArchetype,
      arm: strategyOutcome ? strategyOutcome.arm : "",
      primaryKind: sanitizeTelemetryLabel(plan && plan.primary && plan.primary.kind),
      firstFailReason: sanitizeTelemetryLabel(failedRung && failedRung.reason),
      firstFailStatus: failedRung ? Math.max(0, Math.round(Number(failedRung.httpStatus) || 0)) : 0,
    };
    if (strategyOutcome && strategy.recordOutcome && typeof strategy.recordOutcome === "function") {
      try {
        const outcome = { ...features, actualHeight, firstFrameMs };
        strategy.recordOutcome(strategyOutcome.hostname, strategyOutcome.arm, {
          ...outcome, firstFrame, audioOk: record.audioOk, failoverCount,
        });
        if (winningFallback) {
          strategy.recordOutcome(strategyOutcome.hostname, strategyRouter.armForEntry(winningFallback), {
            ...outcome, firstFrame: true, audioOk, failoverCount: 0,
          });
        }
      } catch {
        // Memory is an optimization; never let it change a launch result.
      }
    }
    appendLaunchTelemetry(record, deps);
  };

  send("planned", { primary: plan.primary, fallbackCount: plan.fallbacks.length, reasons: plan.reasons });

  // Fetch and classify sidecars while mpv starts instead of after file-loaded:
  // unlabeled tracks need their text read before the attach order is decided.
  // The promise is consumed by attachPlannedSubtitles and never blocks spawn.
  const preparedSubsPromise = Array.isArray(plan.subs) && plan.subs.length
    ? preparePlannedSubtitles(msg, plan.subs, {
      materializeSubtitles: deps.materializeSubtitles,
      subtitleLangs: cfg.subtitleLangs,
    }).catch(() => [])
    : null;

  let primaryRelayToken = null;
  const primaryNeedsManifestRelay =
    plan.primary.disguisedSegment === true || plan.primary.ssaiAds === true;
  if (primaryNeedsManifestRelay && isSynthesizedEntry(plan.primary) &&
      isSafeUrl(plan.primary.sourceUrl || "")) {
    // A synthesized master wraps the raw media playlist, so ad pods and
    // disguised segments are only reachable through that source. Relay it and
    // point the local master's variant URI at the relay, so mpv reads a
    // stripped playlist instead of the stitched one.
    try {
      const relayedUrl = await (deps.startRelay || relay.startRelay)(
        plan.primary.sourceUrl, plan.primary.headers);
      const match = relayedUrl && /^https?:\/\/[^/]+\/([a-f0-9]+)\//i.exec(String(relayedUrl));
      const rewritten = match && plan.primary.localPath
        ? rewriteSynthesizedMasterUri(plan.primary.localPath, String(plan.primary.sourceUrl), String(relayedUrl))
        : false;
      if (rewritten) {
        primaryRelayToken = match[1];
      } else if (match) {
        // The master never referenced its source: do not leave a relay running
        // that nothing will fetch.
        try { (deps.stopRelay || relay.stopRelay)(match[1]); } catch { /* already closed */ }
      }
    } catch {
      // Fall back to the synthesized master as written if relay startup fails.
    }
  } else if (primaryNeedsManifestRelay && plan.primary.kind !== "hls-synthesized" &&
      isSafeUrl(plan.primary.url)) {
    try {
      const relayedUrl = await (deps.startRelay || relay.startRelay)(plan.primary.url, plan.primary.headers);
      if (relayedUrl) {
        const match = /^https?:\/\/[^/]+\/([a-f0-9]+)\//i.exec(String(relayedUrl));
        if (match) primaryRelayToken = match[1];
        plan.primary = { ...plan.primary, url: relayedUrl };
      }
    } catch {
      // Fall back to the direct URL if relay startup fails.
    }
  }

  // The synthesized master is only needed while mpv opens it. Register every
  // generated file now; a process exit, a retired player or the TTL removes it.
  const synthesizedPaths = synthesizedMasterPathsForPlan(plan);
  for (const localPath of synthesizedPaths) {
    registerSynthesizedMasterCleanup(localPath, cfg.synthesizedMasterTtlMs);
  }
  const releaseSynthesized = () => releaseSynthesizedMasters(synthesizedPaths);

  const mpvBin = (deps.findMpv || findMpv)();
  if (!mpvBin) {
    releaseSynthesized();
    send("failed", { reason: "mpv was not found on PATH", code: "MPV_NOT_FOUND" });
    return { ok: false, error: "mpv was not found on PATH", code: "MPV_NOT_FOUND", events, command: [] };
  }

  const ipcPipe = deps.ipcPipe || resolveCache.uniqueIpcPipe(process.pid, planLaunchNumber);
  const registryFile = players.registryPath(deps);
  const extraArgs = Array.isArray(deps.extraMpvArgs) ? deps.extraMpvArgs.slice() : [];
  const hlsBitrate = Number(plan.mpvOptions && plan.mpvOptions.hlsBitrate) || 0;
  if (hlsBitrate > 0) extraArgs.push("--hls-bitrate=" + String(Math.round(hlsBitrate)));
  // Promotable headers become global CLI flags so every nested request the
  // player makes itself (audio-add, sub-add, HLS child playlists) inherits them;
  // a rung with a different value keeps its own per-file copy, which overrides
  // the global flag for that rung only. Never duplicate the same header.
  // A synthesized master's nested https playlists must inherit the primary's
  // headers even when a fallback rung carries a different value, so its
  // promotion is computed from the primary alone; launchHeaders still keeps a
  // per-file copy for any rung whose value differs.
  const promotion = isSynthesizedEntry(plan.primary)
    ? sharedHeaderPromotion([plan.primary])
    : sharedHeaderPromotion([plan.primary, ...plan.fallbacks]);
  const promoteValues = promotedHeaderValues(plan.primary, promotion);
  const planDeps = { ...deps, promote: promotion, promoteValues };

  // Per-launch header-relayed audio files. An audio URL whose headers mpv's
  // global flags cannot reproduce (Cookie/Authorization, a rung-specific
  // Referer/Origin, or a custom header) is served from one local relay for the
  // lifetime of this player, then closed on exit. The bookkeeping lives above
  // the standby branch because a reused standby was spawned without this
  // launch's global header flags and must relay its audio against an empty
  // promotion map.
  const audioRelayTokens = primaryRelayToken ? [primaryRelayToken] : [];
  const relayedAudioByUrl = new Map();
  let childExited = false;
  const stopAudioRelay = deps.stopAudioRelay || relay.stopRelay;
  const stopAudioRelays = () => {
    while (audioRelayTokens.length) {
      const token = audioRelayTokens.pop();
      try { stopAudioRelay(token); } catch { /* already closed */ }
    }
    relayedAudioByUrl.clear();
  };

  // Replace any audio URL that needs per-request headers with a local relay
  // URL. mpv's `audio-add` (and stream-controller.lua's AUDIO_REPAIR) only
  // inherit the global CLI header flags, so a Cookie/Authorization or a
  // differing Referer/Origin would otherwise 401/403 on the audio request.
  const relayAudioFiles = async (files, effectivePromoteValues = promoteValues) => {
    if (!Array.isArray(files) || !files.length) return [];
    const startAudioRelay = deps.startAudioRelay || relay.startAudioRelay;
    const out = [];
    for (const audio of files) {
      if (!audio || !audio.url) continue;
      if (typeof startAudioRelay !== "function" || isLoopbackUrl(audio.url) ||
          !relay.needsHeaderRelay(audio.headers, effectivePromoteValues)) {
        out.push(audio);
        continue;
      }
      const cached = relayedAudioByUrl.get(audio.url);
      if (cached) {
        out.push({ ...audio, url: cached });
        continue;
      }
      try {
        const relayed = await startAudioRelay(audio.url, audio.headers);
        const relayUrl = relayed && typeof relayed === "object" ? relayed.relayUrl : relayed;
        const token = relayed && typeof relayed === "object" ? relayed.token : null;
        if (childExited) {
          if (token) {
            try { stopAudioRelay(token); } catch { /* already closed */ }
          }
          out.push(audio);
          continue;
        }
        if (!relayUrl) {
          out.push(audio);
          continue;
        }
        if (token) audioRelayTokens.push(token);
        relayedAudioByUrl.set(audio.url, relayUrl);
        appendLaunchLog("[" + new Date().toISOString() + "] audio relay active for header-gated split audio");
        out.push({ ...audio, url: relayUrl });
      } catch {
        // A relay failure must not drop the audio: try the direct URL so the
        // player can still report a real HTTP status instead of silence.
        out.push(audio);
      }
    }
    return out;
  };

  const args = planLaunchArgs(ipcPipe, extraArgs, plan.primary, cfg, planDeps);
  // The whole ladder is on the command line, each rung in its own per-file
  // group. Alternates appended over IPC lose the race: a rejected primary
  // (403) exits an idle=no player in ~100 ms, before the pipe exists, so mpv
  // must already own the next entry to advance (measured: 1.7 s to a frame on
  // entry 2 versus a dead player with the IPC append).
  // One ladder list: mpv gets one per-file group per rung, and the rung summary
  // and the failover audio attach both index into this same array.
  const ladderEntries = [plan.primary, ...plan.fallbacks].filter((rung) => rung && rung.url);
  const ladderArgs = ladderEntries.flatMap((rung) => planPrimaryArgs(rung, cfg, promotion, promoteValues));
  // A pre-warmed standby player is already running and only needs the ladder
  // loaded over its pipe. An hls-synthesized master is a host-owned local file
  // in os.tmpdir(): the standby is spawned with load-unsafe-playlists and the
  // file+http protocol whitelist, so it can open that master and its remote
  // children exactly like a cold planned spawn.
  const standbyUsable = cfg.keepWarm !== false && !primaryRelayToken;
  if (standbyUsable && (!deps.spawn || deps.standbyPipe)) {
    // Read the standby under the registry lock: a concurrent prewarm or launch
    // must not hand back a record that is already being retired.
    const standby = await players.withLock(
      registryFile,
      async () => players.findStandby(players.readRegistry(registryFile), deps),
      deps,
    ).catch(() => null);
    const reused = standby
      ? await reuseStandbyPlayer({ standby, ladderEntries, plan, cfg, deps, promoteValues })
      : null;
    if (reused) {
      await players.withLock(registryFile, async () => {
        const registry = players.readRegistry(registryFile);
        // The reused player is now the launch: retire every other recorded
        // player so two windows still never coexist, and keep this one.
        await players.retireAll(registry, { ...deps, keepIds: [standby.id] });
        players.updateLaunch(registry, standby.id, {
          kind: "planned",
          pageUrl: pageUrlForState(msg.pageUrl || msg.url || ""),
        });
        players.writeRegistry(registryFile, registry);
      }, deps).catch(() => {});
      appendLaunchLog("[" + new Date().toISOString() + "] planned launch reused standby pid=" +
        standby.pid + " in " + (Date.now() - startedAt) + "ms");
      send("started", { pid: reused.pid, thin: false, standbyReused: true });
      // The standby was spawned without this launch's global header args, so
      // judge every audio header against an empty promotion map: even a
      // Referer matching the video needs the localhost relay here.
      const standbyAudioFiles = await relayAudioFiles(plan.primary.audioFiles, {});
      // The reuse path owns the session until the player is really done: the
      // launch port must stay open (a close here reads as host-lost in
      // background.js while it is still "starting") and the same ended/failed
      // contract a spawned player emits must be reported.
      let supervised;
      try {
        supervised = await superviseStandbyPlayback({
          session: reused.session, standby, plan, msg, deps, startedAt, send,
          audioFiles: standbyAudioFiles,
          preparedSubsPromise,
          subtitleLangs: cfg.subtitleLangs,
        });
      } finally {
        // The relay lives for the standby playback only, exactly like the
        // spawned-player path closes its relays on child exit.
        stopAudioRelays();
      }
      try { reused.session.close(); } catch { /* already closed */ }
      if (supervised.firstFrameMs === null) {
        // A standby that never rendered is dead weight in the registry: retire
        // it so the next click spawns a clean player instead of reusing it.
        await players.withLock(registryFile, async () => {
          const registry = players.readRegistry(registryFile);
          await players.retireAll(registry, { ...deps, keepIds: [] });
          players.writeRegistry(registryFile, registry);
        }, deps).catch(() => {});
        const reason = supervised.cause === "no-frame"
          ? "standby produced no frame within " + (Number(deps.noFrameTimeoutMs) || PLAN_NO_FRAME_TIMEOUT_MS) + " ms"
          : "standby player exited before playback";
        send("failed", { reason, code: "PLAN_NO_FRAME" });
        return {
          ok: false, error: reason, code: "PLAN_NO_FRAME", pid: standby.pid,
          planned: true, standbyReused: true, firstFrameMs: 0, events, command: [],
        };
      }
      send("ended", { code: 0, cause: supervised.cause === "eof" ? "eof" : "quit", thin: false });
      return {
        ok: true, error: null, code: "OK", pid: reused.pid, planned: true,
        standbyReused: true, firstFrameMs: supervised.firstFrameMs, events, command: [],
      };
    }
    if (standby) {
      // The pipe answered nothing useful: a stale standby must not linger in the
      // registry and get picked up by the next click.
      await players.withLock(registryFile, async () => {
        const registry = players.readRegistry(registryFile);
        await players.retireLaunch(standby, deps).catch(() => false);
        players.removeLaunch(registry, standby.id);
        players.writeRegistry(registryFile, registry);
      }, deps).catch(() => {});
    }
  }
  // A planned launch is the only player the user asked for: retire every
  // recorded player so two windows can never coexist. By default the retire
  // runs while the replacement spawns, so the user does not wait out the
  // taskkill/timeout with a dead screen; `retireBeforeSpawn` restores the old
  // serial order for callers that need the old window gone first.
  const retirePlayers = () => players.withLock(registryFile, async () => {
    const registry = players.readRegistry(registryFile);
    // The record for this launch can already be on disk if it won the lock
    // while the retire was waiting: never kill the window we just spawned.
    await players.retireAll(registry, { ...deps, keepIds: [...(deps.keepIds || []), plannedId] });
    players.writeRegistry(registryFile, registry);
  }, deps);
  let retireTask = null;
  if (cfg.retireBeforeSpawn === true) {
    await retirePlayers();
  } else {
    retireTask = retirePlayers();
  }
  let child;
  try {
    child = (deps.spawn || spawn)(mpvBin, [...args, ...ladderArgs], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: false,
      shell: false,
      env: { ...process.env, ENHANCED_MPV_LADDER: "1" },
    });
  } catch (error) {
    if (retireTask) void retireTask.catch(() => {});
    if (primaryRelayToken) {
      try { (deps.stopAudioRelay || relay.stopRelay)(primaryRelayToken); } catch { /* already closed */ }
    }
    releaseSynthesized();
    send("failed", { reason: String((error && error.message) || error), code: "LAUNCH_FAILED" });
    return { ok: false, error: String((error && error.message) || error), code: "LAUNCH_FAILED", events, command: publicCommand(mpvBin, args) };
  }
  // Attach the exit/first-frame listeners before the first await. A player that
  // exits immediately (rejected URL, missing binary) would otherwise emit its
  // "exit" into the void and the launch would wait out the whole no-frame
  // ceiling instead of reporting the failure at once.
  let releaseFirstFrameWait = () => {};
  const firstFrameSeen = new Promise((resolve) => { releaseFirstFrameWait = resolve; });
  const exited = new Promise((resolve) => child.once("exit", (code) => {
    // A dead player will never render a frame; release the background audio
    // attach instead of letting it sit on the full timeout.
    releaseFirstFrameWait();
    resolve(code);
  }));
  // mpv can print its first marker while the registry lock or the retired
  // player's timeout is still pending. Buffer both pipes before the first
  // await; the real handlers replay the buffer once they exist.
  const earlyStdout = [];
  const earlyStderr = [];
  const earlyStdoutSink = (chunk) => earlyStdout.push(chunk);
  const earlyStderrSink = (chunk) => earlyStderr.push(chunk);
  if (child.stdout) child.stdout.on("data", earlyStdoutSink);
  if (child.stderr) child.stderr.on("data", earlyStderrSink);
  if (Number.isInteger(child.pid) && child.pid > 0) {
    await players.withLock(registryFile, async () => {
      const registry = players.readRegistry(registryFile);
      players.recordLaunch(registry, {
        id: plannedId,
        pid: child.pid,
        pipe: ipcPipe,
        kind: "planned",
        pageUrl: pageUrlForState(msg.pageUrl || msg.url || ""),
        startedAt: new Date().toISOString(),
      });
      players.writeRegistry(registryFile, registry);
    }, deps);
  }
  if (retireTask) await retireTask.catch(() => {});
  // If the host dies mid-session (MV3 worker death, port closed), the planned
  // window must not survive it. Exit handlers may only run synchronous work.
  const killOnHostExit = () => {
    if (Number.isInteger(child.pid)) players.killOnExit(registryFile, child.pid);
  };
  process.once("exit", killOnHostExit);
  child.once("exit", () => {
    childExited = true;
    process.removeListener("exit", killOnHostExit);
    stopAudioRelays();
    releaseSynthesized();
    void players.withLock(registryFile, async () => {
      const registry = players.readRegistry(registryFile);
      players.removeLaunch(registry, plannedId);
      players.writeRegistry(registryFile, registry);
    }, deps).catch(() => {});
  });

  let firstFrameMs = null;
  let failedOverBeforeFrame = false;
  let stdoutBuffer = "";
  let lastProgressAt = Date.now();
  const stderrLines = [];
  const stderrDetail = () => (stderrLines.length ? " mpv stderr: " + stderrLines.join(" | ") : "");
  // Bounded, redacted stderr lines travel with a failed/failover event so Copy
  // diagnostics can explain a dark window without exposing URLs or headers.
  const stderrTail = () => stderrLines.slice(-PLAN_STDERR_MAX_LINES);
  // One row per ladder rung: which the player tried, which rendered a frame and
  // what stopped it. No URL is kept here, so the summary that travels in the
  // failed event cannot leak a signed link.
  const rungs = ladderEntries
    .map((rung, index) => ({
      index,
      kind: String(rung.kind || "").slice(0, 24),
      played: false,
      failed: false,
      httpStatus: null,
      phase: "",
      reason: "",
    }));
  let currentRung = 0;
  const rungSummary = () => rungs.map((rung) => ({
    index: rung.index,
    kind: rung.kind,
    played: rung.played,
    failed: rung.failed,
    httpStatus: rung.httpStatus,
    phase: rung.phase,
    reason: rung.reason.slice(0, 60),
  }));
  // Script option resets (an old config key a bundled script no longer takes)
  // are not playback errors. Leaving them in the 8-line tail pushed the real
  // curl/demuxer line out, which is how "keeponpause is invalid" ended up as the
  // explanation for a 403 launch.
  const isHarmlessOptionWarning = (line) =>
    /keeponpause value .* is invalid/i.test(line) ||
    (/\bis invalid\. Resetting to\b/i.test(line) && /^\s*\[/.test(line));
  // stderr is the only place an HTTP status and the failing request kind appear;
  // attribute them to the rung that is loading right now so a 403 is never
  // reported as "exited early".
  const noteRungStatus = (line) => {
    const rung = rungs[currentRung];
    if (!rung) return;
    const match = /\bHTTP error (\d{3})\b/i.exec(line);
    if (match && rung.httpStatus === null) rung.httpStatus = Number(match[1]);
    if (/\b(segment|fragment)\b/i.test(line)) rung.phase = "segment";
    else if (!rung.phase && /\b(failed to open|failed to load|error opening|manifest)\b/i.test(line)) {
      rung.phase = "manifest";
    }
  };
  // Windows mpv.exe writes its --msg-level terminal log to stdout while Unix
  // mpv writes it to stderr, so both pipes feed the same bounded, redacted tail.
  const captureLogLine = (line) => {
    if (isHarmlessOptionWarning(line)) return;
    if (!/error|failed|cannot|unable|forbidden|not found|403|401|404|timeout|invalid/i.test(line)) return;
    const clean = redactMpvStderr(line);
    if (!clean || stderrLines.includes(clean)) return;
    noteRungStatus(clean);
    stderrLines.push(clean);
    if (stderrLines.length > PLAN_STDERR_MAX_LINES) stderrLines.shift();
  };
  const failoverTargets = new Set();
  // Assigned once the ladder IPC helpers exist (a failover can only be heard
  // after the pipes are wired, but the buffer replay must not hit a TDZ).
  let attachFailoverAudio = null;
  // A failover marker buffered before the pipes were wired is replayed early;
  // its rung audio is scheduled here instead of being dropped.
  let pendingFailoverAudio = null;
  const emitFirstFrame = (ms) => {
    if (firstFrameMs !== null) return;
    firstFrameMs = Math.max(0, Number(ms) || Date.now() - startedAt);
    const rung = rungs[currentRung];
    if (rung) rung.played = true;
    lastProgressAt = Date.now();
    releaseFirstFrameWait();
    send("first-frame", { ms: firstFrameMs });
  };
  const emitFailover = (from, to, reason, position) => {
    const key = String(to);
    if (failoverTargets.has(key)) return;
    failoverTargets.add(key);
    // The bandit evaluates the rung that led the ladder: a failover before any
    // frame means that rung never delivered, even if a later rung did.
    if (firstFrameMs === null) failedOverBeforeFrame = true;
    lastProgressAt = Date.now();
    const fromIndex = Number.isFinite(Number(from)) ? Number(from) : currentRung;
    const fromRung = rungs[fromIndex];
    if (fromRung) {
      fromRung.failed = true;
      if (!fromRung.reason) fromRung.reason = String(reason || "error").slice(0, 60);
    }
    const toIndex = Number.isFinite(Number(to)) ? Number(to) : fromIndex + 1;
    if (toIndex >= 0 && toIndex < rungs.length) currentRung = toIndex;
    // Rung 0's split audio never belongs to the rung mpv just moved to: bind the
    // new rung's own audioFiles (the raw hls-video-only fallback now carries
    // them) or the failover plays silent video.
    if (attachFailoverAudio) attachFailoverAudio(currentRung);
    else pendingFailoverAudio = currentRung;
    send("failover", {
      from, to, reason: reason || "error", position: position || 0,
      ...(firstFrameMs === null ? { stderrTail: stderrTail() } : {}),
    });
  };
  // Ground-truth telemetry from stream-controller.lua: the track mpv actually
  // selected (aid/samplerate) and the height it really rendered. audioOk is
  // computed from this instead of being inferred from the plan alone.
  const observed = { aid: null, samplerate: null, width: null, height: null, firstFrameMs: null };
  const handleMarker = (marker) => {
    if (!marker || typeof marker !== "object") return;
    if (marker.event === "first-frame") emitFirstFrame(marker.ms);
    else if (marker.event === "failover") emitFailover(marker.from, marker.to, marker.reason, marker.position);
    else if (marker.event === "telemetry") {
      const height = Number(marker.height) || 0;
      // Keep the rung that actually rendered: a later dead rung's zeros must
      // never overwrite a good observation.
      if (height > 0 || observed.height == null) {
        observed.aid = marker.aid == null ? null : String(marker.aid).slice(0, 16);
        observed.samplerate = Number.isFinite(Number(marker.samplerate)) ? Number(marker.samplerate) : 0;
        observed.width = Number(marker.width) || 0;
        observed.height = height;
        observed.firstFrameMs = Number.isFinite(Number(marker.firstFrameMs))
          ? Math.max(0, Number(marker.firstFrameMs)) : null;
      }
    }
  };

  if (child.stdout) {
    if (typeof child.stdout.removeListener === "function") child.stdout.removeListener("data", earlyStdoutSink);
    const handleStdout = (chunk) => {
      stdoutBuffer += chunk.toString("utf8");
      let index = stdoutBuffer.indexOf("\n");
      while (index !== -1) {
        const line = stdoutBuffer.slice(0, index).trim();
        stdoutBuffer = stdoutBuffer.slice(index + 1);
        if (line.startsWith(PLAN_EVENT_PREFIX)) {
          try { handleMarker(JSON.parse(line.slice(PLAN_EVENT_PREFIX.length))); } catch { /* ignore malformed markers */ }
        } else if (line) {
          captureLogLine(line);
        }
        index = stdoutBuffer.indexOf("\n");
      }
    };
    for (const chunk of earlyStdout) handleStdout(chunk);
    child.stdout.on("data", handleStdout);
  }
  if (child.stderr) {
    if (typeof child.stderr.removeListener === "function") child.stderr.removeListener("data", earlyStderrSink);
    if (child.stderr.setEncoding) child.stderr.setEncoding("utf8");
    let pending = "";
    const handleStderr = (chunk) => {
      pending += chunk.toString("utf8");
      const lines = pending.split(/\r?\n/);
      pending = lines.pop() || "";
      for (const line of lines) {
        captureLogLine(line);
      }
    };
    for (const chunk of earlyStderr) handleStderr(chunk);
    child.stderr.on("data", handleStderr);
  }

  // The player exists the moment mpv is spawned: report it now. Gating
  // "started" on the HLS duration poll and the subtitle attach made a rejected
  // manifest emit "failover" first and "started" 3.9 s later, while the
  // extension kept the launch in "starting".
  send("started", { pid: child.pid || null, thin: false });

  // One persistent IPC socket for every attach command. The old one-shot
  // sendIpc stays the fallback when a test injects deps.sendIpc, the session is
  // explicitly disabled, or the pipe cannot be opened.
  const openSession = deps.openIpcSession || openIpcSession;
  let plannedSession = deps.ipcSession || null;
  let plannedSessionPromise = null;
  const getPlannedSession = () => {
    if (deps.sendIpc || deps.ipcSession === false) return Promise.resolve(null);
    if (plannedSession) return Promise.resolve(plannedSession);
    if (!plannedSessionPromise) {
      plannedSessionPromise = Promise.resolve()
        .then(() => openSession(ipcPipe, deps.ipcBatch || {}))
        .then((session) => {
          plannedSession = session;
          return session;
        })
        .catch(() => null);
    }
    return plannedSessionPromise;
  };
  const attachBase = { ...deps, subtitleLangs: cfg.subtitleLangs };
  if (preparedSubsPromise) attachBase.preparedSubsPromise = preparedSubsPromise;
  const attachDepsForSession = async () => {
    const session = await getPlannedSession();
    if (!session) return attachBase;
    return {
      ...attachBase,
      ipcSession: session,
      sendIpc: (command, _target, timeoutMs) => session.send(command, timeoutMs),
    };
  };
  exited.then(() => {
    if (plannedSession) plannedSession.close();
  });

  // One shared file-loaded wait: subtitles and split audio both attach from the
  // same promise, so a launch never registers two duplicate observe_property
  // polls against the same player.
  let fileLoadedPromise = null;
  const getFileLoadedPromise = () => {
    if (!fileLoadedPromise) {
      fileLoadedPromise = (async () => {
        const attachDeps = await attachDepsForSession();
        return attachDeps.ipcSession
          ? attachDeps.ipcSession.waitForFileLoadedEvent(Number.isFinite(Number(deps.fileLoadedWaitMs))
            ? Math.max(0, Number(deps.fileLoadedWaitMs)) : PLAN_FILE_LOADED_TIMEOUT_MS)
          : waitForPlanFileLoaded(ipcPipe, attachDeps);
      })();
    }
    return fileLoadedPromise;
  };

  // A failover is a new load. The launch-scoped promise above is already
  // resolved for the rung mpv just left, so reusing it would fire audio-add
  // into a rung that has not opened yet. Wait for a fresh file-loaded and give
  // the new rung the same audio attach budget as the primary.
  const waitForNextFileLoaded = async () => {
    const attachDeps = await attachDepsForSession();
    return attachDeps.ipcSession
      ? attachDeps.ipcSession.waitForFileLoadedEvent(PLAN_AUDIO_WAIT_MS)
      : waitForPlanFileLoaded(ipcPipe, {
        ...attachDeps,
        fileLoadedWaitMs: PLAN_AUDIO_WAIT_MS,
      });
  };

  // Split audio for a failover rung. Rung 0's attach gives up when the primary
  // fails over, so the rung mpv actually landed on must announce and add its own
  // paired audio playlist.
  const attachRungAudio = async (rungEntry) => {
    if (!rungEntry || isSynthesizedEntry(rungEntry)) return [];
    const rawFiles = Array.isArray(rungEntry.audioFiles) ? rungEntry.audioFiles : [];
    if (!rawFiles.length) return [];
    const files = await relayAudioFiles(rawFiles);
    if (!files.length) return [];
    const audioDeps = await attachDepsForSession();
    const hintUrl = files[0] && files[0].url;
    const attached = await attachPlannedAudio(files, ipcPipe, {
      ...audioDeps,
      plannedAudioHint: isSafeUrl(hintUrl) ? hintUrl : null,
      onAudioError: (error) => {
        const reason = redactMpvStderr(String((error && error.message) || error));
        captureLogLine("audio-add failed: " + reason);
        appendLaunchLog("[" + new Date().toISOString() + "] failover split audio failed: " + reason);
      },
    });
    if (attached.length) {
      appendLaunchLog("[" + new Date().toISOString() +
        "] failover rung " + String(currentRung) + " split audio attached=" + attached.length);
    }
    return attached;
  };
  attachFailoverAudio = (index) => {
    pendingFailoverAudio = null;
    const rungEntry = ladderEntries[index];
    if (!rungEntry) return;
    void (async () => {
      try {
        const loaded = await Promise.race([
          waitForNextFileLoaded(),
          sleepUnref(PLAN_AUDIO_WAIT_MS).then(() => false),
        ]);
        if (!loaded || index !== currentRung) return;
        const subsForRung = Array.isArray(rungEntry.subs) && rungEntry.subs.length
          ? rungEntry.subs
          : (Array.isArray(plan.subs) ? plan.subs : []);
        const subDeps = subsForRung.length ? await attachDepsForSession() : null;
        await Promise.all([
          attachRungAudio(rungEntry),
          subsForRung.length
            ? attachPlannedSubtitles(msg, subsForRung, ipcPipe, subDeps)
            : Promise.resolve(),
        ]);
      } catch {
        // A missing audio or subtitle track must never disturb the video that is playing.
      }
    })();
  };

  if (pendingFailoverAudio !== null) attachFailoverAudio(pendingFailoverAudio);

  // HLS start and subtitles are best effort and must never delay or fail the
  // launch: they run behind "started" and only log when they cannot be done.
  // A synthesized master that actually embedded its split audio and subtitle
  // renditions needs no IPC re-attach (re-adding would open the same playlists a
  // second time and select a duplicate track). A synthesized master whose
  // recorded embedding lacked audio is NOT trusted: it gets the audio-add repair
  // pass over IPC like a plain split-audio entry.
  const embeddedTracks = isSynthesizedEntry(plan.primary) &&
    ((plan.primary.embeddedAudioUrls || []).length > 0 || !(plan.primary.audioFiles || []).length);
  // Only a failed attach after a real attempt changes the bandit reward. Audio
  // that was embedded in a synthesized master never sets this flag.
  let audioAttachFailed = false;
  let loadFailure = null;
  void (async () => {
    try {
      await waitForPlanIpc(ipcPipe, deps);
      const attachDeps = await attachDepsForSession();
      // HLS start is applied here, after the manifest duration is known,
      // instead of in the loadfile options (see planEntryOptions).
      const startSeconds = planEntryStartSeconds(plan.primary);
      // A launch with nothing to attach must not wait on file-loaded at all.
      // Raw .vtt/.srt/.ass sidecars are never embedded in a synthesized master,
      // so they attach whenever plan.subs is non-empty, even when the master
      // already carries its audio.
      const needsHlsSeek = startSeconds > 0 && isHlsEntry(plan.primary);
      const needsSubs = Array.isArray(plan.subs) && plan.subs.length > 0;
      const loaded = (needsHlsSeek || needsSubs) ? getFileLoadedPromise() : Promise.resolve();
      const [hlsSeek, attached] = await Promise.all([
        needsHlsSeek
          ? loaded.then(() => seekPlannedHlsStart(plan.primary, ipcPipe, attachDeps))
          : seekPlannedHlsStart(plan.primary, ipcPipe, attachDeps),
        needsSubs
          ? loaded.then(() => attachPlannedSubtitles(msg, plan.subs, ipcPipe, attachDeps))
          : Promise.resolve([]),
      ]);
      if (hlsSeek.sought) {
        appendLaunchLog("[" + new Date().toISOString() + "] planned HLS start seek=" + String(startSeconds));
      } else if (startSeconds > 0 && hlsSeek.reason === "duration-unknown") {
        appendLaunchLog("[" + new Date().toISOString() +
          "] planned HLS start seek=skipped (duration unknown)");
      }
      if (attached.length) {
        appendLaunchLog("[" + new Date().toISOString() + "] planned subtitles attached=" + attached.length);
      }
    } catch (error) {
      loadFailure = error;
      appendLaunchLog("[" + new Date().toISOString() + "] planned load task failed: " +
        redactMpvStderr(String((error && error.message) || error)));
    }
  })();

  // Split audio (FebBox-style external HLS audio playlist) is attached in the
  // background once the video frame is up: a slow or rejected audio manifest
  // must never delay or fail the video start. The attach runs against one
  // overall deadline derived from the file count (per-file IPC timeout is 2500 ms),
  // so N files cannot each burn the full first-frame wait.
  if (!embeddedTracks && plan.primary.audioFiles && plan.primary.audioFiles.length) {
    (async () => {
      try {
        const waitMs = Number.isFinite(Number(deps.audioWaitMs))
          ? Math.max(0, Number(deps.audioWaitMs)) : PLAN_AUDIO_WAIT_MS;
        // file-loaded resolves before the first frame is presented, so audio
        // can attach while the video is still opening instead of after it.
        // A file-loaded sample only means something once the player answers IPC:
        // without a persistent session a pipe that does not exist yet reports
        // "not loaded" at once, and audio-add would land in a spawning player.
        // waitForPlanIpc is bounded by PLAN_IPC_TIMEOUT_MS and falls back to the
        // first-frame/deadline race when the pipe never comes up.
        const loadedAfterIpc = waitForPlanIpc(ipcPipe, deps).then(
          () => getFileLoadedPromise(), () => false);
        await Promise.race([loadedAfterIpc, firstFrameSeen, sleepUnref(waitMs)]);
        // A rung-0 stall that is already failing over must not receive
        // audio-add: the command would land on the rung mpv is leaving, and the
        // attach then reads as "video with no sound".
        const primaryRung = rungs[0];
        if (primaryRung && (primaryRung.failed || currentRung > 0)) {
          appendLaunchLog("[" + new Date().toISOString() +
            "] planned split audio attach skipped (primary rung failed over)");
          return;
        }
        const audioDeadlineMs = Math.max(PLAN_AUDIO_WAIT_MS, 2500 * plan.primary.audioFiles.length + 300);
        const audioDeps = await attachDepsForSession();
        const audioFiles = await relayAudioFiles(plan.primary.audioFiles);
        if (!audioFiles.length) return;
        // Tell the player this rung is meant to have sound: mpv's ladder
        // supervisor repairs a missing audio track and fails a silent rung over
        // instead of counting a video-only playback as healthy. The hint rides
        // in the same batchSend as the audio-adds when an IPC session is up.
        const hintUrl = audioFiles[0] && audioFiles[0].url;
        const attached = await Promise.race([
          attachPlannedAudio(audioFiles, ipcPipe, {
            ...audioDeps,
            plannedAudioHint: isSafeUrl(hintUrl) ? hintUrl : null,
            onAudioError: (error) => {
              const reason = redactMpvStderr(String((error && error.message) || error));
              captureLogLine("audio-add failed: " + reason);
              appendLaunchLog("[" + new Date().toISOString() + "] planned split audio failed: " + reason);
            },
          }),
          sleepUnref(Math.max(waitMs, audioDeadlineMs)).then(() => []),
        ]);
        if (attached.length) {
          appendLaunchLog("[" + new Date().toISOString() + "] planned split audio attached=" + attached.length);
        } else if (plan.primary.audioFiles.length) {
          audioAttachFailed = true;
          // Zero attachments after a non-empty audioFiles is a real failure the
          // player must hear about: badge it instead of failing silently.
          captureLogLine("planned split audio attach skipped: no audio attached");
          appendLaunchLog("[" + new Date().toISOString() + "] planned split audio attach skipped");
        }
      } catch {
        // A missing audio track must not touch playback, but the bandit should
        // still learn that this origin's split-audio attach failed.
        if (plan.primary.audioFiles && plan.primary.audioFiles.length) audioAttachFailed = true;
      }
    })();
  }

  const pollMs = Math.max(75, Number(deps.pollMs) || 250);
  let quitSent = false;
  // A failover can leave mpv idle for one poll between rungs. With the faster
  // poll a single idle sample would quit into a rung that is still loading, so
  // confirm idle on a second consecutive poll before sending quit.
  let idleStreak = 0;
  const poll = setInterval(async () => {
    try {
      const ipcSend = deps.sendIpc || sendIpc;
      // Failover comes from stream-controller.lua's end-file reasons only; the
      // host no longer infers rung changes from a playlist-pos snapshot.
      if (firstFrameMs === null) {
        const timeReply = await ipcSend(["get_property", "time-pos"], ipcPipe, 500);
        if (Number(timeReply && timeReply.data) > 0) emitFirstFrame(Date.now() - startedAt);
      }
      // mpv is kept idle while the ladder loads (so a fast failure has a next
      // entry). Only quit after a grace period with no new frame/failover, or
      // stream-controller.lua could still be advancing the ladder.
      const graceMs = Number.isFinite(Number(deps.idleQuitGraceMs))
        ? Number(deps.idleQuitGraceMs) : PLAN_IDLE_QUIT_GRACE_MS;
      if (!quitSent && (firstFrameMs !== null || failoverTargets.size > 0) &&
          Date.now() - lastProgressAt >= graceMs) {
        const idleReply = await ipcSend(["get_property", "idle-active"], ipcPipe, 500);
        if (idleReply && idleReply.data === true) {
          idleStreak += 1;
          if (idleStreak >= 2) {
            quitSent = true;
            await ipcSend(["quit"], ipcPipe, 700).catch(() => {});
          }
        } else {
          idleStreak = 0;
        }
      }
    } catch { /* mpv is exiting */ }
  }, pollMs);
  if (poll.unref) poll.unref();

  // A player that is still alive but has produced no frame (rejected loadfile,
  // CDN stall) must not hold the session open indefinitely: mpv idles with a
  // dark window and the launcher never reports a reason. Break the wait, kill
  // the stuck player and retry the primary manifest through launchThin.
  const stallMs = Number.isFinite(Number(deps.noFrameTimeoutMs))
    ? Math.max(0, Number(deps.noFrameTimeoutMs)) : PLAN_NO_FRAME_TIMEOUT_MS;
  let stallTimer = null;
  const stalled = new Promise((resolve) => {
    if (!(stallMs > 0)) return;
    // Awaited deadline: the race caller needs the loop alive until it settles.
    stallTimer = setTimeout(() => resolve(STALL), stallMs);
  });
  let code = await Promise.race([exited, stalled]);
  if (code === STALL && firstFrameMs !== null) {
    // The frame arrived before the deadline: wait for the real exit instead.
    code = await exited;
  }
  if (stallTimer) clearTimeout(stallTimer);
  const stalledWithoutFrame = code === STALL;
  if (stalledWithoutFrame) code = null;
  clearInterval(poll);
  // A launch that never rendered a frame is a failure even when mpv exits 0
  // (clean idle shutdown). It is reported as one failure and nothing else: a
  // second player pointed at the same rejected URL only produced a dark window
  // and a false "ended" (measured: 403 -> failover, then started, then ended).
  if (firstFrameMs === null) firstFrameMs = 0;
  if (firstFrameMs === 0) {
    // taskkill /T /F the whole tree (mpv plus a yt-dlp child) and wait for the
    // window to actually go, so a dark force-window=immediate player is never
    // left behind.
    await retirePlannedChild(child, exited, deps.retireTimeoutMs, deps);
    releaseSynthesized();
    const rung = rungs[currentRung];
    if (rung && !rung.failed) {
      rung.failed = true;
      rung.reason = stalledWithoutFrame ? "no frame" : "exit " + String(code);
    }
    const loadDetail = loadFailure
      ? " (load: " + redactMpvStderr(String(loadFailure.message || loadFailure)) + ")"
      : "";
    const reason = (stalledWithoutFrame
      ? "mpv produced no frame within " + stallMs + " ms"
      : "mpv exited before playback") + loadDetail + stderrDetail();
    appendLaunchLog("[" + new Date().toISOString() + "] planned ladder failed: rungs=" +
      rungs.map((item) => String(item.index) + ":" + (item.httpStatus || "-")).join(","));
    send("failed", {
      reason,
      code: "PLAN_NO_FRAME",
      stderrTail: stderrTail(),
      rungs: rungSummary(),
    });
    // No rung ever rendered: the leading arm earns nothing. Audio silence is
    // already implied, so it is not penalized a second time.
    recordStrategyOutcome(false, firstFrameMs, true);
    return {
      ok: false,
      error: reason,
      code: "PLAN_NO_FRAME",
      pid: child.pid || null,
      ipcPipe,
      planned: true,
      firstFrameMs,
      events,
      command: publicCommand(mpvBin, args),
    };
  }
  // An ended event carries why the player is gone: the host quit it after an
  // idle ladder, mpv reported an error, or it reached end of file. A port that
  // disappears is tagged host-lost by the extension, never as a clean eof.
  const endedCause = quitSent ? "quit" : (Number.isFinite(code) && code !== 0 ? "error" : "eof");
  send("ended", { code: Number.isFinite(code) ? code : null, cause: endedCause });
  // A live frame wins even if a later failover happened; only a rung that
  // failed before the first frame is recorded as a miss.
  const primaryFirstFrame = !failedOverBeforeFrame;
  // Ground truth beats the plan: stream-controller.lua reports the selected
  // track (aid/samplerate) and the rendered height. Without a telemetry marker
  // fall back to the split-audio attach result.
  const winningIndex = rungs.findIndex((rung) => rung.played);
  const winningFallback = !primaryFirstFrame && winningIndex > 0 ? ladderEntries[winningIndex] : null;
  const audioExpected = Boolean((winningFallback || plan.primary).audioFiles?.length);
  const audioOk = observed.samplerate != null
    ? ((observed.aid !== "no" && Number(observed.samplerate) > 0) || !audioExpected)
    : !audioAttachFailed;
  recordStrategyOutcome(primaryFirstFrame, firstFrameMs, audioOk, winningFallback);
  return {
    ok: true,
    error: null,
    code: "OK",
    pid: child.pid || null,
    ipcPipe,
    planned: true,
    firstFrameMs,
    events,
    command: publicCommand(mpvBin, args),
  };
}

function relayLog(message) {
  appendLaunchLog("[" + new Date().toISOString() + "] " + message);
}

function runRelayDaemonConfig() {
  const configArgIndex = process.argv.indexOf("--relay-config");
  const configPath = configArgIndex >= 0 ? process.argv[configArgIndex + 1] : null;
  const resultPathArgIndex = process.argv.indexOf("--relay-result");
  const resultPathFromArg = resultPathArgIndex >= 0 ? process.argv[resultPathArgIndex + 1] : null;
  const writeResult = (payload, resultPath) => {
    if (!resultPath) return;
    try {
      fs.writeFileSync(resultPath, JSON.stringify(payload), { encoding: "utf8", mode: 0o600 });
    } catch (err) {
      relayLog("relay result write failed: " + String((err && err.message) || err));
    }
  };
  let request = null;
  try {
    request = configPath ? JSON.parse(fs.readFileSync(configPath, "utf8")) : null;
  } catch (err) {
    const message = String((err && err.message) || err);
    relayLog("relay config parse failed: " + message);
    writeResult({ ok: false, error: message }, resultPathFromArg);
    process.exit(1);
    return;
  }
  const resultPath = (request && request.resultPath) || resultPathFromArg;
  const fail = (err) => {
    const message = String((err && err.message) || err);
    relayLog("relay daemon failed: " + message);
    writeResult({ ok: false, error: message }, resultPath);
    process.exit(1);
  };
  try {
    const run = request && request.kind === "master"
      ? relay.startMasterRelay(request.videoUrl, request.videoHeaders || {}, request.audioUrl, request.audioHeaders || {})
        .then((result) => ({ ok: true, masterRelayUrl: result.masterRelayUrl }))
      : relay.startRelay(request.url, request.headers || {})
        .then((relayUrl) => ({ ok: true, relayUrl }));
    run.then((payload) => {
      for (const entry of relay.activeRelays.values()) {
        if (entry.server) entry.server.ref();
      }
      writeResult(payload, resultPath);
      const keepAlive = setInterval(() => {
        relay.cleanupOldRelays();
        if (relay.activeRelays.size === 0) {
          clearInterval(keepAlive);
          process.exit(0);
        }
      }, 30000);
      if (typeof keepAlive.unref === "function") keepAlive.unref();
      const shutdown = () => { clearInterval(keepAlive); process.exit(0); };
      process.on("SIGTERM", shutdown);
      process.on("SIGINT", shutdown);
      process.stdin.resume();
      process.stdin.on("end", shutdown);
      process.stdin.on("close", shutdown);
    }).catch(fail);
  } catch (err) {
    fail(err);
  }
}

function startClipboardWatch() {
  const { spawn } = require("child_process");
  let last = "";
  const tick = () => {
    const cfg = readConfig();
    if (!cfg.clipboardWatch) return;
    let child;
    if (isWindows()) {
      child = spawn("powershell", ["-NoProfile", "-Command", "try { Get-Clipboard -Raw } catch { }"], { windowsHide: true });
    } else if (isMacOS()) {
      child = spawn("pbpaste");
    } else {
      child = spawn("xclip", ["-selection", "clipboard", "-o"]);
    }
    let out = "";
    child.stdout.on("data", (d) => { out += d.toString("utf8"); });
    child.on("close", () => {
      const clip = out.trim();
      if (!clip || clip === last) return;
      last = clip;
      if (isSafeUrl(clip)) {
        const flag = path.join(configDir(), "clipboard-prompt.json");
        ensureDir(configDir());
        fs.writeFileSync(flag, JSON.stringify({ url: clip, ts: Date.now() }), "utf8");
      }
    });
  };
  const timer = setInterval(tick, 2500);
  if (typeof timer.unref === "function") timer.unref();
}

// The sweep is a synchronous readdir of os.tmpdir(), which can hold thousands of
// entries on Windows. A host is spawned per click, so run it from an unref'd
// timer after the first message has had the event loop instead of before stdin
// is attached.
const STARTUP_SWEEP_DELAY_MS = 2000;
function scheduleStartupSweep(deps = {}) {
  const sweep = deps.sweep || sweepSynthesizedMasters;
  const config = deps.readConfig || readConfig;
  const setTimer = deps.setTimer || setTimeout;
  const timer = setTimer(() => {
    try {
      sweep({ synthesizedMasterTtlMs: config().synthesizedMasterTtlMs });
    } catch { /* best effort */ }
  }, STARTUP_SWEEP_DELAY_MS);
  if (timer && typeof timer.unref === "function") timer.unref();
  return timer;
}

function main() {
  if (process.argv.includes("--prepare-worker")) {
    prepareCache.runPrepareWorkerFromArgv(process.argv)
      .then(() => process.exit(0))
      .catch(() => process.exit(1));
    return;
  }
  if (process.argv.includes("--resolve-worker")) {
    resolveCache.runWorkerFromArgv(process.argv).catch(() => process.exit(1));
    return;
  }
  if (process.argv.includes("--relay-config") || process.argv.includes("--relay-daemon")) {
    runRelayDaemonConfig();
    return;
  }
  ensureDir(configDir());
  // Remove masters a previous hover prepared but the click never used; the
  // prepare worker's own TTL timer cannot outlive the worker process.
  scheduleStartupSweep();
  if (process.argv.includes("--clipboard-watch")) {
    startClipboardWatch();
  }

  let inFlight = 0;
  let stdinEnded = false;
  const maybeExit = () => {
    if (stdinEnded && inFlight === 0) process.exit(0);
  };
  process.stdin.on("error", () => process.exit(1));
  const framer = createFramer(async (msg) => {
    inFlight += 1;
    try {
      const result = await handle(msg, { emit: writeOut, writeTelemetry: true });
      writeOut(result);
      if (msg && msg.action === "launchPlan") stdinEnded = true;
    } catch (err) {
      writeOut({
        ok: false,
        error: String(err.message || err),
        code: "LAUNCH_FAILED",
        command: findMpv() ? [findMpv()] : [],
      });
    } finally {
      inFlight -= 1;
      maybeExit();
    }
  }, (err) => {
    writeOut({ ok: false, error: String(err.message || err), code: "BAD_URL", command: [] });
  });

  process.stdin.on("data", (chunk) => framer.push(chunk));
  process.stdin.on("end", () => {
    stdinEnded = true;
    closeAllMseRelays();
    maybeExit();
  });
  process.on("exit", closeAllMseRelays);
  process.on("SIGINT", () => { closeAllMseRelays(); process.exit(0); });
  process.on("SIGTERM", () => { closeAllMseRelays(); process.exit(0); });
}

if (require.main === module) {
  main();
}

module.exports = {
  HOST_NAME,
  buildRegistryKeys,
  buildManifestPaths,
  handle,
  writeOut,
  registerId,
  launchThin,
  launchPlanned,
  holdFallbackPlayer,
  prepareStreams,
  planEntryOptions,
  planLaunchArgs,
  planPrimaryArgs,
  waitForPlanFileLoaded,
  seekPlannedHlsStart,
  attachPlannedSubtitles,
  attachAudioToPlayer,
  appendLaunchTelemetry,
  launchTelemetryPath,
  sanitizeTelemetryLabel,
  registerSynthesizedMasterCleanup,
  releaseSynthesizedMasters,
  cleanupSynthesizedMasters,
  formatThinResolveLog,
  pageUrlForState,
  playerWindowVisible,
  players,
  scheduleStartupSweep,
  STARTUP_SWEEP_DELAY_MS,
};
