"use strict";

// WP-18 state mirror: fake session + fake clock only. The browser cache
// cases drive the real bridge-session helpers.

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { createMirror, OBSERVED_PROPERTIES, OBSERVE_ID_BASE } = require("../state-mirror");
const bridge = require("../../browser-extension/shared/bridge-session.js");

function makeFakeClock() {
  let t = 0;
  let nextId = 1;
  const timers = [];
  return {
    now: () => t,
    setTimeout: (fn, ms) => {
      const id = nextId++;
      timers.push({ id, at: t + ms, fn });
      return id;
    },
    clearTimeout: (id) => {
      const index = timers.findIndex((timer) => timer.id === id);
      if (index >= 0) timers.splice(index, 1);
    },
    advance(ms) {
      const end = t + ms;
      for (;;) {
        timers.sort((a, b) => a.at - b.at || a.id - b.id);
        const due = timers[0];
        if (!due || due.at > end) break;
        timers.shift();
        t = due.at;
        due.fn();
      }
      t = end;
    },
    pending: () => timers.length,
  };
}

class FakeMirrorSession {
  constructor(values = {}) {
    this.values = {
      "time-pos": 1.0,
      duration: 60,
      pause: false,
      seeking: false,
      "paused-for-cache": false,
      speed: 1,
      mute: false,
      volume: 50,
      aid: 1,
      sid: "no",
      vid: 1,
      height: 720,
      seekable: true,
      "track-list": [],
      ...values,
    };
    this.listeners = new Map();
    this.offCalls = 0;
    this.sent = [];
    this.observed = [];
    this.getDelay = null;
  }
  onEvent(name, fn) {
    if (!this.listeners.has(name)) this.listeners.set(name, new Set());
    this.listeners.get(name).add(fn);
    return () => {
      this.offCalls++;
      this.listeners.get(name)?.delete(fn);
    };
  }
  listenerCount() {
    let total = 0;
    for (const set of this.listeners.values()) total += set.size;
    return total;
  }
  async batchSend(commands) {
    this.sent.push(...commands);
    if (commands[0] && commands[0][0] === "observe_property") {
      this.observed = commands.map((c) => c[2]);
      return commands.map(() => ({ error: "success", data: null }));
    }
    const replies = commands.map((c) => ({ error: "success", data: this.values[c[1]] }));
    if (this.getDelay) {
      const pending = this.getDelay;
      this.getDelay = null;
      return pending.promise.then(() => replies);
    }
    return replies;
  }
  async send(command) {
    this.sent.push(command);
    return { error: "success", data: null };
  }
  fire(prop, data) {
    const index = OBSERVED_PROPERTIES.findIndex(([name]) => name === prop);
    const message = { id: OBSERVE_ID_BASE + index, name: prop, data };
    for (const fn of [...(this.listeners.get("property-change") || [])]) fn(message);
  }
}

function makeMirror(sessionValues = {}, scopeExtra = {}) {
  const session = new FakeMirrorSession(sessionValues);
  const clock = makeFakeClock();
  const frames = [];
  const mirror = createMirror({
    session,
    launchId: "launch-1",
    attemptId: "att-1",
    epoch: 1,
    ...scopeExtra,
  }, (frame) => { frames.push(frame); return true; }, clock);
  return { session, clock, frames, mirror };
}

const states = (frames) => frames.map((f) => f.state);

describe("state mirror", () => {
  it("one hundred advancing updates yield at most four periodic snapshots per second", async () => {
    const { session, clock, frames, mirror } = makeMirror();
    assert.equal(await mirror.start(), true);
    assert.equal(frames.length, 1, "initial snapshot on first readiness");
    assert.deepEqual(session.observed, OBSERVED_PROPERTIES.map(([name]) => name),
      "fourteen properties observed in contract order");
    let pos = 1.0;
    for (let i = 0; i < 100; i++) {
      clock.advance(10);
      pos += 0.01;
      session.fire("time-pos", pos);
    }
    const snaps = states(frames);
    assert.ok(snaps.length <= 5,
      "initial plus at most four periodic snapshots in the second, got " + snaps.length);
    assert.equal(snaps[0].seq, 1);
    assert.equal(snaps[0].revision, 1);
    for (let i = 1; i < snaps.length; i++) {
      assert.ok(snaps[i].seq > snaps[i - 1].seq, "seq strictly increases");
      assert.ok(snaps[i].position > snaps[i - 1].position, "positions advance");
    }
    mirror.close();
  });

  it("paused heartbeat remains bounded", async () => {
    const { session, clock, frames, mirror } = makeMirror({ pause: true });
    assert.equal(await mirror.start(), true);
    clock.advance(10000);
    let snaps = states(frames);
    assert.ok(snaps.length <= 6,
      "initial plus at most one heartbeat per 2 s, got " + snaps.length);
    assert.ok(snaps.every((s) => s.paused === true));
    assert.ok(snaps.every((s) => s.revision === 1), "heartbeats never churn revision");
    const before = snaps.length;
    for (let i = 0; i < 10; i++) session.fire("time-pos", 1.0 + i * 0.01);
    clock.advance(2000);
    snaps = states(frames);
    assert.equal(snaps.length, before + 1, "paused time-pos chatter stays heartbeat-only");
    mirror.close();
  });

  it("a higher sequence from a former epoch is discarded", () => {
    const msg = (epoch, seq) => ({
      event: "bridge-state",
      launchId: "launch-1",
      state: { launchId: "launch-1", epoch, seq, revision: 1, phase: "playing", position: seq },
    });
    let cache = bridge.acceptStateSnapshot(null, msg(1, 100), 1000);
    assert.equal(cache.seq, 100);
    cache = bridge.acceptStateSnapshot(cache, msg(2, 1), 1001);
    assert.equal(cache.epoch, 2, "a newer epoch resets the sequence space");
    const kept = bridge.acceptStateSnapshot(cache, msg(1, 9999), 1002);
    assert.equal(kept, cache, "former epoch loses even with a higher seq");
    const staleSeq = bridge.acceptStateSnapshot(cache, msg(2, 1), 1003);
    assert.equal(staleSeq, cache, "same-epoch non-increasing seq is discarded");
    const fresh = bridge.acceptStateSnapshot(cache, msg(2, 2), 1004);
    assert.notEqual(fresh, cache);
    assert.equal(fresh.seq, 2);
    // Extrapolation is UI-only, bounded, and never for paused/seeking.
    const playing = { ...cache, state: { ...cache.state, paused: false, seeking: false, phase: "playing", position: 10, rate: 2, duration: 60 }, receivedAt: 1000 };
    assert.equal(bridge.extrapolateStatePosition(playing, 1400), 10.8);
    assert.equal(bridge.extrapolateStatePosition(playing, 9999), 10,
      "no extrapolation beyond 500 ms");
  });

  it("an old command reply cannot roll back a newer observation", async () => {
    const { session, frames, mirror } = makeMirror();
    let releaseGet;
    session.getDelay = { promise: new Promise((resolve) => { releaseGet = resolve; }) };
    const started = mirror.start();
    await new Promise((resolve) => setTimeout(resolve, 0));
    session.fire("time-pos", 42.5);
    session.fire("pause", true);
    releaseGet();
    assert.equal(await started, true);
    assert.equal(mirror.read().position, 42.5,
      "the observe update wins over the stale batched get reply");
    assert.equal(mirror.read().paused, true);
    assert.equal(states(frames).at(-1).position, 42.5);
    mirror.close();
  });

  it("dispose unregisters all fourteen properties", async () => {
    const { session, clock, mirror } = makeMirror({ pause: true });
    assert.equal(await mirror.start(), true);
    assert.equal(session.listenerCount(), 14);
    mirror.close();
    assert.equal(session.offCalls, 14, "every property-change listener removed");
    assert.equal(session.listenerCount(), 0);
    const unobserved = session.sent.filter((c) => c[0] === "unobserve_property");
    assert.equal(unobserved.length, 14);
    assert.deepEqual(unobserved.map((c) => c[1]),
      OBSERVED_PROPERTIES.map((_, i) => OBSERVE_ID_BASE + i));
    assert.equal(clock.pending(), 0, "no timers survive disposal");
    assert.equal(mirror.read().phase, "detached");
  });
});
