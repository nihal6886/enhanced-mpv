"use strict";

// The telemetry record says why the first rung failed, so slow or failed
// launches can be attributed from launch-telemetry.jsonl. Labels only: a free
// text reason that could carry a URL must collapse to "other".

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { EventEmitter } = require("events");
const { sanitizeTelemetryLabel, launchPlanned } = require("../index");
const { summarizeTelemetry } = require("../../scripts/live/summarize-launch-data");

class FakeChild extends EventEmitter {
  constructor() {
    super();
    this.pid = 5151;
    this.stdout = new EventEmitter();
    this.stderr = new EventEmitter();
  }
  kill() { this.emit("exit", null); }
}

test("sanitizeTelemetryLabel keeps short labels and collapses anything else", () => {
  assert.equal(sanitizeTelemetryLabel("pre-load-stall"), "pre-load-stall");
  assert.equal(sanitizeTelemetryLabel("No Frame"), "no frame");
  assert.equal(sanitizeTelemetryLabel("exit 1"), "exit 1");
  assert.equal(sanitizeTelemetryLabel("hls-master"), "hls-master");
  assert.equal(sanitizeTelemetryLabel("failed to open https://cdn.example/a.m3u8?token=abc"), "other");
  assert.equal(sanitizeTelemetryLabel("https://cdn.example/a"), "other");
  assert.equal(sanitizeTelemetryLabel("x".repeat(80)), "other");
  assert.equal(sanitizeTelemetryLabel(""), "");
  assert.equal(sanitizeTelemetryLabel(undefined), "");
  assert.equal(sanitizeTelemetryLabel(403), "");
});

async function recordLaunch({ drive, early, rungs = 1, sendIpc, deps: extraDeps }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "enhanced-mpv-attribution-"));
  const telemetryPath = path.join(dir, "launch-telemetry.jsonl");
  const events = [];
  const logged = [];
  try {
    const child = new FakeChild();
    const marker = (event) => child.stdout.emit("data", Buffer.from("ENHANCED_EVENT " + JSON.stringify(event) + "\n"));
    const log = (line) => child.stderr.emit("data", Buffer.from(line));
    const io = { child, marker, log };
    const result = await launchPlanned({
      allowLoopback: true,
      ladder: Array.from({ length: rungs }, (_, index) => ({
        url: "http://127.0.0.1:9000/video/" + index + ".m3u8",
        kind: "hls-media",
        headers: { Referer: "http://127.0.0.1:9000/watch" },
        height: 1080,
      })),
      intent: { candidates: [], nowPlaying: { height: 1080 } },
      prefs: {},
    }, (event) => {
      events.push(event);
      if (drive && event.event === "started") queueMicrotask(() => drive(io));
    }, {
      findMpv: () => "C:/mpv/mpv.exe",
      spawn: () => {
        if (early) queueMicrotask(() => early(io));
        return child;
      },
      killPid: () => child.kill(),
      isProcessAlive: () => true,
      sendIpc: sendIpc || (async (command) => ({ error: "success", data: command[0] === "get_property" ? 0 : null })),
      allowLoopback: true,
      launchThin: async () => ({ ok: false, error: "unused", code: "NOPE" }),
      ipcWaitMs: 50,
      hlsDurationWaitMs: 50,
      pollMs: 60,
      noFrameTimeoutMs: 100,
      retireTimeoutMs: 10,
      registryFile: path.join(dir, "players.json"),
      telemetryPath,
      appendLaunchLog: (line) => logged.push(line),
      ...(extraDeps || {}),
    });
    const text = fs.readFileSync(telemetryPath, "utf8");
    const rows = text.trim().split("\n");
    assert.equal(rows.length, 1);
    for (const forbidden of ["://", "127.0.0.1", "referer", "watch", "[ffmpeg]"]) {
      assert.equal(text.toLowerCase().includes(forbidden), false, "telemetry leaked " + forbidden);
    }
    assert.equal(JSON.parse(rows[0]).primaryKind, "hls-media");
    return { result, record: JSON.parse(rows[0]), events, logged };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("no-frame timeout and exit before the first frame have bounded reasons and unknown status", async () => {
  for (const [reason, drive] of [["timeout", null], ["exit-before-frame", ({ child }) => child.emit("exit", 0)]]) {
    const { result, record } = await recordLaunch({ drive });
    assert.equal(result.ok, false);
    assert.equal(record.firstFrame, false);
    assert.equal(record.firstFrameMs, 0);
    assert.equal(record.firstFailReason, reason);
    assert.equal(record.firstFailStatus, 0);
  }
});

test("the rung HTTP status survives an exit with an unterminated log line", async () => {
  const { record } = await recordLaunch({
    drive({ child, log }) {
      log("[ffmpeg] HTTP error 403");
      child.emit("exit", 1);
    },
  });
  assert.equal(record.firstFrameMs, 0);
  assert.equal(record.firstFailReason, "http-error");
  assert.equal(record.firstFailStatus, 403);
});

test("a later rung's HTTP status never replaces the first failure or fills in its missing status", async () => {
  for (const status of [0, 403]) {
    const { record } = await recordLaunch({
      rungs: 3,
      early({ child, marker, log }) {
        if (status) log("[ffmpeg] HTTP error 403\n");
        marker({ event: "failover", from: 0, to: 1, reason: "pre-load-stall" });
        log("[ffmpeg] HTTP error 404\n");
        marker({ event: "failover", from: 1, to: 2, reason: "loading failed" });
        log("[ffmpeg] HTTP error 503\n");
        child.emit("exit", 1);
      },
    });
    assert.equal(record.firstFrameMs, 0);
    assert.equal(record.failoverCount, 2);
    assert.equal(record.firstFailReason, "pre-load-stall");
    assert.equal(record.firstFailStatus, status);
  }
});

test("a rendered fallback preserves the primary miss and has a nonzero first-frame time", async () => {
  const { result, record } = await recordLaunch({
    rungs: 2,
    drive({ child, marker, log }) {
      log("[ffmpeg] HTTP error 404\n");
      marker({ event: "failover", from: 0, to: 1, reason: "loading failed" });
      marker({ event: "first-frame" });
      child.emit("exit", 0);
    },
  });
  assert.equal(result.ok, true);
  assert.equal(record.firstFrame, false);
  assert.ok(record.firstFrameMs > 0);
  assert.equal(record.failoverCount, 1);
  assert.equal(record.firstFailReason, "http-error");
  assert.equal(record.firstFailStatus, 404);
});

test("the summarizer keeps historical rows and groups only bounded no-frame attribution", () => {
  const summary = summarizeTelemetry([
    { firstFrame: true, firstFrameMs: 500, failoverCount: 0, arm: "synthesized-master" },
    { firstFrame: true, firstFrameMs: 700, failoverCount: 0, primaryKind: "hls-synthesized" },
    { firstFrame: true, firstFrameMs: 600, primaryKind: "hls-synthesized" },
    { firstFrame: false, firstFrameMs: 900, failoverCount: 1, primaryKind: "hls-synthesized",
      firstFailReason: "http-error", firstFailStatus: 401 },
    { firstFrame: false, firstFrameMs: 0 },
    { firstFrame: false, firstFrameMs: 0, firstFailReason: "exit 1" },
    { firstFrame: false, firstFrameMs: 0, firstFailReason: "timeout", firstFailStatus: 0 },
    { firstFrame: false, firstFrameMs: 0, firstFailReason: "http-error", firstFailStatus: 403 },
    { firstFrame: false, firstFrameMs: 0, firstFailReason: "unclassified reason", firstFailStatus: 499 },
    { firstFrame: false, firstFrameMs: 0, firstFailReason: "other", firstFailStatus: 999 },
  ].map((row) => JSON.stringify(row)));
  assert.equal(summary.launches, 10);
  assert.equal(summary.primaryMiss, 7);
  assert.equal(summary.nothingRendered, 6);
  assert.equal(summary.timeToFrameMs.withFailover.n, 1);
  assert.deepEqual(summary.renderedSynthesizedNoFailover, { n: 2, median: 500, p95: 700 });
  assert.deepEqual(summary.nothingRenderedAttribution, {
    reasonKnown: 3,
    statusObserved: 2,
    byReason: { unknown: 1, "exit-before-frame": 1, timeout: 1, "http-error": 1, other: 2 },
    byStatus: { unknown: 4, 403: 1, other: 1 },
  });
});

test("termination attribution records exit, signal, elapsed and initiator without secrets", async () => {
  const { result, record, events, logged } = await recordLaunch({
    drive({ child, log }) {
      log("[ffmpeg] HTTP error 403 https://cdn.example.test/a.m3u8?token=SECRETTOKEN123\n");
      child.emit("exit", 2, "SIGTERM");
    },
  });
  assert.equal(result.ok, false);
  const failed = events.find((event) => event.event === "failed");
  assert.ok(failed?.launchId, "the failed event carries the launch id");
  assert.equal(record.launchId, failed.launchId);
  assert.equal(record.termination.exitCode, 2);
  assert.equal(record.termination.signal, "SIGTERM");
  assert.equal(record.termination.initiator, "mpv");
  assert.equal(record.termination.rungReason, "http-error");
  assert.ok(Number.isInteger(record.termination.elapsedMs) && record.termination.elapsedMs >= 0);
  assert.deepEqual(failed.termination, record.termination);
  assert.deepEqual(result.termination, record.termination);
  const surface = JSON.stringify({ record, events, logged, resultTermination: result.termination });
  for (const secret of ["SECRETTOKEN123", "cdn.example.test", "a.m3u8"]) {
    assert.equal(surface.includes(secret), false, "attribution leaked " + secret);
  }
  assert.ok(logged.some((line) => line.includes("planned ladder failed") &&
    line.includes("launchId=" + failed.launchId) && line.includes("initiator=mpv") &&
    line.includes("exit=2") && line.includes("signal=SIGTERM")),
    "the launch log carries the same sanitized attribution");
});

test("a stall timeout records the host stall initiator", async () => {
  const { record, events } = await recordLaunch({ drive: null });
  const failed = events.find((event) => event.event === "failed");
  assert.equal(failed?.termination?.initiator, "host-stall-timeout");
  assert.equal(failed.termination.rungReason, "timeout");
  assert.equal(record.termination.initiator, "host-stall-timeout");
  assert.equal(record.termination.exitCode, null, "the killed fake child reports no exit code");
});

test("a host idle quit records its initiator on the ended event", async () => {
  const { record, events } = await recordLaunch({
    rungs: 1,
    sendIpc: async (command) => ({
      error: "success",
      data: command[0] === "get_property" && command[1] === "idle-active" ? true : 0,
    }),
    deps: { idleQuitGraceMs: 50, pollMs: 20, noFrameTimeoutMs: 5000 },
    drive({ child, marker }) {
      marker({ event: "first-frame", ms: 10 });
      setTimeout(() => child.emit("exit", 0), 250);
    },
  });
  const ended = events.find((event) => event.event === "ended");
  assert.equal(ended?.termination?.initiator, "host-idle-quit");
  assert.equal(ended.termination.exitCode, 0);
  assert.equal(ended.termination.signal, null);
  assert.equal(record.termination.initiator, "host-idle-quit");
  assert.equal(record.launchId, ended.launchId);
});
