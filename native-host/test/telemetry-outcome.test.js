"use strict";

// Ground-truth telemetry: stream-controller.lua reports the track it actually
// selected and the height it really rendered, so the bandit learns audioOk from
// evidence instead of inferring it from the plan. The bounded telemetry log must
// never contain a URL, header, cookie or token.

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { launchPlanned, appendLaunchTelemetry } = require("../index");
const strategy = require("../origin-strategy");

class FakeChild extends EventEmitter {
  constructor(pid = 5150) {
    super();
    this.pid = pid;
    this.stdout = new EventEmitter();
    this.stderr = new EventEmitter();
    this.killed = false;
  }
  kill() { this.killed = true; }
}

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "enhanced-mpv-telemetry-"));
}

function ladderEntry(overrides = {}) {
  return {
    url: "http://127.0.0.1:9000/video/index.m3u8",
    kind: "hls-media",
    headers: { Referer: "http://127.0.0.1:9000/watch" },
    height: 1080,
    audioFiles: [{
      url: "http://127.0.0.1:9000/audio/index.m3u8",
      headers: { Referer: "http://127.0.0.1:9000/watch" },
    }],
    ...overrides,
  };
}

function baseDeps(child, overrides = {}) {
  return {
    findMpv: () => "C:/mpv/mpv.exe",
    spawn: () => child,
    sendIpc: async (command) => ({
      error: "success",
      data: command[0] === "get_property" ? 0 : null,
    }),
    allowLoopback: true,
    launchThin: async () => ({ ok: false, error: "unused", code: "NOPE" }),
    ipcWaitMs: 50,
    hlsDurationWaitMs: 50,
    pollMs: 60,
    noFrameTimeoutMs: 4000,
    retireTimeoutMs: 10,
    ...overrides,
  };
}

function marker(payload) {
  return Buffer.from("ENHANCED_EVENT " + JSON.stringify(payload) + "\n");
}

async function until(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("condition not met in time");
}

describe("ground-truth telemetry", () => {
  it("penalizes audioOk when the player reports aid=no and no samplerate", async () => {
    const dir = tempDir();
    const telemetryPath = path.join(dir, "launch-telemetry.jsonl");
    const recorded = [];
    const emitted = [];
    const child = new FakeChild();
    try {
      const pending = launchPlanned({
        allowLoopback: true,
        ladder: [ladderEntry()],
        intent: { candidates: [], nowPlaying: { height: 1080 } },
        prefs: { maxHeight: 1080 },
      }, (event) => emitted.push(event), baseDeps(child, {
        telemetryPath,
        originStrategy: {
          recordOutcome: (hostname, arm, outcome) => recorded.push({ hostname, arm, outcome }),
        },
      }));
      await until(() => emitted.some((event) => event.event === "started"));

      child.stdout.emit("data", marker({ event: "first-frame", ms: 420 }));
      child.stdout.emit("data", marker({
        event: "telemetry", aid: "no", samplerate: 0, width: 1920, height: 800, firstFrameMs: 420,
      }));
      child.emit("exit", 0);
      await pending;

      assert.equal(recorded.length, 1, "one outcome per launch");
      const outcome = recorded[0].outcome;
      assert.equal(outcome.firstFrame, true);
      assert.equal(outcome.audioOk, false, "silence with an expected audio track is a miss");
      assert.equal(outcome.actualHeight, 800);
      assert.equal(outcome.targetHeight, 1080);
      assert.equal(outcome.failoverCount, 0);
      assert.equal(outcome.playerArchetype, "unknown");
      assert.equal(outcome.cdnArchetype, "generic-hls");
      assert.ok(strategy.rewardFor({ ...outcome, audioOk: false }) <
        strategy.rewardFor({ ...outcome, audioOk: true }),
        "the bandit reward must reflect the audio miss");

      const text = fs.readFileSync(telemetryPath, "utf8");
      const lines = text.split("\n").filter(Boolean);
      assert.equal(lines.length, 1, "one anonymized record");
      const record = JSON.parse(lines[0]);
      assert.equal(record.firstFrame, true);
      assert.equal(record.audioOk, false);
      assert.equal(record.heightRatio, Math.round((800 / 1080) * 1000) / 1000);
      for (const forbidden of ["http", "://", "cookie", "authorization", "token", "sig=",
        "127.0.0.1", "referer", "watch"]) {
        assert.equal(text.toLowerCase().includes(forbidden), false, "telemetry leaked " + forbidden);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("credits a selected audio track without a planned external audio file", async () => {
    const dir = tempDir();
    const recorded = [];
    const emitted = [];
    const child = new FakeChild();
    try {
      const pending = launchPlanned({
        allowLoopback: true,
        ladder: [ladderEntry({ audioFiles: [] })],
        intent: { candidates: [], nowPlaying: { height: 720 } },
        prefs: { maxHeight: 720 },
      }, (event) => emitted.push(event), baseDeps(child, {
        telemetryPath: path.join(dir, "launch-telemetry.jsonl"),
        originStrategy: {
          recordOutcome: (hostname, arm, outcome) => recorded.push({ hostname, arm, outcome }),
        },
      }));
      await until(() => emitted.some((event) => event.event === "started"));

      child.stdout.emit("data", marker({ event: "first-frame", ms: 300 }));
      child.stdout.emit("data", marker({
        event: "telemetry", aid: "1", samplerate: 48000, width: 1280, height: 720, firstFrameMs: 300,
      }));
      child.emit("exit", 0);
      await pending;

      assert.equal(recorded[0].outcome.audioOk, true, "the selected track and sample rate establish audio playback");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("writes nothing unless the host opted in", () => {
    const dir = tempDir();
    try {
      assert.equal(appendLaunchTelemetry({ firstFrame: true }, { configDir: () => dir }), null);
      assert.equal(fs.existsSync(path.join(dir, "launch-telemetry.jsonl")), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps the log bounded to 2000 records", () => {
    const dir = tempDir();
    const target = path.join(dir, "launch-telemetry.jsonl");
    try {
      const seeded = Array.from({ length: 2005 }, (_, index) => JSON.stringify({ index })).join("\n");
      fs.writeFileSync(target, seeded + "\n");
      appendLaunchTelemetry({ firstFrame: true }, { telemetryPath: target });
      const lines = fs.readFileSync(target, "utf8").split("\n").filter(Boolean);
      assert.equal(lines.length, 2000);
      assert.equal(JSON.parse(lines[1999]).firstFrame, true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
