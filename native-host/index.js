"use strict";

const fs = require("fs");
const path = require("path");
const { spawn, spawnSync } = require("child_process");
const { encodeMessage, createFramer, sanitizeEvent, validateLaunchPlan,
  cleanPlanSubtitle, synthesizedMasterPath, validBridgeId } = require("./protocol");
const { createBridgePort } = require("./bridge-port");
const { createTrace } = require("./bridge-trace");
const { buildPlan, sweepSynthesizedMasters } = require("./stream-plan");
const { createMemoryMaster } = require("./memory-master");
const { indexVod } = require("./hls-index");
const { createLoadScope } = require("./load-scope");
const { createCaptionQueue } = require("./caption-queue");
const { matchingChildTarget, provenChildRead, classifyRead } = require("./read-policy");
const { findMpv, appendLaunchLog, publicCommand, resolveYtdlFormat, sendIpc, isProcessAlive, processLooksLikeMpv,
  loadFileIpc, loadfilePlan, materializeSubtitles, cleanStaleTempSubs, mediaDisplayTitle } = require("./mpv-launcher");
const players = require("./players");
const relay = require("./stream-relay");
const { readConfig, writeConfig, configDir, ensureDir, DEFAULTS } = require("./config");
const { isSafeUrl, launchHeaders, sharedHeaderPromotion, promotedHeaderValues, globalHeaderArgs,
  joinHeaderFields, ytdlSupported, isLoopbackUrl } = require("./sanitizer");
const { LAVF_IO_OPTION_LIST, buildScriptOptsValue, buildYtdlRawOptions,
  readaheadRampSeconds } = require("./mpv-options");
const { parseFilename } = require("./filename-parser");
const { convertSubtitle, hasInlineVtt, parseVttCues } = require("./vtt-converter");
const { isWindows, isMacOS } = require("./platform");
const resolveCache = require("./resolve-cache");
const prepareCache = require("./prepare-cache");
const { openIpcSession, readPlaylistEntry, pollLoadedEntry } = require("./ipc-batch");
const strategyRouter = require("./origin-strategy");
const taxonomy = require("../browser-extension/shared/player-taxonomy.js");

const LATE_SUBTITLE_SESSION_MS = 18000;
const lateSubtitleSessions = new Map();
const { createAudioRelays } = require("./audio-relays");
const { createHandoffSession } = require("./handoff-session");
const { createReadiness } = require("./readiness");
const { createPrime } = require("./prime-player");
const { createMirror } = require("./state-mirror");
const { createRecovery } = require("./recovery-state");
const { createLaunchEvents } = require("./launch-events");
const { createControls } = require("./player-control");
const handoffSessions = new Map();
const captionReads = new Map();

// WP-17: one supervised idle prime player, held between the browser's
// foreground intent (primePlayer) and a negotiated handoff claim. The V1
// standby above is a separate, detached path and is never claimed here.
let primeHandle = null;
let primeReservationId = null;
let primeAbort = null;
let primeSeq = 0;
let activeControls = null;
// WP-22: the live return transaction finisher for the current launch.
let activeFinishReturn = null;
let activeFinishReturnOwner = null;

function primeMarkerBus() {
  const subs = new Set();
  return {
    subscribe(fn) { subs.add(fn); return () => subs.delete(fn); },
    emit(marker) { for (const fn of [...subs]) fn(marker); },
  };
}

function primeSessionAdapter(pipe, bus) {
  let current = null;
  const ensure = () => {
    if (!current || current.closed) current = openIpcSession(pipe);
    return current;
  };
  return {
    send: (command, timeoutMs) => ensure().send(command, timeoutMs),
    batchSend: (commands, timeoutMs) => ensure().batchSend(commands, timeoutMs),
    waitForFileLoadedEvent: (ms, expected) => ensure().waitForFileLoadedEvent(ms, expected),
    ownsFileLoad: (expected) => ensure().ownsFileLoad(expected),
    currentLoad: () => (current && !current.closed
      ? current.currentLoad() : { id: null, generation: 0, loaded: false }),
    onEvent: (name, fn) => ensure().onEvent(name, fn),
    onMarker: (fn) => bus.subscribe(fn),
    close: () => { try { current?.close(); } catch { /* already closed */ } current = null; },
    get closed() { return !current || current.closed; },
  };
}

async function forgetPrimeReservation(deps, registryFile) {
  if (!primeReservationId) return;
  const id = primeReservationId;
  primeReservationId = null;
  try {
    await players.withLock(registryFile, () => {
      const registry = players.readRegistry(registryFile);
      players.removeLaunch(registry, id);
      players.writeRegistry(registryFile, registry);
    }, deps);
  } catch { /* best effort */ }
}

async function spawnPrimeChild(cfg, deps, registryFile) {
  const mpvBin = (deps.findMpv || findMpv)();
  if (!mpvBin) return null;
  primeSeq += 1;
  const pipe = deps.primePipe ||
    `\\\\.\\pipe\\enhanced-mpv-prime-${process.pid}-${primeSeq}`;
  const primeExtra = ["--force-window=no", "--mute=yes", "--window-minimized=yes"];
  if (typeof cfg.mpvConfigDir === "string" && cfg.mpvConfigDir &&
      !/[\r\n\0]/.test(cfg.mpvConfigDir)) {
    primeExtra.push("--config-dir=" + cfg.mpvConfigDir);
  }
  const args = planLaunchArgs(pipe, primeExtra, null, cfg, deps);
  let child;
  try {
    child = (deps.spawnMpv || spawn)(mpvBin, args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: false,
      shell: false,
      env: { ...process.env, ENHANCED_MPV_LADDER: "1", ENHANCED_MPV_HANDOFF: "1",
        ENHANCED_MPV_READY_V2: "1", ENHANCED_MPV_PRIME: "1",
        ENHANCED_MPV_HANDOFF_LOADER: "0", ENHANCED_MPV_HANDOFF_PAUSED: "0",
        ENHANCED_MPV_HANDOFF_FEEDER: "0", ENHANCED_MPV_HANDOFF_RUNGS: "0" },
    });
  } catch {
    return null;
  }
  const bus = primeMarkerBus();
  let stdoutBuffer = "";
  child.stdout?.on("data", (chunk) => {
    const lines = (stdoutBuffer + chunk.toString("utf8")).split("\n");
    stdoutBuffer = lines.pop() || "";
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (line.startsWith(PLAN_EVENT_PREFIX)) {
        try { bus.emit(JSON.parse(line.slice(PLAN_EVENT_PREFIX.length))); } catch { /* ignore */ }
      }
    }
  });
  child.stderr?.on("data", () => {}); // captured and drained, never echoed
  process.once("exit", () => { try { child.kill(); } catch { /* already gone */ } });
  // Reservation only: the exclusive lock is released before the idle wait.
  const reserved = await players.withLock(registryFile, () => {
    const registry = players.readRegistry(registryFile);
    if (players.newestLive(registry, deps)) return false;
    primeReservationId = "prime-" + child.pid;
    players.recordLaunch(registry, {
      id: primeReservationId, pid: child.pid, pipe, kind: "prime",
      startedAt: new Date().toISOString(),
    });
    players.writeRegistry(registryFile, registry);
    return true;
  }, deps).catch(() => false);
  if (!reserved) {
    try { child.kill(); } catch { /* already gone */ }
    return null;
  }
  child.once?.("exit", () => { void forgetPrimeReservation(deps, registryFile); });
  return { child, session: primeSessionAdapter(pipe, bus), pipe };
}

async function startPrimePlayer(deps = {}) {
  if (primeHandle && primeHandle.state !== "closed") {
    return primeHandle.state === "idle" ? "idle" : "starting";
  }
  primeHandle = null;
  let cfg = deps.config || {};
  if (!deps.config) {
    try { cfg = readConfig() || {}; } catch { cfg = {}; }
  }
  if (cfg.keepWarm === false) return "skipped";
  const registryFile = players.registryPath(deps);
  try {
    if (players.newestLive(players.readRegistry(registryFile), deps)) return "skipped";
  } catch { /* unreadable registry: the reservation lock still guards spawn */ }
  if (!primeAbort || primeAbort.signal.aborted) primeAbort = new AbortController();
  primeHandle = createPrime({
    spawn: () => spawnPrimeChild(cfg, deps, registryFile),
    now: Date.now,
    signal: primeAbort.signal,
  });
  void primeHandle.start()
    .then((started) => { if (!started && primeHandle?.state === "closed") primeHandle = null; })
    .catch(() => { if (primeHandle?.state === "closed") primeHandle = null; });
  return "starting";
}

// A request carries only the launch ID. The worker still owns the selected
// track and its frame. A reply supplies bounded text, never a URL to fetch.
function requestSelectedCues(launchId, send) {
  return new Promise((resolve) => {
    const finish = (body) => {
      clearTimeout(timer);
      captionReads.delete(launchId);
      resolve(body);
    };
    // Ref'd: with no reply this timer is the only settler of the awaited
    // read; finish() clears it when a reply lands.
    const timer = setTimeout(() => finish(""), 2200);
    captionReads.set(launchId, finish);
    send("caption-request");
  });
}

// V2 cues-only read (WP-15): separate from the V1 requestSelectedCues path
// above. The reply carries bounded inlineVtt text only, keyed by requestId;
// a late reply after timeout finds no entry and is dropped.
const captionReadsV2 = new Map();
let captionRequestSeq = 0;
function requestCaptionCuesV2(launchId, send, timeoutMs = 1200) {
  return new Promise((resolve) => {
    const requestId = "cap-" + (++captionRequestSeq);
    const finish = (body) => {
      clearTimeout(timer);
      captionReadsV2.delete(requestId);
      resolve(body);
    };
    const timer = setTimeout(() => finish(""), timeoutMs);
    captionReadsV2.set(requestId, { finish, launchId });
    send("caption-request", { requestId, mode: "cues-only" });
  });
}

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

const { HOST_NAME, buildRegistryKeys, buildManifestPaths, registerId } = require("./registration");

function writeOut(obj) {
  const buf = encodeMessage(obj);
  fs.writeSync(1, buf);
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
    case "attachLateSubtitles":
      return attachLatePlannedSubtitles(msg);
    case "cancelLateSubtitles":
      return { ok: true, cancelled: cancelLateSubtitleSession(msg), lateSubtitleReply: true };
    case "prewarm":
      return prewarmForExtension(msg, deps);
    case "cancelPrewarm":
      // Only an explicit flag comes from the extension: the resolver picks its
      // own cache directory and process-kill helpers.
      return resolveCache.cancelPrewarm(msg.url || msg.videoId, { invalidate: msg.invalidate === true });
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
    case "browserCaptionReply": {
      const pendingV2 = msg.requestId ? captionReadsV2.get(msg.requestId) : null;
      if (pendingV2) {
        const bounded = typeof msg.inlineVtt === "string" &&
          Buffer.byteLength(msg.inlineVtt, "utf8") <= 262144 && hasInlineVtt(msg);
        pendingV2.finish(bounded ? msg.inlineVtt : "");
        return { ok: true, captionReply: true };
      }
      captionReads.get(msg.launchId)?.(hasInlineVtt(msg) ? msg.inlineVtt : "");
      return { ok: true, captionReply: true };
    }
    case "bridgeControl": {
      if (!activeControls) {
        return { ok: false, code: "SUPERSEDED", data: null, bridgeControl: true,
          requestId: msg.requestId };
      }
      const controlResult = await activeControls.apply(msg).catch(() => null);
      if (!controlResult) {
        return { ok: false, code: "NOT_CONFIRMED", data: null, bridgeControl: true,
          requestId: msg.requestId };
      }
      return { ...controlResult, bridgeControl: true };
    }
    case "finishReturn": {
      const finishResult = activeFinishReturn
        ? await activeFinishReturn(msg).catch(() => null) : null;
      return {
        reply: "finishReturn", requestId: msg.requestId,
        ok: finishResult?.ok === true,
        code: finishResult?.code || "RETURN_REFUSED", data: null,
      };
    }
    case "handoffControl": {
      const session = handoffSessions.get(msg.launchId);
      const ok = session ? await session.control(msg).catch(() => false) : false;
      return { handoffReply: true, ok };
    }
    case "launchHandoff":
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
    case "bridgeHello": {
      // Direct handle callers may supply the port context; main() dispatches
      // bridgeHello through it before handle() is ever reached.
      if (deps.bridge && typeof deps.bridge.receive === "function") {
        const reply = await deps.bridge.receive(msg);
        if (reply) return reply;
      }
      return {
        reply: "bridgeHello",
        requestId: typeof msg.requestId === "string" && /^[A-Za-z0-9._:-]{1,64}$/.test(msg.requestId)
          ? msg.requestId : "invalid",
        ok: false,
        code: "UNSUPPORTED",
        data: null,
      };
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
    return Boolean(reply && reply.error === "success" && Number(reply.data) === state.pid);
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
      if (deps.canAttach && !await deps.canAttach()) break;
      await ipcSend(["sub-add", file, "auto", lang || "YouTube", lang], pipe, 900);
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

function isYouTubePlaybackUrl(url) {
  try {
    return /(?:^|\.)(?:youtube\.com|youtu\.be|googlevideo\.com)\.?$/i.test(new URL(url).hostname);
  } catch {
    return false;
  }
}

// A failed Node spawn returns a ChildProcess without a PID and emits error on
// the next turn. Install the listener before yielding or registering the PID.
function detachedSpawnReady(child) {
  return new Promise((resolve) => {
    if (typeof child.once === "function") child.once("error", () => resolve(false));
    if (Number.isInteger(child.pid) && child.pid > 0) resolve(true);
    else if (typeof child.once !== "function") resolve(false);
  });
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
      title: mediaDisplayTitle(msg.title),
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
  const candidateSubtitles = mergeSubtitleFallbacks(msg.subtitles, resolved.subtitles);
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
        url: msg.url,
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
          await attachThinSubtitles(files, ipcPipe, { index: 0, url: resolved.playUrl }, deps);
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
      // ytdl_hook can recover captions on other hosts. On YouTube a fresh
      // anonymous extraction can hit the bot check and lose working playback.
      if (!raced.length && resolved.cacheHit && resolved.useYtdl === false
        && pendingSubtitles.length && msg.url
        && ![msg.url, msg.pageUrl, resolved.playUrl].some(isYouTubePlaybackUrl)) {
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
            const previousIds = !queue && subtitlePromise ? await readPlaylistIds(recorded.pipe, deps) : null;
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
              if (previousIds && subtitlePromise) {
                // Same wait as a fresh spawn, but on the reused player's pipe.
                // This is awaited on purpose: a one-shot launch exits the host
                // right after the reply, so a background attach would die first.
                const reusePipe = recorded.pipe;
                try {
                  const files = subtitleFiles.length ? subtitleFiles : await subtitlePromise;
                  if (files.length) {
                    await attachThinSubtitles(files, reusePipe, { index: 0, url: resolved.playUrl, previousIds }, deps);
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
    const ready = await detachedSpawnReady(child);
    await retireTask.catch(() => {});
    if (!ready) {
      players.writeRegistry(registryFile, registry);
      return { ok: false, error: "Could not start mpv", code: "LAUNCH_FAILED", command: [] };
    }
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
// A page fallback rung gets its own startup deadline of this length from the
// moment the failover selects it: mpv's extractor keeps the player idle
// while it works, so the generic idle cleanup must not retire the rung
// before its own deadline expires.
const PLAN_PAGE_FALLBACK_TIMEOUT_MS = 12000;
const TERMINATION_INITIATORS = new Set([
  "mpv", "host-idle-quit", "host-stall-timeout", "host-retire", "handoff-cancel", "host-exit", "spawn-error",
]);

// Telemetry labels are a fixed shape (a short lowercase word, optionally one
// short token such as "exit 1" or "no frame"). Anything else, such as a stderr
// fragment that could carry a URL, becomes "other".
function sanitizeTelemetryLabel(value) {
  if (typeof value !== "string" || !value) return "";
  const label = value.toLowerCase().trim();
  return /^[a-z][a-z0-9-]{0,23}(?: [a-z0-9-]{1,12})?$/.test(label) ? label : "other";
}

function rungFailureReason(reason, httpStatus) {
  if (reason === "pre-load-stall" || reason === "health" || reason === "no-audio") return reason;
  if (httpStatus) return "http-error";
  if (reason === "timeout" || reason === "exit-before-frame") return reason;
  if (reason === "error" || reason === "loading failed" || reason === "unrecognized file format") return "load-error";
  return "other";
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
const liveMemoryMasters = new Set();
let synthesizedMasterExitHookInstalled = false;

async function publishMemoryMaster(entry, deps = {}, handles = null) {
  const spec = entry && entry.masterSpec;
  if (!spec) return null;
  const create = deps.createMemoryMaster || createMemoryMaster;
  const handle = await create({ lines: spec.lines, children: spec.children });
  if (handles) handles.push(handle);
  if (handle) liveMemoryMasters.add(handle);
  return handle;
}

function closeMemoryMaster(handle) {
  if (!handle) return;
  liveMemoryMasters.delete(handle);
  try { handle.close(); } catch { /* already closed */ }
}

function unlinkSynthesizedMaster(localPath) {
  try { fs.unlinkSync(localPath); } catch { /* already gone */ }
}

function cleanupSynthesizedMasters() {
  for (const localPath of synthesizedMasterFiles) unlinkSynthesizedMaster(localPath);
  synthesizedMasterFiles.clear();
  for (const handle of [...liveMemoryMasters]) closeMemoryMaster(handle);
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
  const title = mediaDisplayTitle(entry?.title).slice(0, 200);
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
    if (deps.canAttach && !await deps.canAttach()) return { sought: false, reason: "superseded" };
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

async function readPlaylistIds(target, deps = {}) {
  try {
    const reply = await (deps.sendIpc || sendIpc)(["get_property", "playlist"], target, 500);
    if (reply?.error === "success" && Array.isArray(reply.data)) {
      return new Set(reply.data.map((entry) => entry?.id).filter(Number.isSafeInteger));
    }
  } catch { /* missing IPC prevents proving a replacement belongs to this launch */ }
  return null;
}

function loadStillCurrent(target, expected, deps, isCurrent = () => true) {
  return async () => {
    if (!isCurrent()) return false;
    try {
      const session = deps.ipcSession;
      const ownsLoad = session
        ? (!session.closed && (typeof session.ownsFileLoad !== "function" || await session.ownsFileLoad(expected)))
        : (await readPlaylistEntry(
          (command, timeout) => (deps.sendIpc || sendIpc)(command, target, timeout), expected)) !== null;
      return ownsLoad && isCurrent();
    } catch {
      return false;
    }
  };
}

// Post-attach readback (WP-14/WP-15): a sub-add mpv accepted can still be
// discarded by a later demuxer restart, so an attach count alone never
// proves the selected caption exists. Success is an external, selected sub
// in track-list. Returns true/false for an array answer, or null when the
// reply carries no track list at all (unknown: keep the legacy accept).
async function readSelectedExternalSub(sendCommand) {
  try {
    const reply = await sendCommand(["get_property", "track-list"], 500);
    if (!reply || reply.error !== "success" || !Array.isArray(reply.data)) return null;
    return reply.data.some((track) => track && track.type === "sub" &&
      track.external === true && track.selected === true);
  } catch {
    return null;
  }
}

async function attachThinSubtitles(files, target, expected, deps) {
  const waitMs = deps.fileLoadedWaitMs ?? 6000;
  const session = deps.ipcSession;
  const sender = (command, timeout) => (deps.sendIpc || sendIpc)(command, target, timeout);
  if (session && typeof session.waitForFileLoadedEvent === "function") {
    const scope = createLoadScope({ session, expected });
    let attached = null;
    try {
      if (await scope.loaded(waitMs)) {
        attached = await attachSubtitleFiles(files, target, {
          ...deps,
          canAttach: async () => scope.owns(),
        });
      }
    } finally {
      scope.dispose();
    }
    if (attached > 0 && (await readSelectedExternalSub(sender)) !== false) return attached;
    // Fast path missed, attached zero sidecars, or attached sidecars the
    // readback cannot see (a demuxer restart discarded them): fall through
    // to the preserved legacy poll guard instead of dropping the sidecar
    // (WP-14 fix). scope.owns() is stricter than loadStillCurrent (it also
    // requires currentLoad().loaded), so a demuxer restart between loaded()
    // and the attach can refuse every sub-add; the poll guard only needs a
    // live session owning the expected load.
  }
  if (await waitForPlanFileLoaded(target, { ...deps, fileLoadedWaitMs: waitMs }, expected)) {
    const pollDeps = { ...deps, canAttach: loadStillCurrent(target, expected, deps) };
    let attached = await attachSubtitleFiles(files, target, pollDeps);
    if (attached > 0) {
      if ((await readSelectedExternalSub(sender)) !== false) return attached;
      // Accepted but invisible in track-list: one fresh attach through the
      // same poll-guard ownership check, then report that leg's count.
      const retry = await attachSubtitleFiles(files, target, pollDeps);
      if (retry > 0) attached = retry;
    }
    return attached;
  }
  return 0;
}

async function waitForPlanFileLoaded(target, deps = {}, expected) {
  const ipcSend = deps.sendIpc || sendIpc;
  const waitMs = Number.isFinite(Number(deps.fileLoadedWaitMs))
    ? Math.max(0, Number(deps.fileLoadedWaitMs)) : PLAN_FILE_LOADED_TIMEOUT_MS;
  const pollMs = Math.max(10, Number(deps.fileLoadedPollMs) || PLAN_FILE_LOADED_POLL_MS);
  const deadline = Date.now() + waitMs;
  const send = (command, timeoutMs) => ipcSend(command, target, timeoutMs);
  let wait = Math.min(75, pollMs);
  for (;;) {
    try {
      if (deps.isLoadCurrent && !deps.isLoadCurrent()) return false;
      if (expected) {
        const id = await readPlaylistEntry(send, expected);
        if (id != null && await pollLoadedEntry(send, expected, id)) {
          if (deps.isLoadCurrent && !deps.isLoadCurrent()) return false;
          expected.entryId = id;
          return true;
        }
      } else {
        // Retain the unscoped probe for callers only checking for any file.
        const idle = await send(["get_property", "idle-active"], 500);
        if (idle && idle.error && idle.error !== "success") return false;
        if (idle && idle.data === false) {
          const file = await send(["get_property", "filename"], 500);
          if (file && typeof file.data === "string" && file.data.length > 0) return true;
        }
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
  if (sub?.selected === true) return -1;
  const lang = String((sub && sub.language) || "").toLowerCase();
  const base = lang.split(/[-_]/)[0];
  if (lang && (preferred.has(lang) || preferred.has(base))) return 0;
  if ((lang && lang !== "und") || (sub && sub.label)) return 1;
  return 2;
}

// YouTube signs every caption rendition on /api/timedtext and throttles a burst
// from one IP, so a page's tracks are fetched one at a time; a broadcast burst
// would also throttle the split-audio and manifest requests of the same launch.
function isYoutubeTimedtextUrl(value) {
  try {
    const parsed = new URL(value);
    return /(^|\.)youtube(?:-nocookie)?\.com$/i.test(parsed.hostname) &&
      parsed.pathname === "/api/timedtext";
  } catch {
    return false;
  }
}

function hasValidatedBrowserCues(sub) {
  return hasInlineVtt(sub) && parseVttCues(sub.inlineVtt).length > 0;
}

function subtitleLanguageKey(sub) {
  return String((sub && sub.language) || "").trim().toLowerCase().split(/[-_]/)[0];
}

// Browser tracks keep priority when their cues are readable. Extractor
// tracks from a prewarm stay as independent fallbacks for matching
// languages whose browser cues are empty or unusable; they are never
// marked selected here, so the frame retry and alternate promotion in
// attachPlannedSubtitles still decide what actually plays.
function mergeSubtitleFallbacks(browserSubs, extractorSubs) {
  const browser = (Array.isArray(browserSubs) ? browserSubs : [])
    .filter((sub) => sub && typeof sub.url === "string" && sub.url);
  const extractor = (Array.isArray(extractorSubs) ? extractorSubs : [])
    .filter((sub) => sub && typeof sub.url === "string" && sub.url);
  const validatedLangs = new Set(browser
    .filter(hasValidatedBrowserCues)
    .map(subtitleLanguageKey)
    .filter(Boolean));
  const browserLangs = new Set(browser
    .map(subtitleLanguageKey)
    .filter((lang) => lang && lang !== "und"));
  const seen = new Set();
  const out = [];
  const push = (sub) => {
    if (seen.has(sub.url)) return;
    seen.add(sub.url);
    out.push(sub);
  };
  for (const sub of browser) if (hasValidatedBrowserCues(sub)) push(sub);
  for (const sub of extractor) {
    const lang = subtitleLanguageKey(sub);
    if (lang && validatedLangs.has(lang)) continue;
    if (lang && lang !== "und" && browserLangs.size && !browserLangs.has(lang)) continue;
    push(sub);
  }
  for (const sub of browser) push(sub);
  return out;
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
  const sequential = candidates.some((sub) => isYoutubeTimedtextUrl(sub.url));
  if (deps.captionV2 === true) {
    // Selected caption first, independently of the rest (WP-15): the
    // returned promise resolves with the selected track only; remaining
    // tracks attach later through onRemainingSubtitles.
    const queue = createCaptionQueue(candidates, {
      materialize: async (sub) => {
        let skipReason = "";
        const files = await materialize({
          subtitles: [sub],
          headers: sub.headers || {},
          onSkip: (reason) => {
            skipReason = reason;
            const safe = /^(http-status \d{3}|timeout|unsafe-url|network [A-Z0-9_]{2,32}|network unknown|storyboard|empty)$/.test(reason);
            (deps.appendLaunchLog || appendLaunchLog)("planned subtitle skipped=" + (safe ? reason : "unavailable"));
          },
        });
        const list = Array.isArray(files) ? files : [];
        if (!list.length && /^http-status (429|503)$/.test(skipReason)) {
          throw Object.assign(new Error(skipReason), { code: "RATE_LIMITED" });
        }
        return list.map((file) => {
          let lang = String(sub.language || "").trim();
          if (!lang || lang.toLowerCase() === "und") lang = detectSubtitleLanguage(file);
          return { file, sub: { ...sub, language: lang || "und" } };
        });
      },
      requestCues: typeof deps.requestCues === "function" ? (sub) => deps.requestCues(sub) : undefined,
      signal: deps.signal,
      now: deps.now,
    });
    if (typeof deps.onRemainingSubtitles === "function") {
      queue.remaining.then((items) => {
        try { deps.onRemainingSubtitles(items); } catch { /* best effort */ }
      }).catch(() => {});
    }
    return queue.selected;
  }
  const materialized = await mapPool(candidates, sequential ? 1 : 4, async (sub) => {
    const files = await materialize({
      subtitles: [sub],
      requestCues: sub.selected ? deps.requestCues : undefined,
      headers: sub.headers || {},
      onSkip: (reason) => {
        const safe = /^(http-status \d{3}|timeout|unsafe-url|network [A-Z0-9_]{2,32}|network unknown|storyboard|empty)$/.test(reason);
        (deps.appendLaunchLog || appendLaunchLog)("planned subtitle skipped=" + (safe ? reason : "unavailable"));
      },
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
    let files = await prepared;
    const selected = subs.find((sub) => sub.selected);
    // Only a loaded, still-owned file can tell us whether the page extractor
    // supplied the checked track. Give the frame its one fresh read here too.
    if (selected && deps.recoverCaption && !files.some((item) => item.sub.selected)) {
      if (deps.canAttach && !await deps.canAttach()) return [];
      const recovered = await deps.recoverCaption();
      if (deps.canAttach && !await deps.canAttach()) return [];
      if (recovered.length) {
        files = [...recovered, ...files];
      } else {
        const lang = String(selected.language || "").toLowerCase();
        const matchesLanguage = (language) => lang && lang !== "und" && language?.toLowerCase() === lang;
        const listing = await ipcSend(["get_property", "track-list"], target, 700);
        const tracks = Array.isArray(listing?.data) ? listing.data : [];
        const match = tracks.find((track) => track.type === "sub" &&
          ((selected.label && track.title === selected.label) ||
           matchesLanguage(track.lang)));
        if (deps.canAttach && !await deps.canAttach()) return [];
        if (match) {
          if (!match.selected) await ipcSend(["set_property", "sid", match.id], target, 500);
          return [];
        }
        const alternate = files.find((item) => matchesLanguage(item.sub.language))
          || files.find((item) => {
            const lang = String(item.sub.language || "").toLowerCase();
            return Boolean(lang && lang !== "und" &&
              (preferred.has(lang) || preferred.has(lang.split(/[-_]/)[0])));
          });
        if (alternate) {
          files = files.map((item) => item === alternate ? { ...item, sub: { ...item.sub, selected: true } } : item);
        } else deps.onSelectedUnavailable?.();
      }
    }
    const pending = files
      .filter((item) => item && item.file && item.sub)
      .slice()
      .sort((a, b) => subtitleRank(a.sub, preferred) - subtitleRank(b.sub, preferred))
      .slice(0, MAX_ATTACHED_SUBTITLES);
    if (!pending.length) return [];
    const prefSub = pending.find((item) =>
      item.sub.language && String(item.sub.language).toLowerCase() !== "und");
    if (prefSub) {
      if (deps.canAttach && !await deps.canAttach()) return [];
      await ipcSend(["script-message-to", "smart_sub_manager", "set-sub-pref",
        String(prefSub.sub.language).slice(0, 20)], target, 500).catch(() => {});
    }
    // Attach every file through a small pool: N subs cost ceil(N/4) round trips.
    const attached = [];
    await mapPool(pending, 4, async (item, idx) => {
      const subLang = String(item.sub.language || "und").trim() || "und";
      const subTitle = item.sub.label || item.sub.name || (subLang.toLowerCase() !== "und"
        ? subLang.toUpperCase() + " (auto)"
        : "External #" + (idx + 1));
      try {
        if (deps.canAttach && !await deps.canAttach()) return;
        const reply = await ipcSend(["sub-add", item.file, "auto", subTitle, subLang], target, 900);
        if (reply?.error === "success") attached.push(item.file);
        else (deps.appendLaunchLog || appendLaunchLog)("planned subtitle skipped=ipc-rejected");
      } catch { (deps.appendLaunchLog || appendLaunchLog)("planned subtitle skipped=ipc-unavailable"); }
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
        const picked = pending.find((item) => item.sub.selected && attached.includes(item.file));
        const pickedTrack = picked && external.find((track) =>
          path.normalize(track["external-filename"] || track.externalFilename || "").toLowerCase() ===
          path.normalize(picked.file).toLowerCase());
        const currentWanted = pickedTrack ? String(pickedTrack.id) === String(sid) : currentTrack && wantedTrack(currentTrack);
        if (sid === "no" || sid == null || !currentWanted) {
          const best = pickedTrack || external.find((track) => isAttached(track) && wantedTrack(track)) || external.find(isAttached);
          if (best && best.id !== undefined && String(best.id) !== String(sid)) {
            if (deps.canAttach && !await deps.canAttach()) return attached;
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

function lateSubtitleKey(url) {
  return String(url || "").split("#")[0];
}

function cancelLateSubtitleSession(value) {
  const request = typeof value === "string" ? { launchId: value } : (value || {});
  const id = String(request.launchId || "");
  const session = lateSubtitleSessions.get(id);
  if (!session) return false;
  if ((request.tabId !== undefined && request.tabId !== session.tabId) ||
      (request.frameId !== undefined && request.frameId !== session.frameId)) return false;
  session.active = false;
  clearTimeout(session.timer);
  lateSubtitleSessions.delete(id);
  return true;
}

function registerLateSubtitleSession(options) {
  const launchId = String(options && options.launchId || "");
  if (!launchId || !Number.isInteger(options.tabId) || !Number.isInteger(options.frameId) ||
      typeof options.attach !== "function") return null;
  cancelLateSubtitleSession(launchId);
  const session = {
    launchId,
    tabId: options.tabId,
    frameId: options.frameId,
    active: true,
    expiresAt: Date.now() + LATE_SUBTITLE_SESSION_MS,
    isCurrent: typeof options.isCurrent === "function" ? options.isCurrent : () => true,
    attach: options.attach,
    seenUrls: new Set((options.seenUrls || []).map(lateSubtitleKey)),
    timer: null,
  };
  session.timer = setTimeout(() => cancelLateSubtitleSession(launchId), LATE_SUBTITLE_SESSION_MS);
  if (session.timer && typeof session.timer.unref === "function") session.timer.unref();
  lateSubtitleSessions.set(launchId, session);
  return session;
}

async function attachLatePlannedSubtitles(msg) {
  const launchId = String(msg && msg.launchId || "");
  const session = lateSubtitleSessions.get(launchId);
  if (!session || !session.active || Date.now() > session.expiresAt ||
      msg.tabId !== session.tabId || msg.frameId !== session.frameId || !session.isCurrent()) {
    return { ok: false, error: "late subtitle session expired", code: "BAD_STATE", command: [], lateSubtitleReply: true };
  }
  const pending = [];
  for (const raw of (Array.isArray(msg.subtitles) ? msg.subtitles : []).slice(0, 8)) {
    const sub = cleanPlanSubtitle(raw);
    if (!sub) continue;
    const key = lateSubtitleKey(sub.url);
    if (session.seenUrls.has(key)) continue;
    session.seenUrls.add(key);
    pending.push(sub);
  }
  if (!pending.length) return { ok: true, attached: 0, command: [], lateSubtitleReply: true };
  try {
    const attached = await session.attach(pending, () => session.active &&
      Date.now() <= session.expiresAt && session.isCurrent());
    return { ok: true, attached: Array.isArray(attached) ? attached.length : 0,
      command: [], lateSubtitleReply: true };
  } catch {
    return { ok: true, attached: 0, command: [], lateSubtitleReply: true };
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
      if (deps.canAttach && !await deps.canAttach()) return [];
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
      if (reply?.error !== "success") {
        if (typeof deps.onAudioError === "function") {
          deps.onAudioError(new Error(String(reply?.error || "no audio-add reply")));
        }
      } else {
        attached.push(url);
      }
    });
    return attached;
  }
  const ipcSend = deps.sendIpc || sendIpc;
  try {
    if (deps.canAttach && !await deps.canAttach()) return [];
    await ipcSend(["script-message-to", "stream_controller", "planned-audio", hintUrl], target, 400);
  } catch { /* the hint is best effort and must never block the attach */ }
  const attached = [];
  for (const url of wanted) {
    try {
      if (deps.canAttach && !await deps.canAttach()) break;
      const reply = await ipcSend(["audio-add", url, "select"], target, 2500);
      if (reply?.error === "success") attached.push(url);
      else if (typeof deps.onAudioError === "function") deps.onAudioError(new Error(String(reply?.error || "no audio-add reply")));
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

// The extension prewarms a page ahead of the click, so the launch log has to
// name the key and the outcome: a cold click later is otherwise unattributable
// to a failed worker, a deduped one or a missing request.
async function prewarmForExtension(msg, deps = {}) {
  const result = await resolveCache.prewarm(msg.url || msg.videoId, msg);
  try {
    (deps.appendLaunchLog || appendLaunchLog)("[" + new Date().toISOString() + "] prewarm key=" +
      String(result.cacheKey || "-").slice(0, 40) +
      " ok=" + (result.ok === true) + (result.cached ? " cached=1" : "") +
      (result.started ? " started=1" : "") + (result.inFlight ? " inFlight=1" : "") +
      (result.skipped ? " skipped=1" : "") +
      (result.error ? " error=" + String(result.error).slice(0, 80) : ""));
  } catch { /* logging must never fail a prewarm */ }
  return result;
}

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
  const standbyPipe = deps.standbyPipe || resolveCache.uniqueIpcPipe(process.pid, ++launchSeq);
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
      if (!await detachedSpawnReady(child)) throw new Error("Could not start standby mpv");
      if (typeof child.unref === "function") child.unref();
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
  const { standby, ladderEntries, cfg, deps, promoteValues = {} } = options;
  const openSession = deps.openIpcSession || openIpcSession;
  let session = null;
  try {
    session = openSession(standby.pipe, deps.ipcBatch || {});
    const pidReply = await session.send(["get_property", "pid"], STANDBY_REUSE_TIMEOUT_MS);
    if (pidReply?.error !== "success" || pidReply.data !== standby.pid) throw new Error("standby pid query failed");
    const previousIds = await readPlaylistIds(standby.pipe, {
      sendIpc: (command, _pipe, timeout) => session.send(command, timeout),
    });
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
    return { pid: standby.pid, pipe: standby.pipe, session, previousIds };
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
  const expected = { index: 0, url: plan.primary.url, previousIds: options.previousIds };
  const attachDeps = { ...options.captionRecovery, sendIpc: (command) => ipcSend(command), ipcSession: session };
  attachDeps.canAttach = loadStillCurrent(standby.pipe, expected, attachDeps);
  if (preparedSubsPromise) attachDeps.preparedSubsPromise = preparedSubsPromise;
  if (subtitleLangs !== undefined) attachDeps.subtitleLangs = subtitleLangs;
  if (typeof deps.materializeSubtitles === "function") attachDeps.materializeSubtitles = deps.materializeSubtitles;
  if (Number.isFinite(Number(deps.hlsDurationWaitMs))) attachDeps.hlsDurationWaitMs = Number(deps.hlsDurationWaitMs);
  if (Number.isFinite(Number(deps.hlsDurationPollMs))) attachDeps.hlsDurationPollMs = Number(deps.hlsDurationPollMs);
  // A reused standby gets a fresh loadfile right before this runs. Subtitles and
  // paired audio must not attach to the file mpv is still tearing down, so give
  // the new load a bounded moment to answer file-loaded first.
  const needsAttachments = (planEntryStartSeconds(plan.primary) > 0 && isHlsEntry(plan.primary)) ||
    Boolean(plan.subs?.length || audioFiles.length);
  try {
    const waitMs = deps.fileLoadedWaitMs ?? (plan.primary.kind === "page" ? PLAN_NO_FRAME_TIMEOUT_MS : 1500);
    const loaded = needsAttachments && options.previousIds &&
      (typeof session.waitForFileLoadedEvent === "function"
        ? await createLoadScope({ session, expected }).loaded(waitMs)
        : await waitForPlanFileLoaded(standby.pipe, { ...attachDeps, fileLoadedWaitMs: waitMs }, expected));
    if (loaded) {
      await Promise.all([
        seekPlannedHlsStart(plan.primary, standby.pipe, attachDeps),
        attachPlannedSubtitles(msg, plan.subs, standby.pipe, attachDeps),
        attachPlannedAudio(audioFiles, standby.pipe, attachDeps),
      ]);
    }
  } catch {
    // Resume and external tracks are best effort; supervise the video anyway.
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
  let lastPlayingIndex = 0;
  let cause = "";
  const ladder = [plan.primary, ...plan.fallbacks];
  const attempted = new Set([0]);
  let winnerIndex = null;
  let observation = null;
  for (;;) {
    await sleep(pollMs);
    let running = false;
    try { running = alive(standby.pid) === true; } catch { running = false; }
    if (!running) {
      cause = firstFrameMs === null ? "exit" : "eof";
      break;
    }
    const playlist = firstFrameMs === null ? await ipcSend(["get_property", "playlist"]) : null;
    const playingIndex = Array.isArray(playlist?.data) ? playlist.data.findIndex((entry, index) =>
      entry.playing && entry.filename === ladder[index]?.url &&
      !options.previousIds?.has(entry.id)) : -1;
    if (playingIndex >= 0) {
      attempted.add(playingIndex);
      if (playingIndex !== lastPlayingIndex) {
        const previousIndex = lastPlayingIndex;
        lastPlayingIndex = playingIndex;
        try { options.onRungChange?.(playingIndex); } catch { /* best effort */ }
        if (playingIndex > 0) {
          send("failover", { from: previousIndex, to: playingIndex, reason: "playlist" });
        }
      }
    }
    const timeReply = await ipcSend(["get_property", "time-pos"]);
    const position = Number(timeReply && timeReply.data);
    if (firstFrameMs === null && Number.isFinite(position) && position > 0) {
      firstFrameMs = Math.max(0, Date.now() - startedAt);
      lastProgressAt = Date.now();
      const confirmed = await ipcSend(["get_property", "playlist"]);
      if (playingIndex >= 0 && confirmed?.data?.[playingIndex]?.playing &&
          confirmed.data[playingIndex].id === playlist.data[playingIndex].id) {
        winnerIndex = playingIndex;
        const [aid, rate, height] = await Promise.all(["aid", "audio-params/samplerate", "height"]
          .map((name) => ipcSend(["get_property", name])));
        observation = { aid: aid?.data, samplerate: Number(rate?.data) || 0, height: Number(height?.data) || 0 };
      }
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
  return { firstFrameMs, cause, attempted, winnerIndex, observation };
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
  const intent = validated?.intent;
  if (intent?.subs?.length) msg = { ...msg, subtitles: intent.subs };
  const pageUrl = intent?.pageUrl;
  const matched = intent?.candidates?.find((candidate) => candidate.url === msg?.url);
  const fallbackTitle = mediaDisplayTitle(matched?.title) ||
    (plan?.primary?.url ? mediaDisplayTitle(plan.primary.title) : "") ||
    mediaDisplayTitle(intent?.title) || mediaDisplayTitle(msg?.title);
  if (msg && isSafeUrl(msg.url)) return { ...msg, title: fallbackTitle };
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

// A browser AudioTrack carries no default flag and reports an undetermined
// language, so a page's only track would otherwise look like an explicit pick
// and disable the prewarm. The cached extraction already returns that same
// track; only a known, non-default language needs a fresh extraction.
// YouTube's active track often reports no language at all, and then the player's
// itag ("140", "251-1") is all that is left: an itag is not a language, so it
// must not turn the page's own track into a dubbed-language pick.
function explicitAudioSelection(track) {
  if (!track || track.isDefault === true) return false;
  const languageTag = /^[a-z]{2,3}(?:[-_][a-z0-9]{2,8})*$/i;
  const id = String(track.id || "").trim();
  const source = String(track.language || "").trim() || (languageTag.test(id) ? id : "");
  const language = source.toLowerCase().replace(/_/g, "-").split(/[.,]/)[0].split("-")[0];
  const aliases = { eng: "en", spa: "es", jpn: "ja", deu: "de", ger: "de", fra: "fr", fre: "fr", rus: "ru", hin: "hi" };
  const key = aliases[language] || language;
  return /^[a-z]{2,3}$/.test(key) && key !== "und";
}

// Only consume a completed prewarm, or join one already in flight, for this
// exact page. The wait is bounded: a slow extractor must not hold the launch,
// and the normal page plan (with its own yt-dlp) takes over on timeout.
async function prewarmedPage(msg, validated, deps) {
  const page = validated.ladder[0];
  const miss = (reason) => {
    // The launch log is the only prewarm evidence a maintainer has, so a cold
    // click names the gate that dropped the cached entry.
    try {
      (deps.appendLaunchLog || appendLaunchLog)("[" + new Date().toISOString() +
        "] prewarm miss reason=" + reason);
    } catch { /* logging must never block a launch */ }
    return null;
  };
  if (!msg.usePrewarm) return miss("not-requested");
  const hasLeaseTake = deps.bridge && typeof deps.bridge.takeWarm === "function";
  const explicitAudio = explicitAudioSelection(msg.selectedAudioTrack);
  if (explicitAudio && !hasLeaseTake) return miss("explicit-audio");
  if (validated.ladder.length !== 1) return miss("ladder" + validated.ladder.length);
  if (page.kind !== "page" || page.url !== validated.intent.pageUrl) return miss("not-page");
  const cacheKey = resolveCache.prewarmKey(page.url);
  if (!cacheKey) return miss("no-key");
  try {
    let cached = null;
    const prewarmStartedAt = Date.now();
    let leaseWaitMs = 0;
    if (hasLeaseTake) {
      const taken = await deps.bridge.takeWarm({
        pageUrl: page.url,
        selectedAudioTrack: msg.selectedAudioTrack || null,
        height: validated.prefs.maxHeight || 0,
        holderId: msg.bridge?.attemptId || "shared",
      }, resolveCache.PREWARM_YOUTUBE_JOIN_MS);
      leaseWaitMs = Date.now() - prewarmStartedAt;
      if ((taken.state === "hit" || taken.state === "joined") && taken.entry?.videoUrl) {
        cached = taken.entry;
      }
      if (taken.code === "EXTRACT_BUSY") {
        // The cancelled join's child did not exit within 400 ms, so no
        // independent fallback extraction may overlap it.
        const busyErr = new Error("EXTRACT_BUSY");
        busyErr.code = "EXTRACT_BUSY";
        throw busyErr;
      }
      // miss/expired/failed: retain the existing sealed-cache/page route.
      // The bridge port always exposes takeWarm in production, and with no
      // lease run started (every V1 launch, and any tab paused before its
      // background prewarm could run) it answers an instant miss, so the
      // sealed route below keeps whatever remains of the 8500 ms budget
      // instead of collapsing to the generic join.
    }
    if (!cached) {
      const read = deps.readPrewarm || resolveCache.readEntry;
      const cacheOptions = deps.cacheOptions || {};
      cached = read(cacheKey, cacheOptions);
      if (!cached) {
        const wait = deps.waitPrewarm || (deps.readPrewarm ? null : resolveCache.waitForPrewarmEntry);
        // Eligible YouTube launches join an in-flight prewarm for the full
        // 8500 ms extraction budget, including after a lease miss: the lease
        // attempt and the sealed join share one budget from the first wait,
        // so an instant miss leaves it intact and a lease timeout leaves
        // nothing (never 8500 ms twice). Generic pages keep the 2000 ms join
        // so their page rung starts without waiting out a slow extractor,
        // and an explicit dubbed-language pick keeps the existing route.
        const isYouTubePage = Boolean(resolveCache.extractVideoId(page.url));
        const youtubeBudgetEligible = isYouTubePage && !explicitAudio;
        const joinMs = youtubeBudgetEligible
          ? (hasLeaseTake
            ? Math.max(0, resolveCache.PREWARM_YOUTUBE_JOIN_MS - leaseWaitMs)
            : resolveCache.PREWARM_YOUTUBE_JOIN_MS)
          : resolveCache.PREWARM_GENERIC_JOIN_MS;
        const cancelOptions = {
          ...(deps.signal ? { signal: deps.signal } : {}),
          ...(typeof deps.isLaunchDisconnected === "function"
            ? { isCancelled: deps.isLaunchDisconnected } : {}),
        };
        const launchCancelled = () => Boolean(cancelOptions.signal?.aborted ||
          (cancelOptions.isCancelled && cancelOptions.isCancelled()));
        const joinStartedAt = Date.now();
        if (wait) {
          cached = await wait(page.url, { ...cacheOptions, ...cancelOptions, inFlightWaitMs: joinMs });
        }
        if (!cached && youtubeBudgetEligible && !launchCancelled() &&
            Date.now() - prewarmStartedAt < resolveCache.PREWARM_YOUTUBE_JOIN_MS) {
          // Genuine cold miss: no entry and no worker still holding the lock
          // (an expired join against a live worker must never duplicate it).
          // Start one deduplicated extraction through the sealed prewarm and
          // join it with whatever remains of the same 8500 ms budget.
          let lockActive = null;
          try {
            if (typeof deps.hasPrewarmLock === "function") {
              lockActive = deps.hasPrewarmLock(cacheKey, cacheOptions);
            } else if (cacheOptions.cacheDir || (!deps.readPrewarm && !deps.waitPrewarm)) {
              lockActive = resolveCache.hasActiveLock(cacheKey, cacheOptions);
            }
          } catch { lockActive = null; }
          const elapsedJoin = Date.now() - joinStartedAt;
          const genuineCold = lockActive === false || (lockActive === null && elapsedJoin < joinMs);
          const start = deps.startPrewarm || deps.prewarmPage || deps.prewarm ||
            (!deps.readPrewarm && !deps.waitPrewarm ? resolveCache.prewarm : null);
          if (genuineCold && start) {
            let started = null;
            try {
              started = await start(page.url, { ...cacheOptions, ...cancelOptions });
            } catch { started = null; }
            if (!cached && started && typeof started === "object" && started.videoUrl) cached = started;
            if (!cached) {
              try { cached = read(cacheKey, cacheOptions); } catch { cached = null; }
            }
            if (!cached && wait && !launchCancelled()) {
              const remainingMs = resolveCache.PREWARM_YOUTUBE_JOIN_MS -
                (Date.now() - prewarmStartedAt);
              if (remainingMs > 0) {
                cached = await wait(page.url,
                  { ...cacheOptions, ...cancelOptions, inFlightWaitMs: remainingMs });
              }
            }
          }
        }
        if (!cached) return miss("cold");
      }
    }
    const headers = cached.headers || {};
    const videoId = resolveCache.extractVideoId(page.url);
    const checked = validateLaunchPlan({ ladder: [{
      url: cached.videoUrl, sourceUrl: page.url,
      kind: videoId ? "youtube-extracted" : "extracted", headers, start: page.start,
      audioFiles: cached.audioUrl ? [{ url: cached.audioUrl, headers: cached.audioHeaders || headers }] : [],
      subs: msg.subtitlesDisabled ? [] : cached.subtitles,
    }] });
    const direct = checked.ladder?.[0];
    if (!direct || (cached.audioUrl && !direct.audioFiles.length)) return miss("plan-rejected");
    direct.subs = msg.subtitlesDisabled
      ? []
      : mergeSubtitleFallbacks(validated.intent.subs, direct.subs);
    return direct;
  } catch (err) {
    if (err && err.code === "EXTRACT_BUSY") throw err;
    return miss("error");
  }
}

async function launchPlanned(msg, emit = () => {}, deps = {}, recovery = null) {
  const startedAt = recovery?.startedAt ?? Date.now();
  const strategy = recovery || deps.originStrategy === false ? null : (deps.originStrategy || null);
  const cfg = deps.config || (deps.readConfig || readConfig)();
  const validated = validateLaunchPlan(msg, { allowLoopback: deps.allowLoopback === true });
  // One id for this launch: every event carries it so a superseded session's
  // late event can be ignored by the extension.
  const planLaunchNumber = ++launchSeq;
  const plannedId = recovery?.id || "planned-" + process.pid + "-" + planLaunchNumber;
  // Sanitized termination attribution: filled from the child exit (code,
  // signal, elapsed) and the initiator that asked the player to stop.
  // Closed-enum labels and bounded integers only, so no URL, credential or
  // raw stderr text ever enters a log line, event or telemetry record.
  let terminationInitiator = "mpv";
  let terminationExitCode = null;
  let terminationSignal = null;
  let terminationElapsedMs = null;
  // WP-24: sanitization stays in protocol; history + terminal dedupe live in
  // launch-events. The sanitize wrapper reads `validated` at send time.
  const launchEvents = createLaunchEvents({
    sanitizeEvent: (event) => sanitizeEvent(
      { launchId: plannedId, ...event }, { allowLoopback: validated.allowLoopback }),
    emit: (frame) => { try { emit(frame); } catch { /* a closed port must not stop playback */ } },
    now: Date.now,
  });
  if (Array.isArray(recovery?.events)) {
    for (const prior of recovery.events) launchEvents.history().push(prior);
  }
  const events = launchEvents.history();
  // Milestone trace measured from local receipt; frames go straight through
  // the sanitized emitter, outside the legacy events array.
  const trace = createTrace(Date.now);
  const traceAttemptId = validBridgeId(msg.bridge?.attemptId) ? msg.bridge.attemptId : null;
  const v2Return = Boolean(msg.bridge?.version === 2 && traceAttemptId);
  // state2 is negotiated only on a claimed V2 session (the hello feature
  // list always carries it once bridgeHello succeeds). A V1 launch must
  // never start the mirror or emit bridge-state: the popup panel and its
  // controls are V2-only, and V1 keeps the picker and legacy return flow.
  const state2Negotiated = v2Return;
  let recoveryMachine = null;
  let pendingRestore = null;
  let recoveryRestoreApplying = false;
  let controlLostSent = false;
  const sendTrace = (stage, code = "OK") => {
    // Trace frames belong to the negotiated V2 session; a legacy launch
    // keeps its exact legacy event stream untouched.
    if (!traceAttemptId) return;
    const before = trace.snapshot().length;
    trace.mark(stage, code);
    const snap = trace.snapshot();
    if (snap.length === before) return;
    const last = snap[snap.length - 1];
    const frame = sanitizeEvent({
      event: "bridge-stage",
      ...(traceAttemptId ? { attemptId: traceAttemptId } : {}),
      launchId: plannedId,
      epoch: 1,
      stage: last.stage,
      ms: last.ms,
      code: last.code,
    }, { allowLoopback: validated.allowLoopback });
    if (frame) {
      try { emit(frame); } catch { /* a closed port must not stop playback */ }
    }
  };
  // WP-15 §4 step 3: captionReady only after selected readback. An explicit
  // empty readback gets one fresh attach; if it stays empty the launch emits
  // exactly one caption-unavailable instead. A null (unknown) readback keeps
  // the legacy count-based verdict.
  async function settleCaptionReady(attachedItems, sender, retryAttach) {
    if (!attachedItems?.length) return false;
    let seen = await readSelectedExternalSub(sender);
    if (seen === false && retryAttach) {
      const retry = await retryAttach().catch(() => []);
      if (retry?.length) attachedItems = retry;
      seen = await readSelectedExternalSub(sender);
    }
    if (seen === false) {
      if (!captionUnavailableSent) {
        captionUnavailableSent = true;
        send("caption-unavailable");
      }
      return false;
    }
    sendTrace("captionReady");
    return true;
  }
  // WP-18: one observed-state mirror per owned entry. A new epoch starts on
  // failover so observations from different entries never combine.
  function rungSourceKey(index) {
    const entry = ladderEntries[index];
    if (!entry) return null;
    const raw = entry.url || entry.sourceUrl || entry.effectiveUrl || "";
    try {
      const parsed = new URL(raw);
      return parsed.origin + parsed.pathname;
    } catch { return String(entry.kind || index); }
  }
  function rungKeyFor(index) {
    return index + ":" + rungSourceKey(index);
  }
  async function applyRecoveryRestore(session) {
    if (!recoveryMachine || !pendingRestore || recoveryRestoreApplying) return;
    if (!mirrorHandle || !session || typeof session.send !== "function") return;
    recoveryRestoreApplying = true;
    try {
      const pending = pendingRestore;
      const snap = mirrorHandle.read();
      const restore = recoveryMachine.restoreFor(snap, pending.key);
      if (!restore) return;
      pendingRestore = null;
      const commands = [];
      if (restore.paused === true) commands.push(["set_property", "pause", true]);
      if (Number.isFinite(Number(restore.rate))) commands.push(["set_property", "speed", Number(restore.rate)]);
      if (typeof restore.muted === "boolean") commands.push(["set_property", "mute", restore.muted]);
      if (Number.isFinite(Number(restore.volume))) {
        commands.push(["set_property", "volume", Math.round(Number(restore.volume) * 100)]);
      }
      if (restore.aid != null) commands.push(["set_property", "aid", restore.aid]);
      if (restore.captionOff === true) commands.push(["set_property", "sid", "no"]);
      else if (restore.sid != null) commands.push(["set_property", "sid", restore.sid]);
      if (restore.vid != null) commands.push(["set_property", "vid", restore.vid]);
      const pos = Number(snap.position);
      if (Number.isFinite(Number(restore.position)) &&
          (!Number.isFinite(pos) || Math.abs(pos - Number(restore.position)) > 0.45)) {
        commands.push(["seek", String(restore.position), "absolute+exact"]);
      }
      if (!commands.length) return;
      if (typeof session.batchSend === "function") {
        await session.batchSend(commands, 800);
      } else {
        for (const command of commands) await session.send(command, 800);
      }
    } catch { /* best effort: the ladder's own position restore stands */ }
    finally { recoveryRestoreApplying = false; }
  }
  function startStateMirror(session, phase) {
    if (!session || mirrorHandle) return;
    if (!state2Negotiated) return;
    if (v2Return && !recoveryMachine) {
      recoveryMachine = createRecovery({
        now: Date.now,
        closeScope: (info) => {
          cancelLateSubtitleSession(plannedId);
          // WP-23 fix: a control-lost closeScope must never fail an in-flight
          // return; failover/entry-change scope closes still cancel it.
          if (info?.reason === "control-lost") return;
          const handoffSession = handoffSessions.get(plannedId);
          const active = handoffSession?.currentReturn?.();
          if (active) handoffSession.failReturn(active.returnId, "RETURN_REFUSED");
        },
        isReturnActive: () => {
          const handoffSession = handoffSessions.get(plannedId);
          return Boolean(handoffSession?.currentReturn?.() ||
            handoffSession?.currentPhase?.() === "returning");
        },
      });
    }
    if (v2Return && session && typeof session.onEvent === "function" && !session.__empvControlLostWatched) {
      session.__empvControlLostWatched = true;
      session.onEvent("close", () => {
        if (!recoveryMachine || controlLostSent || childExited || firstFrameMs == null) return;
        // WP-23 fix: the intentional mpv quit of a return transaction closes
        // the owned session before childExited flips. That is the return's
        // own exit confirmation, not lost control — suppress CONTROL_LOST
        // (and its closeScope failReturn) while a return is in flight.
        const handoffSession = handoffSessions.get(plannedId);
        if (handoffSession?.currentReturn?.() ||
            handoffSession?.currentPhase?.() === "returning") return;
        controlLostSent = true;
        const decision = recoveryMachine.advance("control-lost", {
          key: rungKeyFor(currentRung), sourceKey: rungSourceKey(currentRung),
          isPage: ladderEntries[currentRung]?.kind === "page",
        });
        send("bridge-reset", {
          attemptId: traceAttemptId, epoch: decision.epoch,
          previousEpoch: decision.epoch - 1, code: "CONTROL_LOST", returnable: false,
        });
      });
    }
    mirrorHandle = createMirror({
      session,
      launchId: plannedId,
      attemptId: traceAttemptId,
      epoch: mirrorEpoch,
      phase,
    }, (frame) => {
      try {
        recoveryMachine?.checkpoint({ ...frame.state, sourceKey: rungSourceKey(currentRung) });
        send("bridge-state", { state: frame.state });
        if (pendingRestore && frame.state?.epoch === pendingRestore.epoch) {
          void applyRecoveryRestore(session);
        }
        return true;
      } catch { return false; }
    });
    void mirrorHandle.start()
      .then((ok) => {
        if (!ok && mirrorHandle) mirrorHandle = null;
        if (ok) void applyRecoveryRestore(session);
      })
      .catch(() => { mirrorHandle = null; });
    activeControls?.close();
    activeControls = createControls({
      scope: {
        session,
        epoch: mirrorEpoch,
        feeder: Boolean(feeder),
        launchId: plannedId,
        attemptId: traceAttemptId,
        owns: async () => {
          try {
            const cur = session.currentLoad?.();
            return Boolean(cur && cur.loaded && cur.id != null);
          } catch { return false; }
        },
      },
      mirror: mirrorHandle,
      now: Date.now,
      startReturn: v2Return ? () => startBrowserReturn() : null,
    });
  }
  function restartStateMirror(session, epochOverride) {
    if (mirrorHandle) { mirrorHandle.close(); mirrorHandle = null; }
    activeControls?.close();
    activeControls = null;
    mirrorEpoch = epochOverride != null ? epochOverride : mirrorEpoch + 1;
    startStateMirror(session, "recovering");
  }
  // WP-22: one return transaction per launch. The browser invocation sends
  // the same Lua script message as the hotkey; the return-request marker is
  // its acknowledgment (2 s), then beginReturn pauses mpv exactly once.
  let pendingBrowserReturn = null;
  function beginReturnFlow() {
    const session = handoffSessions.get(plannedId);
    if (!session) return false;
    const pending = pendingBrowserReturn;
    pendingBrowserReturn = null;
    if (pending) clearTimeout(pending.timer);
    const begun = session.beginReturnTxn(pending ? (info) => pending.resolve(info) : null);
    if (!begun) {
      if (pending) pending.resolve({ outcome: "busy", code: "RETURN_BUSY" });
      return false;
    }
    void session.control({ op: "beginReturn" }).catch(() => {});
    return true;
  }
  function handleV2ReturnRequest() {
    const session = handoffSessions.get(plannedId);
    if (!session) return;
    if (pendingBrowserReturn) { beginReturnFlow(); return; }
    if (session.currentReturn?.()) return;
    beginReturnFlow();
  }
  function startBrowserReturn() {
    const session = handoffSessions.get(plannedId);
    if (!session) return Promise.resolve({ outcome: "refused", code: "RETURN_REFUSED" });
    if (pendingBrowserReturn || session.currentReturn?.()) {
      return Promise.resolve({ outcome: "busy", code: "RETURN_BUSY" });
    }
    return new Promise((resolve) => {
      const pending = { resolve, timer: null };
      pending.timer = setTimeout(() => {
        if (pendingBrowserReturn === pending) {
          pendingBrowserReturn = null;
          resolve({ outcome: "timeout", code: "RETURN_TIMEOUT" });
        }
      }, 2000);
      pendingBrowserReturn = pending;
      const sendCmd = deps.sendIpc || sendIpc;
      Promise.resolve(sendCmd(["script-message", "enhanced-mpv-browser-return"], ipcPipe, 650))
        .catch(() => {
          if (pendingBrowserReturn === pending) {
            clearTimeout(pending.timer);
            pendingBrowserReturn = null;
            resolve({ outcome: "refused", code: "RETURN_REFUSED" });
          }
        });
    });
  }
  function handleV2ReturnMarker(marker) {
    const session = handoffSessions.get(plannedId);
    if (!session) return;
    if (!session.requestReturn()) return;
    if (!session.markReturnBegun()) return;
    mirrorHandle?.setPhase("returning");
    const txn = session.currentReturn();
    if (!txn) return;
    const base = mirrorHandle?.read() || {};
    const state = {
      ...base,
      position: marker.position,
      paused: marker.paused === true,
      phase: "returning",
      ...(Number.isFinite(Number(marker.rate)) ? { rate: Number(marker.rate) } : {}),
    };
    const duration = Number(state.duration);
    if (Number.isFinite(duration) && duration > 0 && marker.position > duration) {
      session.failReturn(txn.returnId, "OUT_OF_RANGE");
      return;
    }
    send("return-start", {
      attemptId: traceAttemptId, epoch: mirrorEpoch, returnId: txn.returnId, state,
    });
  }
  const send = (name, data) => {
    // WP-23/WP-24: exactly one terminal failed frame per launch, deduped at
    // both the recovery ledger and the launch-events history edge.
    if (name === "failed" && recoveryMachine &&
        !recoveryMachine.finish(typeof data?.code === "string" ? data.code : "LAUNCH_FAILED")) {
      return null;
    }
    const clean = launchEvents.send(name, data);
    if (clean?.event === "ended") sendTrace("ended", "OK");
    else if (clean?.event === "failed") {
      sendTrace("ended", typeof clean.code === "string" ? clean.code : "UNAVAILABLE");
    }
    return clean;
  };
  sendTrace("received");
  // Every plan fallback is a fresh player: no player.json attach/handoff, and
  // the port stays open for as long as that player runs.
  const handoff = msg.action === "launchHandoff";
  const requirePlan = handoff || msg.requirePlan === true;
  const loader = handoff && (msg.handoffLoader === true || Boolean(recovery));
  // The extension acknowledged a hold before this player spawned, so the page is
  // already stopped: there is no live position to align, and the handoff offers
  // its first ready frame instead of keeping the window minimized until an
  // advancing position arrives. A relay feeder and the loader path keep their
  // own protocol; this only shortens the reveal for a paused page.
  const pausedHandoff = handoff && msg.handoffPaused === true;
  let handoffCancelled = false;
  const startThinFallback = (fallbackMsg) => (deps.launchThin || launchThin)({ ...fallbackMsg, noReuse: true }, deps);
  const finishThinFallback = async (fallback) => {
    await holdFallbackPlayer(fallback, deps);
    // No exit code is observable for a detached fallback player; the host
    // session ends while the player keeps running, so it is a quit, not an eof.
    send("ended", { cause: "quit", thin: true });
  };

  if (!validated.ok) {
    sendTrace("plan", "BAD_PLAN");
    // Safety: even a rejected plan must not leave the user without a window.
    const fallbackMsg = thinFallbackMessage(msg, validated, null);
    if (fallbackMsg && !requirePlan) {
      const fallback = await startThinFallback(fallbackMsg);
      if (fallback.ok) {
        sendTrace("spawn");
        send("started", { pid: fallback.pid, thin: true });
        await finishThinFallback(fallback);
        return { ...fallback, planned: false, events };
      }
    }
    send("failed", { reason: validated.error, code: "BAD_PLAN" });
    return { ok: false, error: validated.error, code: "BAD_PLAN", events, command: [] };
  }

  sendTrace("plan");
  let plan = null;
  let planSource = "probe";
  if (validated.ladder.length) {
    let warm = null;
    try {
      warm = await prewarmedPage(msg, validated, deps);
    } catch (err) {
      if (!err || err.code !== "EXTRACT_BUSY") throw err;
      send("failed", { reason: "Resolver is still terminating.", code: "EXTRACT_BUSY" });
      return { ok: false, code: "EXTRACT_BUSY", events, command: [] };
    }
    const primary = warm || validated.ladder[0];
    const fallbacks = warm ? (cfg.pageRung === false ? [] : validated.ladder) : validated.ladder.slice(1);
    plan = { primary, fallbacks, reasons: [],
      subs: primary.subs.length ? primary.subs : validated.intent.subs, audioFiles: primary.audioFiles };
    planSource = warm ? "prewarm" : "ladder";
  } else {
    // Warm cache only supplies probe results; buildPlan is the sole planner.
    const prepared = prepareCache.preparedResults(validated.intent, validated.prefs, deps.prepareOptions || {});
    if (prepared.length) planSource = "prepare";
    plan = await (deps.buildPlan || buildPlan)(validated.intent, {
      ...validated.prefs,
      qualityEpoch: msg.bridge?.selection?.qualityEpoch ?? validated.intent.qualityEpoch,
    }, {
      // config.pageRung only turns the last rung off; the planner defaults on.
      pageRung: cfg.pageRung !== false,
      allowLoopback: validated.allowLoopback,
      // Verified-Primary Contract flags are config-driven, and a test/embedded
      // caller can still override them through deps.planOptions.
      verifiedPrimary: cfg.verifiedPrimary !== false,
      verifySegmentFetch: cfg.verifySegmentFetch !== false,
      synthesizedMasterTtlMs: cfg.synthesizedMasterTtlMs,
      // V2 synthesis publishes through the memory master, never a tmp file.
      memoryMaster: Boolean(msg.bridge && msg.bridge.attemptId),
      originStrategy: strategy,
      ...(deps.planOptions || {}),
      prepared,
    });
    // A rejected direct probe still has the selected frame's extractor.
    const { pageUrl, candidates, currentTime, subs } = validated.intent;
    if (!plan?.primary && plan?.reasons?.includes("No playable stream") && requirePlan &&
        cfg.pageRung !== false && pageUrl && !msg.handoffFeeder &&
        (!handoff || candidates[0]?.url === msg.handoffSource)) {
      plan = { primary: { url: pageUrl, sourceUrl: candidates[0].url, kind: "page", start: currentTime,
        headers: {}, audioFiles: [], subs }, fallbacks: [], subs, reasons: ["Capture unavailable"] };
    }
    if (plan && Array.isArray(plan.probes) && plan.probes.some((result) => result && result.probeSkipped)) {
      planSource = "signed";
    }
  }
  // Publish host-private memory masters before the playable check below:
  // their entry URL only exists once the listener is up. A failed
  // publication keeps the original validated source with scoped audio, or
  // fails closed with MASTER_UNAVAILABLE when no safe source remains.
  const memoryHandles = [];
  if (plan && plan.primary) {
    let publicationFailed = false;
    for (const entry of [plan.primary, ...(plan.fallbacks || [])]) {
      if (!entry || !entry.masterSpec || entry.localPath || entry.url) continue;
      try {
        const handle = await publishMemoryMaster(entry, deps, memoryHandles);
        entry.memoryHandle = handle;
        entry.url = handle ? handle.url : null;
      } catch {
        const sourceUrl = entry.sourceUrl || entry.effectiveUrl;
        if (sourceUrl && isSafeUrl(sourceUrl)) {
          entry.kind = "hls-media";
          entry.url = sourceUrl;
          delete entry.masterSpec;
          delete entry.sensitiveMaster;
        } else {
          publicationFailed = true;
        }
      }
      if (publicationFailed) break;
    }
    if (publicationFailed) {
      for (const handle of memoryHandles.splice(0)) closeMemoryMaster(handle);
      send("failed", { reason: "Synthesized master unavailable.", code: "MASTER_UNAVAILABLE" });
      return { ok: false, error: "Synthesized master unavailable.", code: "MASTER_UNAVAILABLE", events, command: [] };
    }
  }
  appendLaunchLog("[" + new Date().toISOString() + "] plan decision source=" + planSource +
    " decision_ms=" + (Date.now() - startedAt) +
    " candidates=" + validated.intent.candidates.length +
    " primary=" + (plan && plan.primary ? "yes" : "no") +
    " fallbacks=" + (plan && Array.isArray(plan.fallbacks) ? plan.fallbacks.length : 0) +
    " subtitles=" + validated.intent.subs.length + " planned_subtitles=" + (plan?.subs?.length || 0));

  const intentTitle = mediaDisplayTitle(validated.intent.title) || mediaDisplayTitle(msg.title);
  for (const rung of [plan?.primary, ...(plan?.fallbacks || [])]) {
    if (!rung) continue;
    const matched = validated.intent.candidates.find((candidate) =>
      candidate.url === rung.url || candidate.url === rung.sourceUrl);
    const title = mediaDisplayTitle(matched?.title) || mediaDisplayTitle(rung.title) || intentTitle;
    if (title) rung.title = title;
  }
  const primarySourceUrls = new Set([plan?.primary?.url, plan?.primary?.sourceUrl, plan?.primary?.effectiveUrl]
    .filter((url) => typeof url === "string" && url));
  const primaryFrameCandidate = validated.intent.candidates.find((candidate) =>
    primarySourceUrls.has(candidate.url));
  const plannedFrameId = Number.isInteger(primaryFrameCandidate?.frameId)
    ? primaryFrameCandidate.frameId : null;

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
    if (requirePlan) {
      send("failed", { reason: "No playable stream in the selected plan.", code: "NO_PLAYABLE_STREAM" });
      return { ok: false, code: "NO_PLAYABLE_STREAM", events, command: [] };
    }
    if (!fallbackMsg) {
      send("failed", { reason: "no playable stream and no page URL to fall back to", code: "BAD_URL" });
      return { ok: false, error: "no playable stream and no page URL to fall back to", code: "BAD_URL", events, command: [] };
    }
    const fallback = await startThinFallback(fallbackMsg);
    if (fallback.ok) {
      sendTrace("spawn");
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
  if (handoff && (!primarySourceUrls.has(msg.handoffSource) ||
      !validated.intent.candidates.some((item) => item.url === msg.handoffSource))) {
    for (const file of synthesizedMasterPathsForPlan(plan)) unlinkSynthesizedMaster(file);
    send("failed", { code: "HANDOFF_CANCELLED", reason: "The selected source changed. Playback continues in the browser." });
    return { ok: false, code: "HANDOFF_CANCELLED", events };
  }
  const belongsToHandoff = (rung) => [rung.url, rung.sourceUrl, rung.effectiveUrl].includes(msg.handoffSource);
  const isOwningPage = (rung) => !msg.handoffFeeder && rung.kind === "page" && rung.url === validated.intent.pageUrl;
  if (handoff) {
    // A browser-owned transfer may switch to the owning page or the same media.
    // An unrelated capture would cancel ownership before the extractor can run.
    plan.fallbacks = plan.fallbacks.filter((rung) => belongsToHandoff(rung) ||
      (!validated.ladder.length && isOwningPage(rung)));
  }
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
  const terminationAttribution = (rung) => ({
    exitCode: Number.isFinite(terminationExitCode) ? Math.trunc(terminationExitCode) : null,
    signal: typeof terminationSignal === "string" && /^[A-Z][A-Z0-9]{0,15}$/.test(terminationSignal)
      ? terminationSignal : null,
    elapsedMs: terminationElapsedMs !== null
      ? Math.max(0, Math.round(terminationElapsedMs))
      : Math.max(0, Math.round(Date.now() - startedAt)),
    initiator: TERMINATION_INITIATORS.has(terminationInitiator) ? terminationInitiator : "mpv",
    rungReason: firstFailedRung?.reason ||
      (rung ? rungFailureReason(rung.reason || "", rung.httpStatus) : ""),
  });
  // Keep one telemetry row per launch, but teach each arm its own outcome.
  const recordStrategyOutcome = (firstFrameMs, winner) => {
    const features = telemetryFeatures();
    const failoverCount = failoverTargets.size;
    const actualHeight = winner?.observation?.height || 0;
    const audible = (rung) => rung.observation
      ? Boolean(rung.observation.aid !== "no" && rung.observation.samplerate > 0)
      : rung.audioAttached === true;
    const record = {
      at: Date.now(),
      firstFrame: winner?.index === 0,
      firstFrameMs: Number.isFinite(Number(firstFrameMs)) ? Math.max(0, Math.min(60000, Math.round(Number(firstFrameMs)))) : 0,
      audioOk: winner ? audible(winner) : true,
      failoverCount,
      actualHeight,
      targetHeight: features.targetHeight,
      heightRatio: features.targetHeight > 0 ? Math.round(Math.min(1, actualHeight / features.targetHeight) * 1000) / 1000 : 0,
      cdnArchetype: features.cdnArchetype,
      playerArchetype: features.playerArchetype,
      arm: strategyOutcome ? strategyOutcome.arm : "",
      primaryKind: sanitizeTelemetryLabel(plan && plan.primary && plan.primary.kind),
      firstFailReason: firstFailedRung?.reason || "",
      firstFailStatus: firstFailedRung?.httpStatus || 0,
      launchId: plannedId,
      termination: terminationAttribution(winner || rungs[currentRung]),
    };
    if (strategyOutcome && (winner || !firstFrameMs)) {
      try {
        const attempts = rungs.filter((rung) => rung.attempted).map((rung) => ({
          arm: rung.index === 0 ? strategyOutcome.arm : strategyRouter.armForEntry(ladderEntries[rung.index]),
          firstFrame: rung.played,
          firstFrameMs: rung.frameMs || 0,
          audioOk: rung.played ? audible(rung) : true,
          actualHeight: rung.observation?.height || 0,
          failoverCount: rung === winner ? 0 : rung.failovers,
        }));
        if (typeof strategy.recordLaunchOutcomes === "function") {
          strategy.recordLaunchOutcomes(strategyOutcome.hostname, attempts, features);
        } else if (typeof strategy.recordOutcome === "function") {
          for (const { arm, ...attempt } of attempts) {
            strategy.recordOutcome(strategyOutcome.hostname, arm, { ...features, ...attempt });
          }
        }
      } catch {
        // Memory is an optimization; never let it change a launch result.
      }
    }
    if (!recovery) appendLaunchTelemetry(record, deps);
  };

  if (!recovery) send("planned", { primary: plan.primary, fallbackCount: plan.fallbacks.length, reasons: plan.reasons });

  // Fetch and classify sidecars while mpv starts instead of after file-loaded:
  // unlabeled tracks need their text read before the attach order is decided.
  // The promise is consumed by attachPlannedSubtitles and never blocks spawn.
  // A checked track can be missing from an HLS variant or still loading in the frame.
  const selected = validated.intent.subs.find((sub) => sub.selected) || validated.intent.pendingCaption;
  if (selected && !plan.subs?.some((sub) => sub.selected && sub.url === selected.url)) {
    plan.subs = [selected, ...(plan.subs || []).filter((sub) => sub.url !== selected.url)];
  }
  let cueRead;
  const captionRecovery = recovery?.captionRecovery || (selected ? {
    recoverCaption: () => (cueRead ||= (async () => {
      if (!validated.intent.requestSelectedCues) return [];
      const inlineVtt = await requestSelectedCues(plannedId, send);
      if (!inlineVtt) return [];
      // Materialize locally without fetching a failed external URL again.
      const track = { ...selected, url: "blob:empv-recovered", inlineVtt };
      return preparePlannedSubtitles(msg, [track], deps);
    })().catch(() => [])),
    onSelectedUnavailable: () => send("caption-unavailable"),
  } : {});
  const remainingLoadHolder = { getLoaded: null };
  const preparedSubsPromise = recovery ? recovery.preparedSubsPromise
    : Array.isArray(plan.subs) && plan.subs.length
      ? preparePlannedSubtitles(msg, plan.subs, {
        materializeSubtitles: deps.materializeSubtitles,
        appendLaunchLog: deps.appendLaunchLog,
        subtitleLangs: cfg.subtitleLangs,
        captionV2: Boolean(msg.bridge?.attemptId),
        requestCues: msg.bridge?.attemptId
          ? () => requestCaptionCuesV2(plannedId, send) : undefined,
        onRemainingSubtitles: async (items) => {
          if (!items?.length || !remainingLoadHolder.getLoaded) return;
          const loaded = await remainingLoadHolder.getLoaded();
          if (!loaded) return;
          await attachSubtitleFiles(items.map((item) => item.file), ipcPipe, loaded);
        },
      }).catch(() => [])
      : null;

  let snapshot = null;
  let primaryRelayToken = null;
  // A native verified playlist can feed the first demuxer request directly.
  // Keep stitched time for browser ownership, including its caption clock.
  const mediaUrl = isSynthesizedEntry(plan.primary) ? plan.primary.sourceUrl : plan.primary.url;
  const proof = plan.probes?.find((item) => item.mediaVerified && item.segmentVerified &&
    (item.fetchedVariant?.url || item.candidate?.url) === mediaUrl);
  const relayAbort = new AbortController();
  // V2 may hand the relay captured media text even without a ranged proof,
  // but only when it parses as a complete indexed VOD for this origin.
  const capturedText = plan.primary.manifestBody;
  const capturedInitial = !proof?.mediaManifestText && msg.bridge?.attemptId &&
    typeof capturedText === "string" && capturedText &&
    indexVod(capturedText, plan.primary.url || plan.primary.sourceUrl || "",
      { allowLoopback: validated.allowLoopback })
    ? capturedText : null;
  const relayInitial = proof?.mediaManifestText || capturedInitial;
  const relayTarget = relayInitial
    ? matchingChildTarget(relayInitial, plan.primary.url || plan.primary.sourceUrl || "",
      planEntryStartSeconds(plan.primary))
    : null;
  const relayOptions = {
    initial: relayInitial,
    preserveTimeline: handoff,
    targetSec: planEntryStartSeconds(plan.primary),
    allowLoopback: validated.allowLoopback,
    signal: relayAbort.signal,
    // V2 seeds only on a held explicit click with an independently
    // reusable target; legacy relays keep the old automatic warm.
    ...(msg.bridge?.attemptId
      ? {
        canWarm: () => Boolean(handoff && relayTarget && provenChildRead(plan.primary, relayTarget)),
        parentRepeatable: () => classifyRead(plan.primary, { allowLoopback: validated.allowLoopback }) === "repeatable",
      }
      : {}),
    onRenewal: (code) => { try { sendTrace("renewal", code); } catch { /* trace is best-effort */ } },
  };
  const primaryNeedsManifestRelay = Boolean(proof) ||
    plan.primary.disguisedSegment === true || plan.primary.ssaiAds === true;
  if (primaryNeedsManifestRelay && isSynthesizedEntry(plan.primary) &&
      isSafeUrl(plan.primary.sourceUrl || "")) {
    // A synthesized master wraps the raw media playlist, so ad pods and
    // disguised segments are only reachable through that source. Relay it and
    // point the local master's variant URI at the relay, so mpv reads a
    // stripped playlist instead of the stitched one.
    try {
      const relayedUrl = await (deps.startRelay || relay.startRelay)(
        plan.primary.sourceUrl, plan.primary.headers, relayOptions);
      const match = relayedUrl && /^https?:\/\/[^/]+\/([a-f0-9]+)\//i.exec(String(relayedUrl));
      const rewritten = match && plan.primary.localPath
        ? rewriteSynthesizedMasterUri(plan.primary.localPath, String(plan.primary.sourceUrl), String(relayedUrl))
        : false;
      if (rewritten) {
        primaryRelayToken = match[1];
      } else if (match && plan.primary.masterSpec) {
        // The memory master published above swaps its exact video child for
        // the host-produced relay endpoint before anything serves it.
        const handle = plan.primary.memoryHandle;
        if (handle && handle.replace(0, String(relayedUrl))) {
          primaryRelayToken = match[1];
        } else {
          try { (deps.stopRelay || relay.stopRelay)(match[1]); } catch { /* already closed */ }
        }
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
      const relayedUrl = await (deps.startRelay || relay.startRelay)(plan.primary.url, plan.primary.headers, relayOptions);
      if (relayedUrl) {
        const match = /^https?:\/\/[^/]+\/([a-f0-9]+)\//i.exec(String(relayedUrl));
        if (match) primaryRelayToken = match[1];
        plan.primary = { ...plan.primary, url: relayedUrl };
      }
    } catch {
      // Fall back to the direct URL if relay startup fails.
    }
  }
  const stopPrimaryRelay = () => {
    try { relayAbort.abort(); } catch { /* already aborted */ }
    snapshot?.close();
    snapshot = null;
    if (!primaryRelayToken) return;
    const token = primaryRelayToken;
    primaryRelayToken = null;
    try { (deps.stopRelay || deps.stopAudioRelay || relay.stopRelay)(token); } catch { /* already closed */ }
  };

  // The synthesized master is only needed while mpv opens it. Register every
  // generated file now; a process exit, a retired player or the TTL removes it.
  const synthesizedPaths = synthesizedMasterPathsForPlan(plan);
  for (const localPath of synthesizedPaths) {
    registerSynthesizedMasterCleanup(localPath, cfg.synthesizedMasterTtlMs);
  }
  const releaseSynthesized = () => {
    releaseSynthesizedMasters(synthesizedPaths);
    for (const handle of memoryHandles.splice(0)) closeMemoryMaster(handle);
  };

  const mpvBin = (deps.findMpv || findMpv)();
  if (!mpvBin) {
    stopPrimaryRelay();
    releaseSynthesized();
    send("failed", { reason: "mpv was not found on PATH", code: "MPV_NOT_FOUND" });
    return { ok: false, error: "mpv was not found on PATH", code: "MPV_NOT_FOUND", events, command: [] };
  }

  let ipcPipe = deps.ipcPipe || resolveCache.uniqueIpcPipe(process.pid, planLaunchNumber);
  const registryFile = players.registryPath(deps);
  const extraArgs = Array.isArray(deps.extraMpvArgs) ? deps.extraMpvArgs.slice() : [];
  const hasPage = [plan.primary, ...plan.fallbacks].some((rung) => rung.kind === "page");
  const language = hasPage && resolveCache.extractVideoId(validated.intent.pageUrl) && msg.selectedAudioTrack?.language;
  if (typeof language === "string" && /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i.test(language)) {
    const format = resolveYtdlFormat(msg, cfg);
    const preferred = format.replace(/\bbestaudio\b/g, "bestaudio[language^=" + language + "]");
    if (preferred !== format) extraArgs.push("--ytdl-format=" + preferred + "/" + format);
  }
  const feeder = handoff && msg.handoffFeeder === true && validated.allowLoopback && isLoopbackUrl(msg.handoffSource);
  if (feeder) extraArgs.push("--rebase-start-time=no");
  if (handoff && Number.isFinite(msg.handoffRate) && msg.handoffRate > 0 && msg.handoffRate <= 16) {
    extraArgs.push("--speed=" + msg.handoffRate);
  }
  // The browser supplies audio until commit. Queuing device silence here
  // can hold time-pos still for a full audio buffer after every alignment.
  if (handoff) extraArgs.push("--mute=yes", "--window-minimized=" + (loader ? "no" : "yes"),
    "--focus-on=never", "--audio-stream-silence=no");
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

  let childExited = false;
  const audioRelays = createAudioRelays(deps.startAudioRelay || relay.startAudioRelay, deps.stopAudioRelay || relay.stopRelay);
  const stopAudioRelays = () => {
    stopPrimaryRelay();
    audioRelays.close();
  };
  const relayAudioFiles = (files, promoted = promoteValues) => mapPool(
    (files || []).filter((audio) => audio?.url), 4, (audio) => audioRelays.prepare(audio, promoted),
  );

  const args = planLaunchArgs(ipcPipe, extraArgs, plan.primary, cfg, planDeps);
  // The whole ladder is on the command line, each rung in its own per-file
  // group. Alternates appended over IPC lose the race: a rejected primary
  // (403) exits an idle=no player in ~100 ms, before the pipe exists, so mpv
  // must already own the next entry to advance (measured: 1.7 s to a frame on
  // entry 2 versus a dead player with the IPC append).
  // One ladder list: mpv gets one per-file group per rung, and the rung summary
  // and the failover audio attach both index into this same array.
  const ladderEntries = [plan.primary, ...plan.fallbacks].filter((rung) => rung && rung.url);
  const handoffRungs = new Set([0]);
  if (handoff) ladderEntries.forEach((rung, index) => {
    // Only a host-planned fallback to the owning page may change URL.
    if ((!validated.ladder.length && isOwningPage(rung)) || belongsToHandoff(rung)) handoffRungs.add(index);
  });
  const rungs = ladderEntries
    .map((rung, index) => ({
      index,
      kind: String(rung.kind || "").slice(0, 24),
      attempted: index === 0,
      played: false,
      failed: false,
      httpStatus: null,
      phase: "",
      reason: "",
      failovers: 0,
    }));
  let currentRung = 0;
  let firstFailedRung = null;
  const noteRungFailure = (rung, reason) => {
    if (!rung || rung.failed) return;
    rung.failed = true;
    rung.reason = reason.slice(0, 60);
    // Snapshot at the transition. Later rungs cannot fill in an unknown status.
    firstFailedRung ||= { reason: rungFailureReason(rung.reason, rung.httpStatus), httpStatus: rung.httpStatus };
  };
  const failoverTargets = new Set();
  // A page fallback rung runs mpv's extractor, which keeps the player idle
  // while it works. It gets its own startup deadline from the moment the
  // failover selects it, and the generic idle cleanup must not quit it
  // before that deadline (the confirmed terminal-error branch still can).
  const pageFallbackTimeoutMs = Number.isFinite(Number(deps.pageFallbackTimeoutMs))
    ? Math.max(0, Number(deps.pageFallbackTimeoutMs))
    : (Number.isFinite(Number(deps.noFrameTimeoutMs))
      ? Math.max(0, Number(deps.noFrameTimeoutMs)) : PLAN_PAGE_FALLBACK_TIMEOUT_MS);
  let pageFallbackRungIndex = -1;
  let pageFallbackDeadlineAt = null;

  const retryWithPage = async (reason, stderrTail = [], interrupted = false) => {
    const pageUrl = validated.intent.pageUrl;
    if (recovery || cfg.pageRung === false || msg.handoffFeeder || handoffCancelled ||
        deps.isLaunchDisconnected?.() || !pageUrl || plan.primary.url === pageUrl || plan.primary.kind === "page") return null;
    // A signed prewarm URL that answered 403 can never be reused. Drop the
    // entry so the next click extracts a fresh URL instead of replaying it.
    if (firstFailedRung && resolveCache.shouldInvalidateStatus(firstFailedRung.httpStatus)) {
      const staleKey = resolveCache.prewarmKey(pageUrl);
      if (staleKey) resolveCache.deleteEntry(staleKey, deps.cacheOptions || {});
    }
    const pageIndex = ladderEntries.findIndex((rung) => rung.kind === "page" && rung.url === pageUrl);
    const priorPage = rungs[pageIndex];
    // The controller announces a transition before the demuxer opens the page.
    // An abrupt process exit can interrupt that transition with no page error.
    if (priorPage?.attempted && !(interrupted && !priorPage.phase && !priorPage.httpStatus)) return null;
    const page = { ...ladderEntries[pageIndex], kind: "page", url: pageUrl,
      sourceUrl: handoff ? msg.handoffSource : pageUrl, start: plan.primary.start ?? validated.intent.currentTime };
    if (!priorPage?.attempted) {
      send("failover", { from: currentRung, to: pageIndex < 0 ? rungs.length : pageIndex,
        reason, stderrTail, pageFallback: true, ...(handoff ? { handoffEligible: true } : {}) });
    }
    return launchPlanned({ ...msg, ladder: [page], usePrewarm: false }, emit, deps,
      { id: plannedId, events, startedAt, preparedSubsPromise, captionRecovery });
  };

  // A pre-warmed standby player is already running and only needs the ladder
  // loaded over its pipe. An hls-synthesized master is a host-owned local file
  // in os.tmpdir(): the standby is spawned with load-unsafe-playlists and the
  // file+http protocol whitelist, so it can open that master and its remote
  // children exactly like a cold planned spawn.
  const standbyUsable = !recovery && !handoff && cfg.keepWarm !== false && !primaryRelayToken;
  if (standbyUsable && (!deps.spawn || deps.standbyPipe)) {
    // Read the standby under the registry lock: a concurrent prewarm or launch
    // must not hand back a record that is already being retired.
    const standby = await players.withLock(
      registryFile,
      async () => {
        const registry = players.readRegistry(registryFile);
        const available = players.findStandby(registry, deps);
        if (!available) return null;
        players.updateLaunch(registry, available.id, { kind: "planned" });
        players.writeRegistry(registryFile, registry);
        return available;
      },
      deps,
    ).catch(() => null);
    const reused = standby
      ? await reuseStandbyPlayer({ standby, ladderEntries, cfg, deps, promoteValues })
      : null;
    if (reused) {
      const promoted = await players.withLock(registryFile, async () => {
        const registry = players.readRegistry(registryFile);
        if (!registry.launches.some((entry) => entry.id === standby.id)) return false;
        // The reused player is now the launch: retire every other recorded
        // player so two windows still never coexist, and keep this one.
        await players.retireAll(registry, { ...deps, keepIds: [standby.id] });
        players.updateLaunch(registry, standby.id, {
          kind: "planned",
          pageUrl: pageUrlForState(msg.pageUrl || msg.url || ""),
        });
        players.writeRegistry(registryFile, registry);
        return true;
      }, deps).catch(() => false);
      if (!promoted) {
        reused.session.close();
        stopAudioRelays();
        releaseSynthesized();
        send("failed", { code: "LAUNCH_SUPERSEDED", reason: "Standby launch superseded" });
        return { ok: false, code: "LAUNCH_SUPERSEDED", events, command: [] };
      }
      appendLaunchLog("[" + new Date().toISOString() + "] planned launch reused standby pid=" +
        standby.pid + " in " + (Date.now() - startedAt) + "ms");
      let lateSessionRecord = null;
      const standbyExpected = { index: 0, url: plan.primary.url, previousIds: reused.previousIds };
      if (validated.intent.allowLateSubtitles && plannedFrameId !== null &&
          validated.intent.subs.length === 0 && reused.previousIds) {
        lateSessionRecord = registerLateSubtitleSession({
          launchId: plannedId,
          tabId: validated.intent.tabId,
          frameId: plannedFrameId,
          seenUrls: (plan.subs || []).map((sub) => sub && sub.url),
          isCurrent: () => lateSessionRecord?.active === true,
          attach: async (subs, canContinue) => {
            const waitMs = deps.fileLoadedWaitMs ?? PLAN_FILE_LOADED_TIMEOUT_MS;
            const loaded = typeof reused.session.waitForFileLoadedEvent === "function"
              ? await createLoadScope({ session: reused.session, expected: standbyExpected }).loaded(waitMs)
              : await waitForPlanFileLoaded(standby.pipe, {
                sendIpc: (command, _target, timeout) => reused.session.send(command, timeout),
                ipcSession: reused.session,
                fileLoadedWaitMs: waitMs,
              }, standbyExpected);
            if (!loaded || !canContinue()) return [];
            const standbyDeps = {
              sendIpc: (command, _target, timeout) => reused.session.send(command, timeout),
              ipcSession: reused.session,
            };
            const ownsLoad = loadStillCurrent(standby.pipe, standbyExpected, standbyDeps);
            const checkedSend = async (command, target, timeout) => {
              if (!canContinue() || !await ownsLoad()) return { error: "cancelled" };
              return reused.session.send(command, timeout);
            };
            return attachPlannedSubtitles(msg, subs, standby.pipe, {
              ...standbyDeps,
              sendIpc: checkedSend,
              preparedSubsPromise: null,
              canAttach: async () => canContinue() && await ownsLoad(),
            });
          },
        });
      }
      send("started", { pid: reused.pid, thin: false, standbyReused: true,
        ...(plannedFrameId === null ? {} : { frameId: plannedFrameId }) });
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
          previousIds: reused.previousIds,
          audioFiles: standbyAudioFiles,
          preparedSubsPromise, captionRecovery,
          subtitleLangs: cfg.subtitleLangs,
          onRungChange: (index) => { if (index > 0) cancelLateSubtitleSession(plannedId); },
        });
      } finally {
        cancelLateSubtitleSession(plannedId);
        // The relay lives for the standby playback only, exactly like the
        // spawned-player path closes its relays on child exit.
        stopAudioRelays();
      }
      try { reused.session.close(); } catch { /* already closed */ }
      const winner = rungs[supervised.winnerIndex];
      for (const index of supervised.attempted) {
        const rung = rungs[index];
        rung.attempted = true;
        if (index > 0) failoverTargets.add(index);
        if (rung === winner) {
          rung.played = true;
          rung.frameMs = supervised.firstFrameMs;
          rung.observation = supervised.observation;
        } else if (winner || supervised.firstFrameMs === null) {
          rung.failovers = index < Math.max(...supervised.attempted) ? 1 : 0;
          const reason = supervised.cause === "exit" ? "exit-before-frame" : "timeout";
          noteRungFailure(rung, rung.failovers ? "no frame" : reason);
        }
      }
      recordStrategyOutcome(supervised.firstFrameMs, winner);
      if (supervised.firstFrameMs === null) {
        // A standby that never rendered is dead weight in the registry: retire
        // it so the next click spawns a clean player instead of reusing it.
        await players.withLock(registryFile, async () => {
          const registry = players.readRegistry(registryFile);
          const owned = registry.launches.find((entry) => entry.id === standby.id);
          if (owned) await players.retireLaunch(owned, deps);
          players.removeLaunch(registry, standby.id);
          players.writeRegistry(registryFile, registry);
        }, deps).catch(() => {});
        const reason = supervised.cause === "no-frame"
          ? "standby produced no frame within " + (Number(deps.noFrameTimeoutMs) || PLAN_NO_FRAME_TIMEOUT_MS) + " ms"
          : "standby player exited before playback";
        const retry = await retryWithPage(reason);
        if (retry) return retry;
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
        if (registry.launches.some((entry) => entry.id === standby.id)) await players.retireLaunch(standby, deps).catch(() => false);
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
    await players.retireAll(registry, { ...deps,
      keepIds: [...(deps.keepIds || []), plannedId,
        ...(primeReservationId ? [primeReservationId] : [])] });
    players.writeRegistry(registryFile, registry);
  }, deps);
  // Observe retirement before requesting the registration lock. A rejection
  // can otherwise go unhandled while the registration is still pending.
  const primaryAudio = isSynthesizedEntry(plan.primary) && (plan.primary.embeddedAudioUrls?.length || plan.primary.embeddedAudio)
    ? null : relayAudioFiles(plan.primary.audioFiles);
  const retiring = retirePlayers().then(() => true, () => false);
  const failedToStart = (reason) => {
    send("failed", { reason, code: "LAUNCH_FAILED" });
    return { ok: false, error: reason, code: "LAUNCH_FAILED", events, command: publicCommand(mpvBin, args) };
  };
  if (cfg.retireBeforeSpawn === true && !await retiring) {
    stopAudioRelays();
    releaseSynthesized();
    return failedToStart("Could not retire the previous player");
  }

  if (planSource === "probe" && !primaryNeedsManifestRelay && isSynthesizedEntry(plan.primary)) {
    snapshot = await (deps.serveVodSnapshot || require("./vod-snapshot").serveVodSnapshot)(
      plan, validated.allowLoopback).catch(() => null);
    if (snapshot) plan.primary.url = snapshot.url;
  }
  const ladderArgs = ladderEntries.flatMap((rung) => planPrimaryArgs(rung, cfg, promotion, promoteValues));
  let child = null;
  let claimedPrime = null;
  {
    // WP-17: claim the supervised idle prime only for a single direct
    // primary with no fallbacks, feeder or deferred seek. The prime's own
    // pipe/session/child join the supervised launch below unchanged.
    const primeEntry = plan.primary;
    const primeUrl = String(primeEntry?.url || "");
    const primeDirect = primeEntry && !isHlsEntry(primeEntry) && !feeder &&
      ladderEntries.length === 1 &&
      (/\.(mp4|webm|m4v|mov|mkv)([?#]|$)/i.test(primeUrl) ||
        primeEntry.kind === "youtube-extracted") &&
      planEntryStartSeconds(primeEntry) === 0 && !primeEntry.audioFiles?.length;
    if (primeDirect && handoff && msg.bridge?.version === 2 &&
        primeHandle && primeHandle.state === "idle") {
      const promotedCommands = [];
      if (promoteValues?.["user-agent"]) {
        promotedCommands.push(["set_property", "user-agent", promoteValues["user-agent"]]);
      }
      if (promoteValues?.referer) {
        promotedCommands.push(["set_property", "referrer", promoteValues.referer]);
      }
      const verdict = await primeHandle.claim({
        epoch: 1,
        held: true,
        rate: Number.isFinite(Number(msg.handoffRate)) && Number(msg.handoffRate) > 0
          ? Number(msg.handoffRate) : 1,
        entry: primeEntry,
        pipe: primeHandle.pipe,
        session: primeHandle.session,
        signal: primeAbort ? primeAbort.signal : undefined,
        preCommands: promotedCommands,
        loadfileOptions: planEntryOptions(primeEntry, cfg, promotion, promoteValues),
      }).catch(() => "cold");
      if (verdict === "claimed") {
        claimedPrime = primeHandle;
        primeHandle = null;
        primeAbort = null;
        child = claimedPrime.child;
        ipcPipe = claimedPrime.pipe;
      } else if (verdict === "uncertain") {
        stopAudioRelays();
        releaseSynthesized();
        send("failed", { code: "LOAD_UNCERTAIN",
          reason: "The primed player load could not be confirmed." });
        return { ok: false, code: "LOAD_UNCERTAIN", events };
      }
      // "cold": the prime retired inside claim; normal spawn below.
    }
  }
  if (!child) try {
    child = (deps.spawn || spawn)(mpvBin, [...args, ...ladderArgs], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: false,
      shell: false,
      env: { ...process.env, ENHANCED_MPV_LADDER: "1", ENHANCED_MPV_HANDOFF: handoff ? "1" : "0",
        ENHANCED_MPV_HANDOFF_LOADER: loader ? "1" : "0",
        ENHANCED_MPV_HANDOFF_PAUSED: pausedHandoff && !feeder && !loader ? "1" : "0",
        ENHANCED_MPV_HANDOFF_FEEDER: feeder ? "1" : "0", ENHANCED_MPV_HANDOFF_RUNGS: [...handoffRungs].join(","),
        ENHANCED_MPV_READY_V2: handoff && msg.bridge?.version === 2 ? "1" : "0" },
    });
  } catch {
    stopAudioRelays();
    releaseSynthesized();
    return failedToStart("Could not start mpv");
  }

  let resolveExit;
  const exited = new Promise((resolve) => { resolveExit = resolve; });
  let spawnError = false;
  let observedExit = false;
  let registered = false;
  let forgotPlayer;
  let plannedSession = deps.ipcSession || null;
  if (claimedPrime) plannedSession = claimedPrime.session;
  // WP-16: negotiated-handoff readiness gate, created in the loaded task
  // below. Declared before the exit handler can fire (releaseOwned reads it).
  let readinessGate = null;
  let readyApproved = false;
  let heldHandoffOffer = null;
  let readyFailureSent = false;
  let captionUnavailableSent = false;
  let mirrorHandle = null;
  let mirrorEpoch = 1;
  const earlyOutput = [];
  const earlyStdoutSink = (chunk) => earlyOutput.push(["stdout", chunk]);
  const earlyStderrSink = (chunk) => earlyOutput.push(["stderr", chunk]);
  let stdoutSink = earlyStdoutSink;
  let stderrSink = earlyStderrSink;
  let flushOutput = () => {};
  const forgetPlayer = () => {
    if (!registered) return Promise.resolve();
    return forgotPlayer ||= players.withLock(registryFile, () => {
      const registry = players.readRegistry(registryFile);
      players.removeLaunch(registry, plannedId);
      players.writeRegistry(registryFile, registry);
    }, deps).catch(() => {});
  };
  const releaseOwned = () => {
    activeControls?.close();
    activeControls = null;
    mirrorHandle?.close();
    mirrorHandle = null;
    readinessGate?.close();
    if (activeFinishReturnOwner === plannedId) {
      activeFinishReturn = null;
      activeFinishReturnOwner = null;
    }
    handoffSessions.get(plannedId)?.close();
    handoffSessions.delete(plannedId);
    if (childExited) return;
    childExited = true;
    cancelLateSubtitleSession(plannedId);
    process.removeListener("exit", killOnHostExit);
    child.stdout?.removeListener("data", stdoutSink);
    child.stderr?.removeListener("data", stderrSink);
    try { plannedSession?.close(); } catch { /* already closed */ }
    stopAudioRelays();
    releaseSynthesized();
    void forgetPlayer();
  };
  const killOnHostExit = () => {
    recoveryMachine?.finish("PORT_LOST");
    if (Number.isInteger(child.pid) && child.pid > 0 && !observedExit) {
      terminationInitiator = "host-exit";
      try { (deps.killPid || players.killPid)(child.pid, deps); } catch { /* already gone */ }
    }
    releaseOwned();
  };
  if (handoff) {
    handoffSessions.set(plannedId, createHandoffSession(
      (command) => (deps.sendIpc || sendIpc)(command, ipcPipe, 650),
      () => {
        handoffCancelled = true;
        terminationInitiator = "handoff-cancel";
        if (!childExited) child.kill();
      },
      {
        onReturnSettled: (info) => {
          if (info.outcome !== "applied") mirrorHandle?.setPhase("playing");
        },
      },
    ));
    if (v2Return) {
      activeFinishReturn = (msg) => {
        if (msg.epoch != null && Number(msg.epoch) !== mirrorEpoch) {
          return Promise.resolve({ ok: false, code: "SUPERSEDED" });
        }
        const session = handoffSessions.get(plannedId);
        return session
          ? session.finishReturnTxn(msg.returnId, msg.outcome)
          : Promise.resolve({ ok: false, code: "RETURN_REFUSED" });
      };
      activeFinishReturnOwner = plannedId;
    }
  }
  child.once("exit", (code, signal) => {
    observedExit = true;
    terminationExitCode = code === null || code === undefined || !Number.isFinite(Number(code))
      ? null : Number(code);
    terminationSignal = signal || null;
    terminationElapsedMs = Math.max(0, Date.now() - startedAt);
    flushOutput();
    try { handoffSessions.get(plannedId)?.onChildExit?.(); } catch { /* already settled */ }
    releaseOwned();
    resolveExit(code);
  });
  child.once("error", () => {
    spawnError = true;
    terminationInitiator = "spawn-error";
    if (terminationElapsedMs === null) {
      terminationElapsedMs = Math.max(0, Date.now() - startedAt);
    }
    releaseOwned();
    resolveExit(null);
  });
  process.once("exit", killOnHostExit);
  child.stdout?.on("data", earlyStdoutSink);
  child.stderr?.on("data", earlyStderrSink);

  const registration = Number.isInteger(child.pid) && child.pid > 0
    ? players.withLock(registryFile, () => {
      if (childExited) return;
      const registry = players.readRegistry(registryFile);
      players.recordLaunch(registry, {
        id: plannedId,
        pid: child.pid,
        pipe: ipcPipe,
        kind: "planned",
        pageUrl: pageUrlForState(msg.pageUrl || msg.url || ""),
        startedAt: new Date().toISOString(),
      });
      if (claimedPrime && primeReservationId) {
        players.removeLaunch(registry, primeReservationId);
        primeReservationId = null;
      }
      registered = true;
      players.writeRegistry(registryFile, registry);
    }, deps).then(() => true, () => false)
    : Promise.resolve(true);
  const startupFailure = await Promise.race([
    Promise.all([retiring, registration]).then(([retired, recorded]) => {
      if (!retired) return "Could not retire the previous player";
      return recorded ? "" : "Could not register the new player";
    }),
    exited.then(() => ""),
  ]);
  if (!Number.isInteger(child.pid) || child.pid <= 0) await exited;
  if (spawnError || startupFailure) {
    if (!observedExit && Number.isInteger(child.pid) && child.pid > 0) {
      terminationInitiator = "host-retire";
      await retirePlannedChild(child, exited, deps.retireTimeoutMs, deps);
    }
    releaseOwned();
    await forgetPlayer();
    return failedToStart(spawnError ? "Could not start mpv" : startupFailure);
  }

  let firstFrameMs = null;
  let firstFrameWinner = null;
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
    const match = /\bHTTP error ([1-5]\d{2})\b/i.exec(line);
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
    if (!clean) return;
    noteRungStatus(clean);
    if (stderrLines.includes(clean)) return;
    stderrLines.push(clean);
    if (stderrLines.length > PLAN_STDERR_MAX_LINES) stderrLines.shift();
  };
  // Assigned once the ladder IPC helpers exist (a failover can only be heard
  // after the pipes are wired, but the buffer replay must not hit a TDZ).
  let attachFailoverAudio = null;
  // A failover marker buffered before the pipes were wired is replayed early;
  // its rung audio is scheduled here instead of being dropped.
  let pendingFailoverAudio = null;
  const emitFirstFrame = (ms) => {
    const rung = rungs[currentRung];
    if (!rung || rung.played) return;
    const frameMs = Math.max(1, Number(ms) || Date.now() - startedAt);
    rung.played = true;
    rung.frameMs = frameMs;
    if (currentRung === pageFallbackRungIndex) pageFallbackDeadlineAt = null;
    lastProgressAt = Date.now();
    if (firstFrameMs !== null) {
      if (handoff && handoffRungs.has(currentRung)) send("handoff", { stage: "recovered" });
      return;
    }
    firstFrameMs = frameMs;
    firstFrameWinner = rung || null;
    recoveryMachine?.markRendered(rungKeyFor(currentRung));
    mirrorHandle?.setPhase("playing");
    sendTrace("motion");
    send("first-frame", { ms: firstFrameMs });
  };
  const emitFailover = (from, to, reason, position) => {
    const key = String(to);
    if (failoverTargets.has(key)) return;
    cancelLateSubtitleSession(plannedId);
    failoverTargets.add(key);
    lastProgressAt = Date.now();
    const fromIndex = Number.isFinite(Number(from)) ? Number(from) : currentRung;
    const fromRung = rungs[fromIndex];
    if (fromRung) {
      noteRungFailure(fromRung, String(reason || "error"));
      fromRung.failovers += 1;
    }
    const toIndex = Number.isFinite(Number(to)) ? Number(to) : fromIndex + 1;
    if (toIndex >= 0 && toIndex < rungs.length) {
      currentRung = toIndex;
      rungs[toIndex].attempted = true;
      if (ladderEntries[toIndex]?.kind === "page") {
        pageFallbackRungIndex = toIndex;
        pageFallbackDeadlineAt = Date.now() + pageFallbackTimeoutMs;
      }
    }
    // WP-23: advance the recovery epoch first, publish bridge-reset through
    // the surviving port, then restart the mirror at the new epoch. The
    // advance's closeScope cancels pending return/late-subtitle work.
    let recoveryDecision = null;
    if (recoveryMachine) {
      recoveryDecision = recoveryMachine.advance("failover", {
        key: rungKeyFor(toIndex),
        sourceKey: rungSourceKey(toIndex),
        isPage: ladderEntries[toIndex]?.kind === "page",
      });
      pendingRestore = recoveryDecision.restore
        ? { epoch: recoveryDecision.epoch, key: rungKeyFor(toIndex) } : null;
      send("bridge-reset", {
        attemptId: traceAttemptId, epoch: recoveryDecision.epoch,
        previousEpoch: recoveryDecision.epoch - 1,
        code: recoveryDecision.code, returnable: recoveryDecision.returnable === true,
      });
    }
    // Rung 0's split audio never belongs to the rung mpv just moved to: bind the
    // new rung's own audioFiles (the raw hls-video-only fallback now carries
    // them) or the failover plays silent video.
    if (mirrorHandle) restartStateMirror(plannedSession, recoveryDecision?.epoch);
    if (attachFailoverAudio) attachFailoverAudio(currentRung);
    else pendingFailoverAudio = currentRung;
    send("failover", {
      from, to, reason: reason || "error", position: position || 0,
      ...(handoff && handoffRungs.has(toIndex) ? { handoffEligible: true } : {}),
      ...(ladderEntries[toIndex]?.kind === "page" ? { pageFallback: true } : {}),
      ...(firstFrameMs === null ? { stderrTail: stderrTail() } : {}),
    });
  };
  // Ground-truth telemetry from stream-controller.lua: the track mpv actually
  // selected (aid/samplerate) and the height it really rendered. audioOk is
  // computed from this instead of being inferred from the plan alone.
  const handleMarker = (marker) => {
    if (!marker || typeof marker !== "object") return;
    if (marker.event === "readiness") {
      if (readinessGate?.onMarker(marker)) send("readiness", marker);
    } else if (marker.event === "return-accepted") {
      handoffSessions.get(plannedId)?.onReturnAcceptedMarker?.(marker.entryId, marker.epoch);
    } else if (handoff && marker.event === "handoff") {
      if (v2Return && marker.stage === "return-request") { handleV2ReturnRequest(); return; }
      if (v2Return && marker.stage === "return") { handleV2ReturnMarker(marker); return; }
      if (marker.stage === "return" && !handoffSessions.get(plannedId)?.requestReturn()) return;
      if (marker.stage === "committed") {
        handoffSessions.get(plannedId)?.markCommitted();
        mirrorHandle?.setPhase("playing");
        sendTrace("revealed");
      }
      if (marker.stage === "return") mirrorHandle?.setPhase("returning");
      if ((marker.stage === "position" || marker.stage === "unlocked") &&
          readinessGate && !readyApproved) {
        heldHandoffOffer = marker;
        return;
      }
      send("handoff", marker);
    } else if (marker.event === "first-frame") emitFirstFrame(marker.ms);
    else if (marker.event === "failover") emitFailover(marker.from, marker.to, marker.reason, marker.position);
    else if (marker.event === "telemetry") {
      const rung = rungs[currentRung];
      if (!rung) return;
      rung.observation = {
        aid: marker.aid == null ? "no" : String(marker.aid).slice(0, 16),
        samplerate: Number(marker.samplerate) || 0,
        height: Number(marker.height) || 0,
      };
    }
  };

  child.stdout?.removeListener("data", earlyStdoutSink);
  child.stderr?.removeListener("data", earlyStderrSink);
  child.stderr?.setEncoding?.("utf8");
  stdoutSink = (chunk) => {
    const lines = (stdoutBuffer + chunk.toString("utf8")).split("\n");
    stdoutBuffer = lines.pop();
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (line.startsWith(PLAN_EVENT_PREFIX)) {
        try { handleMarker(JSON.parse(line.slice(PLAN_EVENT_PREFIX.length))); } catch { /* ignore malformed markers */ }
      } else if (line) {
        captureLogLine(line);
      }
    }
  };
  let stderrBuffer = "";
  stderrSink = (chunk) => {
    const lines = (stderrBuffer + chunk.toString("utf8")).split(/\r?\n/);
    stderrBuffer = lines.pop();
    for (const line of lines) captureLogLine(line);
  };
  flushOutput = () => {
    if (stderrBuffer) stderrSink("\n");
    if (stdoutBuffer) stdoutSink("\n");
  };
  // Replay both pipes in arrival order so an early stderr status stays with
  // the rung active before a buffered stdout failover marker.
  for (const [stream, chunk] of earlyOutput) {
    if (stream === "stdout") stdoutSink(chunk);
    else stderrSink(chunk);
  }
  earlyOutput.length = 0;
  if (childExited) {
    flushOutput();
  } else {
    child.stdout?.on("data", stdoutSink);
    child.stderr?.on("data", stderrSink);
  }

  // One persistent IPC socket for every attach command. The old one-shot
  // sendIpc stays the fallback when a test injects deps.sendIpc, the session is
  // explicitly disabled, or the pipe cannot be opened.
  const openSession = deps.openIpcSession || openIpcSession;
  let plannedSessionPromise = null;
  const getPlannedSession = () => {
    if (childExited || deps.sendIpc || deps.ipcSession === false) return Promise.resolve(null);
    if (plannedSession) {
      startStateMirror(plannedSession);
      return Promise.resolve(plannedSession);
    }
    if (!plannedSessionPromise) {
      plannedSessionPromise = Promise.resolve()
        .then(() => openSession(ipcPipe, deps.ipcBatch || {}))
        .then((session) => {
          if (childExited) {
            session.close();
            return null;
          }
          plannedSession = session;
          startStateMirror(session);
          return session;
        })
        .catch(() => null);
    }
    return plannedSessionPromise;
  };
  const attachBase = { ...deps, ...captionRecovery, subtitleLangs: cfg.subtitleLangs };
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
  // Each rung has its own wait and playlist identity. Recheck ownership after
  // preparation (relay or sidecar downloads) before sending a mutation.
  const waitForRungLoad = async (index, timeout) => {
    const isCurrent = () => !childExited && currentRung === index && !rungs[index].failed;
    if (!isCurrent()) return null;
    if (!deps.ipcSession && !deps.openIpcSession) await waitForPlanIpc(ipcPipe, deps);
    const attachDeps = await attachDepsForSession();
    if (!isCurrent()) return null;
    const expected = { index, url: ladderEntries[index].url };
    const waitMs = deps.fileLoadedWaitMs ?? (ladderEntries[index].kind === "page" ? PLAN_NO_FRAME_TIMEOUT_MS : timeout);
    const loadScope = attachDeps.ipcSession
      ? createLoadScope({ session: attachDeps.ipcSession, expected })
      : null;
    const loaded = loadScope
      ? await loadScope.loaded(waitMs)
      : await waitForPlanFileLoaded(ipcPipe,
        { ...attachDeps, fileLoadedWaitMs: waitMs, isLoadCurrent: isCurrent }, expected);
    if (!(loaded && isCurrent())) {
      loadScope?.dispose();
      return null;
    }
    const fallbackCanAttach = loadStillCurrent(ipcPipe, expected, attachDeps, isCurrent);
    return {
      ...attachDeps,
      loadScope,
      canAttach: async () => isCurrent() && (loadScope ? loadScope.owns() : fallbackCanAttach()),
    };
  };
  let primaryLoad;
  const getFileLoadedPromise = () => primaryLoad ||= waitForRungLoad(0, PLAN_FILE_LOADED_TIMEOUT_MS);
  remainingLoadHolder.getLoaded = getFileLoadedPromise;

  if (validated.intent.allowLateSubtitles && plannedFrameId !== null &&
      validated.intent.subs.length === 0 && currentRung === 0 && !rungs[0]?.failed) {
    registerLateSubtitleSession({
      launchId: plannedId,
      tabId: validated.intent.tabId,
      frameId: plannedFrameId,
      seenUrls: (plan.subs || []).map((sub) => sub && sub.url),
      isCurrent: () => !childExited && currentRung === 0 && !rungs[0]?.failed,
      attach: async (subs, canContinue) => {
        const loaded = await getFileLoadedPromise();
        if (!loaded || !canContinue()) return [];
        const ownsLoad = loaded.canAttach || (() => true);
        const checkedSend = async (command, target, timeout) => {
          if (!canContinue() || !await ownsLoad()) return { error: "cancelled" };
          return loaded.sendIpc
            ? loaded.sendIpc(command, target, timeout)
            : (deps.sendIpc || sendIpc)(command, ipcPipe, timeout);
        };
        return attachPlannedSubtitles(msg, subs, ipcPipe, {
          ...loaded,
          sendIpc: checkedSend,
          preparedSubsPromise: null,
          canAttach: async () => canContinue() && await ownsLoad(),
        });
      },
    });
  }
  if (!childExited || firstFrameMs !== null) {
    sendTrace("spawn");
    send("started", { pid: child.pid || null, thin: false,
      ...(plannedFrameId === null ? {} : { frameId: plannedFrameId }) });
  }

  // Split audio for a failover rung. Rung 0's attach gives up when the primary
  // fails over, so the rung mpv actually landed on must announce and add its own
  // paired audio playlist.
  const attachRungAudio = async (index, audioDeps, preparedAudio) => {
    const rungEntry = ladderEntries[index];
    const embedded = isSynthesizedEntry(rungEntry) && (rungEntry.embeddedAudioUrls?.length || rungEntry.embeddedAudio);
    if (embedded || !rungEntry.audioFiles?.length) return [];
    const audioFiles = await (preparedAudio || relayAudioFiles(rungEntry.audioFiles));
    if (!audioFiles.length) return [];
    const hintUrl = audioFiles[0].url;
    const attached = await attachPlannedAudio(audioFiles, ipcPipe, {
      ...audioDeps,
      plannedAudioHint: isSafeUrl(hintUrl) ? hintUrl : null,
      onAudioError: (error) => {
        const reason = redactMpvStderr(String((error && error.message) || error));
        if (currentRung === index) captureLogLine("audio-add failed: " + reason);
        appendLaunchLog("[" + new Date().toISOString() + "] planned split audio failed: " + reason);
      },
    });
    if (attached.length) {
      sendTrace("audioReady");
      rungs[index].audioAttached = true;
      const source = index === 0 ? "planned" : "failover rung " + index;
      appendLaunchLog("[" + new Date().toISOString() + "] " + source + " split audio attached=" + attached.length);
    }
    return attached;
  };
  attachFailoverAudio = (index) => {
    pendingFailoverAudio = null;
    const rungEntry = ladderEntries[index];
    if (!rungEntry) return;
    // A new load supersedes earlier rungs: retire their audio relays so a
    // stale token cannot be replayed into the failover entry.
    for (let prev = 0; prev < index; prev++) {
      for (const prevAudio of ladderEntries[prev]?.audioFiles || []) {
        try { audioRelays.release?.(prevAudio.url); } catch { /* best effort */ }
      }
    }
    void (async () => {
      try {
        const loaded = await waitForRungLoad(index, PLAN_AUDIO_WAIT_MS);
        if (!loaded) return;
        sendTrace("loaded");
        const useOwnSubs = !selected && rungEntry.subs?.length;
        const subsForRung = useOwnSubs
          ? rungEntry.subs
          : (Array.isArray(plan.subs) ? plan.subs : []);
        const subDeps = useOwnSubs ? { ...loaded, preparedSubsPromise: null } : loaded;
        const [, attachedSubs] = await Promise.all([
          attachRungAudio(index, loaded),
          subsForRung.length
            ? attachPlannedSubtitles(msg, subsForRung, ipcPipe, subDeps)
            : Promise.resolve([]),
        ]);
        if (attachedSubs?.length) {
          const captionSender = (command, timeout) =>
            (subDeps.sendIpc || deps.sendIpc || sendIpc)(command, ipcPipe, timeout);
          await settleCaptionReady(attachedSubs, captionSender, () =>
            attachPlannedSubtitles(msg, subsForRung, ipcPipe, subDeps));
        }
      } catch {
        // A missing audio or subtitle track must never disturb the video that is playing.
      }
    })();
  };

  if (pendingFailoverAudio !== null) attachFailoverAudio(pendingFailoverAudio);

  // HLS resume and sidecar work runs behind "started". Subtitle preparation
  // already started before spawn; the duration budget starts after file-loaded.
  let loadFailure = null;
  void (async () => {
    try {
      const startSeconds = planEntryStartSeconds(plan.primary);
      const needsSeek = startSeconds > 0 && isHlsEntry(plan.primary);
      const readyV2 = handoff && msg.bridge?.version === 2;
      if (!needsSeek && !plan.subs?.length && !readyV2) return;
      const loaded = await getFileLoadedPromise();
      if (!loaded) return;
      sendTrace("loaded");
      // WP-16: arm readiness after file-loaded and before any deferred seek.
      // Primary split audio (already prepared before spawn) attaches in
      // parallel below; embedded audio skips the audio-add entirely.
      let readyTask = null;
      if (readyV2) {
        const readySend = (command) => loaded.ipcSession &&
            typeof loaded.ipcSession.send === "function"
          ? loaded.ipcSession.send(command, 650)
          : (deps.sendIpc || sendIpc)(command, ipcPipe, 650);
        readinessGate = createReadiness({
          scope: loaded.loadScope || loaded.ipcSession || null, send: readySend,
        });
        const cur = loaded.ipcSession && typeof loaded.ipcSession.currentLoad === "function"
          ? loaded.ipcSession.currentLoad() : null;
        const armed = await readinessGate.arm(
          Number.isSafeInteger(cur?.generation) ? cur.generation : 1,
          Number.isSafeInteger(cur?.id) ? cur.id : 1,
          {
            target: startSeconds,
            audio: Boolean(plan.primary.audioFiles?.length) ||
              Boolean(isSynthesizedEntry(plan.primary) &&
                (plan.primary.embeddedAudioUrls?.length || plan.primary.embeddedAudio)) ||
              plan.primary.hasAudio === true || plan.primary.isMuxedMaster === true,
            seek: needsSeek,
          });
        readyTask = (async () => {
          if (!armed || !(await readinessGate.waitArmed(300))) {
            if (currentRung === 0 && !readyFailureSent) {
              readyFailureSent = true;
              send("failed", { code: "SCRIPT_MISMATCH",
                reason: "The player script did not confirm readiness." });
              handoffSessions.get(plannedId)?.cancel();
            }
            return { ok: false, code: "SCRIPT_MISMATCH" };
          }
          const outcome = await readinessGate.wait(3000);
          if (!outcome.ok) {
            if (currentRung === 0 && !readyFailureSent) {
              readyFailureSent = true;
              send("failed", { code: outcome.code,
                reason: "Playback did not become ready." });
              handoffSessions.get(plannedId)?.cancel();
            }
            return outcome;
          }
          readyApproved = true;
          await readySend(["script-message", "enhanced-mpv-ready-approved"]).catch(() => {});
          if (heldHandoffOffer) {
            const held = heldHandoffOffer;
            heldHandoffOffer = null;
            send("handoff", held);
          }
          return outcome;
        })();
      }
      const seekTask = (async () => {
        if (!needsSeek) return { sought: false };
        if (readyTask && readinessGate && !(await readinessGate.waitArmed(300))) {
          return { sought: false, reason: "script-mismatch" };
        }
        sendTrace("seekSent");
        const result = await seekPlannedHlsStart(plan.primary, ipcPipe, loaded);
        if (result?.sought && readinessGate) {
          await readinessGate.noteSeekSent().catch(() => {});
        }
        sendTrace("seekSettled", result?.sought ? "OK" : "UNAVAILABLE");
        return result;
      })();
      const [hlsSeek, attached] = await Promise.all([
        seekTask,
        attachPlannedSubtitles(msg, plan.subs, ipcPipe, loaded),
      ]);
      if (hlsSeek.sought) {
        appendLaunchLog("[" + new Date().toISOString() + "] planned HLS start seek=" + String(startSeconds));
      } else if (hlsSeek.reason === "duration-unknown") {
        appendLaunchLog("[" + new Date().toISOString() + "] planned HLS start seek=skipped (duration unknown)");
      }
      if (attached.length) {
        appendLaunchLog("[" + new Date().toISOString() + "] planned subtitles attached=" + attached.length);
        const captionSender = (command, timeout) =>
          (loaded.sendIpc || deps.sendIpc || sendIpc)(command, ipcPipe, timeout);
        await settleCaptionReady(attached, captionSender, () =>
          attachPlannedSubtitles(msg, plan.subs, ipcPipe, loaded));
      }
      if (readyTask) await readyTask;
    } catch (error) {
      loadFailure = error;
      appendLaunchLog("[" + new Date().toISOString() + "] planned load task failed: " +
        redactMpvStderr(String((error && error.message) || error)));
    }
  })();

  // A slow audio relay or rejected attach must not delay the video or launch reply.
  if (plan.primary.audioFiles?.length &&
      !(isSynthesizedEntry(plan.primary) && (plan.primary.embeddedAudioUrls?.length || plan.primary.embeddedAudio))) {
    void getFileLoadedPromise().then((loaded) => loaded && attachRungAudio(0, loaded, primaryAudio)).catch(() => {});
  }

  const pollMs = Math.max(75, Number(deps.pollMs) || 250);
  let quitSent = false;
  let startupIdle = 0;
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
        const rungBeforePoll = currentRung;
        const timeReply = await ipcSend(["get_property", "time-pos"], ipcPipe, 500);
        if (!childExited && currentRung === rungBeforePoll && Number(timeReply && timeReply.data) > 0) {
          emitFirstFrame(Date.now() - startedAt);
        } else if (!quitSent && currentRung === ladderEntries.length - 1 && validated.intent.pageUrl &&
            /http error|failed to open|failed to recognize file format/i.test(stderrTail().join(" "))) {
          // A final load error can leave an idle=yes player open with no Lua
          // transition. Confirm idle twice before retiring it for page recovery.
          const idleReply = await ipcSend(["get_property", "idle-active"], ipcPipe, 500);
          startupIdle = idleReply?.data === true && !childExited && firstFrameMs === null ? startupIdle + 1 : 0;
          if (startupIdle >= 2 && !quitSent) {
            quitSent = true;
            terminationInitiator = "host-idle-quit";
            await ipcSend(["quit"], ipcPipe, 700).catch(() => {});
          }
        }
      }
      // mpv is kept idle while the ladder loads (so a fast failure has a next
      // entry). Only quit after a grace period with no new frame/failover, or
      // stream-controller.lua could still be advancing the ladder.
      const graceMs = Number.isFinite(Number(deps.idleQuitGraceMs))
        ? Number(deps.idleQuitGraceMs) : PLAN_IDLE_QUIT_GRACE_MS;
      // An unrendered page fallback is still loading (mpv's extractor keeps
      // it idle), so the generic idle cleanup must not quit it early. Its
      // own startup deadline below bounds it, and the confirmed
      // terminal-error branch above still retires a genuinely dead rung.
      const pageFallbackLoading = firstFrameMs === null && pageFallbackDeadlineAt !== null &&
        currentRung === pageFallbackRungIndex && ladderEntries[currentRung]?.kind === "page" &&
        Date.now() < pageFallbackDeadlineAt;
      if (!quitSent && !pageFallbackLoading && (firstFrameMs !== null || failoverTargets.size > 0) &&
          Date.now() - lastProgressAt >= graceMs) {
        const idleReply = await ipcSend(["get_property", "idle-active"], ipcPipe, 500);
        if (idleReply && idleReply.data === true) {
          idleStreak += 1;
          if (idleStreak >= 2) {
            quitSent = true;
            terminationInitiator = "host-idle-quit";
            await ipcSend(["quit"], ipcPipe, 700).catch(() => {});
          }
        } else {
          idleStreak = 0;
        }
      }
    } catch { /* mpv is exiting */ }
  }, pollMs);
  if (poll.unref) poll.unref();

  // Bound a stalled load, retire its player, then give the page extractor a
  // fresh player when the original ladder never got to it.
  const stallMs = Number.isFinite(Number(deps.noFrameTimeoutMs))
    ? Math.max(0, Number(deps.noFrameTimeoutMs)) : PLAN_NO_FRAME_TIMEOUT_MS;
  let stallTimer = null;
  const stallBaseDeadlineAt = Date.now() + stallMs;
  const stalled = new Promise((resolve) => {
    if (!(stallMs > 0)) return;
    // Awaited deadline: the race caller needs the loop alive until it settles.
    // A page fallback selected before the base deadline gets its own later
    // deadline, so re-arm against the furthest applicable bound.
    const armStallTimer = () => {
      let deadlineAt = stallBaseDeadlineAt;
      if (firstFrameMs === null && pageFallbackDeadlineAt !== null) {
        deadlineAt = Math.max(deadlineAt, pageFallbackDeadlineAt);
      }
      const waitMs = deadlineAt - Date.now();
      if (waitMs <= 0) { resolve(STALL); return; }
      stallTimer = setTimeout(armStallTimer, waitMs);
    };
    armStallTimer();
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
  // Only a rendered frame makes a launch successful, including after a retry.
  if (firstFrameMs === null) firstFrameMs = 0;
  if (firstFrameMs === 0) {
    noteRungFailure(rungs[currentRung], stalledWithoutFrame ? "timeout" : "exit-before-frame");
    // taskkill /T /F the whole tree (mpv plus a yt-dlp child) and wait for the
    // window to actually go, so a dark force-window=immediate player is never
    // left behind.
    if (!observedExit) {
      terminationInitiator = stalledWithoutFrame ? "host-stall-timeout" : "host-retire";
      await retirePlannedChild(child, exited, deps.retireTimeoutMs, deps);
    }
    releaseOwned();
    await forgetPlayer();
    const loadDetail = loadFailure
      ? " (load: " + redactMpvStderr(String(loadFailure.message || loadFailure)) + ")"
      : "";
    const reason = (stalledWithoutFrame
      ? "mpv produced no frame within " + stallMs + " ms"
      : "mpv exited before playback") + loadDetail + stderrDetail();
    const attribution = terminationAttribution(rungs[currentRung]);
    (deps.appendLaunchLog || appendLaunchLog)("[" + new Date().toISOString() +
      "] planned ladder failed: rungs=" +
      rungs.map((item) => String(item.index) + ":" + (item.httpStatus || "-")).join(",") +
      " launchId=" + plannedId +
      " rungReason=" + (attribution.rungReason || "-") +
      " exit=" + (attribution.exitCode === null ? "-" : attribution.exitCode) +
      " signal=" + (attribution.signal || "-") +
      " elapsedMs=" + attribution.elapsedMs +
      " initiator=" + attribution.initiator);
    recordStrategyOutcome(firstFrameMs, null);
    if (stalledWithoutFrame || code !== 0 || stderrLines.length) {
      const retry = await retryWithPage(stalledWithoutFrame ? "timeout" :
        rungFailureReason("exit-before-frame", rungs[currentRung]?.httpStatus), stderrTail(), observedExit && code !== 0);
      if (retry) return retry;
    }
    send("failed", {
      reason,
      code: "PLAN_NO_FRAME",
      stderrTail: stderrTail(),
      rungs: rungSummary(),
      termination: attribution,
    });
    return {
      ok: false,
      error: reason,
      code: "PLAN_NO_FRAME",
      pid: child.pid || null,
      ipcPipe,
      planned: true,
      firstFrameMs,
      termination: attribution,
      events,
      command: publicCommand(mpvBin, args),
    };
  }
  // An ended event carries why the player is gone: the host quit it after an
  // idle ladder, mpv reported an error, or it reached end of file. A port that
  // disappears is tagged host-lost by the extension, never as a clean eof.
  await forgetPlayer();
  const endedCause = quitSent ? "quit" : (spawnError || (Number.isFinite(code) && code !== 0) ? "error" : "eof");
  const attribution = terminationAttribution(firstFrameWinner || rungs[currentRung]);
  (deps.appendLaunchLog || appendLaunchLog)("[" + new Date().toISOString() +
    "] planned ladder ended: launchId=" + plannedId +
    " cause=" + endedCause +
    " rungReason=" + (attribution.rungReason || "-") +
    " exit=" + (attribution.exitCode === null ? "-" : attribution.exitCode) +
    " signal=" + (attribution.signal || "-") +
    " elapsedMs=" + attribution.elapsedMs +
    " initiator=" + attribution.initiator);
  send("ended", { code: Number.isFinite(code) ? code : null, cause: endedCause, termination: attribution });
  recordStrategyOutcome(firstFrameMs, firstFrameWinner);
  return {
    ok: true,
    error: null,
    code: "OK",
    pid: child.pid || null,
    ipcPipe,
    planned: true,
    firstFrameMs,
    termination: attribution,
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
    cleanStaleTempSubs(deps.subtitleDir);
    void (deps.sweepSockets || require("./posix-sockets").sweepStaleSockets)().catch(() => {});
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
  // One negotiated V2 session per stdin stream. bridgeHello replies and plan
  // claim rejections are written by the port itself; everything else keeps
  // the legacy handle/writeOut path so framing stays synchronous and
  // controls dispatch concurrently during a launch.
  const bridgePort = createBridgePort({
    send: writeOut,
    close: () => {},
    now: Date.now,
    primePlayer: () => startPrimePlayer(),
    primeCancel: () => { try { primeAbort?.abort(); } catch { /* already closed */ } },
    bridgeControl: (msg) => (activeControls
      ? activeControls.apply(msg)
      : Promise.resolve({ reply: "bridgeControl", requestId: msg.requestId,
        ok: false, code: "SUPERSEDED", data: null })),
    finishReturn: (msg) => (activeFinishReturn
      ? activeFinishReturn(msg)
      : Promise.resolve({ ok: false, code: "RETURN_REFUSED" })),
    resolvePage: async (input, signal) => {
      const resolved = await resolveCache.resolveWithYtDlp(input.pageUrl, {
        signal,
        timeoutMs: 10000,
        maxOutputBytes: 4 * 1024 * 1024,
        selectedAudioTrack: input.selectedAudioTrack || undefined,
        height: input.height || undefined,
      });
      if (!resolved?.videoUrl) return null;
      let expiresAtMs = 0;
      const urls = [resolved.videoUrl, resolved.audioUrl,
        ...(Array.isArray(resolved.subtitles) ? resolved.subtitles.map((s) => s?.url) : [])].filter(Boolean);
      for (const value of urls) {
        try {
          const exp = Number(new URL(value).searchParams.get("expire"));
          if (exp > 0) expiresAtMs = expiresAtMs ? Math.min(expiresAtMs, exp * 1000) : exp * 1000;
        } catch { /* url without expiry params */ }
      }
      // Memory-only lease path: never writeEntry, never a detached worker.
      return { ...resolved, expiresAtMs: expiresAtMs || undefined };
    },
  });
  const framer = createFramer(async (msg) => {
    inFlight += 1;
    try {
      // Production stdio boundary: a caller flag never grants loopback. Only
      // the checked relay lease for this attempt (below) may admit its exact
      // host-generated endpoints.
      if (msg && typeof msg === "object") delete msg.allowLoopback;
      const bridgeReply = await bridgePort.receive(msg);
      if (bridgeReply) return;
      const relayLease = msg && typeof msg.bridge?.attemptId === "string"
        ? bridgePort.leaseFor(msg.bridge.attemptId) : null;
      const result = await handle(msg, {
        bridge: bridgePort, emit: writeOut, writeTelemetry: true,
        allowLoopback: Boolean(relayLease),
        isLaunchDisconnected: () => stdinEnded,
      });
      writeOut(result);
      if (["launchPlan", "launchHandoff"].includes(msg?.action)) stdinEnded = true;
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
    bridgePort.dispose();
    for (const session of handoffSessions.values()) session.cancel();
    for (const finish of captionReads.values()) finish("");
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
  prewarmStandbyPlayer,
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
  attachThinSubtitles,
  readSelectedExternalSub,
  startPrimePlayer,
  getPrimeHandle: () => primeHandle,
  getActiveControls: () => activeControls,
  waitForPlanFileLoaded,
  seekPlannedHlsStart,
  attachPlannedSubtitles,
  attachAudioToPlayer,
  appendLaunchTelemetry,
  launchTelemetryPath,
  sanitizeTelemetryLabel,
  PLAN_PAGE_FALLBACK_TIMEOUT_MS,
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
