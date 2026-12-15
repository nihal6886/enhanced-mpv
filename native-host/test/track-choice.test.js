"use strict";

// WP-20 track choices: fake session + fake clock + mutable mirror snapshot.

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { createControls } = require("../player-control");
const { projectTracks } = require("../track-choice");
const { createMirror, OBSERVED_PROPERTIES, OBSERVE_ID_BASE } = require("../state-mirror");
const { sanitizeEvent } = require("../protocol");
const bridge = require("../../browser-extension/shared/bridge-session.js");
const taxonomy = require("../../browser-extension/shared/player-taxonomy.js");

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

async function flushTicks(clock, steps = 3) {
  for (let i = 0; i < steps; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  void clock;
}

// WP-20 B2 harness: a real mirror + real controls over one fake mpv session.
// set_property vid is recorded but its property events are delivered by the
// test, so restart timing relative to the observed switch is controlled.
class PendingSession {
  constructor() {
    this.values = {
      "time-pos": 12, duration: 60, pause: true, seeking: false,
      "paused-for-cache": false, speed: 1, mute: false, volume: 50,
      aid: 1, sid: "no", vid: 1, height: 180, seekable: true,
    };
    this.values["track-list"] = this.trackListFor(1);
    this.listeners = new Map();
    this.sent = [];
  }
  trackListFor(selectedVid) {
    return [
      { id: 1, type: "audio", lang: "en", selected: true, external: false },
      { id: 1, type: "video", lang: "und", selected: selectedVid === 1, external: false, height: 180 },
      { id: 2, type: "video", lang: "und", selected: selectedVid === 2, external: false, height: 720 },
    ];
  }
  onEvent(name, fn) {
    if (!this.listeners.has(name)) this.listeners.set(name, new Set());
    this.listeners.get(name).add(fn);
    return () => { this.listeners.get(name)?.delete(fn); };
  }
  listenerCount(name) {
    return this.listeners.get(name)?.size || 0;
  }
  fire(name, message) {
    for (const fn of [...(this.listeners.get(name) || [])]) fn(message);
  }
  fireProperty(prop, data) {
    this.values[prop] = data;
    const index = OBSERVED_PROPERTIES.findIndex(([name]) => name === prop);
    this.fire("property-change", { id: OBSERVE_ID_BASE + index, name: prop, data });
  }
  deliverVid(vid) {
    this.fireProperty("vid", vid);
    this.fireProperty("track-list", this.trackListFor(vid));
  }
  fireRestart() {
    this.fire("playback-restart", { event: "playback-restart" });
  }
  async batchSend(commands) {
    this.sent.push(...commands);
    if (commands[0] && commands[0][0] === "observe_property") {
      return commands.map(() => ({ error: "success", data: null }));
    }
    return commands.map((c) => ({ error: "success", data: this.values[c[1]] }));
  }
  async send(command) {
    this.sent.push(command);
    const [op, prop, value] = command;
    if (op === "get_property") {
      const data = prop === "audio-params/samplerate" ? 48000 : this.values[prop];
      return { error: "success", data: data ?? null };
    }
    if (op === "set_property" && prop !== "vid") {
      this.fireProperty(prop, value);
    }
    return { error: "success", data: null };
  }
}

async function makePendingHarness() {
  const clock = makeFakeClock();
  const session = new PendingSession();
  const frames = [];
  const mirror = createMirror({
    session, launchId: "launch-1", attemptId: "att-1", epoch: 1, phase: "playing",
  }, (frame) => { frames.push(frame); return true; }, clock);
  assert.equal(await mirror.start(), true);
  const scope = {
    session, epoch: 1, feeder: false, attemptId: "att-1", launchId: "launch-1",
    owns: async () => true,
  };
  const controls = createControls({ scope, mirror, now: clock });
  return { clock, session, frames, mirror, controls };
}

// WP-20 B1 harness: the real background worker in a VM (pattern from
// bridge-view.test.js), launched against a silent fake native port.
function createWorkerHarness() {
  const file = path.join(__dirname, "..", "..", "browser-extension", "background.js");
  const noop = () => {};
  const emptyListener = { addListener: noop };
  const sessionStore = {};
  const localStore = {};
  const ports = [];
  const makePort = () => {
    const messageListeners = [];
    const posted = [];
    return {
      posted,
      onMessage: { addListener: (fn) => messageListeners.push(fn) },
      onDisconnect: { addListener: noop },
      postMessage: (msg) => {
        posted.push(msg);
        if (msg && msg.action === "bridgeHello") {
          setTimeout(() => {
            for (const fn of messageListeners) fn({
              reply: "bridgeHello", requestId: msg.requestId, ok: true, code: "OK",
              data: {
                version: 2,
                features: ["events", "trace", "state2", "control2", "tracks2", "return2"],
              },
            });
          }, 0);
          return;
        }
        const candidates = (msg && msg.intent && msg.intent.candidates) || [];
        if (!candidates.length) return;
        const primary = candidates[0];
        setTimeout(() => {
          for (const fn of messageListeners) {
            fn({
              event: "planned", primary: { url: primary.url, kind: primary.kind },
              fallbackCount: Math.max(0, candidates.length - 1), reasons: [],
            });
            fn({
              event: "started", pid: 4242, launchId: "planned-test-1",
              frameId: primary.frameId,
            });
          }
        }, 0);
      },
      disconnect: noop,
      emit: (msg) => { for (const fn of messageListeners) fn(msg); },
    };
  };
  const chrome = {
    runtime: {
      id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      getURL: (resource = "") => "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/" + resource,
      lastError: null,
      onMessage: { addListener: noop },
      onConnect: { addListener: noop },
      onInstalled: emptyListener,
      onStartup: emptyListener,
      sendMessage: async () => ({ ok: true }),
      connect: () => makePort(),
      connectNative: () => {
        const port = makePort();
        ports.push(port);
        return port;
      },
      sendNativeMessage: (_host, payload, cb) => {
        if (payload && payload.action === "getConfig") {
          cb({ ok: true, error: null, code: "OK", config: {} });
          return;
        }
        cb({ ok: true, error: null, code: "OK" });
      },
    },
    webRequest: {
      onBeforeRequest: emptyListener,
      onBeforeSendHeaders: emptyListener,
      onHeadersReceived: emptyListener,
    },
    contextMenus: { onClicked: emptyListener, removeAll: noop, create: noop },
    tabs: {
      onRemoved: emptyListener,
      onUpdated: emptyListener,
      query: async () => [],
      get: async () => null,
      sendMessage: async () => null,
    },
    action: {
      setBadgeBackgroundColor: noop,
      setBadgeTextColor: noop,
      setBadgeText: noop,
    },
    storage: {
      session: {
        get: async () => ({ ...sessionStore }),
        set: async (obj) => Object.assign(sessionStore, obj),
        remove: async (k) => { delete sessionStore[k]; },
      },
      local: {
        get: async () => ({ ...localStore }),
        set: async (obj) => Object.assign(localStore, obj),
        remove: async (k) => { delete localStore[k]; },
      },
      sync: { get: async () => ({ extension: { bridgeV2: true, videoQuality: "best" } }) },
    },
    cookies: { getAll: async () => [] },
    notifications: { create: async () => {} },
    scripting: { executeScript: async () => [] },
  };
  const sandbox = {
    chrome,
    navigator: { userAgent: "test-agent" },
    TextEncoder,
    URL,
    fetch: async () => { throw new Error("Unexpected fetch in track-choice mode"); },
    AbortController,
    AbortSignal,
    setTimeout,
    clearTimeout,
    console: { log: noop, warn: noop, error: noop },
  };
  sandbox.globalThis = sandbox;
  sandbox.EnhancedMpvTaxonomy = taxonomy;
  vm.createContext(sandbox);
  vm.runInContext(
    fs.readFileSync(path.join(__dirname, "..", "..", "browser-extension", "shared", "token-horizon.js"), "utf8"),
    sandbox, { filename: "token-horizon.js" });
  vm.runInContext(
    fs.readFileSync(path.join(path.dirname(file), "shared/browser-subtitles.js"), "utf8"),
    sandbox);
  vm.runInContext(
    fs.readFileSync(path.join(path.dirname(file), "shared/launch-status.js"), "utf8"),
    sandbox);
  vm.runInContext(
    fs.readFileSync(path.join(path.dirname(file), "shared/bridge-session.js"), "utf8"),
    sandbox);
  vm.runInContext(fs.readFileSync(file, "utf8"), sandbox, { filename: file });
  return { bg: sandbox, ports };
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

  it("a paused quality switch reports pendingRenderedChange until the matching playback restart", async () => {
    const h = await makePendingHarness();
    const { clock, session, frames, mirror, controls } = h;
    const lastState = () => frames.at(-1).state;
    assert.equal(mirror.read().pendingRenderedChange, false, "initial flag is false");
    assert.equal(lastState().pendingRenderedChange, false);

    // Failed and no-op quality requests never create pending state.
    const refused = await settle(clock, controls.apply(msg("qb0", "quality", 999)));
    assert.equal(refused.code, "QUALITY_UNAVAILABLE");
    assert.equal(mirror.read().pendingRenderedChange, false);
    const noop = await settle(clock, controls.apply(msg("qb1", "quality", 1)));
    assert.equal(noop.ok, true);
    assert.equal(noop.data.state.pendingRenderedChange, false, "no-op stays false");
    assert.equal(session.listenerCount("playback-restart"), 0, "no restart listener armed");

    // Paused 180p -> 720p: vid and selected-track metadata confirm while the
    // decoded height stays 180, so the reply must report pending true.
    const switching = controls.apply(msg("qb2", "quality", 2));
    await flushTicks(clock);
    assert.equal(session.listenerCount("playback-restart"), 1,
      "restart listener subscribes before dispatch completes");
    session.fireRestart(); // stale: before the observed switch
    session.deliverVid(2);
    const switched = await settle(clock, switching);
    assert.equal(switched.ok, true);
    assert.equal(switched.data.state.pendingRenderedChange, true, "reply reports pending");
    assert.equal(switched.data.state.paused, true, "pause is unchanged");
    assert.equal(switched.data.state.height, 180, "decoded height stays observed");
    assert.equal(switched.data.state.vid, 2);
    const selectedVideo = switched.data.state.tracks.find((t) => t.kind === "video" && t.selected);
    assert.deepEqual([selectedVideo.id, selectedVideo.height], [2, 720]);
    assert.equal(lastState().pendingRenderedChange, true, "mirror publishes pending");

    // Wire + worker view carry the same strict boolean.
    const clean = sanitizeEvent(frames.at(-1));
    assert.equal(clean.state.pendingRenderedChange, true);
    const cleanMissing = sanitizeEvent({
      event: "bridge-state",
      state: { ...clean.state, seq: clean.state.seq + 1, pendingRenderedChange: undefined },
    });
    assert.equal(cleanMissing.state.pendingRenderedChange, false, "missing defaults false");
    const cleanMalformed = sanitizeEvent({
      event: "bridge-state",
      state: { ...clean.state, pendingRenderedChange: "yes" },
    });
    assert.equal(cleanMalformed.state.pendingRenderedChange, false, "malformed defaults false");
    let cache = bridge.acceptStateSnapshot(null, clean, clock.now());
    assert.equal(cache.state.pendingRenderedChange, true, "worker view preserves true");
    cache = bridge.acceptStateSnapshot(cache, cleanMissing, clock.now());
    assert.equal(cache.state.pendingRenderedChange, false, "worker view defaults false");

    // Unpause alone leaves it true; the matching restart publishes false
    // with a higher seq and revision.
    session.fireProperty("pause", false);
    clock.advance(30);
    await flushTicks(clock);
    assert.equal(mirror.read().pendingRenderedChange, true, "unpause alone does not clear");
    const beforeRestart = { seq: lastState().seq, revision: lastState().revision };
    session.fireRestart();
    assert.equal(mirror.read().pendingRenderedChange, false, "matching restart clears");
    assert.equal(lastState().pendingRenderedChange, false);
    assert.ok(lastState().seq > beforeRestart.seq, "clear advances seq");
    assert.ok(lastState().revision > beforeRestart.revision, "clear advances revision");

    // A restart after the observed switch but before the reply leaves no
    // stale true (playing switch: decoded height already matches).
    const playing = controls.apply(msg("qb3", "quality", 1, {
      revision: mirror.read().revision,
    }));
    await flushTicks(clock);
    session.deliverVid(1);
    session.fireProperty("height", 180);
    session.fireRestart();
    const played = await settle(clock, playing);
    assert.equal(played.ok, true);
    assert.equal(played.data.state.pendingRenderedChange, false,
      "restart before reply is never re-armed by the delayed reply");

    // Disposal discards a live pending flag and its listener; a replacement
    // mirror (next epoch) starts false.
    session.fireProperty("pause", true);
    clock.advance(30);
    await flushTicks(clock);
    const again = controls.apply(msg("qb4", "quality", 2, {
      revision: mirror.read().revision,
    }));
    await flushTicks(clock);
    session.deliverVid(2);
    const againResult = await settle(clock, again);
    assert.equal(againResult.data.state.pendingRenderedChange, true);
    controls.close();
    assert.equal(mirror.read().pendingRenderedChange, false, "disposal discards pending");
    assert.equal(session.listenerCount("playback-restart"), 0, "listener removed on close");
    mirror.close();
    const replacementFrames = [];
    const replacement = createMirror({
      session, launchId: "launch-1", attemptId: "att-1", epoch: 2, phase: "playing",
    }, (frame) => { replacementFrames.push(frame); return true; }, clock);
    assert.equal(await replacement.start(), true);
    assert.equal(replacementFrames.at(-1).state.pendingRenderedChange, false,
      "replacement epoch starts false");
    replacement.close();
  });

  it("track control deadlines include rollback within 3200 ms", async () => {
    const h = createWorkerHarness();
    const tab = { id: 12, url: "https://www.youtube.com/watch?v=O8yWDJDyu70" };
    const launched = await h.bg.launch(tab, tab.url, "play", { startTime: 0, duration: 300 });
    assert.equal(launched.result.ok, true);
    const port = h.ports[0];
    port.emit({ event: "first-frame", launchId: "planned-test-1", ms: 10 });
    port.emit({
      event: "bridge-state",
      launchId: "planned-test-1",
      state: {
        launchId: "planned-test-1", attemptId: null, epoch: 1, seq: 1, revision: 1,
        phase: "playing", position: 5, duration: 60, paused: false, seeking: false,
        buffering: false, rate: 1, muted: false, volume: 0.5, aid: 1, sid: null,
        vid: 1, height: 720, seekable: true, tracks: [], choices: [],
        pendingRenderedChange: false,
      },
    });
    await flushTicks(null);

    // Drive the real worker timer: swap the sandbox clock for a fake one.
    let fakeNow = 0;
    let nextTimerId = 1;
    const timers = new Map();
    const delays = [];
    h.bg.setTimeout = (fn, ms, ...args) => {
      const id = nextTimerId++;
      delays.push(ms);
      timers.set(id, { at: fakeNow + ms, fn, args });
      return id;
    };
    h.bg.clearTimeout = (id) => { timers.delete(id); };
    const advanceFake = (ms) => {
      const end = fakeNow + ms;
      for (;;) {
        let dueId = null;
        let due = null;
        for (const [id, t] of timers) {
          if (t.at <= end && (!due || t.at < due.at || (t.at === due.at && id < dueId))) {
            dueId = id;
            due = t;
          }
        }
        if (!due) break;
        timers.delete(dueId);
        fakeNow = due.at;
        due.fn(...due.args);
      }
      fakeNow = end;
    };
    const track = (op, value, requestId) => {
      const box = { settled: 0, result: null };
      box.promise = h.bg.runBridgeControl({
        tabId: 12, requestId, revision: 1, op, value,
      });
      box.promise.then((r) => { box.settled += 1; box.result = r; });
      return box;
    };
    const controlPosts = () => port.posted.filter((m) => m.action === "bridgeControl");
    const audio = track("audio", 2, "trk-audio-1");
    const caption = track("caption", null, "trk-caption-1");
    const quality = track("quality", 2, "trk-quality-1");
    const pause = track("pause", true, "trk-pause-1");
    await flushTicks(null);
    assert.deepEqual(delays.slice().sort((a, b) => a - b), [1050, 3200, 3200, 3200],
      "track ops schedule one 3200 ms deadline; pause keeps WP-19 800+250");
    assert.equal(controlPosts().length, 4, "one post per op, no replay");

    advanceFake(1049);
    await flushTicks(null);
    assert.equal(pause.settled, 0, "pause still pending at 1049 ms");
    advanceFake(1);
    await flushTicks(null);
    assert.equal(pause.settled, 1);
    assert.equal(pause.result.code, "NOT_CONFIRMED");

    advanceFake(2149); // fake now 3199
    await flushTicks(null);
    assert.equal(audio.settled, 0, "audio still pending at 3199 ms");
    assert.equal(caption.settled, 0, "caption still pending at 3199 ms");
    assert.equal(quality.settled, 0, "quality still pending at 3199 ms");
    advanceFake(1); // fake now exactly 3200
    await flushTicks(null);
    for (const box of [audio, caption, quality]) {
      assert.equal(box.settled, 1, "settles exactly once at 3200 ms");
      assert.equal(box.result.ok, false);
      assert.equal(box.result.code, "NOT_CONFIRMED");
      assert.equal(box.result.data, null);
    }

    // Late host replies cannot re-settle or replay any op.
    for (const id of ["trk-audio-1", "trk-caption-1", "trk-quality-1"]) {
      port.emit({
        reply: "bridgeControl", requestId: id, ok: true, code: "OK",
        data: { state: { epoch: 1, seq: 99 } },
      });
    }
    await flushTicks(null);
    for (const box of [audio, caption, quality]) {
      assert.equal(box.settled, 1, "no second settlement on late reply");
      assert.equal(box.result.code, "NOT_CONFIRMED");
    }
    assert.equal(controlPosts().length, 4, "no replay after timeout");
  });
});
