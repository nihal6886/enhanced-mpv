"use strict";

// Live baseline benchmark for Card O5-0: click-to-first-frame on the S0
// fixture server (split HLS, ordinary HLS master, progressive mp4).
// Real YouTube is opt-in (YT_BENCH=1) because it needs the network and yt-dlp.
//
// The planned event marks the completed decision. The real spawn and the
// first-frame event mark the player startup interval separately.
//   host = the host's first-frame event ms (planned launches)
//   wall = the script's own launch-to-first-frame time
// The thin path has no first-frame event, so its host value is the wall clock.
//
// No URL is printed or written: scenario labels only.
//
// Run from the repo root: node scripts/live/first-frame-bench.js
// Env:
//   BENCH_PLAYLIST_DELAY_MS=150  add fixture latency to split video playlist reads
//   BENCH_BASELINE=1      disable the VOD snapshot for a paired comparison
//   BENCH_RUNS=5          runs per scenario
//   BENCH_STAGES=1        sample mpv event/curtain milestones on the host clock
//   BENCH_VO=gpu-next     real video output instead of the null VO
//                         (needed to measure shader-cache cold/warm runs)
//   BENCH_RAMP=1          seed the temp config with readaheadRamp on
//   YT_BENCH=1            add the real YouTube scenario
//   YT_BENCH_URL=<watch>  override the default public test video

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync, spawn } = require("child_process");
const { performance } = require("perf_hooks");
const { createInterface } = require("node:readline");
const { start, stop } = require("../fixtures/server");
const { launchPlanned, launchThin } = require("../../native-host/index");
const { findMpv, sendIpc } = require("../../native-host/mpv-launcher");

const ROOT = path.join(__dirname, "..", "..");
const MPV_CONFIG = path.join(ROOT, "mpv-config");
const RUNS = Math.min(5, Math.max(1, Math.floor(Number(process.env.BENCH_RUNS) || 5)));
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

const { stats } = require("./summarize-launch-data");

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

function fetchRole(request) {
  const pathname = request.url.split("?")[0];
  if (pathname === "/hls/master.m3u8") return "master";
  if (pathname === "/split/video.m3u8") return "videoPlaylist";
  if (pathname === "/split/audio.m3u8") return "audioPlaylist";
  if (pathname.endsWith(".m3u8")) return "variant";
  if (pathname.endsWith(".mp4")) return "progressive";
  if (pathname.startsWith("/split/audio_")) return "audioSegment";
  if (pathname.startsWith("/split/video_")) return "videoSegment";
  return "otherSegment";
}

const FETCH_ROLES = [
  "master", "videoPlaylist", "audioPlaylist", "variant",
  "videoSegment", "audioSegment", "otherSegment", "progressive",
];

async function plannedRun(fixture, candidates) {
  const startedAt = performance.now();
  const stages = {};
  const requests = { planning: {}, playback: {} };
  const onRequest = (req) => {
    const counts = decisionMs === null ? requests.planning : requests.playback;
    const role = fetchRole(req);
    counts[role] = (counts[role] || 0) + 1;
  };
  let decisionMs = null;
  let spawnedAt = null;
  let primaryKind = null;
  let wallMs = null;
  let playerMs = null;
  let watchdog;
  const mediaServer = fixture.servers[2];
  mediaServer.prependListener("request", onRequest);
  try {
    const result = await launchPlanned({ intent: { candidates } }, (event) => {
      if (event.event === "planned") {
        decisionMs = performance.now() - startedAt;
        primaryKind = event.primary?.kind;
      }
      if (event.event === "first-frame" && wallMs === null) {
        const frameAt = performance.now();
        wallMs = frameAt - startedAt;
        if (spawnedAt !== null) playerMs = frameAt - spawnedAt;
      }
    }, {
      allowLoopback: true,
      originStrategy: false,
      ...(process.env.BENCH_BASELINE === "1" && { serveVodSnapshot: async () => null }),
      pollMs: 100,
      idleQuitGraceMs: 800,
      noFrameTimeoutMs: 10000,
      extraMpvArgs: plannedExtraArgs(),
      spawn(bin, args, options) {
        spawnedAt = performance.now();
        stages.spawn = spawnedAt - startedAt;
        if (process.env.BENCH_STAGES === "1") {
          args = [...args, "--script=" + path.join(__dirname, "loader-probe.lua"),
            "--msg-level=loader_probe=info,loading_screen=info"];
        }
        const child = spawn(bin, args, options);
        if (process.env.BENCH_STAGES === "1") {
          for (const stream of [child.stdout, child.stderr].filter(Boolean)) {
            createInterface({ input: stream }).on("line", (line) => {
              const probe = /PROBE t=[\d.]+ (start-file|file-loaded|playback-restart) /.exec(line);
              const curtain = /enhanced-mpv-loading: t=[\d.]+ (overlay visible|real frame ready|overlay removed)/.exec(line);
              const stage = probe?.[1] || curtain?.[1];
              if (stage) stages[stage] ??= performance.now() - startedAt;
            });
          }
        }
        watchdog = setTimeout(() => child.kill(), 15000);
        return child;
      },
    });
    return { primaryKind, decisionMs, hostMs: result.firstFrameMs || null, wallMs, playerMs, requests, stages };
  } finally {
    clearTimeout(watchdog);
    mediaServer.removeListener("request", onRequest);
  }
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

async function benchScenario({ label, run, expectedKind }) {
  const rows = [];
  for (let i = 1; i <= RUNS; i += 1) {
    try {
      const row = await run();
      rows.push(row);
    } catch {
      rows.push({});
    }
  }
  return {
    label,
    runs: rows.length,
    noFrame: rows.filter((row) => !(row.wallMs > 0)).length,
    expectedPrimary: expectedKind ? rows.filter((row) => row.primaryKind === expectedKind).length : null,
    mediansMs: Object.fromEntries(["decisionMs", "hostMs", "wallMs", "playerMs"].map((clock) =>
      [clock, stats(rows.map((row) => row[clock])).median])),
    ...(process.env.BENCH_STAGES === "1" && { stageMediansMs: Object.fromEntries(
      ["spawn", "start-file", "overlay visible", "file-loaded", "playback-restart", "real frame ready", "overlay removed"]
        .map((stage) => [stage, stats(rows.map((row) => row.stages?.[stage])).median])) }),
    medianFetches: Object.fromEntries(["planning", "playback"].map((phase) => [
      phase, Object.fromEntries(FETCH_ROLES.map((role) => [
        role, stats(rows.filter((row) => row.requests).map((row) => row.requests[phase][role] || 0)).median,
      ])),
    ])),
  };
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
  const playlistDelayMs = Math.min(1500, Math.max(0, Number(process.env.BENCH_PLAYLIST_DELAY_MS) || 0));
  const fixture = await start({ playlistDelayMs });
  try {
    // The fixture media routes require the page Referer, exactly like a real
    // site; sending it also exercises the planned header path.
    const headers = { Referer: fixture.appOrigin + "/watch", Origin: fixture.appOrigin };
    const candidate = (url, kind) => ({ url, kind, headers });
    const scenarios = [
      {
        label: "fixture split HLS", expectedKind: "hls-synthesized",
        run: () => plannedRun(fixture, [
          candidate(fixture.urls.splitVideo, "hls-video-only"),
          candidate(fixture.urls.splitAudio, "hls-audio-only"),
        ]),
      },
      {
        label: "fixture ordinary HLS", expectedKind: "hls-master",
        run: () => plannedRun(fixture, [candidate(fixture.urls.master, "hls-master")]),
      },
      {
        label: "fixture mp4", expectedKind: "mp4",
        run: () => plannedRun(fixture, [candidate(fixture.urls.mp4, "mp4")]),
      },
    ];
    if (process.env.YT_BENCH === "1") {
      scenarios.push({ label: "youtube page-ytdl", run: () => youtubeRun(tempRoot) });
    }

    const results = [];
    for (const scenario of scenarios) results.push(await benchScenario(scenario));

    const mpv = findMpv();
    const ytdlp = process.env.YT_DLP_PATH || "yt-dlp";
    console.log("");
    console.log("Environment");
    console.log("- OS: " + os.type() + " " + os.release() + " (" + os.arch() + ")");
    console.log("- Node: " + process.version);
    console.log("- mpv: " + versionOf(mpv));
    if (process.env.YT_BENCH === "1") console.log("- yt-dlp: " + versionOf(ytdlp));
    console.log("- VO: " + (process.env.BENCH_VO || "null") + ", runs per scenario: " + RUNS);
    console.log("");
    for (const result of results) console.log(JSON.stringify(result));
    for (const result of results) {
      if (result.noFrame || (result.expectedPrimary !== null && result.expectedPrimary !== RUNS)) {
        process.exitCode = 1;
      }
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

main().catch(() => {
  console.error("BENCH FAIL: setup or cleanup failed");
  process.exit(1);
});
