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

// visionos is fast but its player response can omit captionTracks; keeping a
// caption-capable tv client as a fallback restores automatic YouTube subtitles.
const DEFAULT_YTDL_EXTRACTOR_ARGS = "youtube:player_client=visionos,tv;skip=hls,dash";
const DEFAULT_YTDL_SLANGS = "en,en-US,en-GB";

// HLS segments disguised as .png/.jpg/.html/.txt (or with no extension) are
// rejected by libavformat's default allow-list. Allow every extension for
// every site, not only relay or split-audio launches.
const LAVF_ALLOW_ALL_EXTENSIONS = "allowed_extensions=ALL";
const LAVF_IO_OPTIONS = "rw_timeout=8000000,reconnect=1,reconnect_streamed=1,reconnect_delay_max=2," +
  LAVF_ALLOW_ALL_EXTENSIONS;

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
    parts[parts.length - 1] = "sub-langs=" + escapeMpvListValue(langs);
  }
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
  DEFAULT_YTDL_SLANGS,
  LAVF_ALLOW_ALL_EXTENSIONS,
  LAVF_IO_OPTIONS,
  BASE_YTDL_RAW_OPTIONS,
  sanitizeExtractorArgs,
  escapeMpvListValue,
  buildYtdlRawOptions,
  fastStartOptions,
  buildPerFileOptions,
};
