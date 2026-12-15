"use strict";

// WP-01/WP-27 bench: node scripts/live/bridge-bench.js base|candidate ROUTE CLASS COUNT
// ROUTE direct|hls|split|webm|dash|mse|hls-deep, CLASS cold|repeat|primed,
// COUNT 1-5. One JSON line per trial:
// {route,class,run,code,firstFrameMs,commitMs,returnMs,gestureRevealMs,
//  gestureReturnMs,audioReadyMs,seekSettledMs,captionReadyMs,stalls,
//  ownerErrors,mediaOpens,primed,primeHit,adapter}
// Host adapter (WP-01, identical for base and candidate): drives the real mpv
// handoff path through a direct handle call, requires 2 s of ongoing motion
// after commit and counts stalls there; gesture fields are null. Worker
// adapter (candidate only): drives the WP-26 whole-transaction driver
// (complete worker VM + Chromium + framed host + real mpv) and reports
// adapter-clock gesture timings; dash/hls-deep are framed-host routes inside
// that driver, so their gesture fields stay null. Classes never pool: cold is
// a fresh process/profile/caches, repeat follows one uncounted identical
// round trip, primed records a foreground prewarm hint accepted before the
// click (primeHit stays false: player reuse is not observed by this driver,
// and a refused hint is a downgrade that cannot qualify as primed). These are
// component proxies (null vo/ao), never a real click or visible-motion
// measurement; physical evidence remains needs maintainer.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const HOST_ROUTES = {
  direct: (fixture) => [{ url: fixture.urls.mp4, kind: "mp4" }],
  hls: (fixture) => [{ url: fixture.urls.master, kind: "hls-master" }],
  split: (fixture) => [
    { url: fixture.urls.splitVideo, kind: "hls-video-only" },
    { url: fixture.urls.splitAudio, kind: "hls-audio-only" },
  ],
};
const WORKER_ROUTES = ["direct", "hls", "split", "webm", "dash", "mse", "hls-deep"];
const BENCH_METRICS = [
  "firstFrameMs", "commitMs", "returnMs", "gestureRevealMs", "gestureReturnMs",
  "audioReadyMs", "seekSettledMs", "captionReadyMs",
];

function percentileRank(sorted, p) {
  if (!sorted.length) return null;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[index];
}

function cellKey(row) {
  return [row && row.route, row && row.class, row && row.adapter].join("|");
}

// summarize(rows) over ONE bench cell (route+class+adapter). Mixed cells
// throw instead of silently pooling. Failed trials stay in n and failed;
// null/non-finite metrics stay visible in missing. Percentiles use sorted
// nearest-rank ceil(p*n)-1 over the observed values, null when none exist.
function summarize(rows) {
  if (!Array.isArray(rows)) throw new TypeError("rows must be an array");
  if (new Set(rows.map(cellKey)).size > 1) {
    throw new Error("mixed bench cells cannot be pooled");
  }
  const p50 = {};
  const p95 = {};
  const max = {};
  const missing = {};
  for (const metric of BENCH_METRICS) {
    const values = rows.map((row) => row && row[metric])
      .filter((value) => Number.isFinite(value))
      .sort((a, b) => a - b);
    missing[metric] = rows.length - values.length;
    p50[metric] = percentileRank(values, 0.5);
    p95[metric] = percentileRank(values, 0.95);
    max[metric] = values.length ? values[values.length - 1] : null;
  }
  return {
    n: rows.length,
    failed: rows.filter((row) => !row || row.code !== "OK").length,
    missing, p50, p95, max,
  };
}

function summarizeCells(rows) {
  const groups = new Map();
  for (const row of rows || []) {
    const key = cellKey(row);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  const out = {};
  for (const [key, group] of groups) out[key] = summarize(group);
  return out;
}

// A primed success is a primed-class trial whose foreground intent was
// accepted before the click and which completed. A warm downgrade (intent
// refused, primed=false) never qualifies, whatever its code.
function qualifiesPrimed(row) {
  return Boolean(row && row.class === "primed" && row.primed === true && row.code === "OK");
}

function primedEligible(rows) {
  return (rows || []).filter(qualifiesPrimed);
}

let handle = null;
let sendIpc = null;
let uniqueIpcPipe = null;
let startFixture = null;
let stopFixture = null;
let benchRoot = null;
let mediaOpens = 0;
const coldRoots = [];
let pipeSeq = 0;

function initHost() {
  benchRoot = fs.mkdtempSync(path.join(os.tmpdir(), "empv-bridge-bench-"));
  process.env.ENHANCED_MPV_CONFIG_DIR = path.join(benchRoot, "config");
  process.env.ENHANCED_MPV_CACHE_DIR = path.join(benchRoot, "cache");
  fs.mkdirSync(process.env.ENHANCED_MPV_CONFIG_DIR, { recursive: true });
  fs.mkdirSync(process.env.ENHANCED_MPV_CACHE_DIR, { recursive: true });
  ({ start: startFixture, stop: stopFixture } = require("../fixtures/server"));
  ({ handle } = require("../../native-host/index"));
  ({ sendIpc } = require("../../native-host/mpv-launcher"));
  ({ uniqueIpcPipe } = require("../../native-host/resolve-cache"));
}

function freshColdRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "empv-bridge-bench-cold-"));
  coldRoots.push(dir);
  process.env.ENHANCED_MPV_CONFIG_DIR = path.join(dir, "config");
  process.env.ENHANCED_MPV_CACHE_DIR = path.join(dir, "cache");
  fs.mkdirSync(process.env.ENHANCED_MPV_CONFIG_DIR, { recursive: true });
  fs.mkdirSync(process.env.ENHANCED_MPV_CACHE_DIR, { recursive: true });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function pollHostMotion(pipe, durationMs) {
  const { createStallCounter } = require("./bridge-roundtrip");
  const counter = createStallCounter();
  const startedAt = performance.now();
  let lastPos = null;
  let advanced = false;
  while (performance.now() - startedAt < durationMs) {
    const posReply = await sendIpc(["get_property", "time-pos"], pipe).catch(() => null);
    const pausedReply = await sendIpc(["get_property", "paused"], pipe).catch(() => null);
    const seekingReply = await sendIpc(["get_property", "seeking"], pipe).catch(() => null);
    const pos = posReply && posReply.error === "success" ? Number(posReply.data) : NaN;
    counter.sample({
      position: pos,
      paused: pausedReply && pausedReply.data === true,
      seeking: seekingReply && seekingReply.data === true,
    }, performance.now());
    if (Number.isFinite(pos)) {
      if (lastPos !== null && pos > lastPos + 0.02) advanced = true;
      lastPos = pos;
    }
    await sleep(120);
  }
  return { stalls: counter.value(), advanced };
}

async function runLaunch(fixture, candidates) {
  const assert = require("node:assert/strict");
  const source = candidates[0].url;
  const pipe = uniqueIpcPipe(process.pid, ++pipeSeq);
  const stages = [];
  const commands = [];
  let mutedBefore;
  let mutedAfter;
  let returnRequestedAt;
  let returnMs = null;
  let returnAttempts = 0;
  let loaderPaints = 0;
  let loaderBypasses = 0;
  let firstFrameMs = null;
  let commitMs = null;
  let motionStalls = 0;
  const elapsed = () => Math.max(0, Math.round(performance.now() - startedAt));
  let startedAt = 0;
  mediaOpens = 0;
  const receive = async (event) => {
    if (event.event === "first-frame") firstFrameMs = elapsed();
    if (event.event !== "handoff") return;
    stages.push(event.stage);
    const control = (op, position) => handle({
      action: "handoffControl", launchId: event.launchId, op, position,
    });
    if (event.stage === "unlocked") {
      mutedBefore = (await sendIpc(["get_property", "mute"], pipe)).data;
      await control("loader", 0);
    } else if (event.stage === "position" && stages.length === 1) {
      mutedBefore = (await sendIpc(["get_property", "mute"], pipe)).data;
      await control("align", 1);
    } else if (event.stage === "position") {
      await control("commit", event.position);
    } else if (event.stage === "committed") {
      commitMs = elapsed();
      mutedAfter = (await sendIpc(["get_property", "mute"], pipe)).data;
      const motion = await pollHostMotion(pipe, 2000);
      motionStalls = motion.stalls;
      assert.ok(motion.advanced, "no ongoing motion in the 2 s after commit");
      await control("finish");
      returnRequestedAt = performance.now();
      await sendIpc(["script-message", "enhanced-mpv-browser-return"], pipe);
    } else if (event.stage === "return-request") {
      await control("beginReturn");
    } else if (event.stage === "return") {
      assert.equal((await sendIpc(["get_property", "pause"], pipe)).data, true);
      if (++returnAttempts === 1) {
        await control("returnFailed");
        const deadline = performance.now() + 750;
        while ((await sendIpc(["get_property", "pause"], pipe)).data !== false) {
          assert.ok(performance.now() < deadline, "mpv did not resume after a rejected return");
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        returnRequestedAt = performance.now();
        await sendIpc(["script-message", "enhanced-mpv-browser-return"], pipe);
      } else {
        returnMs = Math.max(0, Math.round(performance.now() - returnRequestedAt));
        await control("returned");
      }
    }
  };
  const watchdog = setTimeout(() => { void sendIpc(["quit"], pipe); }, 15000);
  startedAt = performance.now();
  try {
    await handle({
      action: "launchHandoff",
      handoffSource: source,
      intent: {
        candidates: candidates.map((item) => ({
          ...item,
          headers: { Referer: fixture.appOrigin + "/watch", Origin: fixture.appOrigin },
        })),
      },
    }, {
      emit: (event) => { commands.push(receive(event)); },
      ipcPipe: pipe,
      allowLoopback: true,
      originStrategy: false,
      idleQuitGraceMs: 300,
      extraMpvArgs: [
        "--config-dir=" + path.resolve(__dirname, "../../mpv-config"),
        "--vo=null",
        "--ao=null",
        "--msg-level=loading-screen=info",
      ],
      spawn(bin, args, options) {
        const child = require("node:child_process").spawn(bin, args, options);
        for (const input of [child.stdout, child.stderr].filter(Boolean)) {
          require("node:readline").createInterface({ input }).on("line", (line) => {
            if (line.includes("enhanced-mpv-loading:") && line.endsWith("overlay visible")) loaderPaints++;
            if (line.includes("enhanced-mpv-loading:") && line.endsWith("browser owns startup")) loaderBypasses++;
          });
        }
        return child;
      },
    });
  } finally {
    clearTimeout(watchdog);
  }
  await Promise.all(commands);
  assert.deepEqual(stages, ["position", "position", "committed", "return-request", "return",
    "return-request", "return"]);
  assert.equal(mutedBefore, true);
  assert.equal(mutedAfter, false);
  assert.equal(loaderPaints, 0, "the aligned entry must reveal directly");
  assert.equal(loaderBypasses, 1);
  assert.ok(Number.isFinite(commitMs) && commitMs >= 0);
  return { firstFrameMs, commitMs, returnMs, stalls: motionStalls, mediaOpens };
}

function emptyTimes() {
  return {
    firstFrameMs: null, commitMs: null, returnMs: null, gestureRevealMs: null,
    gestureReturnMs: null, audioReadyMs: null, seekSettledMs: null,
    captionReadyMs: null, stalls: 0, ownerErrors: 0, mediaOpens: null,
    primed: false, primeHit: false, adapter: "host",
  };
}

async function runWorkerTrial(route, className) {
  const { runRoute } = require("./bridge-roundtrip");
  const savedConfig = process.env.ENHANCED_MPV_CONFIG_DIR;
  const savedCache = process.env.ENHANCED_MPV_CACHE_DIR;
  try {
    const result = await runRoute(route, {
      withTimings: true,
      primeIntent: className === "primed",
      deadlineMs: 90000,
    });
    const timings = result.timings || {};
    return {
      ...emptyTimes(),
      code: result.code,
      firstFrameMs: timings.firstFrameMs ?? null,
      commitMs: timings.commitMs ?? null,
      returnMs: timings.gestureReturnMs ?? null,
      gestureRevealMs: timings.gestureRevealMs ?? null,
      gestureReturnMs: timings.gestureReturnMs ?? null,
      audioReadyMs: timings.audioReadyMs ?? null,
      seekSettledMs: timings.seekSettledMs ?? null,
      captionReadyMs: timings.captionReadyMs ?? null,
      stalls: result.stalls,
      mediaOpens: result.opens,
      primed: className === "primed" && timings.intentAccepted === true,
      primeHit: false,
      adapter: "worker",
    };
  } catch {
    return { ...emptyTimes(), code: "TIMEOUT", adapter: "worker" };
  } finally {
    if (savedConfig) process.env.ENHANCED_MPV_CONFIG_DIR = savedConfig;
    if (savedCache) process.env.ENHANCED_MPV_CACHE_DIR = savedCache;
  }
}

function adaptersFor(mode, route, className) {
  if (mode === "base") return ["host"];
  if (className === "primed") return ["worker"];
  if (HOST_ROUTES[route]) return ["host", "worker"];
  return ["worker"];
}

async function main() {
  const [, , mode, route, className, countRaw] = process.argv;
  const count = Number(countRaw);
  const modeOk = mode === "base" || mode === "candidate";
  const routeOk = mode === "base"
    ? Boolean(HOST_ROUTES[route])
    : WORKER_ROUTES.includes(route);
  const classOk = className === "cold" || className === "repeat" || className === "primed";
  const primedOk = !(className === "primed"
    && (mode === "base" || !["direct", "hls", "split"].includes(route)));
  if (!modeOk || !routeOk || !classOk || !primedOk
    || !Number.isInteger(count) || count < 1 || count > 5 || process.argv.length !== 6) {
    console.error("usage: bridge-bench.js base|candidate direct|hls|split|webm|dash|mse|hls-deep cold|repeat|primed 1-5");
    process.exitCode = 2;
    return;
  }
  const adapters = adaptersFor(mode, route, className);
  initHost();
  const fixture = await startFixture({ onOpen: () => { mediaOpens += 1; } });
  try {
    if (adapters.includes("host") && className === "repeat") {
      // One uncounted identical launch primes the repeat class.
      await runLaunch(fixture, HOST_ROUTES[route](fixture)).catch(() => null);
    }
    if (adapters.includes("worker") && className === "repeat") {
      await runWorkerTrial(route, "cold").catch(() => null);
    }
    for (let run = 1; run <= count; run++) {
      for (const adapter of adapters) {
        let times = { ...emptyTimes(), adapter };
        let code = "OK";
        if (adapter === "host") {
          if (className === "cold") freshColdRoot();
          try {
            const launched = await runLaunch(fixture, HOST_ROUTES[route](fixture));
            times = { ...times, ...launched };
          } catch {
            code = "UNAVAILABLE";
            times = { ...times, mediaOpens };
          }
        } else {
          const worker = await runWorkerTrial(route, className);
          times = { ...times, ...worker };
          code = worker.code;
        }
        console.log(JSON.stringify({
          route, class: className, run,
          code,
          firstFrameMs: times.firstFrameMs, commitMs: times.commitMs,
          returnMs: times.returnMs, gestureRevealMs: times.gestureRevealMs,
          gestureReturnMs: times.gestureReturnMs, audioReadyMs: times.audioReadyMs,
          seekSettledMs: times.seekSettledMs, captionReadyMs: times.captionReadyMs,
          stalls: times.stalls, ownerErrors: times.ownerErrors,
          mediaOpens: times.mediaOpens, primed: times.primed === true,
          primeHit: times.primeHit === true, adapter,
        }));
        if (code !== "OK") process.exitCode = 1;
      }
    }
  } finally {
    await stopFixture(fixture);
    for (const dir of coldRoots) fs.rmSync(dir, { recursive: true, force: true });
    if (benchRoot) fs.rmSync(benchRoot, { recursive: true, force: true });
  }
}

if (require.main === module) {
  main().catch(() => { process.exitCode = 1; });
}

module.exports = {
  summarize, summarizeCells, qualifiesPrimed, primedEligible,
  percentileRank, BENCH_METRICS, HOST_ROUTES, WORKER_ROUTES,
};
