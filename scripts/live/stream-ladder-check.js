"use strict";

// Live check: the ladder survives a rejected primary and plays the next rung.
//   1. entry 0 (/forbidden-after/1024) fails at open, mpv advances to the mp4
//   2. a frame arrives within 2 s of started (no dead player, no IPC race)
//   3. planned, started, first-frame and ended are all emitted
// The whole ladder is on the command line, so mpv advances by itself; a rung
// that never loaded has no end-file marker, so a failover event is optional
// here (it is unit-tested in stream-controller).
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
    const firstFrame = requireEvent("first-frame");
    requireEvent("ended");

    const frameMs = times["first-frame"] - times.started;
    if (frameMs > 2000) throw new Error("next rung took " + frameMs + " ms to frame (> 2000 ms)");
    if (!(firstFrame.ms > 0)) throw new Error("no playback after the rejected primary");
    const ended = events.find((event) => event.event === "ended");
    if (ended.cause !== "quit" && ended.cause !== "eof") {
      throw new Error("ladder ended with cause " + ended.cause);
    }

    console.log("LIVE OK ladder advanced frame_ms=" + frameMs +
      " first_frame_ms=" + result.firstFrameMs +
      " marker=" + (names.includes("failover") ? "failover" : "none") +
      " ended=" + ended.cause + " events=" + names.join(","));
  } finally {
    await stop(fixture);
  }
}

main().then(() => process.exit(0)).catch((error) => {
  console.error("LIVE FAIL " + (error && error.message));
  process.exit(1);
});
