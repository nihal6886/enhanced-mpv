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

class FakeChild extends EventEmitter {
  constructor() {
    super();
    this.pid = 5151;
    this.stdout = new EventEmitter();
    this.stderr = new EventEmitter();
  }
  kill() {}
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

test("the outcome record carries primaryKind, firstFailReason and firstFailStatus", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "index.js"), "utf8");
  const start = source.indexOf("const recordStrategyOutcome = ");
  const end = source.indexOf("appendLaunchTelemetry(record, deps);", start);
  assert.ok(start > 0 && end > start);
  const body = source.slice(start, end);
  assert.match(body, /primaryKind: sanitizeTelemetryLabel\(/);
  assert.match(body, /firstFailReason: sanitizeTelemetryLabel\(/);
  assert.match(body, /firstFailStatus: /);
});

test("a rung that never renders is recorded with its reason, kind and no URL", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "enhanced-mpv-attribution-"));
  const telemetryPath = path.join(dir, "launch-telemetry.jsonl");
  try {
    const child = new FakeChild();
    const result = await launchPlanned({
      allowLoopback: true,
      ladder: [{
        url: "http://127.0.0.1:9000/video/index.m3u8",
        kind: "hls-media",
        headers: { Referer: "http://127.0.0.1:9000/watch" },
        height: 1080,
      }],
      intent: { candidates: [], nowPlaying: { height: 1080 } },
      prefs: {},
    }, () => {}, {
      findMpv: () => "C:/mpv/mpv.exe",
      spawn: () => child,
      sendIpc: async (command) => ({ error: "success", data: command[0] === "get_property" ? 0 : null }),
      allowLoopback: true,
      launchThin: async () => ({ ok: false, error: "unused", code: "NOPE" }),
      ipcWaitMs: 50,
      hlsDurationWaitMs: 50,
      pollMs: 60,
      noFrameTimeoutMs: 150,
      retireTimeoutMs: 10,
      telemetryPath,
    });
    assert.equal(result.ok, false);
    const text = fs.readFileSync(telemetryPath, "utf8");
    const record = JSON.parse(text.split("\n").filter(Boolean)[0]);
    assert.equal(record.firstFrame, false);
    assert.equal(record.primaryKind, "hls-media");
    assert.equal(record.firstFailReason, "no frame");
    assert.equal(record.firstFailStatus, 0);
    for (const forbidden of ["http", "://", "127.0.0.1", "referer", "watch"]) {
      assert.equal(text.toLowerCase().includes(forbidden), false, "telemetry leaked " + forbidden);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
