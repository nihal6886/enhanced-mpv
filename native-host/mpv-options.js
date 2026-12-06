"use strict";

const { isSafeLocalPath } = require("./sanitizer");

// Common baseline for fresh CLI launches and daemon loadfile commands.
const FAST_START_OPTIONS = Object.freeze({
  cache: "yes",
  "cache-secs": "20",
  "demuxer-max-bytes": "64MiB",
  "demuxer-readahead-secs": "10",
  "cache-pause-wait": "0.25",
  "vd-lavc-threads": "0",
  "hls-bitrate": "max",
  "cache-pause-initial": "no",
});

// The web/default YouTube clients return captionTracks (creator and
// auto-generated). The visionos client is faster but its player response omits
// them, which broke automatic subtitles after v1.2.0.
const DEFAULT_YTDL_EXTRACTOR_ARGS = "youtube:player_client=default,web;skip=hls,dash";
const DEFAULT_YTDL_SLANGS = "en,en-US,en-GB";

// Values shipped by older installs. Normalize them at launch time so an
// existing ~/.enhanced-mpv/config.json does not keep the caption-stripping
// client after the default changes.
const LEGACY_YTDL_EXTRACTOR_ARGS = Object.freeze([
  "youtube:player_client=visionos,tv;skip=hls,dash",
  "youtube:player_client=visionos;skip=hls,dash,translated_subs",
]);

// HLS segments disguised as .png/.jpg/.html/.txt (or with no extension) are
// rejected by libavformat's default allow-list. Allow every extension for
// every site, not only relay or split-audio launches.
const LAVF_ALLOW_ALL_EXTENSIONS = "allowed_extensions=ALL";
// 4 s per read (two attempts inside the host's 12 s no-frame ceiling) and a
// 1 s reconnect delay, so a stalled open fails forward instead of hanging.
const LAVF_IO_OPTIONS = "rw_timeout=4000000,reconnect=1,reconnect_streamed=1,reconnect_delay_max=1," +
  "probesize=2097152,analyzeduration=2000000," +
  LAVF_ALLOW_ALL_EXTENSIONS;
// mpv's KV list options append exactly one pair per -append flag; a packed
// comma value stays a single unparsed item.
const LAVF_IO_OPTION_LIST = Object.freeze(LAVF_IO_OPTIONS.split(","));

const BASE_YTDL_RAW_OPTIONS = Object.freeze([
  "no-playlist=",
  "no-check-certificates=",
  "write-subs=",
  "write-auto-subs=",
  "sub-langs=en.*",
]);

function sanitizeExtractorArgs(raw) {
  if (raw == null) return "";
  return String(raw).replace(/[\r\n\0]/g, "").trim();
}

function normalizeYtdlExtractorArgs(raw) {
  const clean = sanitizeExtractorArgs(raw);
  if (!clean) return "";
  const legacy = LEGACY_YTDL_EXTRACTOR_ARGS.some((value) => value.toLowerCase() === clean.toLowerCase());
  return legacy ? DEFAULT_YTDL_EXTRACTOR_ARGS : clean;
}

// mpv splits key-value list options like --ytdl-raw-options on ',', so values
// containing ',' or starting with '%' must use mpv's %<byteLength>%<value> framing.
function escapeMpvListValue(value) {
  const str = String(value == null ? "" : value);
  if (!str.includes(",") && !str.startsWith("%")) return str;
  return "%" + Buffer.byteLength(str, "utf8") + "%" + str;
}

function buildYtdlRawOptions(options = {}) {
  const parts = [...BASE_YTDL_RAW_OPTIONS];
  const langs = String(options.subtitleLangs || "").trim();
  if (langs && langs !== "en.*") {
    // Keep en.* so yt-dlp downloads auto-generated English variants too; the
    // configured list adds other languages without losing en.*.
    const list = langs.split(",").map((value) => value.trim()).filter(Boolean);
    if (!list.includes("en.*")) list.unshift("en.*");
    parts[parts.length - 1] = "sub-langs=" + escapeMpvListValue(list.join(","));
  }
  const rawArgs = options.extractorArgs === undefined ? DEFAULT_YTDL_EXTRACTOR_ARGS : options.extractorArgs;
  const cleanArgs = normalizeYtdlExtractorArgs(rawArgs);
  if (cleanArgs) {
    parts.push("extractor-args=" + escapeMpvListValue(cleanArgs));
  }
  return parts.join(",");
}

function fastStartOptions(overrides = {}) {
  return { ...FAST_START_OPTIONS, ...overrides };
}

function buildPerFileOptions(overrides = {}) {
  return fastStartOptions({
    start: "none",
    "http-header-fields": "",
    ytdl: "yes",
    "audio-file": "",
    "force-media-title": "",
    ...overrides,
  });
}

// Card O5-3a: mpv's ytdl_hook must spawn the same binaries as the host. mpv
// splits script-opts on ',', so a path containing one is skipped rather than
// corrupting the list; a bare "yt-dlp" is ytdl_hook's own default.
function ytdlHookScriptOpt(ytdlPath) {
  const value = String(ytdlPath || "").trim();
  if (!value || value === "yt-dlp" || value.includes(",")) return null;
  if (!isSafeLocalPath(value)) return null;
  return "ytdl_hook-ytdl_path=" + value;
}

// One --script-opts value, because a second flag would replace the first and
// silently drop stream-controller-ladder=1.
function buildScriptOptsValue(options = {}) {
  const parts = [];
  if (options.ladder !== false) parts.push("stream-controller-ladder=1");
  const hook = ytdlHookScriptOpt(options.ytdlPath);
  if (hook) parts.push(hook);
  return parts.join(",");
}

// Card O5-2: a launcher-lowered demuxer readahead is opt-in only. Returns the
// start value as a string (mpv per-file options must be strings) or null.
function readaheadRampSeconds(cfg) {
  if (!cfg || cfg.readaheadRamp !== true) return null;
  const start = Number(cfg.startReadaheadSecs);
  return Number.isFinite(start) && start > 0 ? String(start) : null;
}

module.exports = {
  FAST_START_OPTIONS,
  DEFAULT_YTDL_EXTRACTOR_ARGS,
  DEFAULT_YTDL_SLANGS,
  LAVF_ALLOW_ALL_EXTENSIONS,
  LAVF_IO_OPTIONS,
  LAVF_IO_OPTION_LIST,
  BASE_YTDL_RAW_OPTIONS,
  sanitizeExtractorArgs,
  normalizeYtdlExtractorArgs,
  escapeMpvListValue,
  buildYtdlRawOptions,
  fastStartOptions,
  buildPerFileOptions,
  ytdlHookScriptOpt,
  buildScriptOptsValue,
  readaheadRampSeconds,
};
