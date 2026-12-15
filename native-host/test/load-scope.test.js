"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { createLoadScope } = require("../load-scope");

class FakeSession {
  constructor() {
    this.load = { id: null, generation: 0, loaded: false };
    this.listeners = new Map();
    this.sent = [];
    this.waitCalls = 0;
    this.identityChecks = 0;
    this.lastWaitMs = null;
    this.closed = false;
  }
  currentLoad() { return { ...this.load }; }
  onEvent(name, fn) {
    if (!this.listeners.has(name)) this.listeners.set(name, new Set());
    this.listeners.get(name).add(fn);
    return () => this.listeners.get(name)?.delete(fn);
  }
  listenerCount() {
    let total = 0;
    for (const set of this.listeners.values()) total += set.size;
    return total;
  }
  emit(name, message = {}) {
    if (name === "start-file") {
      this.load = { id: message.playlist_entry_id ?? null, generation: this.load.generation + 1, loaded: false };
    } else if (name === "file-loaded") {
      const id = message.playlist_entry_id ?? this.load.id;
      this.load = { ...this.load, id, loaded: true };
    } else if (name === "end-file") {
      this.load = { id: null, generation: this.load.generation + 1, loaded: false };
    } else if (name === "close") {
      this.closed = true;
      this.load = { id: null, generation: this.load.generation, loaded: false };
    }
    for (const fn of [...(this.listeners.get(name) || [])]) fn(message);
  }
  matches(expected) {
    return this.load.loaded && (expected.entryId == null || expected.entryId === this.load.id);
  }
  async waitForFileLoadedEvent(ms, expected) {
    this.waitCalls++;
    this.lastWaitMs = ms;
    if (this.load.loaded) {
      // Late connect: scoped readiness confirms identity twice (the
      // playlist read inside pollLoadedEntry is the second check).
      this.identityChecks += 2;
      return this.matches(expected);
    }
    return new Promise((resolve) => {
      let off = () => {};
      const timer = setTimeout(() => { off(); resolve(false); }, ms);
      off = this.onEvent("file-loaded", () => {
        clearTimeout(timer);
        off();
        resolve(this.matches(expected));
      });
    });
  }
  async ownsFileLoad(expected) {
    return this.matches(expected);
  }
  async send(command) {
    this.sent.push(command);
    return { error: "success", data: null };
  }
}

const URL = "https://cdn.example.test/video.m3u8";

describe("load scope", () => {
  it("same path replacement cannot satisfy an old waiter", async () => {
    const session = new FakeSession();
    const scope = createLoadScope({ session, expected: { index: 0, url: URL } });
    const waiting = scope.loaded(1000);
    session.emit("start-file", { playlist_entry_id: 7 });
    session.emit("file-loaded", { playlist_entry_id: 7 });
    assert.equal(await waiting, true);
    assert.equal(await scope.owns(), true);
    session.emit("start-file", { playlist_entry_id: 8 });
    session.emit("file-loaded", { playlist_entry_id: 8 });
    assert.equal(scope.disposed, true, "the superseded scope cancels itself");
    assert.equal(await scope.owns(), false);
    await assert.rejects(scope.send(["sub-add", "x.srt"]), (err) => err.code === "LOAD_CHANGED");
    assert.equal(session.sent.length, 0, "no mutation reaches the replacement load");
  });

  it("late connect confirms the current entry twice", async () => {
    const session = new FakeSession();
    session.emit("start-file", { playlist_entry_id: 7 });
    session.emit("file-loaded", { playlist_entry_id: 7 });
    const scope = createLoadScope({ session, expected: { index: 0, url: URL } });
    assert.equal(await scope.loaded(100), true);
    assert.equal(session.lastWaitMs, 100);
    assert.ok(session.identityChecks >= 2, "identity is confirmed twice before trusting the load");
    assert.equal(await scope.owns(), true);
    scope.dispose();
  });

  it("three consumers share one load promise", async () => {
    const session = new FakeSession();
    const scope = createLoadScope({ session, expected: { index: 0, url: URL } });
    const first = scope.loaded(1000);
    const second = scope.loaded(1000);
    const third = scope.loaded(50);
    assert.equal(second, first);
    assert.equal(third, first);
    session.emit("start-file", { playlist_entry_id: 3 });
    session.emit("file-loaded", { playlist_entry_id: 3 });
    assert.deepEqual(await Promise.all([first, second, third]), [true, true, true]);
    assert.equal(session.waitCalls, 1, "one scoped wait serves every consumer");
    scope.dispose();
  });

  it("a seek clock starts after nine seconds of initialization", async () => {
    let now = 0;
    const session = new FakeSession();
    session.waitForFileLoadedEvent = async (ms) => {
      session.lastWaitMs = ms;
      now += ms;
      session.emit("start-file", { playlist_entry_id: 5 });
      session.emit("file-loaded", { playlist_entry_id: 5 });
      return true;
    };
    const scope = createLoadScope({ session, expected: { index: 0, url: URL }, now: () => now });
    const seekStartedAt = await scope.loaded(9000).then(() => now);
    assert.equal(session.lastWaitMs, 9000, "the primary load limit is preserved");
    assert.equal(seekStartedAt, 9000, "the seek clock starts only after loaded resolves");
    assert.equal(scope.loadedAt, 9000);
    scope.dispose();
  });

  it("dispose removes each listener and rejects stale commands", async () => {
    const session = new FakeSession();
    const before = session.listenerCount();
    const scope = createLoadScope({ session, expected: { index: 0, url: URL } });
    assert.ok(session.listenerCount() > before, "the scope subscribes to its session");
    let disposed = 0;
    scope.onDispose(() => { disposed++; });
    const waiting = scope.loaded(50);
    scope.dispose();
    scope.dispose();
    assert.equal(disposed, 1, "dispose callbacks run exactly once");
    assert.equal(await waiting, false, "a pending load resolves false on dispose");
    await new Promise((resolve) => setTimeout(resolve, 70));
    assert.equal(session.listenerCount(), before, "every scope listener is removed");
    await assert.rejects(scope.send(["seek", 10]), (err) => err.code === "LOAD_CHANGED");
    assert.equal(await scope.owns(), false);
  });

  it("an event-wait miss falls back to the poll guard and still attaches", async () => {
    const { attachThinSubtitles } = require("../index");
    const commands = [];
    const session = {
      closed: false,
      waitForFileLoadedEvent: async () => false,
      ownsFileLoad: async () => true,
      currentLoad: () => ({ id: 7, generation: 1, loaded: true }),
      onEvent: () => () => {},
      send: async (command) => { commands.push(command); return { error: "success", data: null }; },
    };
    let subAdded = false;
    const sendIpc = async (command) => {
      commands.push(command);
      if (command[0] === "sub-add") subAdded = true;
      if (command[1] === "track-list") {
        return { error: "success", data: subAdded
          ? [{ id: 1, type: "sub", external: true, selected: true }] : [] };
      }
      if (command[1] === "playlist") {
        return { error: "success", data: [{ id: 7, filename: URL, playing: true }] };
      }
      if (command[1] === "time-pos") return { error: "success", data: 12.5 };
      return { error: "success", data: null };
    };
    const attached = await attachThinSubtitles(
      ["media.en.srt"], "\\\\.\\pipe\\thin-test", { index: 0, url: URL },
      { ipcSession: session, sendIpc, fileLoadedWaitMs: 200 });
    assert.equal(attached, 1, "the legacy poll guard attaches after the scope miss");
    assert.ok(commands.some((command) => command[0] === "sub-add"),
      "the sidecar sub-add is issued through the fallback path");
  });

  it("a zero attach from the fast path falls back to the poll guard and still attaches", async () => {
    const { attachThinSubtitles } = require("../index");
    const commands = [];
    let currentLoadCalls = 0;
    const session = {
      closed: false,
      waitForFileLoadedEvent: async () => true,
      ownsFileLoad: async () => true,
      // loaded() and its internal owns() checks see loaded:true (the first
      // five reads); by the time attachSubtitleFiles asks canAttach, a
      // demuxer restart has cleared `loaded`, so scope.owns() refuses and
      // the fast path attaches zero sidecars.
      currentLoad: () => {
        currentLoadCalls++;
        return { id: 7, generation: 1, loaded: currentLoadCalls <= 5 };
      },
      onEvent: () => () => {},
      send: async (command) => { commands.push(command); return { error: "success", data: null }; },
    };
    let subAdded = false;
    const sendIpc = async (command) => {
      commands.push(command);
      if (command[0] === "sub-add") subAdded = true;
      if (command[1] === "track-list") {
        return { error: "success", data: subAdded
          ? [{ id: 1, type: "sub", external: true, selected: true }] : [] };
      }
      if (command[1] === "playlist") {
        return { error: "success", data: [{ id: 7, filename: URL, playing: true }] };
      }
      if (command[1] === "time-pos") return { error: "success", data: 12.5 };
      return { error: "success", data: null };
    };
    const attached = await attachThinSubtitles(
      ["media.en.srt"], "\\\\.\\pipe\\thin-test", { index: 0, url: URL },
      { ipcSession: session, sendIpc, fileLoadedWaitMs: 200 });
    assert.equal(attached, 1, "a zero-attach fast path is a miss, not a silent drop");
    assert.equal(commands.filter((command) => command[0] === "sub-add").length, 1,
      "only the legacy poll-guard leg issues the sidecar sub-add");
    assert.ok(currentLoadCalls > 5, "scope.owns() saw the cleared loaded flag");
  });

  it("a fast-path attach missing from track-list readback re-attaches through the poll guard", async () => {
    const { attachThinSubtitles } = require("../index");
    const commands = [];
    let trackListReads = 0;
    const session = {
      closed: false,
      waitForFileLoadedEvent: async () => true,
      ownsFileLoad: async () => true,
      currentLoad: () => ({ id: 7, generation: 1, loaded: true }),
      onEvent: () => () => {},
      send: async (command) => { commands.push(command); return { error: "success", data: null }; },
    };
    const sendIpc = async (command) => {
      commands.push(command);
      if (command[1] === "track-list") {
        trackListReads++;
        // The fast-path sub-add was accepted but a demuxer restart dropped
        // it: the first readback is empty, the poll-guard re-attach lands.
        return { error: "success", data: trackListReads > 1
          ? [{ id: 1, type: "sub", external: true, selected: true }] : [] };
      }
      if (command[1] === "playlist") {
        return { error: "success", data: [{ id: 7, filename: URL, playing: true }] };
      }
      if (command[1] === "time-pos") return { error: "success", data: 12.5 };
      return { error: "success", data: null };
    };
    const attached = await attachThinSubtitles(
      ["media.en.srt"], "\\\\.\\pipe\\thin-test", { index: 0, url: URL },
      { ipcSession: session, sendIpc, fileLoadedWaitMs: 200 });
    assert.equal(attached, 1, "the poll-guard re-attach is the reported count");
    assert.equal(commands.filter((command) => command[0] === "sub-add").length, 2,
      "one sub-add per leg: the dropped fast-path add and the verified re-attach");
    assert.equal(trackListReads, 2, "readback runs after each leg that attached");
  });
});
