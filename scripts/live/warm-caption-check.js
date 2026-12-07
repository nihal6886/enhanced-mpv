"use strict";
// Live check: does the host's own caption download still produce a usable
// sidecar for a YouTube page? The extension's warm click plays a prewarmed
// direct media URL with ytdl=no, so these sidecars are the only caption source.
// This measures the 429-vs-empty-vs-timeout question without a browser.
//   node scripts/live/warm-caption-check.js <youtube watch url>
// Never prints a URL, a header, a query string or a response body.

const fs = require("node:fs");
const { DEFAULTS } = require("../../native-host/config");
const { isSafeUrl } = require("../../native-host/sanitizer");
const { resolveWithYtDlp } = require("../../native-host/resolve-cache");
const { materializeSubtitles } = require("../../native-host/mpv-launcher");

const THROTTLE_REASONS = new Set(["http-status 429", "http-status 403"]);

function usage() {
  console.error("usage: node scripts/live/warm-caption-check.js <youtube watch url>");
  process.exit(2);
}

function verdictFor(trackCount, files, reasons) {
  if (trackCount === 0) return "NO_TRACKS";
  if (files.length === trackCount) return "OK";
  if (reasons.length && reasons.every((reason) => THROTTLE_REASONS.has(reason))) return "THROTTLED";
  if (reasons.length && reasons.every((reason) => reason === "empty")) return "EMPTY";
  return "MIXED";
}

(async () => {
  const url = String(process.argv[2] || "").trim();
  if (!url || !isSafeUrl(url)) usage();

  let resolved = null;
  try {
    resolved = await resolveWithYtDlp(url, {
      extractorArgs: DEFAULTS.ytdlExtractorArgs,
      subtitleLangs: DEFAULTS.subtitleLangs,
      ytdlpUnpackedDir: DEFAULTS.ytdlpUnpackedDir,
      height: DEFAULTS.videoQuality,
    });
  } catch (error) {
    console.error("resolve failed: " + String((error && error.message) || error));
    process.exit(1);
  }

  const tracks = Array.isArray(resolved && resolved.subtitles) ? resolved.subtitles : [];
  const langs = tracks.map((track) => String((track && track.language) || "und"));
  const reasons = [];
  let files = [];
  try {
    if (tracks.length) {
      files = await materializeSubtitles({
        subtitles: tracks,
        headers: (resolved && resolved.headers) || undefined,
        onSkip: (reason) => reasons.push(String(reason)),
      });
    }
    const counts = new Map();
    for (const reason of reasons) counts.set(reason, (counts.get(reason) || 0) + 1);

    console.log("tracks: " + tracks.length + " (" + langs.join(",") + ")");
    console.log("sidecars: " + files.length + " of " + tracks.length);
    for (const [reason, count] of counts) {
      console.log("skipped: " + reason + " x" + count);
    }
    console.log("verdict: " + verdictFor(tracks.length, files, reasons));
  } finally {
    for (const file of files) {
      try {
        fs.rmSync(file, { force: true });
      } catch {
        // temp files are cleaned by cleanStaleTempSubs on the next launch
      }
    }
  }
})();
