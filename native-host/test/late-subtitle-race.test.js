"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("events");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { handle, launchPlanned } = require("../index");
const { validateLaunchPlan } = require("../protocol");

class FakeChild extends EventEmitter {
  constructor(pid) {
    super();
    this.pid = pid;
    this.stdout = new EventEmitter();
    this.stderr = new EventEmitter();
  }
}

async function until(predicate, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("condition not met in time");
}

function createLateLaunch(t, options = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "empv-late-sub-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const child = new FakeChild(process.pid + 10000 + Math.floor(Math.random() * 10000));
  const writes = [];
  const emitted = [];
  const session = {
    closed: false,
    send(command) {
      writes.push(command);
      let data = null;
      if (command[0] === "get_property" && command[1] === "sid") data = "no";
      if (command[0] === "get_property" && command[1] === "track-list") data = [];
      return Promise.resolve({ error: "success", data });
    },
    async waitForFileLoadedEvent() { return true; },
    close() { this.closed = true; },
  };
  const video = "https://media.example.test/episode.m3u8";
  const pending = launchPlanned({
    intent: {
      tabId: 73,
      pageUrl: "https://player.example.test/watch",
      allowLateSubtitles: true,
      candidates: [{ url: video, kind: "hls-media", frameId: 4 }],
      subs: [],
    },
  }, (event) => emitted.push(event), {
    registryFile: path.join(directory, "players.json"),
    config: { keepWarm: false, subtitleLangs: "en", verifiedPrimary: false, verifySegmentFetch: false },
    findMpv: () => "mpv-test-double",
    spawn: () => child,
    ipcSession: session,
    buildPlan: async () => ({
      primary: { url: video, kind: "hls-media", headers: {} },
      fallbacks: options.fallbacks || [],
      subs: [],
      reasons: [],
    }),
    materializeSubtitles: async ({ subtitles }) => {
      options.materializedHeaders = subtitles[0]?.headers;
      return [path.join(os.tmpdir(), "late-caption-en.srt")];
    },
    allowLoopback: false,
    ipcWaitMs: 50,
    fileLoadedWaitMs: 100,
    noFrameTimeoutMs: 3000,
    retireTimeoutMs: 0,
    pollMs: 150,
    isProcessAlive: () => false,
  });
  return { child, emitted, options, pending, session, video, writes };
}

function attachRequest(started, overrides = {}) {
  return {
    action: "attachLateSubtitles",
    launchId: started.launchId,
    tabId: 73,
    frameId: 4,
    subtitles: [{
      url: "https://captions.example.test/en.vtt",
      language: "en",
      label: "English",
      kind: "subtitles",
      headers: { Referer: "https://player.example.test/watch", Origin: "https://player.example.test" },
    }],
    ...overrides,
  };
}

describe("late planned subtitle session", () => {
  it("attaches a late track once, keeps page headers, and rejects a mismatched frame", async (t) => {
    const fixture = createLateLaunch(t, {});
    try {
      await until(() => fixture.emitted.some((event) => event.event === "started"));
      const started = fixture.emitted.find((event) => event.event === "started");
      assert.equal(started.frameId, 4);

      const wrongFrame = await handle(attachRequest(started, { frameId: 5 }));
      assert.equal(wrongFrame.ok, false);

      const result = await handle(attachRequest(started));
      assert.deepEqual({ ok: result.ok, attached: result.attached }, { ok: true, attached: 1 });
      await until(() => fixture.writes.some((command) => command[0] === "sub-add"));
      assert.deepEqual(fixture.options.materializedHeaders, {
        Referer: "https://player.example.test/watch",
        Origin: "https://player.example.test",
      });
      assert.equal(fixture.writes.filter((command) => command[0] === "sub-add").length, 1);

      const duplicate = await handle(attachRequest(started));
      assert.equal(duplicate.attached, 0);
      assert.equal(fixture.writes.filter((command) => command[0] === "sub-add").length, 1);
    } finally {
      fixture.child.emit("exit", 0);
      await fixture.pending;
    }
  });

  it("cancels on an exact navigation request", async (t) => {
    const fixture = createLateLaunch(t, {});
    try {
      await until(() => fixture.emitted.some((event) => event.event === "started"));
      const started = fixture.emitted.find((event) => event.event === "started");
      const wrongTab = await handle({ action: "cancelLateSubtitles", launchId: started.launchId, tabId: 74, frameId: 4 });
      assert.equal(wrongTab.cancelled, false);
      const cancelled = await handle({ action: "cancelLateSubtitles", launchId: started.launchId, tabId: 73, frameId: 4 });
      assert.equal(cancelled.cancelled, true);
      assert.equal((await handle(attachRequest(started))).ok, false);
    } finally {
      fixture.child.emit("exit", 0);
      await fixture.pending;
    }
  });

  it("revokes the host-side attachment capability when mpv exits", async (t) => {
    const fixture = createLateLaunch(t, {});
    let started;
    try {
      await until(() => fixture.emitted.some((event) => event.event === "started"));
      started = fixture.emitted.find((event) => event.event === "started");
      fixture.child.emit("exit", 0);
      await fixture.pending;
      assert.equal((await handle(attachRequest(started))).ok, false);
    } finally {
      if (!fixture.session.closed) fixture.child.emit("exit", 0);
      await fixture.pending;
    }
  });

  it("cancels the late attachment capability as soon as the player fails over", async (t) => {
    const fixture = createLateLaunch(t, { fallbacks: [{ url: "https://media.example.test/backup.m3u8", kind: "hls-media", headers: {} }] });
    try {
      await until(() => fixture.emitted.some((event) => event.event === "started"));
      const started = fixture.emitted.find((event) => event.event === "started");
      fixture.child.stdout.emit("data", Buffer.from(
        'ENHANCED_EVENT {"event":"failover","from":0,"to":1,"reason":"http 403","position":0}\n'));
      await until(() => fixture.emitted.some((event) => event.event === "failover"));
      assert.equal((await handle(attachRequest(started))).ok, false);
    } finally {
      fixture.child.emit("exit", 0);
      await fixture.pending;
    }
  });

  it("validates late capture only for empty non-YouTube subtitle plans", () => {
    const base = {
      intent: {
        tabId: 73,
        pageUrl: "https://player.example.test/watch",
        allowLateSubtitles: true,
        candidates: [{ url: "https://media.example.test/video.m3u8", frameId: 4 }],
        subs: [],
      },
    };
    assert.equal(validateLaunchPlan(base).intent.allowLateSubtitles, true);
    assert.equal(validateLaunchPlan({ ...base, intent: { ...base.intent, pageUrl: "https://www.youtube.com/watch?v=abc" } })
      .intent.allowLateSubtitles, false);
    assert.equal(validateLaunchPlan({ ...base, intent: { ...base.intent, candidates: [
      { url: "https://r1.googlevideo.com/videoplayback", frameId: 4 },
    ] } }).intent.allowLateSubtitles, false);
    assert.equal(validateLaunchPlan({ ...base, intent: { ...base.intent, subs: [
      { url: "https://captions.example.test/en.vtt" },
    ] } }).intent.allowLateSubtitles, false);
  });
});
