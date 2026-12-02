"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { isWindows } = require("./platform");

function configDir() {
  if (process.env.ENHANCED_MPV_CONFIG_DIR) {
    return process.env.ENHANCED_MPV_CONFIG_DIR;
  }
  return path.join(os.homedir(), ".enhanced-mpv");
}

function configPath() {
  return path.join(configDir(), "config.json");
}

const DEFAULTS = {
  preferredSubtitleLanguages: ["eng", "spa"],
  nativeAudioLanguages: ["eng", "en"],
  opensubtitles: { apiKey: "", username: "", password: "" },
  videoQuality: "best",
  queueMode: "replace",
  launchMode: "replace",
  autoIntercept: false,
  autoInterceptDomains: [],
  clipboardWatch: false,
  ytdlFormat: "bestvideo*+bestaudio/best",
  ytdlExtractorArgs: "youtube:player_client=default,web;skip=hls,dash",
  subtitleLangs: "en,en-US,en-GB",
  keepWarm: true,
  // Card S5: hint-driven prepare of the stream plan. false disables the
  // detached prepare worker; launches then use the 400 ms probe race again.
  prepareStreams: true,
  // Verified-Primary Contract: probe the top candidates concurrently and only
  // promote a stream whose manifest (and, for signed manifests, its first
  // segment) answered. false restores the legacy blind promotion.
  verifiedPrimary: true,
  // Verify a signed manifest's first media segment with Range: bytes=0-0
  // instead of fetching the playlist a second time.
  verifySegmentFetch: true,
  // Delete a generated local master after this long; mpv has opened it by then.
  synthesizedMasterTtlMs: 30000,
  performanceGovernorTier: "auto",
  // Card O5-2: launcher-side demuxer readahead ramp. Off until its gate passes.
  readaheadRamp: false,
  // Card O5-8: hovering/focusing the popup Launch button sends one throttled
  // prepare hint so the host can probe before the click.
  pointerPrewarm: true,
  // Keep the page (yt-dlp) as the last rung behind every derived HLS ladder: a
  // signed manifest can be dead by the time mpv opens it, and only the page can
  // mint a fresh signature. false restores the manifest-only ladder.
  pageRung: true,
  startReadaheadSecs: 1.5,
  playReadaheadSecs: 15,
  // Card O5-3a: directory of the unpacked yt-dlp build. Empty means
  // %LOCALAPPDATA%\EnhancedMPV\yt-dlp; ignored on non-Windows platforms.
  ytdlpUnpackedDir: "",
  profiles: [
    { name: "Anime Upscale", mpvProfile: "anime-upscale" },
    { name: "Battery Saver", mpvProfile: "battery-saver" },
    { name: "Cinema HDR", mpvProfile: "cinema-hdr" },
  ],
};

function ensureDir(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {
    // Ignore permissions/sandbox directory creation errors
  }
}

function readConfig() {
  // Reading never writes: a launch must not create or rewrite state just to
  // learn a default. config.json is created by the installer or writeConfig.
  const p = configPath();
  try {
    if (!fs.existsSync(p)) return { ...DEFAULTS };
    const parsed = JSON.parse(fs.readFileSync(p, "utf8"));
    return { ...DEFAULTS, ...parsed, opensubtitles: { ...DEFAULTS.opensubtitles, ...(parsed.opensubtitles || {}) } };
  } catch {
    return { ...DEFAULTS };
  }
}

function writeConfig(next) {
  ensureDir(configDir());
  const merged = { ...readConfig(), ...next };
  if (next && next.opensubtitles) {
    merged.opensubtitles = { ...readConfig().opensubtitles, ...next.opensubtitles };
  }
  fs.writeFileSync(configPath(), JSON.stringify(merged, null, 2), "utf8");
  return merged;
}

function ipcPath() {
  if (process.env.ENHANCED_MPV_IPC_PATH) {
    return process.env.ENHANCED_MPV_IPC_PATH;
  }
  if (isWindows()) {
    return "\\\\.\\pipe\\enhanced-mpv-socket";
  }
  return path.join(configDir(), "mpv-socket");
}

function tempSubDir() {
  return path.join(os.tmpdir(), "enhanced-mpv-subs");
}

module.exports = {
  DEFAULTS,
  configDir,
  configPath,
  readConfig,
  writeConfig,
  ipcPath,
  tempSubDir,
  ensureDir,
};
