// Live check for Card S5: a prepared plan is decided from cache, an unprepared
// click still decides inside the 400 ms probe race, and neither the prepare
// cache nor the host log holds headers or URLs.
//
// It uses the local fixture server and the real host code path but never
// spawns mpv (findMpv is stubbed to null), so no window opens. A throwaway
// config dir is used; the installed ~/.enhanced-mpv state is untouched.
//
// Usage: node scripts/live/stream-prepare-check.js

"use strict";

const fs = require("fs");
const net = require("net");
const os = require("os");
const path = require("path");
const { start, stop } = require("../fixtures/server");
const prepareCache = require("../../native-host/prepare-cache");
const { launchPlanned } = require("../../native-host/index");

function readDecision(logFile) {
  const lines = fs.readFileSync(logFile, "utf8").split("\n").filter((line) => line.includes("plan decision"));
  if (!lines.length) throw new Error("no plan decision line in " + logFile);
  const line = lines[lines.length - 1];
  return {
    line,
    source: /source=(\w+)/.exec(line)[1],
    ms: Number(/decision_ms=(\d+)/.exec(line)[1]),
  };
}

// A loopback stream that answers after `delayMs`. It stands in for a real
// remote probe so the unprepared click pays a measurable probe time while the
// prepared click does not touch the network at all.
function startSlowServer(delayMs) {
  return new Promise((resolve) => {
    const server = net.createServer((socket) => {
      socket.on("error", () => {});
      socket.once("data", () => {
        setTimeout(() => {
          const body = "#EXTM3U\n#EXT-X-ENDLIST\n";
          socket.end("HTTP/1.1 200 OK\r\nContent-Type: application/vnd.apple.mpegurl\r\nContent-Length: " +
            body.length + "\r\nConnection: close\r\n\r\n" + body);
        }, delayMs).unref?.();
      });
    });
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

function slowCandidate(server) {
  const port = server.address().port;
  return { url: "http://127.0.0.1:" + port + "/slow.m3u8", kind: "hls", headers: {} };
}

function messageFor(fixture, slow) {
  return {
    action: "launchPlan",
    allowLoopback: true,
    intent: {
      pageUrl: fixture.appOrigin + "/watch",
      currentTime: 0,
      candidates: [
        slow,
        { url: fixture.urls.master, kind: "hls-master", headers: { Referer: fixture.appOrigin + "/", Cookie: "sid=fixture-secret" } },
        { url: fixture.urls.mp4, kind: "mp4", headers: { Referer: fixture.appOrigin + "/" } },
      ],
    },
    prefs: { maxHeight: 180 },
  };
}

async function main() {
  const fixture = await start();
  const slow = await startSlowServer(250);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "enhanced-mpv-s5-"));
  const cacheDir = path.join(root, "prepare");
  const logFile = path.join(root, "last-launch.log");
  const prevConfig = process.env.ENHANCED_MPV_CONFIG_DIR;
  process.env.ENHANCED_MPV_CONFIG_DIR = root;
  try {
    const msg = messageFor(fixture, slowCandidate(slow));
    const prepared = await prepareCache.prepareIntent(msg.intent, msg.prefs, { cacheDir });
    if (!prepared.prepared) throw new Error("prepare wrote no entries");
    const cacheText = fs.readdirSync(cacheDir)
      .map((name) => fs.readFileSync(path.join(cacheDir, name), "utf8"))
      .join("\n");
    const withPrepare = await launchPlanned(msg, () => {}, {
      findMpv: () => null,
      prepareOptions: { cacheDir },
    });
    const preparedDecision = readDecision(logFile);
    if (!withPrepare.events.some((event) => event && event.event === "planned" && event.primary)) {
      throw new Error("prepared launch did not emit a planned primary");
    }

    fs.rmSync(cacheDir, { recursive: true, force: true });
    fs.rmSync(logFile, { force: true });
    await launchPlanned(msg, () => {}, { findMpv: () => null });
    const probeDecision = readDecision(logFile);
    const logText = fs.readFileSync(logFile, "utf8");
    const leaks = ["Cookie", "Authorization", "Referer", "sid=", "http://", "https://"]
      .filter((needle) => (cacheText + logText).includes(needle));

    console.log("prepare entries: " + prepared.prepared + " (playable " + prepared.playable + ")");
    console.log("with prepare:    " + preparedDecision.line);
    console.log("without prepare: " + probeDecision.line);
    console.log("cache bytes:     " + cacheText.length);
    console.log("secret leaks:    " + (leaks.length ? leaks.join(", ") : "none"));
    if (preparedDecision.ms >= 50) throw new Error("prepared decision took " + preparedDecision.ms + " ms");
    if (probeDecision.ms < 200) throw new Error("probe decision was too fast to compare: " + probeDecision.ms + " ms");
    if (probeDecision.ms >= 400) throw new Error("unprepared decision exceeded the 400 ms budget: " + probeDecision.ms + " ms");
    if (leaks.length) throw new Error("cache/log contain " + leaks.join(", "));
  } finally {
    if (prevConfig === undefined) delete process.env.ENHANCED_MPV_CONFIG_DIR;
    else process.env.ENHANCED_MPV_CONFIG_DIR = prevConfig;
    fs.rmSync(root, { recursive: true, force: true });
    await new Promise((resolve) => slow.close(resolve));
    await stop(fixture);
  }
}

main().catch((error) => {
  console.error(String((error && error.message) || error));
  process.exit(1);
});
