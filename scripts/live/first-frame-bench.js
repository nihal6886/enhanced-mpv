"use strict";

// Live baseline benchmark for Card O5-0: click-to-first-frame on the S0
// fixture server (HLS master, progressively fetched mp4). N runs per scenario.
// Real YouTube is opt-in (YT_BENCH=1) because it needs the network and yt-dlp.
//
// It reports two clocks per run:
//   host = the host's first-frame event ms (planned launches)
//   wall = the script's own launch-to-first-frame time
// The thin path has no first-frame event, so its host value is the wall clock.
//
// No URL is printed or written: scenario labels only.
//
// Run from the repo root: node scripts/live/first-frame-bench.js
// Env:
//   BENCH_RUNS=5          runs per scenario
//   BENCH_VO=gpu-next     real video output instead of the null VO
//                         (needed to measure shader-cache cold/warm runs)
//   BENCH_RAMP=1          seed the temp config with readaheadRamp on
//   YT_BENCH=1            add the real YouTube scenario
//   YT_BENCH_URL=<watch>  override the default public test video

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const { start, stop } = require("../fixtures/server");
const { launchPlanned, launchThin } = require("../../native-host/index");
const { findMpv, sendIpc } = require("../../native-host/mpv-launcher");

const ROOT = path.join(__dirname, "..", "..");
const MPV_CONFIG = path.join(ROOT, "mpv-config");
const RUNS = Number(process.env.BENCH_RUNS) > 0 ? Number(process.env.BENCH_RUNS) : 5;
const YOUTUBE_URL = process.env.YT_BENCH_URL || "https://www.youtube.com/watch?v=jNQXAC9IVRw";

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function versionOf(bin, args) {
  if (!bin) return "UNKNOWN";
  try {
    const out = execFileSync(bin, args || ["--version"], {
      encoding: "utf8",
      timeout: 15000,
      windowsHide: true,
    });
    return out.split(/\r?\n/)[0].trim() || "UNKNOWN";
  } catch {
    return "UNKNOWN";
  }
}

function median(sorted) {
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function stats(values) {
  const sorted = values.slice().sort((a, b) => a - b);
  return {
    n: sorted.length,
    median: median(sorted),
    min: sorted[0],
    max: sorted[sorted.length - 1],
  };
}

function plannedExtraArgs() {
  const args = [
    "--config-dir=" + MPV_CONFIG,
    "--keep-open=no",
    "--length=2",
    "--ao=null",
  ];
  if (process.env.BENCH_VO) args.push("--vo=" + process.env.BENCH_VO);
  else args.push("--vo=null");
  return args;
}

async function plannedRun(entry) {
  const startedAt = Date.now();
  let wallMs = null;
  let failure = null;
  const result = await launchPlanned({
    allowLoopback: true,
    ladder: [entry],
  }, (event) => {
    if (!event || typeof event !== "object") return;
    if (event.event === "first-frame" && wallMs === null) wallMs = Date.now() - startedAt;
    if (event.event === "failed") failure = event.reason || event.code || "failed";
  }, {
    allowLoopback: true,
    pollMs: 100,
    idleQuitGraceMs: 800,
    extraMpvArgs: plannedExtraArgs(),
  });
  if (!(result && result.firstFrameMs > 0) || wallMs === null) {
    throw new Error(failure || "no first frame");
  }
  return { hostMs: result.firstFrameMs, wallMs };
}

async function youtubeRun(tempRoot) {
  const startedAt = Date.now();
  const result = await launchThin({
    url: YOUTUBE_URL,
    configDir: MPV_CONFIG,
  }, {
    playerFile: path.join(tempRoot, "player-" + Date.now() + ".json"),
    cacheOptions: { cacheDir: path.join(tempRoot, "yt-cache") },
  });
  if (!result || !result.ok) throw new Error((result && result.error) || "thin launch failed");
  let wallMs = null;
  try {
    if (result.ipcPipe) await sendIpc(["set_property", "mute", true], result.ipcPipe, 600).catch(() => {});
    for (let i = 0; i < 180 && wallMs === null; i += 1) {
      const reply = await sendIpc(["get_property", "time-pos"], result.ipcPipe, 600).catch(() => null);
      if (Number(reply && reply.data) > 0) wallMs = Date.now() - startedAt;
      else await delay(100);
    }
  } finally {
    if (result.ipcPipe) await sendIpc(["quit"], result.ipcPipe, 800).catch(() => {});
  }
  if (wallMs === null) throw new Error("no first frame before timeout");
  return { hostMs: wallMs, wallMs };
}

async function benchScenario(label, run) {
  const rows = [];
  for (let i = 1; i <= RUNS; i += 1) {
    try {
      const row = await run();
      rows.push(row);
      console.log(label + " run " + i + "/" + RUNS + " host=" + Math.round(row.hostMs) +
        "ms wall=" + Math.round(row.wallMs) + "ms");
    } catch (error) {
      console.log(label + " run " + i + "/" + RUNS + " FAILED " + String((error && error.message) || error));
    }
  }
  if (!rows.length) throw new Error(label + ": every run failed");
  return {
    label,
    host: stats(rows.map((row) => row.hostMs)),
    wall: stats(rows.map((row) => row.wallMs)),
  };
}

function formatRow(result) {
  const round = (value) => String(Math.round(value));
  return "| " + result.label + " | " + result.wall.n + " | " + round(result.host.median) +
    " | " + round(result.host.min) + " | " + round(result.host.max) +
    " | " + round(result.wall.median) + " | " + round(result.wall.min) +
    " | " + round(result.wall.max) + " |";
}

async function main() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "enhanced-mpv-o5-bench-"));
  const prevConfig = process.env.ENHANCED_MPV_CONFIG_DIR;
  const prevCache = process.env.ENHANCED_MPV_CACHE_DIR;
  process.env.ENHANCED_MPV_CONFIG_DIR = tempRoot;
  process.env.ENHANCED_MPV_CACHE_DIR = path.join(tempRoot, "resolve-cache");
  if (process.env.BENCH_RAMP === "1") {
    fs.writeFileSync(path.join(tempRoot, "config.json"), JSON.stringify({
      readaheadRamp: true,
      startReadaheadSecs: 1.5,
      playReadaheadSecs: 15,
    }));
  }
  const fixture = await start();
  try {
    // The fixture media routes require the page Referer, exactly like a real
    // site; sending it also exercises the planned header path.
    const headers = { Referer: fixture.appOrigin + "/watch", Origin: fixture.appOrigin };
    const scenarios = [
      { label: "fixture hls-master", run: () => plannedRun({ url: fixture.urls.master, kind: "hls-master", headers }) },
      { label: "fixture mp4", run: () => plannedRun({ url: fixture.urls.mp4, kind: "mp4", headers }) },
    ];
    if (process.env.YT_BENCH === "1") {
      scenarios.push({ label: "youtube page-ytdl", run: () => youtubeRun(tempRoot) });
    }

    const results = [];
    for (const scenario of scenarios) results.push(await benchScenario(scenario.label, scenario.run));

    const mpv = findMpv();
    const ytdlp = process.env.YT_DLP_PATH || "yt-dlp";
    console.log("");
    console.log("Environment");
    console.log("- OS: " + os.type() + " " + os.release() + " (" + os.arch() + ")");
    console.log("- Node: " + process.version);
    console.log("- mpv: " + versionOf(mpv));
    console.log("- yt-dlp: " + versionOf(ytdlp));
    console.log("- VO: " + (process.env.BENCH_VO || "null") + ", runs per scenario: " + RUNS);
    console.log("");
    console.log("| Scenario | n | host median | host min | host max | wall median | wall min | wall max |");
    console.log("|---|---:|---:|---:|---:|---:|---:|---:|");
    for (const result of results) console.log(formatRow(result));
    for (const result of results) {
      if (result.wall.n !== RUNS) throw new Error(result.label + ": only " + result.wall.n + "/" + RUNS + " runs succeeded");
    }
  } finally {
    await stop(fixture);
    if (prevConfig === undefined) delete process.env.ENHANCED_MPV_CONFIG_DIR;
    else process.env.ENHANCED_MPV_CONFIG_DIR = prevConfig;
    if (prevCache === undefined) delete process.env.ENHANCED_MPV_CACHE_DIR;
    else process.env.ENHANCED_MPV_CACHE_DIR = prevCache;
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error("BENCH FAIL " + String((error && error.stack) || error));
  process.exit(1);
});
