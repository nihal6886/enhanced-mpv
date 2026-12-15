"use strict";

// Live check for Card S3: a Plan handed to mpv plays the fixture streams.
//   1. HLS master (with the captured Referer) plays and advances time-pos
//   2. the progressive mp4 plays and advances time-pos
//
// Run from the repo root: node scripts/live/stream-plan-check.js
// Uses --no-config, a temp IPC pipe and the local fixture server, so the real
// ~/.enhanced-mpv state and mpv config are untouched.

const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { start, stop } = require("../fixtures/server");
const { resolveMpvBin, sendIpc } = require("../../native-host/mpv-launcher");
const { buildPlan } = require("../../native-host/stream-plan");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Injected reader for buildPlan (WP-10 §6): counts every request the
// planner makes, split by manifest (.m3u8/.mpd) vs direct resource, so the
// consume-once read counts are recorded next to the LIVE playback lines.
function countingReader(counts) {
  return async (url, init) => {
    const text = String(url || "");
    counts.total += 1;
    if (/\.m3u8(?:$|\?)/i.test(text) || /\.mpd(?:$|\?)/i.test(text)) counts.manifest += 1;
    else counts.direct += 1;
    return fetch(url, init);
  };
}
function newCounts() { return { direct: 0, manifest: 0, total: 0 }; }

function ipcTarget() {
  const name = "enhanced-mpv-s3-" + process.pid + "-" + Date.now();
  if (process.platform !== "win32") return path.join(os.tmpdir(), name);
  const sep = String.fromCharCode(92);
  return sep + sep + "." + sep + "pipe" + sep + name;
}

async function playForCheck(mpvBin, url, headers, expected) {
  const target = ipcTarget();
  const args = [
    "--no-config", "--load-scripts=no",
    "--force-window=no", "--vo=null", "--ao=null",
    "--input-ipc-server=" + target,
    "--http-header-fields=" + Object.entries(headers || {}).map(([k, v]) => k + ": " + v).join(", "),
    "--", url,
  ];
  const child = spawn(mpvBin, args, { windowsHide: true, stdio: "ignore" });
  const deadline = Date.now() + 12000;
  let position = 0;
  let lastError = "";
  try {
    while (Date.now() < deadline) {
      await sleep(500);
      try {
        const reply = await sendIpc(["get_property", "time-pos"], target, 400);
        position = Number(reply && reply.data) || position;
        lastError = "";
      } catch (error) {
        lastError = String((error && error.message) || error);
      }
      if (position > 0.2) break;
    }
    const result = { expected, url, position };
    if (!(position > 0.2)) {
      throw new Error(expected + " did not advance time-pos (" + position + ")" + (lastError ? ": " + lastError : ""));
    }
    return result;
  } finally {
    try { child.kill(); } catch { /* already gone */ }
  }
}

async function main() {
  const mpvBin = resolveMpvBin();
  if (!mpvBin || !fs.existsSync(mpvBin)) throw new Error("mpv binary not found (set MPV_PATH)");
  const fixture = await start();
  try {
    const hlsCounts = newCounts();
    const hls = await buildPlan({
      currentTime: 2,
      nowPlaying: { height: 180 },
      candidates: [{ url: fixture.urls.master, kind: "hls", headers: { Referer: fixture.appOrigin + "/" } }],
    }, { maxHeight: 180 }, { allowLoopback: true, fetchImpl: countingReader(hlsCounts) });
    if (!hls.primary) throw new Error("no HLS plan: " + JSON.stringify(hls.reasons));
    const hlsResult = await playForCheck(mpvBin, hls.primary.url, hls.primary.headers, "HLS " + hls.primary.kind);

    const mp4Counts = newCounts();
    const mp4 = await buildPlan(
      { candidates: [{ url: fixture.urls.mp4, kind: "mp4" }] }, {},
      { allowLoopback: true, fetchImpl: countingReader(mp4Counts) });
    if (!mp4.primary) throw new Error("no mp4 plan: " + JSON.stringify(mp4.reasons));
    const mp4Result = await playForCheck(mpvBin, mp4.primary.url, mp4.primary.headers, "mp4");

    for (const result of [hlsResult, mp4Result]) {
      console.log("LIVE OK " + result.expected + " time-pos=" + result.position.toFixed(2));
    }
    console.log("READS hls direct=" + hlsCounts.direct + " manifest=" + hlsCounts.manifest +
      " total=" + hlsCounts.total);
    console.log("READS mp4 direct=" + mp4Counts.direct + " manifest=" + mp4Counts.manifest +
      " total=" + mp4Counts.total);
  } finally {
    await stop(fixture);
  }
}

main().then(() => process.exit(0)).catch((error) => {
  console.error("LIVE FAIL " + (error && error.message));
  process.exit(1);
});
