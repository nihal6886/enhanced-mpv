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

module.exports = { FAST_START_OPTIONS, fastStartOptions, buildPerFileOptions };
