"use strict";

// WP-01 baseline bench: node scripts/live/bridge-bench.js base ROUTE CLASS COUNT
// ROUTE direct|hls|split, CLASS cold|repeat, COUNT 1-5. Each run drives the
// real mpv handoff path through a direct handle call and emits one JSON line
// {route,class,run,firstFrameMs,commitMs,returnMs,code} with nonnegative
// elapsed times or null. This is a host-side comparison proxy, never a real
// click or visible-motion measurement. Timings are saved only by the caller
// outside the source tree.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "empv-bridge-bench-"));
process.env.ENHANCED_MPV_CONFIG_DIR = path.join(root, "config");
process.env.ENHANCED_MPV_CACHE_DIR = path.join(root, "cache");
fs.mkdirSync(process.env.ENHANCED_MPV_CONFIG_DIR, { recursive: true });
fs.mkdirSync(process.env.ENHANCED_MPV_CACHE_DIR, { recursive: true });

const assert = require("node:assert/strict");
const { start, stop } = require("../fixtures/server");
const { handle } = require("../../native-host/index");
const { sendIpc } = require("../../native-host/mpv-launcher");
const { uniqueIpcPipe } = require("../../native-host/resolve-cache");

const ROUTES = {
  direct: (fixture) => [{ url: fixture.urls.mp4, kind: "mp4" }],
  hls: (fixture) => [{ url: fixture.urls.master, kind: "hls-master" }],
  split: (fixture) => [
    { url: fixture.urls.splitVideo, kind: "hls-video-only" },
    { url: fixture.urls.splitAudio, kind: "hls-audio-only" },
  ],
};

const coldRoots = [];
let pipeSeq = 0;

function freshColdRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "empv-bridge-bench-cold-"));
  coldRoots.push(dir);
  process.env.ENHANCED_MPV_CONFIG_DIR = path.join(dir, "config");
  process.env.ENHANCED_MPV_CACHE_DIR = path.join(dir, "cache");
  fs.mkdirSync(process.env.ENHANCED_MPV_CONFIG_DIR, { recursive: true });
  fs.mkdirSync(process.env.ENHANCED_MPV_CACHE_DIR, { recursive: true });
}

async function runLaunch(fixture, candidates) {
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
  const elapsed = () => Math.max(0, Math.round(performance.now() - startedAt));
  let startedAt = 0;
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
        "--msg-level=loading_screen=info",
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
  return { firstFrameMs, commitMs, returnMs };
}

async function main() {
  const [, , mode, route, className, countRaw] = process.argv;
  const count = Number(countRaw);
  if (mode !== "base" || !ROUTES[route] || (className !== "cold" && className !== "repeat")
    || !Number.isInteger(count) || count < 1 || count > 5 || process.argv.length !== 6) {
    console.error("usage: bridge-bench.js base direct|hls|split cold|repeat 1-5");
    process.exitCode = 2;
    return;
  }
  const fixture = await start();
  try {
    if (className === "repeat") {
      // One uncounted identical launch primes the repeat class.
      await runLaunch(fixture, ROUTES[route](fixture)).catch(() => null);
    }
    for (let run = 1; run <= count; run++) {
      if (className === "cold") freshColdRoot();
      let times = { firstFrameMs: null, commitMs: null, returnMs: null };
      let code = "OK";
      try {
        times = await runLaunch(fixture, ROUTES[route](fixture));
      } catch {
        code = "UNAVAILABLE";
      }
      console.log(JSON.stringify({
        route, class: className, run,
        firstFrameMs: times.firstFrameMs, commitMs: times.commitMs,
        returnMs: times.returnMs, code,
      }));
      if (code !== "OK") process.exitCode = 1;
    }
  } finally {
    await stop(fixture);
    for (const dir of coldRoots) fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch(() => { process.exitCode = 1; });
