"use strict";

// WP-20 track choices: fake session + fake clock + mutable mirror snapshot.

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { createControls } = require("../player-control");
const { projectTracks } = require("../track-choice");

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

class FakeTrackSession {
  constructor(state, { mutateAid = true } = {}) {
    this.state = state;
    this.commands = [];
    this.mutateAid = mutateAid;
  }
  async send(command) {
    this.commands.push(command);
    const [op, prop, value] = command;
    if (op === "get_property") {
      const data = {
        "audio-params/samplerate": this.state.samplerate ?? 48000,
      }[prop];
      return { error: "success", data };
    }
    if (op === "set_property") {
      if (prop === "aid" && this.mutateAid) this.state.aid = value === "no" ? null : value;
      else if (prop === "sid") this.state.sid = value === "no" ? null : value;
      else if (prop === "vid") {
        this.state.vid = value;
        this.state.height = this.state.heightByVid?.[value] ?? this.state.height;
      }
    }
    return { error: "success", data: null };
  }
}

function makeControls({ snap = {}, mutateAid = true } = {}) {
  const clock = makeFakeClock();
  const tracks = [
    { id: 1, kind: "audio", language: "en", height: null, selected: true, external: false },
    { id: 2, kind: "audio", language: "en", height: null, selected: false, external: false },
    { id: 3, kind: "audio", language: "es", height: null, selected: false, external: false },
    { id: 4, kind: "sub", language: "en", height: null, selected: false, external: true },
    { id: 1, kind: "video", language: "und", height: 180, selected: true, external: false },
    { id: 2, kind: "video", language: "und", height: 720, selected: false, external: false },
  ];
  const choices = [
    { id: 1, height: 180, aid: 1 },
    { id: 2, height: 720, aid: 1 },
  ];
  const state = {
    launchId: "launch-1", attemptId: "att-1", epoch: 1, seq: 1, revision: 1,
    phase: "playing", position: 1, duration: 60, paused: false, seeking: false,
    buffering: false, rate: 1, muted: false, volume: 0.5, aid: 1, sid: null,
    vid: 1, height: 180, seekable: true, samplerate: 48000,
    heightByVid: { 1: 180, 2: 720 },
    tracks, choices,
    ...snap,
  };
  const session = new FakeTrackSession(state, { mutateAid });
  const scope = {
    session,
    epoch: 1,
    feeder: false,
    attemptId: "att-1",
    launchId: "launch-1",
    owns: async () => true,
  };
  const mirror = { read: () => ({ ...state }) };
  const controls = createControls({ scope, mirror, now: clock });
  return { clock, state, session, controls };
}

const msg = (requestId, op, value, over = {}) => ({
  requestId, revision: 1, epoch: 1, attemptId: "att-1", op, value, ...over,
});

async function settle(clock, promise) {
  let done = false;
  let value;
  promise.then((v) => { done = true; value = v; });
  for (let i = 0; i < 2000 && !done; i++) {
    clock.advance(10);
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.ok(done, "control settled within the fake-clock budget");
  return value;
}

describe("track choices", () => {
  it("identical languages remain separately selectable", async () => {
    const projected = projectTracks([
      { id: 1, type: "audio", lang: "en", selected: true, external: false, title: "English A" },
      { id: 2, type: "audio", lang: "en", selected: false, external: false, title: "English B" },
      { id: 3, type: "audio", lang: "../../etc/passwd", selected: false, external: false },
      { id: 9, type: "video", lang: "und", selected: true, external: false, height: 720, title: "path/secret.mp4" },
    ], 1);
    const enAudio = projected.tracks.filter((t) => t.kind === "audio" && t.language === "en");
    assert.deepEqual(enAudio.map((t) => t.id), [1, 2],
      "duplicate languages stay distinct by id, selected first");
    assert.equal(projected.tracks.find((t) => t.id === 3).language, "und",
      "an invalid language code folds to und");
    assert.equal("title" in projected.tracks[enAudio[0].id - 1], false,
      "titles never survive projection");
    assert.deepEqual(projected.choices, [{ id: 9, height: 720, aid: 1 }]);

    const { clock, session, controls } = makeControls();
    const switched = await settle(clock, controls.apply(msg("a1", "audio", 2)));
    assert.equal(switched.ok, true);
    assert.equal(session.commands.filter((c) => c[1] === "aid").length, 1);
    assert.equal(session.commands.find((c) => c[1] === "aid")[2], 2);
    controls.close();
  });

  it("caption off persists across late attachments", async () => {
    const { clock, state, session, controls } = makeControls({ snap: { sid: 4 } });
    const off = await settle(clock, controls.apply(msg("c1", "caption", null)));
    assert.equal(off.ok, true);
    assert.equal(state.sid, null, "sid off is observed");
    const sidWrites = () => session.commands.filter((c) => c[1] === "sid").length;
    assert.equal(sidWrites(), 1);
    // The discrete sid change advanced the mirror revision; a late attach
    // carrying the pre-off revision cannot turn captions back on.
    state.revision = 2;
    const late = await controls.apply(msg("c2", "caption", 4, { revision: 1 }));
    assert.equal(late.code, "CONFLICT");
    assert.equal(sidWrites(), 1, "no corrective sid write after caption off");
    assert.equal(state.sid, null);
    controls.close();
  });

  it("unknown video ID never calls loadfile", async () => {
    const { clock, session, controls } = makeControls();
    const quality = await settle(clock, controls.apply(msg("q1", "quality", 999)));
    assert.equal(quality.ok, false);
    assert.equal(quality.code, "QUALITY_UNAVAILABLE");
    const audio = await settle(clock, controls.apply(msg("a9", "audio", 999)));
    assert.equal(audio.code, "TRACK_GONE");
    assert.equal(session.commands.filter((c) => c[0] === "loadfile").length, 0,
      "track operations never open a resource");
    assert.equal(session.commands.filter((c) => c[0] === "set_property").length, 0);
    controls.close();
  });

  it("changing height preserves paired audio and playback rate", async () => {
    const { clock, state, session, controls } = makeControls({
      snap: { aid: 2, rate: 1.25, vid: 1, height: 180 },
    });
    const result = await settle(clock, controls.apply(msg("q2", "quality", 2)));
    assert.equal(result.ok, true);
    assert.equal(state.vid, 2);
    assert.equal(state.height, 720);
    assert.equal(state.aid, 2, "paired audio selection is preserved");
    assert.equal(state.rate, 1.25, "playback rate is preserved");
    assert.deepEqual(session.commands.filter((c) => c[0] === "set_property"),
      [["set_property", "vid", 2]], "only vid is written");
    controls.close();
  });

  it("a manual menu change beats pending rollback", async () => {
    const { clock, state, session, controls } = makeControls({ mutateAid: false });
    const pending = controls.apply(msg("a5", "audio", 2));
    // The confirm window expires at 2000 ms; a manual menu switch to track 3
    // lands at 1900 ms, before any rollback restore may be sent.
    clock.setTimeout(() => { state.aid = 3; }, 1900);
    const result = await settle(clock, pending);
    assert.equal(result.ok, false);
    assert.equal(result.code, "TRACK_ROLLBACK");
    assert.equal(state.aid, 3, "the manual choice is never overwritten");
    assert.equal(session.commands.filter((c) => c[1] === "aid").length, 1,
      "no restore write after an intervening manual change");
    controls.close();
  });

  it("positional drift stays bounded while paused during a track switch", async () => {
    const { clock, state, controls } = makeControls({ snap: { paused: true, position: 12 } });
    const result = await settle(clock, controls.apply(msg("a7", "audio", 3)));
    assert.equal(result.ok, true);
    assert.equal(state.aid, 3);
    assert.ok(Math.abs(state.position - 12) <= 0.45,
      "paused switching does not move the playhead, got " + state.position);
    controls.close();
  });
});
