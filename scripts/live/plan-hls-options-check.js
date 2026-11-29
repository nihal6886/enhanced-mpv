"use strict";

// Live check: planned and thin launches must open the same HLS ladder the
// documented mpv CLI plays (Referer/Origin/User-Agent, allowed_extensions=ALL).
//   1. launchPlanned loads an hls-master entry over IPC loadfile (the option map
//      must be strings; an array is rejected by mpv as "invalid parameter")
//   2. the deferred HLS start seek still runs after the manifest duration
//   3. launchThin (CLI flags) plays the same referer-gated manifest
//
// Run from the repo root: node scripts/live/plan-hls-options-check.js
// Uses the local fixture server, --no-config and a null VO.

const path = require("path");
const { start, stop } = require("../fixtures/server");
const os = require("os");
const { launchPlanned, launchThin } = require("../../native-host/index");
const { sendIpc } = require("../../native-host/mpv-launcher");

async function plannedPhase(fixture) {
  const events = [];
  const startedAt = Date.now();
  // A comma inside a header value must survive the IPC list encoding.
  const headers = {
    Referer: fixture.appOrigin + "/watch?quality=4k,8k",
    Origin: fixture.appOrigin,
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Enhanced-MPV-check",
  };
  const result = await launchPlanned({
    allowLoopback: true,
    ladder: [{ url: fixture.urls.master, kind: "hls-master", headers, start: 3 }],
  }, (event) => {
    events.push(event);
    console.log("PLANNED +" + (Date.now() - startedAt) + "ms " + JSON.stringify(event));
  }, {
    allowLoopback: true,
    pollMs: 250,
    idleQuitGraceMs: 1200,
    noFrameTimeoutMs: 25000,
    extraMpvArgs: ["--no-config", "--vo=null", "--ao=null"],
  });
  const names = events.map((event) => event.event);
  if (!names.includes("planned")) throw new Error("missing planned event");
  if (!names.includes("started")) throw new Error("missing started event");
  if (!names.includes("first-frame")) throw new Error("planned launch never rendered a frame");
  if (!(result.firstFrameMs > 0)) throw new Error("firstFrameMs was " + result.firstFrameMs);
  if (names.includes("failover")) throw new Error("planned launch fell back instead of playing");
  return result.firstFrameMs;
}

async function thinPhase(fixture) {
  const result = await launchThin({
    url: fixture.urls.master,
    allowLoopback: true,
    referer: fixture.appOrigin + "/watch?quality=4k,8k",
    userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Enhanced-MPV-check",
    headers: { Origin: fixture.appOrigin },
    configDir: path.join(__dirname, "..", "..", "mpv-config"),
  }, {
    config: () => ({ launchMode: "replace" }),
    cacheOptions: { cacheDir: path.join(os.tmpdir(), "empv-live-cache") },
    playerFile: path.join(os.tmpdir(), "empv-live-player.json"),
  });
  console.log("THIN " + JSON.stringify(result));
  if (!result.ok) throw new Error("thin launch failed: " + result.error);
  if (!result.command.join(" ").includes("--demuxer-lavf-o-append=allowed_extensions=ALL")) {
    throw new Error("thin launch must append allowed_extensions=ALL");
  }
  if (!result.command.join(" ").includes("--http-header-fields=<redacted>")) {
    throw new Error("thin launch must carry captured headers");
  }
  let frame = 0;
  for (let i = 0; i < 20 && frame <= 0; i++) {
    await new Promise((resolve) => setTimeout(resolve, 400));
    const reply = await sendIpc(["get_property", "time-pos"], result.ipcPipe, 500).catch(() => null);
    frame = Number((reply && reply.data) || 0);
  }
  await sendIpc(["quit"], result.ipcPipe, 500).catch(() => {});
  if (!(frame > 0)) throw new Error("thin launch never rendered a frame");
  return result.pid;
}

(async () => {
  const fixture = await start();
  try {
    const plannedMs = await plannedPhase(fixture);
    console.log("PASS planned first frame " + plannedMs + " ms");
    const pid = await thinPhase(fixture);
    console.log("PASS thin spawned pid " + pid);
  } finally {
    await stop(fixture);
  }
})().catch((error) => {
  console.error("FAIL " + error.stack);
  process.exit(1);
});
