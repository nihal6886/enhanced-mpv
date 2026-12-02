"use strict";

// Live check for Card O5-2: with readaheadRamp enabled, a planned HLS launch
// starts at startReadaheadSecs (1.5), then performance-governor.lua raises
// demuxer-readahead-secs to playReadaheadSecs (15) on the first
// playback-restart. Traces the property over IPC for 60 s of looped fixture
// HLS and fails on a lower value, a value above the target, or a cache stall.
//
// Run from the repo root: node scripts/live/readahead-ramp-check.js
// Headless VO/AO, repo mpv config (so the real governor script runs), temp
// config dir and player state; the installed ~/.enhanced-mpv is untouched.

const fs = require("fs");
const os = require("os");
const path = require("path");
const { start, stop } = require("../fixtures/server");
const { launchPlanned } = require("../../native-host/index");
const resolveCache = require("../../native-host/resolve-cache");
const { sendIpc } = require("../../native-host/mpv-launcher");

const ROOT = path.join(__dirname, "..", "..");
const START = 1.5;
const TARGET = 15;
const TRACE_MS = 60000;

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "enhanced-mpv-o5-ramp-"));
  const prevConfig = process.env.ENHANCED_MPV_CONFIG_DIR;
  process.env.ENHANCED_MPV_CONFIG_DIR = tempRoot;
  fs.writeFileSync(path.join(tempRoot, "config.json"), JSON.stringify({
    readaheadRamp: true,
    startReadaheadSecs: START,
    playReadaheadSecs: TARGET,
  }));
  const fixture = await start();
  try {
    const pipe = resolveCache.uniqueIpcPipe(process.pid, 7001);
    const startedAt = Date.now();
    let firstFrameMs = null;
    const launch = launchPlanned({
      allowLoopback: true,
      ladder: [{
        url: fixture.urls.master,
        kind: "hls-master",
        headers: { Referer: fixture.appOrigin + "/watch" },
      }],
    }, (event) => {
      if (event && event.event === "first-frame" && firstFrameMs === null) {
        firstFrameMs = event.ms;
      }
    }, {
      allowLoopback: true,
      ipcPipe: pipe,
      pollMs: 200,
      idleQuitGraceMs: 2000,
      noFrameTimeoutMs: 25000,
      extraMpvArgs: [
        "--config-dir=" + path.join(ROOT, "mpv-config"),
        "--vo=null",
        "--ao=null",
        "--keep-open=no",
        "--loop-file=inf",
      ],
    });

    const samples = [];
    let stalled = 0;
    while (Date.now() - startedAt < TRACE_MS) {
      const reply = await sendIpc(["get_property", "demuxer-readahead-secs"], pipe, 400).catch(() => null);
      const paused = await sendIpc(["get_property", "paused-for-cache"], pipe, 400).catch(() => null);
      if (reply && typeof reply.data === "number") {
        samples.push({ t: Date.now() - startedAt, value: reply.data });
      }
      if (paused && paused.data === true) stalled += 1;
      await delay(samples.length < 50 ? 100 : 1000);
    }
    await sendIpc(["quit"], pipe, 800).catch(() => {});
    await launch.catch(() => null);

    const values = samples.map((sample) => sample.value);
    const first = samples[0];
    const early = samples.filter((sample) => sample.t < 2000);
    const last = samples[samples.length - 1];
    const below = values.filter((value) => value < START);
    const above = values.filter((value) => value > TARGET);
    console.log("samples=" + samples.length +
      " first=" + (first ? first.value + "@" + first.t + "ms" : "none") +
      " early=" + early.map((sample) => sample.value).join(",") +
      " last=" + (last ? last.value : "none") +
      " min=" + Math.min(...values) + " max=" + Math.max(...values) +
      " stalled_samples=" + stalled +
      " first_frame_ms=" + firstFrameMs);
    if (!firstFrameMs) throw new Error("planned launch never rendered a frame");
    if (!early.some((sample) => sample.value === START)) {
      throw new Error("no " + START + " s sample before playback-restart: " + early.map((s) => s.value).join(","));
    }
    if (!last || last.value !== TARGET) throw new Error("readahead did not reach " + TARGET + " (last " + (last && last.value) + ")");
    if (below.length) throw new Error("readahead dropped below " + START);
    if (above.length) throw new Error("readahead exceeded " + TARGET);
    if (stalled > 0) throw new Error("demuxer reported paused-for-cache " + stalled + " times");
    console.log("PASS readahead " + START + " -> " + TARGET + " with no stall over " + TRACE_MS + " ms");
  } finally {
    if (prevConfig === undefined) delete process.env.ENHANCED_MPV_CONFIG_DIR;
    else process.env.ENHANCED_MPV_CONFIG_DIR = prevConfig;
    fs.rmSync(tempRoot, { recursive: true, force: true });
    await stop(fixture);
  }
}

main().then(() => process.exit(0)).catch((error) => {
  console.error("LIVE FAIL " + (error && error.message));
  process.exit(1);
});
