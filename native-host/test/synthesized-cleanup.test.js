"use strict";

// Verified-Primary Contract: generated masters live in os.tmpdir() and must not
// outlive the player or the TTL. The prepare worker exits before its unref'd
// timer fires, so stale files are also swept when a worker/host starts.

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("events");
const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  launchPlanned,
  registerSynthesizedMasterCleanup,
  releaseSynthesizedMasters,
  cleanupSynthesizedMasters,
} = require("../index");
const { synthesizeMaster, sweepSynthesizedMasters } = require("../stream-plan");

class FakeChild extends EventEmitter {
  constructor(pid = 7788) {
    super();
    this.pid = pid;
    this.stdout = new EventEmitter();
    this.stderr = new EventEmitter();
    this.killed = false;
  }
  kill() { this.killed = true; }
}

async function until(predicate, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("condition not met in time");
}

function makeMaster(ttlMs = 60000) {
  const master = synthesizeMaster({
    url: "https://cdn.example.test/video.m3u8?token=video",
    kind: "hls-video-only",
    headers: {},
    audioFiles: [{ url: "https://cdn.example.test/audio.m3u8?token=audio", headers: {} }],
  }, { pageUrl: "https://page.example.test/watch" }, { synthesizedMasterTtlMs: ttlMs });
  assert.ok(master && fs.existsSync(master.localPath));
  return master;
}

describe("synthesized master cleanup", () => {
  it("only accepts os.tmpdir() masters and removes them on cleanup", () => {
    const master = makeMaster();
    // A same-named file outside the temp dir is never registered or deleted.
    // The repo itself can live under os.tmpdir() (CI checkouts), so derive a
    // directory that is guaranteed to be outside it.
    const tmpResolved = path.resolve(os.tmpdir());
    const homeResolved = path.resolve(os.homedir());
    const outsideDir = !homeResolved.startsWith(tmpResolved + path.sep) && homeResolved !== tmpResolved
      ? homeResolved
      : path.parse(tmpResolved).root;
    const outside = path.join(outsideDir, "enhanced-mpv-outside.m3u8");
    assert.equal(registerSynthesizedMasterCleanup(outside, 60000), "");
    assert.equal(fs.existsSync(outside), false);

    assert.equal(registerSynthesizedMasterCleanup(master.localPath, 60000), master.localPath);
    cleanupSynthesizedMasters();
    assert.equal(fs.existsSync(master.localPath), false);
  });

  it("removes a registered master after the configured TTL", async () => {
    const master = makeMaster();
    registerSynthesizedMasterCleanup(master.localPath, 30);
    assert.equal(fs.existsSync(master.localPath), true);
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(fs.existsSync(master.localPath), false);
  });

  it("removes a synthesized primary when its planned player exits", async () => {
    const master = makeMaster();
    const child = new FakeChild();
    const emitted = [];
    const pending = launchPlanned({
      allowLoopback: true,
      ladder: [{
        url: master.localPath,
        localPath: master.localPath,
        sourceUrl: "https://cdn.example.test/video.m3u8?token=video",
        kind: "hls-synthesized",
        headers: {},
      }],
    }, (event) => emitted.push(event), {
      config: { synthesizedMasterTtlMs: 60000 },
      findMpv: () => "C:/mpv/mpv.exe",
      spawn: () => child,
      sendIpc: async () => ({ error: "success", data: null }),
      allowLoopback: true,
      pollMs: 1000,
      noFrameTimeoutMs: 10000,
      retireTimeoutMs: 20,
      launchThin: async () => ({ ok: false, error: "unused", code: "NOPE" }),
    });
    await until(() => emitted.some((event) => event.event === "started"));
    assert.equal(fs.existsSync(master.localPath), true, "the player still needs the file");
    child.emit("exit", 0);
    await pending;
    assert.equal(fs.existsSync(master.localPath), false);
  });

  it("releases masters explicitly and sweeps only files past the TTL", () => {
    const fresh = makeMaster();
    const stale = makeMaster();
    releaseSynthesizedMasters(fresh.localPath);
    assert.equal(fs.existsSync(fresh.localPath), false);

    const old = new Date(Date.now() - 120000);
    fs.utimesSync(stale.localPath, old, old);
    const removed = sweepSynthesizedMasters({ synthesizedMasterTtlMs: 30000 });
    assert.ok(removed >= 1);
    assert.equal(fs.existsSync(stale.localPath), false);
  });
});
