"use strict";

// WP-19 transport controls: fake session + fake clock + mutable mirror
// snapshot. No real mpv is started.

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { createControls } = require("../player-control");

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
  };
}

class FakeControlSession {
  constructor(state, { mutate = true } = {}) {
    this.state = state;
    this.commands = [];
    this.mutate = mutate;
    this.holdSend = null;
  }
  async send(command) {
    this.commands.push(command);
    if (this.holdSend) {
      const hold = this.holdSend;
      this.holdSend = null;
      await hold;
    }
    const [op, prop, value] = command;
    if (op === "get_property") {
      const data = {
        pause: this.state.paused,
        mute: this.state.muted,
        speed: this.state.rate,
        volume: this.state.volume * 100,
        "time-pos": this.state.position,
      }[prop];
      return { error: "success", data };
    }
    if (!this.mutate) return { error: "success", data: null };
    if (op === "set_property") {
      if (prop === "pause") this.state.paused = value;
      else if (prop === "mute") this.state.muted = value;
      else if (prop === "speed") this.state.rate = value;
      else if (prop === "volume") this.state.volume = value / 100;
    } else if (op === "seek") {
      this.state.position = Number(prop);
      this.state.seeking = false;
    }
    return { error: "success", data: null };
  }
}

function makeControls({ snap = {}, mutate = true, feeder = false } = {}) {
  const clock = makeFakeClock();
  const state = {
    launchId: "launch-1", attemptId: "att-1", epoch: 1, seq: 1, revision: 1,
    phase: "playing", position: 1, duration: 60, paused: false, seeking: false,
    buffering: false, rate: 1, muted: false, volume: 0.5, aid: 1, sid: null,
    vid: 1, height: 720, seekable: true, tracks: [], choices: [],
    ...snap,
  };
  const session = new FakeControlSession(state, { mutate });
  let ownsFlag = true;
  const scope = {
    session,
    epoch: 1,
    feeder,
    attemptId: "att-1",
    launchId: "launch-1",
    owns: async () => ownsFlag,
  };
  const mirror = { read: () => ({ ...state }) };
  const controls = createControls({ scope, mirror, now: clock });
  return {
    clock, state, session, controls,
    setOwns: (value) => { ownsFlag = value; },
  };
}

const msg = (requestId, op, value, over = {}) => ({
  requestId, revision: 1, epoch: 1, attemptId: "att-1", op, value, ...over,
});

async function settle(clock, promise) {
  let done = false;
  let value;
  promise.then((v) => { done = true; value = v; });
  for (let i = 0; i < 1000 && !done; i++) {
    clock.advance(10);
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.ok(done, "control settled within the fake-clock budget");
  return value;
}

describe("transport controls", () => {
  it("an IPC success without observed change returns NOT_CONFIRMED", async () => {
    const { clock, session, controls } = makeControls({ mutate: false });
    const result = await settle(clock, controls.apply(msg("r1", "pause", true)));
    assert.equal(result.ok, false);
    assert.equal(result.code, "NOT_CONFIRMED");
    assert.equal(result.data, null);
    assert.equal(session.commands.filter((c) => c[0] === "set_property").length, 1,
      "exactly one dispatch: a timeout never replays the send");
    controls.close();
  });

  it("a duplicate pause is sent once", async () => {
    const { clock, session, controls } = makeControls();
    const both = await settle(clock, Promise.all([
      controls.apply(msg("r1", "pause", true)),
      controls.apply(msg("r1", "pause", true)),
    ]));
    assert.deepEqual(both[0], both[1]);
    assert.equal(both[0].ok, true);
    assert.equal(both[0].code, "OK");
    assert.equal(both[0].data.state.paused, true);
    assert.equal(session.commands.filter((c) => c[0] === "set_property" && c[1] === "pause").length, 1,
      "the equal duplicate joins the pending apply instead of re-sending");
    const again = await controls.apply(msg("r1", "pause", true));
    assert.deepEqual(again, both[0], "the settled original R is returned from cache");
    const clash = await controls.apply(msg("r1", "pause", false));
    assert.equal(clash.code, "BAD_MESSAGE", "different payload for the same ID is rejected");
    controls.close();
  });

  it("three pending seeks produce one last absolute seek", async () => {
    const { clock, session, controls } = makeControls();
    let releasePause;
    session.holdSend = new Promise((resolve) => { releasePause = resolve; });
    const pausePromise = controls.apply(msg("r0", "pause", true));
    const seek1 = controls.apply(msg("s1", "position", 5));
    const seek2 = controls.apply(msg("s2", "position", 6));
    const seek3 = controls.apply(msg("s3", "position", 7));
    releasePause();
    const [pauseResult, r1, r2, r3] = await settle(clock,
      Promise.all([pausePromise, seek1, seek2, seek3]));
    assert.equal(pauseResult.ok, true);
    assert.equal(r1.code, "SUPERSEDED");
    assert.equal(r2.code, "SUPERSEDED");
    assert.equal(r3.ok, true);
    const seeks = session.commands.filter((c) => c[0] === "seek");
    assert.equal(seeks.length, 1, "exactly one absolute seek is dispatched");
    assert.deepEqual(seeks[0], ["seek", "7", "absolute+exact"]);
    controls.close();
  });

  it("a wrong owner or page sender cannot mutate", async () => {
    const { session, controls } = makeControls();
    const wrongAttempt = await controls.apply(msg("r1", "pause", true, { attemptId: "att-other" }));
    assert.equal(wrongAttempt.code, "BAD_MESSAGE");
    const wrongEpoch = await controls.apply(msg("r2", "pause", true, { epoch: 99 }));
    assert.equal(wrongEpoch.code, "SUPERSEDED");
    assert.equal(session.commands.length, 0, "nothing reaches the session");
    controls.close();
  });

  it("a replacement during send rejects the old result", async () => {
    const { clock, session, controls, setOwns } = makeControls();
    let releaseSend;
    session.holdSend = new Promise((resolve) => { releaseSend = resolve; });
    const pending = controls.apply(msg("r1", "pause", true));
    await new Promise((resolve) => setImmediate(resolve));
    setOwns(false);
    releaseSend();
    const result = await settle(clock, pending);
    assert.equal(result.ok, false);
    assert.equal(result.code, "SUPERSEDED",
      "ownership changed during send: the old result is rejected, not confirmed");
    controls.close();
  });

  it("stale revision, feeder seek and already-at-target verdicts", async () => {
    const stale = makeControls({ snap: { revision: 5 } });
    const conflict = await stale.controls.apply(msg("r1", "pause", true, { revision: 2 }));
    assert.equal(conflict.code, "CONFLICT");
    assert.equal(stale.session.commands.length, 0);
    stale.controls.close();

    const feeder = makeControls({ feeder: true });
    const unseekable = await settle(feeder.clock,
      feeder.controls.apply(msg("r9", "position", 10)));
    assert.equal(unseekable.code, "UNSEEKABLE");
    assert.equal(feeder.session.commands.filter((c) => c[0] === "seek").length, 0);
    feeder.controls.close();

    const settled = makeControls({ snap: { paused: true } });
    const already = await settle(settled.clock,
      settled.controls.apply(msg("r7", "pause", true)));
    assert.equal(already.ok, true, "already-at-target confirms by observation");
    assert.equal(already.data.state.paused, true);
    settled.controls.close();
  });
});
