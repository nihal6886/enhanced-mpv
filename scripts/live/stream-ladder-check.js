"use strict";

// Live check for Card S4a: the host ladder fails over inside mpv and reports
// the lifecycle events on the launch port.
//   1. entry 1 (/forbidden-after/1024) fails, mpv advances to the valid mp4
//   2. failover arrives within 2 s of started and playback reaches entry 2
//   3. planned, started, failover and ended are all emitted
//
// Run from the repo root: node scripts/live/stream-ladder-check.js
// Uses a repo-scoped Lua script, --no-config, a headless VO and the local
// fixture server, so the installed mpv config and playback are untouched.

const path = require("path");
const { start, stop } = require("../fixtures/server");
const { launchPlanned } = require("../../native-host/index");

const ROOT = path.join(__dirname, "..", "..");

async function main() {
  const fixture = await start();
  const events = [];
  const times = {};
  const startedAt = Date.now();
  try {
    const result = await launchPlanned({
      allowLoopback: true,
      ladder: [
        { url: fixture.urls.failAfter, kind: "mp4", headers: {} },
        { url: fixture.urls.mp4, kind: "mp4", headers: {} },
      ],
    }, (event) => {
      events.push(event);
      times[event.event] = Date.now() - startedAt;
      console.log("EVENT " + JSON.stringify(event));
    }, {
      allowLoopback: true,
      pollMs: 250,
      extraMpvArgs: [
        "--no-config",
        "--script=" + path.join(ROOT, "mpv-config", "scripts", "stream-controller.lua"),
        "--vo=null",
        "--ao=null",
      ],
    });

    const names = events.map((event) => event.event);
    const requireEvent = (name) => {
      if (!names.includes(name)) throw new Error("missing " + name + " event");
      return events.find((event) => event.event === name);
    };
    requireEvent("planned");
    requireEvent("started");
    const failover = requireEvent("failover");
    requireEvent("first-frame");
    requireEvent("ended");

    if (failover.to !== 1) throw new Error("failover did not advance to entry 1 (got " + failover.to + ")");
    const failoverMs = times.failover - times.started;
    if (failoverMs > 2000) throw new Error("failover took " + failoverMs + " ms (> 2000 ms)");
    if (!result.firstFrameMs || result.firstFrameMs <= 0) throw new Error("no playback after failover");

    console.log("LIVE OK ladder failover_ms=" + failoverMs +
      " first_frame_ms=" + result.firstFrameMs +
      " position=" + failover.position.toFixed(2) +
      " events=" + names.join(","));
  } finally {
    await stop(fixture);
  }
}

main().then(() => process.exit(0)).catch((error) => {
  console.error("LIVE FAIL " + (error && error.message));
  process.exit(1);
});
