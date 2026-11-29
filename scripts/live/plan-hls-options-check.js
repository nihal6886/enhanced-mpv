"use strict";

// Live check: planned and thin launches must open the same HLS ladder the
// documented mpv CLI plays (Referer/Origin/User-Agent, allowed_extensions=ALL).
//   1. launchPlanned loads an hls-master entry over IPC loadfile (the option map
//      must be strings; an array is rejected by mpv as "invalid parameter")
//   2. the deferred HLS start seek still runs after the manifest duration
//   3. launchThin (CLI flags) plays the same referer-gated manifest
//
// Run from the repo root: node scripts/live/plan-hls-options-check.js
// Default mode uses the local fixture server, --no-config and a null VO.
// Real-CDN mode replays a captured page launch against the maintainer's CDN:
//   node scripts/live/plan-hls-options-check.js --url <master.m3u8> \
//     --referer <page url> [--origin <page origin>] [--user-agent <UA>] [--start <sec>]
// It uses the installed mpv config (no --no-config) and a null VO/AO, so no
// window is needed; only cookie-free headers go on the command line.

const path = require("path");
const { start, stop } = require("../fixtures/server");
const os = require("os");
const { launchPlanned, launchThin } = require("../../native-host/index");
const { sendIpc } = require("../../native-host/mpv-launcher");

async function plannedPhase(entry, opts = {}) {
  const events = [];
  const startedAt = Date.now();
  const allowLoopback = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])/i.test(entry.url);
  const result = await launchPlanned({
    allowLoopback,
    ladder: [entry],
  }, (event) => {
    events.push(event);
    console.log("PLANNED +" + (Date.now() - startedAt) + "ms " + JSON.stringify(event));
  }, {
    allowLoopback,
    pollMs: 250,
    idleQuitGraceMs: 1200,
    noFrameTimeoutMs: opts.noFrameTimeoutMs || 25000,
    extraMpvArgs: opts.extraMpvArgs || ["--no-config", "--vo=null", "--ao=null"],
  });
  const names = events.map((event) => event.event);
  if (!names.includes("planned")) throw new Error("missing planned event");
  if (!names.includes("started")) throw new Error("missing started event");
  if (!names.includes("first-frame")) throw new Error("planned launch never rendered a frame");
  if (!(result.firstFrameMs > 0)) throw new Error("firstFrameMs was " + result.firstFrameMs);
  if (names.includes("failover")) throw new Error("planned launch fell back instead of playing");
  return result.firstFrameMs;
}

function fixtureEntry(fixture) {
  // A comma inside a header value must survive the IPC list encoding.
  return {
    url: fixture.urls.master,
    kind: "hls-master",
    start: 3,
    headers: {
      Referer: fixture.appOrigin + "/watch?quality=4k,8k",
      Origin: fixture.appOrigin,
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Enhanced-MPV-check",
    },
  };
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) continue;
    const next = argv[i + 1];
    const key = arg.slice(2);
    out[key] = next && !next.startsWith("--") ? argv[++i] : "";
  }
  return out;
}

async function remotePhase(args) {
  if (!/^https?:\/\/[^\s]+/i.test(args.url)) throw new Error("--url must be an http(s) URL");
  const headers = {};
  if (args.referer) headers.Referer = args.referer;
  if (args.origin) headers.Origin = args.origin;
  if (args["user-agent"]) headers["User-Agent"] = args["user-agent"];
  const start = Number(args.start) > 0 ? Number(args.start) : 0;
  console.log("REMOTE headers=" + (Object.keys(headers).join(",") || "none") + " start=" + start);
  // A real VOD stream never ends by itself and production launches keep the
  // window open (--keep-open=yes), so the player would outlive the check. Cap
  // playback and drop keep-open: at EOF mpv goes idle-active and the host's
  // idle grace quits it. --idle stays yes, otherwise mpv exits before loadfile.
  const length = Number(args.length) > 0 ? Number(args.length) : 2;
  const plannedMs = await plannedPhase({ url: args.url, kind: "hls-master", headers, start }, {
    noFrameTimeoutMs: Number(args["timeout-ms"]) > 0 ? Number(args["timeout-ms"]) : 60000,
    extraMpvArgs: ["--vo=null", "--ao=null", "--keep-open=no", "--length=" + length],
  });
  console.log("PASS planned remote first frame " + plannedMs + " ms");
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
  const args = parseArgs(process.argv.slice(2));
  if (args.url) {
    await remotePhase(args);
    return;
  }
  const fixture = await start();
  try {
    const plannedMs = await plannedPhase(fixtureEntry(fixture));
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
