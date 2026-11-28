"use strict";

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

const DEFAULT_YTDL_EXTRACTOR_ARGS = "youtube:player_client=visionos;skip=hls,dash,translated_subs";

const BASE_YTDL_RAW_OPTIONS = Object.freeze([
  "no-playlist=",
  "no-check-certificates=",
  "write-auto-subs=",
  "sub-langs=en.*",
]);

function sanitizeExtractorArgs(raw) {
  if (raw == null) return "";
  return String(raw).replace(/[\r\n\0]/g, "").trim();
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
  const rawArgs = options.extractorArgs === undefined ? DEFAULT_YTDL_EXTRACTOR_ARGS : options.extractorArgs;
  const cleanArgs = sanitizeExtractorArgs(rawArgs);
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

module.exports = {
  FAST_START_OPTIONS,
  DEFAULT_YTDL_EXTRACTOR_ARGS,
  BASE_YTDL_RAW_OPTIONS,
  sanitizeExtractorArgs,
  escapeMpvListValue,
  buildYtdlRawOptions,
  fastStartOptions,
  buildPerFileOptions,
};
