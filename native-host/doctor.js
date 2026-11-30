"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const net = require("net");
const { spawnSync } = require("child_process");
const { findMpv, isNativeMpv } = require("./mpv-launcher");
const players = require("./players");
const installed = require("./installed");
const { configDir, configPath, readConfig } = require("./config");
const { platform, isWindows, isMacOS } = require("./platform");
const { resolveYtDlpBinary } = require("./resolve-cache");

function which(cmd) {
  const probe = isWindows() ? "where" : "which";
  const r = spawnSync(probe, [cmd], { encoding: "utf8", windowsHide: true });
  if (r.status !== 0) return null;
  return (r.stdout || "").split(/\r?\n/).find(Boolean) || null;
}

function mpvConfigDir() {
  if (isWindows()) {
    return path.join(process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), "mpv");
  }
  if (isMacOS()) {
    const xdg = path.join(os.homedir(), ".config", "mpv");
    const mac = path.join(os.homedir(), ".mpv");
    if (fs.existsSync(path.join(xdg, "mpv.conf"))) return xdg;
    if (fs.existsSync(mac)) return xdg;
    return xdg;
  }
  return path.join(os.homedir(), ".config", "mpv");
}

function hostName() {
  return "com.enhanced.mpv.host";
}

function nativeManifestCandidates() {
  const name = hostName() + ".json";
  const home = os.homedir();
  if (isWindows()) {
    return [
      "HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\" + hostName(),
      "HKCU\\Software\\Chromium\\NativeMessagingHosts\\" + hostName(),
      "HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\" + hostName(),
      "HKCU\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts\\" + hostName(),
      "HKCU\\Software\\Mozilla\\NativeMessagingHosts\\" + hostName(),
    ];
  }
  if (isMacOS()) {
    return [
      path.join(home, "Library/Application Support/Google/Chrome/NativeMessagingHosts", name),
      path.join(home, "Library/Application Support/Chromium/NativeMessagingHosts", name),
      path.join(home, "Library/Application Support/Microsoft Edge/NativeMessagingHosts", name),
      path.join(home, "Library/Application Support/BraveSoftware/Brave-Browser/NativeMessagingHosts", name),
      path.join(home, "Library/Application Support/Mozilla/NativeMessagingHosts", name),
    ];
  }
  return [
    path.join(home, ".config/google-chrome/NativeMessagingHosts", name),
    path.join(home, ".config/chromium/NativeMessagingHosts", name),
    path.join(home, ".config/microsoft-edge/NativeMessagingHosts", name),
    path.join(home, ".config/BraveSoftware/Brave-Browser/NativeMessagingHosts", name),
    path.join(home, ".mozilla/native-messaging-hosts", name),
  ];
}

// The doctor report is meant to be copy-pasted into a bug report, so strip
// credential material from the config it echoes.
function redactConfig(cfg) {
  const safe = { ...cfg };
  if (safe.opensubtitles && typeof safe.opensubtitles === "object") {
    safe.opensubtitles = {
      ...safe.opensubtitles,
      apiKey: safe.opensubtitles.apiKey ? "***" : "",
      password: safe.opensubtitles.password ? "***" : "",
    };
  }
  return safe;
}

function checkRegistry(key) {
  const r = spawnSync("reg", ["query", key], { encoding: "utf8", windowsHide: true });
  return r.status === 0;
}

const YTDLP_STALE_DAYS = 30;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

function parseYtDlpVersionDate(versionOutput) {
  const trimmed = String(versionOutput || "").trim().split(/\r?\n/)[0] || "";
  const match = /^(\d{4})\.(\d{2})\.(\d{2})(?:[._-]|$)/.exec(trimmed);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const ms = Date.UTC(year, month - 1, day);
  const check = new Date(ms);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
    return null;
  }
  return { version: trimmed, dateMs: ms };
}

function checkYtDlpAge(ytdlpPath, nowMs = Date.now(), spawnFn = spawnSync) {
  if (!ytdlpPath) return null;
  let res;
  try {
    res = spawnFn(ytdlpPath, ["--version"], { encoding: "utf8", windowsHide: true, timeout: 5000 });
  } catch {
    return null;
  }
  if (!res || res.status !== 0) return null;
  const raw = String(res.stdout || "").trim().split(/\r?\n/)[0] || "";
  const parsed = parseYtDlpVersionDate(raw);
  if (!parsed) {
    return { version: raw || null, ageDays: null, stale: false, warning: null };
  }
  const ageDays = Math.max(0, Math.floor((nowMs - parsed.dateMs) / MS_PER_DAY));
  const stale = ageDays > YTDLP_STALE_DAYS;
  return {
    version: parsed.version,
    ageDays,
    stale,
    warning: stale
      ? `yt-dlp ${parsed.version} is ${ageDays} days old (> ${YTDLP_STALE_DAYS} days); run yt-dlp -U to update`
      : null,
  };
}

function detectYtDlpJsRuntimes() {
  return ["deno", "node", "qjs", "quickjs", "bun"]
    .map((name) => ({ name, path: which(name) }))
    .filter((item) => item.path);
}

function queryMpvDiagnostics(socketPath, timeoutMs = 500) {
  return new Promise((resolve) => {
    const values = { hwdecCurrent: null, governorTier: null };
    let buffer = "";
    let nextId = 1;
    const pending = new Map();
    let settled = false;
    let timer = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { socket.destroy(); } catch { /* already closed */ }
      resolve(values);
    };
    const socket = isWindows()
      ? net.connect(socketPath)
      : net.connect({ path: socketPath });
    timer = setTimeout(finish, timeoutMs);
    timer.unref?.();
    socket.on("connect", () => {
      for (const [property, key] of [["hwdec-current", "hwdecCurrent"], ["user-data/enhanced-mpv/tier", "governorTier"]]) {
        const request_id = nextId++;
        pending.set(request_id, key);
        socket.write(JSON.stringify({ command: ["get_property", property], request_id }) + "\n");
      }
    });
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      for (;;) {
        const newline = buffer.indexOf("\n");
        if (newline < 0) break;
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        try {
          const message = JSON.parse(line);
          const key = pending.get(message.request_id);
          if (!key) continue;
          pending.delete(message.request_id);
          if (message.error === "success") values[key] = message.data;
          if (pending.size === 0) finish();
        } catch { /* ignore unrelated/non-JSON IPC lines */ }
      }
    });
    socket.on("error", finish);
    socket.on("close", finish);
  });
}

// Pull mpv_path / network out of script-opts/thumbfast.conf so a broken
// thumbnail subprocess (blank path) is visible in the report.
function readThumbfast(cfgDir) {
  const conf = path.join(cfgDir, "script-opts", "thumbfast.conf");
  const out = { path: conf, exists: fs.existsSync(conf), mpvPath: "", network: "" };
  if (!out.exists) return out;
  try {
    for (const line of fs.readFileSync(conf, "utf8").split(/\r?\n/)) {
      const mpv = /^\s*mpv_path\s*=\s*(.*)$/.exec(line);
      if (mpv) out.mpvPath = mpv[1].trim();
      const net = /^\s*network\s*=\s*(.*)$/.exec(line);
      if (net) out.network = net[1].trim();
    }
  } catch {
    // unreadable conf - report what we have
  }
  return out;
}

function collectReport(deps = {}) {
  const whichFn = deps.which || which;
  const spawnSyncFn = deps.spawnSync || spawnSync;
  const nowMs = Number.isFinite(deps.nowMs) ? deps.nowMs : Date.now();
  const mpv = deps.findMpv ? deps.findMpv() : findMpv();
  const node = process.execPath;
  const cfg = deps.readConfig ? deps.readConfig() : readConfig();
  // Card O5-3a: report the binary the host actually spawns (YT_DLP_PATH, the
  // Windows unpacked build, then PATH), not just whatever PATH finds.
  const resolvedYtdl = resolveYtDlpBinary({
    unpackedDir: cfg && cfg.ytdlpUnpackedDir,
    env: deps.env,
    platform: deps.platform,
    existsSync: deps.existsSync,
  });
  const ytdl = resolvedYtdl !== "yt-dlp" ? resolvedYtdl : (whichFn("yt-dlp") || whichFn("youtube-dl"));
  const ytDlpAge = checkYtDlpAge(ytdl, nowMs, spawnSyncFn);
  const warnings = ytDlpAge && ytDlpAge.warning ? [ytDlpAge.warning] : [];
  const ffmpeg = whichFn("ffmpeg");
  const ffsubsync = whichFn("ffsubsync");
  const alass = whichFn("alass");
  const curl = whichFn("curl");
  const iconv = whichFn("iconv");
  const cfgDir = mpvConfigDir();
  // Installed files are hashed against this checkout: a config dir that still
  // holds an older stream-controller.lua is the difference between a bug we
  // fixed and a bug the user still runs.
  const install = installed.verify(cfgDir, path.join(__dirname, ".."));
  const modernzScript = path.join(cfgDir, "scripts", "modernz.lua");
  const modernzConfig = path.join(cfgDir, "script-opts", "modernz.conf");
  const modernzIcons = path.join(cfgDir, "fonts", "modernz-icons.ttf");
  const modernz = fs.existsSync(modernzScript)
    && fs.existsSync(modernzConfig)
    && fs.existsSync(modernzIcons);
  const thumb = fs.existsSync(path.join(cfgDir, "scripts", "thumbfast.lua"));
  const thumbfastConf = readThumbfast(cfgDir);
  const iconPath = path.join(cfgDir, "enhanced-mpv.ico");
  const customIcon = fs.existsSync(iconPath);
  const subsel = fs.existsSync(path.join(cfgDir, "scripts", "sub-select.lua"));
  const smart = fs.existsSync(path.join(cfgDir, "scripts", "smart-sub-manager.lua"));
  // The registry is the only endpoint a launch can use; a recorded live player
  // is the closest thing to an "IPC path" the doctor can report.
  const registryFile = players.registryPath();
  const recordedPlayers = players.readRegistry(registryFile);
  const livePlayers = recordedPlayers.launches.filter((entry) => players.isLive(entry));
  const ipc = livePlayers.length ? livePlayers[livePlayers.length - 1].pipe : registryFile;
  let ipcWritable = true;
  try {
    fs.mkdirSync(path.dirname(registryFile), { recursive: true });
  } catch {
    ipcWritable = false;
  }
  const manifests = nativeManifestCandidates().map((entry) => {
    if (isWindows() && entry.startsWith("HK")) {
      return { path: entry, ok: checkRegistry(entry) };
    }
    return { path: entry, ok: fs.existsSync(entry) };
  });
  const report = {
    ok: Boolean(mpv && isNativeMpv(mpv) && node && modernz && install.ok),
    error: !mpv ? "Native mpv.exe/mpv.com was not found"
      : (!isNativeMpv(mpv) ? "Resolved player is not native mpv"
        : (!modernz ? "ModernZ Lua/config/icon font are not installed"
          : (!install.ok ? "Installed scripts differ from this checkout (re-run the installer)" : null))),
    code: !mpv ? "MPV_NOT_FOUND" : (!modernz ? "MODERNZ_NOT_INSTALLED" : (!install.ok ? "INSTALL_OUT_OF_DATE" : "OK")),
    install,
    command: [],
    mpv,
    node,
    nodeVersion: process.version,
    ytDlpJsRuntimes: detectYtDlpJsRuntimes(),
    "yt-dlp": ytdl,
    ytDlpVersion: ytDlpAge ? ytDlpAge.version : null,
    ytDlpAgeDays: ytDlpAge ? ytDlpAge.ageDays : null,
    ytDlpStale: Boolean(ytDlpAge && ytDlpAge.stale),
    warnings,
    ffmpeg,
    ffsubsync,
    alass,
    curl,
    iconv,
    mpvConfigDir: cfgDir,
    modernz,
    modernzScript,
    modernzConfig,
    modernzIcons,
    thumbfast: thumb,
    thumbfastConf,
    customIcon,
    iconPath,
    subSelect: subsel,
    smartSubManager: smart,
    ipcPath: ipc,
    ipcWritable,
    playersFile: registryFile,
    livePlayers: livePlayers.map((entry) => ({ pid: entry.pid, kind: entry.kind, pipe: entry.pipe })),
    configPath: configPath(),
    config: redactConfig(cfg),
    configPrecedence: [
      "mpv command-line and per-file options override mpv.conf",
      "mpv uses the selected user config directory (reported as mpvConfigDir)",
      "Enhanced MPV config.json supplies host settings; runtime governor tier is read from live mpv IPC when available",
    ],
    configDir: configDir(),
    manifests,
    platform,
    arch: process.arch,
    homedir: os.homedir(),
  };
  return report;
}

async function main() {
  const report = collectReport();
  const livePlayers = Array.isArray(report.livePlayers) ? report.livePlayers : [];
  const ipc = livePlayers.length > 0;
  report.ipcAlive = ipc;
  report.mpvRuntime = ipc
    ? await queryMpvDiagnostics(livePlayers[livePlayers.length - 1].pipe)
    : { hwdecCurrent: null, governorTier: null };
  const lines = [
    "Enhanced MPV doctor",
    "===================",
    "platform:     " + report.platform + "/" + report.arch,
    "mpv:          " + (report.mpv || "MISSING"),
    "node:         " + report.node + " " + report.nodeVersion,
    "yt-dlp:       " + (report["yt-dlp"] || "missing (needed for YouTube/Vimeo)")
      + (report.ytDlpVersion ? " (" + report.ytDlpVersion + (report.ytDlpAgeDays != null ? ", " + report.ytDlpAgeDays + "d old" : "") + ")" : ""),
    ...(report.warnings && report.warnings.length
      ? report.warnings.map((w) => "WARNING:      " + w)
      : []),
    "yt-dlp JS:    " + (report.ytDlpJsRuntimes.map((runtime) => runtime.name + "=" + runtime.path).join(", ") || "none detected on PATH"),
    "hwdec:        " + (report.mpvRuntime.hwdecCurrent || "unavailable (mpv idle or IPC property unsupported)"),
    "governor tier: " + (report.mpvRuntime.governorTier ?? "unavailable (mpv idle or property unset)"),
    "ffmpeg:       " + (report.ffmpeg || "missing"),
    "curl:         " + (report.curl || "missing"),
    "iconv:        " + (report.iconv || "missing (encoding repair disabled)"),
    "ffsubsync:    " + (report.ffsubsync || "missing"),
    "alass:        " + (report.alass || "missing"),
    "mpv config:   " + report.mpvConfigDir,
    "ModernZ:      " + (report.modernz ? "ok" : "NOT INSTALLED (run " +
      (isWindows() ? "scripts/install.ps1" : "scripts/install.sh") + ")"),
    "ModernZ Lua:  " + report.modernzScript,
    "ModernZ cfg:  " + report.modernzConfig,
    "ModernZ font: " + report.modernzIcons,
    "thumbfast:    " + (report.thumbfast ? "ok" : "NOT INSTALLED"),
    "thumbfast cfg: " + (report.thumbfastConf.exists
      ? "mpv_path=" + (report.thumbfastConf.mpvPath || "(blank - fix in installer)")
        + " network=" + (report.thumbfastConf.network || "(default)")
      : " missing"),
    "player icon:  " + (report.customIcon ? report.iconPath : "NOT INSTALLED (enhanced-mpv.ico)"),
    "sub-select:   " + (report.subSelect ? "ok" : "NOT INSTALLED"),
    "smart-sub:    " + (report.smartSubManager ? "ok" : "NOT INSTALLED"),
    "installed:    " + (report.install.ok
      ? "ok (" + report.install.checked.length + " files match this checkout)"
      : "OUT OF DATE (" + report.install.checked.length + " checked)"),
    ...(report.install.missing || []).map((rel) => "  missing:      " + rel),
    ...(report.install.changed || []).map((rel) => "  differs:      " + rel),
    ...(report.install.manifest ? [] : ["  note:         no installed.json - re-run the installer to record it"]),
    "ipc:          " + report.ipcPath + (report.ipcAlive ? " (live)" : " (idle until mpv starts)")
      + (report.ipcWritable ? "" : " [not writable]"),
    "user config:  " + report.configPath,
    "config order: " + report.configPrecedence.join(" | "),
    "native messaging registration:",
  ];
  for (const m of report.manifests) {
    lines.push("  " + (m.ok ? "[ok] " : "[  ] ") + m.path);
  }
  lines.push(report.ok
    ? "\nHealth check passed (native mpv and ModernZ installed)."
    : "\nHealth check FAILED (install native mpv and ModernZ, then rerun).");
  process.stdout.write(lines.join("\n") + "\n");
  process.exit(report.ok ? 0 : 1);
}

if (require.main === module) {
  main();
}

module.exports = {
  collectReport,
  mpvConfigDir,
  nativeManifestCandidates,
  hostName,
  detectYtDlpJsRuntimes,
  queryMpvDiagnostics,
  parseYtDlpVersionDate,
  checkYtDlpAge,
  YTDLP_STALE_DAYS,
};
