"use strict";

// WP-22 return transaction: real handoff-session + player-control +
// bridge-port + protocol sanitizer over injected fakes, and the real
// content-script return ops over a fake parked element. No mpv, no network.

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { createHandoffSession } = require("../handoff-session");
const { createControls } = require("../player-control");
const { createBridgePort } = require("../bridge-port");
const { sanitizeEvent } = require("../protocol");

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

async function flush() {
  for (let i = 0; i < 3; i++) await new Promise((resolve) => setImmediate(resolve));
}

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

function makeSession() {
  const clock = makeFakeClock();
  const commands = [];
  const settled = [];
  const session = createHandoffSession(async (args) => {
    commands.push(args);
    return { error: "success" };
  }, () => {}, {
    clock,
    onReturnSettled: (info) => settled.push(info),
  });
  return { clock, commands, settled, session };
}

async function drivePlaying(session) {
  session.markCommitted();
  assert.equal(await session.control({ op: "finish" }), true);
  assert.equal(session.currentPhase(), "playing");
}

const hasCommand = (commands, op) =>
  commands.some((args) => args[0] === "script-message" && args[2] === op);

// --- Host transaction (handoff-session) ------------------------------------

describe("return transaction host", () => {
  it("a play rejection restores the original mpv pause", async () => {
    const { commands, settled, session } = makeSession();
    await drivePlaying(session);
    const begun = session.beginReturnTxn((info) => settled.push({ waiter: info }));
    assert.ok(begun);
    assert.equal(session.requestReturn(), true);
    assert.equal(session.markReturnBegun(), true);
    const reply = await session.finishReturnTxn(begun.returnId, "rejected");
    assert.deepEqual(reply, { ok: true, code: "OK" });
    assert.ok(hasCommand(commands, "returnFailed"),
      "returnFailed tells Lua to restore the captured pause");
    assert.equal(session.currentPhase(), "playing");
    assert.equal(settled.at(-1).outcome, "rejected");
    assert.equal(settled.at(-1).code, "RETURN_REFUSED");
    assert.equal(session.currentReturn(), null);
    session.close();
  });

  it("lost reply before apply expires both watchdogs", async () => {
    const { clock, commands, settled, session } = makeSession();
    await drivePlaying(session);
    const begun = session.beginReturnTxn();
    assert.ok(begun);
    assert.equal(session.requestReturn(), true);
    assert.equal(session.markReturnBegun(), true);
    clock.advance(4499);
    assert.equal(session.currentReturn()?.stage, "begun", "host watchdog not yet fired");
    clock.advance(1); // 4500 ms host watchdog; the Lua 5000 ms watchdog is
    // pinned in playback-handoff-lua.test.js.
    await flush();
    assert.equal(session.currentReturn(), null);
    assert.ok(hasCommand(commands, "returnFailed"),
      "watchdog restores the mpv pause through returnFailed");
    assert.equal(settled.at(-1).code, "RETURN_TIMEOUT");
    assert.equal(session.currentPhase(), "playing");
    // A late finish for the expired id is inert.
    const late = await session.finishReturnTxn(begun.returnId, "applied");
    assert.equal(late.ok, false);
    session.close();
  });

  it("an applied finish confirms only after the marker and child exit", async () => {
    const { clock, commands, settled, session } = makeSession();
    await drivePlaying(session);
    const begun = session.beginReturnTxn();
    session.requestReturn();
    session.markReturnBegun();
    let finishResult = null;
    const finishing = session.finishReturnTxn(begun.returnId, "applied")
      .then((r) => { finishResult = r; });
    await flush();
    assert.ok(hasCommand(commands, "returnAccepted"));
    assert.equal(finishResult, null, "no confirmation before the marker");
    assert.equal(session.onReturnAcceptedMarker(7, 3), true);
    clock.advance(300);
    await flush();
    assert.equal(finishResult, null, "marker alone does not confirm");
    session.onChildExit();
    await finishing;
    assert.deepEqual(finishResult, { ok: true, code: "OK" });
    assert.equal(settled.at(-1).outcome, "applied");
    // Late finishes for the settled id stay inert.
    assert.equal((await session.finishReturnTxn(begun.returnId, "rejected")).ok, false);
    session.close();
  });

  it("an applied finish without exit confirmation stays uncertain", async () => {
    const { clock, settled, session } = makeSession();
    await drivePlaying(session);
    const begun = session.beginReturnTxn();
    session.requestReturn();
    session.markReturnBegun();
    const finishing = session.finishReturnTxn(begun.returnId, "applied");
    await flush();
    clock.advance(700);
    assert.deepEqual(await finishing, { ok: false, code: "RETURN_UNCERTAIN" });
    assert.equal(settled.at(-1).outcome, "uncertain");
    session.close();
  });

  it("a duplicate return does not toggle twice", async () => {
    const { session } = makeSession();
    await drivePlaying(session);
    const first = session.beginReturnTxn();
    assert.ok(first);
    assert.equal(session.beginReturnTxn(), null, "second begin is refused while live");
    assert.equal(session.currentReturn().returnId, first.returnId);
    session.close();

    // Player-control: a second return op while one is in flight is an
    // immediate RETURN_BUSY and never reaches the transaction starter.
    const clock = makeFakeClock();
    let starts = 0;
    let releaseStart;
    const snap = {
      epoch: 1, seq: 1, revision: 1, phase: "playing", paused: false,
      position: 12, duration: 60, vid: 1, height: 720, seekable: true,
      tracks: [], choices: [],
    };
    const controls = createControls({
      scope: {
        session: {
          send: async () => { throw new Error("return must not write directly"); },
          currentLoad: () => ({ loaded: true, id: 1 }),
        },
        epoch: 1, feeder: false, attemptId: "att-1", launchId: "launch-1",
        owns: async () => true,
      },
      mirror: { read: () => ({ ...snap }) },
      now: clock,
      startReturn: () => {
        starts += 1;
        return new Promise((resolve) => { releaseStart = resolve; });
      },
    });
    const msg = (requestId, over = {}) => ({
      requestId, revision: 1, epoch: 1, attemptId: "att-1", op: "return", value: null, ...over,
    });
    const firstControl = controls.apply(msg("ret-1"));
    const duplicate = await controls.apply(msg("ret-2"));
    assert.equal(duplicate.ok, false);
    assert.equal(duplicate.code, "RETURN_BUSY");
    await flush();
    assert.equal(starts, 1, "starter ran exactly once");
    releaseStart({ outcome: "applied", code: "OK" });
    const firstResult = await settle(clock, firstControl);
    assert.equal(firstResult.ok, true);
    assert.equal(firstResult.code, "OK");
    assert.equal(firstResult.data.state.position, 12);
    // Non-null values are bad messages; a missing starter refuses cleanly.
    assert.equal((await controls.apply(msg("ret-3", { value: 5 }))).code, "BAD_MESSAGE");
    controls.close();
  });
});

// --- Wire shapes (protocol + bridge-port) ----------------------------------

describe("return transaction wire", () => {
  const snapshot = (over = {}) => ({
    launchId: "launch-1", attemptId: "att-1", epoch: 1, seq: 4, revision: 2,
    phase: "returning", position: 30, duration: 60, paused: true, seeking: false,
    buffering: false, rate: 1.5, muted: false, volume: 0.8, aid: 1, sid: null,
    vid: 1, height: 180, seekable: true, pendingRenderedChange: false,
    tracks: [{ id: 1, kind: "audio", language: "en", height: null, selected: true, external: false, title: "secret" }],
    choices: [{ id: 1, height: 720, aid: 1 }],
    ...over,
  });

  it("return-start sanitizes to identity, returnId and the strict snapshot", () => {
    const clean = sanitizeEvent({
      event: "return-start", launchId: "launch-1", attemptId: "att-1", epoch: 1,
      returnId: "return-1", state: snapshot(),
    });
    assert.equal(clean.event, "return-start");
    assert.equal(clean.returnId, "return-1");
    assert.equal(clean.attemptId, "att-1");
    assert.equal(clean.epoch, 1);
    assert.equal(clean.state.position, 30);
    assert.equal(clean.state.paused, true);
    assert.equal("title" in clean.state.tracks[0], false, "track titles never survive");
    assert.equal(sanitizeEvent({
      event: "return-start", returnId: "bad id!", state: snapshot(),
    }), null, "malformed returnId drops the event");
    assert.equal(sanitizeEvent({
      event: "return-start", returnId: "return-1", state: snapshot({ seq: 0 }),
    }), null, "a snapshot without a valid seq drops the event");
  });

  it("finishReturn routes through the port with strict validation", async () => {
    const sent = [];
    let finished = null;
    const port = createBridgePort({
      send: (reply) => sent.push(reply),
      close: () => {},
      now: Date.now,
      bridgeControl: async () => ({ reply: "bridgeControl", ok: true, code: "OK", data: null }),
      finishReturn: async (msg) => {
        finished = msg;
        return { ok: true, code: "OK" };
      },
    });
    const hello = await port.receive({ action: "bridgeHello", requestId: "hello-1", version: 2 });
    assert.ok(hello.data.features.includes("return2"), "return2 advertised with controls");
    const reply = await port.receive({
      action: "finishReturn", requestId: "fr-1", returnId: "return-1",
      outcome: "applied", attemptId: "att-1", epoch: 1,
    });
    assert.equal(finished.returnId, "return-1");
    assert.deepEqual(
      { reply: reply.reply, ok: reply.ok, code: reply.code },
      { reply: "finishReturn", ok: true, code: "OK" });
    const bad = await port.receive({
      action: "finishReturn", requestId: "fr-2", returnId: "return-1", outcome: "maybe",
    });
    assert.equal(bad.ok, false);
    assert.equal(bad.code, "BAD_MESSAGE");
    port.dispose();
  });
});

// --- Content ops over a fake parked element --------------------------------

const contentSource = fs.readFileSync(
  path.join(__dirname, "..", "..", "browser-extension", "content.js"), "utf8");

function makeVideo(over = {}) {
  return Object.assign(new EventTarget(), {
    currentSrc: "https://media.test/movie.mp4",
    src: "",
    isConnected: true,
    currentTime: 12,
    duration: 60,
    playbackRate: 1.25,
    readyState: 4,
    paused: false,
    ended: false,
    seeking: false,
    volume: 0.4,
    muted: false,
    mediaKeys: null,
    playCalls: 0,
    textTracks: [
      { kind: "subtitles", language: "en", mode: "showing" },
      { kind: "subtitles", language: "es", mode: "hidden" },
    ],
    audioTracks: [
      { language: "en", enabled: true },
      { language: "es", enabled: false },
    ],
    seekable: { length: 1, start: () => 0, end: () => 60 },
    pause() { this.paused = true; },
    async play() {
      this.playCalls += 1;
      if (this.denied) throw new Error("blocked");
      this.paused = false;
    },
    requestVideoFrameCallback(cb) { cb(0, { mediaTime: this.currentTime }); },
  }, over);
}

function makeContent(video) {
  const context = {
    deepVideos: () => [video],
    location: { href: "https://page.test/watch" },
    performance: { now: () => 0 },
    AbortController,
    setTimeout,
    clearTimeout,
    safeRuntimeSendMessage() {},
  };
  const block = contentSource.slice(
    contentSource.indexOf("let relayFeeder"),
    contentSource.indexOf("const titleDocumentStartedAt"));
  vm.runInNewContext(block, context);
  const arm = context.handoffMessage({ id: "a", src: video.currentSrc, op: "arm" });
  assert.equal(arm.ok, true);
  assert.equal(context.handoffMessage({ id: "a", op: "sample", position: 12 }).ok, true);
  assert.equal(context.handoffMessage({ id: "a", op: "finish" }).ok, true);
  assert.equal(video.paused, true, "parked element is paused at its stop");
  return context;
}

function returnState(paused, over = {}) {
  return {
    position: 30, duration: 60, paused, rate: 1.5, volume: 0.8,
    aid: 1, sid: 4, vid: 1, epoch: 1, seq: 5, revision: 3, phase: "returning",
    tracks: [
      { id: 1, kind: "audio", language: "en", height: null, selected: true, external: false },
      { id: 4, kind: "sub", language: "es", height: null, selected: false, external: false },
      { id: 1, kind: "video", language: "und", height: 720, selected: true, external: false },
    ],
    choices: [{ id: 1, height: 720, aid: 1 }],
    ...over,
  };
}

describe("return transaction content", () => {
  it("a paused player returns without play", async () => {
    const video = makeVideo();
    const ctx = makeContent(video);
    const prep = ctx.prepareReturn({
      id: "a", returnId: "return-1", state: returnState(true),
    });
    assert.equal(prep.ok, true);
    assert.equal(JSON.stringify(prep.unmapped), JSON.stringify(["quality"]));
    assert.equal(video.muted, false, "prepare does not mutate the element");
    const applied = await ctx.applyReturn({ id: "a", returnId: "return-1" });
    assert.equal(applied.ok, true);
    assert.equal(applied.paused, true);
    assert.equal(video.playCalls, 0, "a paused return never calls play");
    assert.equal(video.paused, true);
    assert.equal(video.currentTime, 30);
    assert.equal(video.muted, true, "still muted while applied");
    assert.equal(video.playbackRate, 1.5);
    assert.equal(video.volume, 0.8);
    assert.equal(video.textTracks[1].mode, "showing", "unique es caption selected");
    assert.equal(video.textTracks[0].mode, "disabled");
    const confirmed = ctx.confirmReturn({ id: "a", returnId: "return-1" });
    assert.equal(confirmed.ok, true);
    assert.equal(video.muted, false, "confirm restores the target mute");
    assert.equal(ctx.confirmReturn({ id: "a", returnId: "return-1" }).ok, false,
      "owner is forgotten after confirm");
  });

  it("an advancing return preserves rate mute and position", async () => {
    const video = makeVideo();
    const ctx = makeContent(video);
    assert.equal(ctx.prepareReturn({
      id: "a", returnId: "return-1", state: returnState(false),
    }).ok, true);
    const applied = await ctx.applyReturn({ id: "a", returnId: "return-1" });
    assert.equal(applied.ok, true);
    assert.equal(applied.paused, false);
    assert.equal(video.playCalls, 1);
    assert.equal(video.paused, false);
    assert.ok(Math.abs(video.currentTime - 30) <= 0.45);
    assert.equal(video.playbackRate, 1.5, "mpv rate applied");
    assert.equal(video.volume, 0.8, "mpv volume applied clamped");
    assert.equal(video.muted, true, "muted during the transaction");
    assert.equal(ctx.confirmReturn({ id: "a", returnId: "return-1" }).ok, true);
    assert.equal(video.muted, false, "original mute restored only at confirm");
    assert.equal(video.playbackRate, 1.5, "rate survives confirm");
  });

  it("a replaced document cannot accept a late confirmation", async () => {
    const video = makeVideo();
    const ctx = makeContent(video);
    ctx.prepareReturn({ id: "a", returnId: "return-1", state: returnState(false) });
    assert.equal((await ctx.applyReturn({ id: "a", returnId: "return-1" })).ok, true);
    const stale = ctx.confirmReturn({ id: "a", returnId: "return-1", doc: "doc-stale" });
    assert.equal(stale.ok, false, "a stale document identity is refused");
    assert.equal(video.muted, true, "element stays muted; owner not released");
    const wrongId = ctx.confirmReturn({ id: "a", returnId: "return-99" });
    assert.equal(wrongId.ok, false, "a late confirmation for another id is inert");
    assert.equal(ctx.confirmReturn({ id: "a", returnId: "return-1" }).ok, true);
    assert.equal(video.muted, false);
  });

  it("a play rejection restores the parked element for a second attempt", async () => {
    const video = makeVideo({ denied: true });
    const ctx = makeContent(video);
    ctx.prepareReturn({ id: "a", returnId: "return-1", state: returnState(false) });
    const applied = await ctx.applyReturn({ id: "a", returnId: "return-1" });
    assert.equal(applied.ok, false);
    assert.equal(video.paused, true, "parked pause restored");
    assert.equal(video.currentTime, 12, "parked position restored");
    assert.equal(video.playbackRate, 1.25, "parked rate restored");
    assert.equal(video.volume, 0.4, "parked volume restored");
    assert.equal(video.muted, false, "parked mute restored");
    assert.equal(video.textTracks[0].mode, "showing", "parked captions restored");
    assert.equal((await ctx.abortReturn({ id: "a", returnId: "return-1" })).ok, true);
    video.denied = false;
    assert.equal(ctx.prepareReturn({
      id: "a", returnId: "return-2", state: returnState(false),
    }).ok, true, "a second attempt is allowed after a definite refusal");
    assert.equal((await ctx.applyReturn({ id: "a", returnId: "return-2" })).ok, true);
  });

  it("an out-of-range target is refused at prepare without mutation", async () => {
    const video = makeVideo();
    const ctx = makeContent(video);
    const prep = ctx.prepareReturn({
      id: "a", returnId: "return-1", state: returnState(true, { position: 90 }),
    });
    assert.equal(prep.ok, false);
    assert.equal(prep.code, "OUT_OF_RANGE");
    assert.equal(video.currentTime, 12);
    assert.equal(video.muted, false);
  });
});

// --- Worker driver (background.js over a negotiated fake port) -------------

function createReturnWorkerHarness() {
  const noop = () => {};
  const emptyListener = { addListener: noop };
  const sessionStore = {};
  const localStore = {};
  const onMessageListeners = [];
  const ports = [];
  const returnOps = [];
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
            for (const fn of messageListeners) {
              fn({
                reply: "bridgeHello", requestId: msg.requestId, ok: true, code: "OK",
                data: { version: 2, features: ["events", "trace", "state2", "control2", "tracks2", "return2"] },
              });
            }
          }, 0);
        } else if (msg && (msg.action === "launchPlan" || msg.action === "launchHandoff")) {
          setTimeout(() => {
            for (const fn of messageListeners) {
              fn({ event: "planned", launchId: "planned-test-1", primary: null, fallbackCount: 0, reasons: [] });
              fn({ event: "started", launchId: "planned-test-1", pid: 4242 });
            }
          }, 10);
        }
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
      onMessage: { addListener: (fn) => onMessageListeners.push(fn) },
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
      sendMessage: async (_tabId, msg) => {
        if (msg && msg.type === "playbackHandoff") {
          returnOps.push(msg);
          return {
            ok: true, code: "OK",
            position: msg.state?.position ?? null,
            paused: msg.state?.paused === true, unmapped: [],
          };
        }
        if (msg && msg.type === "getVideoState") return null;
        return null;
      },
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
    fetch: async () => { throw new Error("Unexpected fetch in return worker mode"); },
    AbortController,
    AbortSignal,
    setTimeout,
    clearTimeout,
    console: { log: noop, warn: noop, error: noop },
  };
  sandbox.globalThis = sandbox;
  sandbox.EnhancedMpvTaxonomy = require("../../browser-extension/shared/player-taxonomy.js");
  vm.createContext(sandbox);
  const shared = path.join(__dirname, "..", "..", "browser-extension", "shared");
  vm.runInContext(fs.readFileSync(path.join(shared, "token-horizon.js"), "utf8"), sandbox);
  vm.runInContext(fs.readFileSync(path.join(shared, "browser-subtitles.js"), "utf8"), sandbox);
  vm.runInContext(fs.readFileSync(path.join(shared, "bridge-session.js"), "utf8"), sandbox);
  vm.runInContext(fs.readFileSync(path.join(shared, "launch-status.js"), "utf8"), sandbox);
  vm.runInContext(
    fs.readFileSync(path.join(__dirname, "..", "..", "browser-extension", "background.js"), "utf8"),
    sandbox, { filename: "background.js" });
  return { bg: sandbox, ports, returnOps, onMessageListeners };
}

async function launchedReturnWorker() {
  const h = createReturnWorkerHarness();
  const tab = { id: 12, url: "https://www.youtube.com/watch?v=O8yWDJDyu70" };
  const out = await h.bg.launch(tab, tab.url, "play", { startTime: 0, duration: 300 });
  assert.equal(out.result.ok, true);
  const port = h.ports[0];
  port.emit({ event: "first-frame", launchId: "planned-test-1", ms: 10 });
  port.emit({
    event: "bridge-state",
    launchId: "planned-test-1",
    state: {
      launchId: "planned-test-1", attemptId: "att-1", epoch: 1, seq: 1, revision: 1,
      phase: "playing", position: 5, duration: 60, paused: false, seeking: false,
      buffering: false, rate: 1, muted: false, volume: 0.5, aid: 1, sid: null,
      vid: 1, height: 720, seekable: true, tracks: [], choices: [],
      pendingRenderedChange: false,
    },
  });
  await flush();
  const owner = h.bg.beginHandoff(12, 0, "https://media.example.test/movie.mp4");
  owner.release("finish");
  await flush();
  return { ...h, port, owner };
}

const returnStartState = () => ({
  launchId: "planned-test-1", attemptId: "att-1", epoch: 1, seq: 2, revision: 2,
  phase: "returning", position: 30, duration: 60, paused: true, seeking: false,
  buffering: false, rate: 1.5, muted: false, volume: 0.8, aid: 1, sid: null,
  vid: 1, height: 180, seekable: true, tracks: [], choices: [],
  pendingRenderedChange: false,
});

async function waitForPosted(port, action) {
  for (let i = 0; i < 200; i++) {
    const found = port.posted.find((m) => m && m.action === action);
    if (found) return found;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail("expected a posted " + action);
  return null;
}

describe("return transaction worker", () => {
  it("return-start drives prepare and apply, then confirms only after the host reply", async () => {
    const { port, returnOps } = await launchedReturnWorker();
    const before = returnOps.length;
    port.emit({
      event: "return-start", launchId: "planned-test-1", attemptId: "att-1", epoch: 1,
      returnId: "return-1", state: returnStartState(),
    });
    const finish = await waitForPosted(port, "finishReturn");
    assert.equal(finish.outcome, "applied");
    assert.equal(finish.returnId, "return-1");
    const ops = returnOps.slice(before).map((m) => m.op);
    assert.deepEqual(ops, ["prepareReturn", "applyReturn"]);
    assert.equal(returnOps[before].state.position, 30);
    port.emit({
      reply: "finishReturn", requestId: finish.requestId, ok: true, code: "OK", data: null,
    });
    await flush();
    await flush();
    const after = returnOps.slice(before).map((m) => m.op);
    assert.deepEqual(after, ["prepareReturn", "applyReturn", "confirmReturn"]);
  });

  it("an uncertain finish keeps the element muted until Resume here", async () => {
    const h = await launchedReturnWorker();
    const { port, returnOps, owner } = h;
    const before = returnOps.length;
    port.emit({
      event: "return-start", launchId: "planned-test-1", attemptId: "att-1", epoch: 1,
      returnId: "return-1", state: returnStartState(),
    });
    const finish = await waitForPosted(port, "finishReturn");
    port.emit({
      reply: "finishReturn", requestId: finish.requestId,
      ok: false, code: "RETURN_UNCERTAIN", data: null,
    });
    await flush();
    await flush();
    assert.equal(returnOps.slice(before).some((m) => m.op === "confirmReturn"), false,
      "no confirmReturn into an uncertain finish");
    const status = h.bg.bridgeStatusFor(12);
    assert.equal(status.returnUncertain, true);
    assert.equal(status.return2, true);
    assert.deepEqual({ ...status.resume }, {
      launchId: "planned-test-1", attemptId: "att-1", epoch: 1, returnId: "return-1",
    });
    const resumed = await new Promise((resolve) => {
      h.onMessageListeners[0]({
        type: "bridgeIntent", doc: owner.doc, route: owner.route, id: owner.id,
        revision: 1, op: "return", value: null, requestId: "resume-1",
      }, { tab: { id: 12 }, frameId: 0 }, resolve);
    });
    assert.equal(resumed.ok, true, "Resume here is the explicit local takeover");
    await flush();
    assert.ok(returnOps.slice(before).some((m) => m.op === "confirmReturn"),
      "Resume here confirms the return locally");
  });
});

// --- WP-23 timing amendment (injected clocks) -------------------------------

function swapFakeTimers(bg) {
  let now = 0;
  let nextId = 1;
  const timers = new Map();
  const advance = (ms) => {
    const end = now + ms;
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
      now = due.at;
      due.fn(...due.args);
    }
    now = end;
  };
  bg.setTimeout = (fn, ms, ...args) => {
    const id = nextId++;
    timers.set(id, { at: now + ms, fn, args });
    return id;
  };
  bg.clearTimeout = (id) => { timers.delete(id); };
  return { advance, now: () => now };
}

function trackCall(promise) {
  const box = { settled: 0, result: null };
  promise.then((r) => { box.settled += 1; box.result = r; });
  return box;
}

describe("return timing amendment", () => {
  it("a busy mutator refuses a new return without queuing it", async () => {
    const clock = makeFakeClock();
    let starts = 0;
    const snap = {
      epoch: 1, seq: 1, revision: 1, phase: "playing", paused: false,
      position: 12, duration: 60, vid: 1, height: 720, seekable: true,
      tracks: [], choices: [],
    };
    const controls = createControls({
      scope: {
        session: {
          send: async () => ({ error: "success", data: null }),
          currentLoad: () => ({ loaded: true, id: 1 }),
        },
        epoch: 1, feeder: false, attemptId: "att-1", launchId: "launch-1",
        owns: async () => true,
      },
      mirror: { read: () => ({ ...snap }) },
      now: clock,
      startReturn: async () => {
        starts += 1;
        return { outcome: "applied", code: "OK" };
      },
    });
    const msg = (requestId, op, value, over = {}) => ({
      requestId, revision: 1, epoch: 1, attemptId: "att-1", op, value, ...over,
    });
    // A pause that never confirms keeps the single mutator busy.
    const pausePromise = controls.apply(msg("busy-pause", "pause", true));
    await flush();
    const refused = await controls.apply(msg("busy-return", "return", null));
    assert.equal(refused.ok, false);
    assert.equal(refused.code, "RETURN_BUSY");
    assert.equal(starts, 0, "the return starter never ran behind the mutator");
    const pauseResult = await settle(clock, pausePromise);
    assert.equal(pauseResult.code, "NOT_CONFIRMED");
    const returned = await settle(clock, controls.apply(msg("free-return", "return", null)));
    assert.equal(returned.ok, true);
    assert.equal(starts, 1);
    controls.close();
  });

  it("missing exit stays muted and reports RETURN_UNCERTAIN after 700 ms", async () => {
    const { clock, settled, session } = makeSession();
    await drivePlaying(session);
    const begun = session.beginReturnTxn();
    session.requestReturn();
    session.markReturnBegun();
    const finishing = session.finishReturnTxn(begun.returnId, "applied");
    await flush();
    clock.advance(699);
    assert.equal(session.currentReturn()?.stage, "applied", "still inside the confirm window");
    clock.advance(1);
    assert.deepEqual(await finishing, { ok: false, code: "RETURN_UNCERTAIN" });
    assert.equal(settled.at(-1).code, "RETURN_UNCERTAIN");
    session.close();

    const video = makeVideo();
    const ctx = makeContent(video);
    ctx.prepareReturn({ id: "a", returnId: "return-1", state: returnState(false) });
    assert.equal((await ctx.applyReturn({ id: "a", returnId: "return-1" })).ok, true);
    assert.equal(video.muted, true, "no confirmReturn keeps the element muted");
  });

  it("late apply and exit complete without premature NOT_CONFIRMED", async () => {
    // Host side: each pre-pause wait ends at 1999 ms, applied lands at
    // pause+4499, the marker beats the Lua watchdog, exit at applied+699.
    const { clock, session } = makeSession();
    await drivePlaying(session);
    const begun = session.beginReturnTxn();
    clock.advance(1999);
    assert.equal(session.currentReturn()?.stage, "beginning");
    session.requestReturn();
    assert.equal(session.markReturnBegun(), true);
    clock.advance(4499);
    let finishResult = null;
    const finishing = session.finishReturnTxn(begun.returnId, "applied")
      .then((r) => { finishResult = r; });
    await flush();
    assert.equal(finishResult, null, "applied is accepted inside the watchdog");
    assert.equal(session.onReturnAcceptedMarker(3, 1), true);
    clock.advance(699);
    assert.equal(finishResult, null, "the 700 ms exit window has not expired");
    session.onChildExit();
    await finishing;
    assert.deepEqual(finishResult, { ok: true, code: "OK" });
    session.close();

    // Worker side: the same late timeline joins native + local replies.
    const h = await launchedReturnWorker();
    const fake = swapFakeTimers(h.bg);
    const caller = trackCall(h.bg.runBridgeControl({
      tabId: 12, requestId: "ret-late-1", revision: 1, op: "return", value: null,
    }));
    await flush();
    fake.advance(1999);
    fake.advance(1999);
    await flush();
    assert.equal(caller.settled, 0);
    const before = h.returnOps.length;
    h.port.emit({
      event: "return-start", launchId: "planned-test-1", attemptId: "att-1", epoch: 1,
      returnId: "return-1", state: returnStartState(),
    });
    await flush();
    await flush();
    const finish = h.port.posted.find((m) => m.action === "finishReturn");
    assert.ok(finish, "applied finish is posted inside the host watchdog");
    fake.advance(4499);
    fake.advance(699);
    await flush();
    assert.equal(caller.settled, 0, "no premature NOT_CONFIRMED inside the budget");
    // Native reply first this time: held until local confirmation lands.
    h.port.emit({
      reply: "bridgeControl", requestId: "ret-late-1", ok: true, code: "OK",
      data: { state: returnStartState() },
    });
    await flush();
    assert.equal(caller.settled, 0, "native OK alone does not settle the caller");
    h.port.emit({
      reply: "finishReturn", requestId: finish.requestId, ok: true, code: "OK", data: null,
    });
    await flush();
    await flush();
    fake.advance(999);
    await flush();
    assert.equal(caller.settled, 1, "joined native + local settles exactly once");
    assert.equal(caller.result.ok, true);
    assert.equal(h.returnOps.slice(before).filter((m) => m.op === "confirmReturn").length, 1);
  });

  it("the return client expires once at 10450 ms and ignores late replies", async () => {
    const h = await launchedReturnWorker();
    const fake = swapFakeTimers(h.bg);
    const caller = trackCall(h.bg.runBridgeControl({
      tabId: 12, requestId: "ret-expire-1", revision: 1, op: "return", value: null,
    }));
    await flush();
    fake.advance(3998);
    h.port.emit({
      event: "return-start", launchId: "planned-test-1", attemptId: "att-1", epoch: 1,
      returnId: "return-1", state: returnStartState(),
    });
    await flush();
    await flush();
    const finish = h.port.posted.find((m) => m.action === "finishReturn");
    assert.ok(finish);
    // Local confirmation completes; the native control reply is withheld.
    h.port.emit({
      reply: "finishReturn", requestId: finish.requestId, ok: true, code: "OK", data: null,
    });
    await flush();
    await flush();
    assert.ok(h.returnOps.some((m) => m.op === "confirmReturn"), "local confirmation landed");
    assert.equal(caller.settled, 0, "caller still waits for the native reply");
    fake.advance(10449 - fake.now());
    await flush();
    assert.equal(caller.settled, 0, "still pending at 10449 ms");
    fake.advance(1);
    await flush();
    assert.equal(caller.settled, 1, "expires exactly once at 10450 ms");
    assert.equal(caller.result.ok, false);
    assert.equal(caller.result.code, "NOT_CONFIRMED");
    h.port.emit({
      reply: "bridgeControl", requestId: "ret-expire-1", ok: true, code: "OK",
      data: { state: returnStartState() },
    });
    await flush();
    assert.equal(caller.settled, 1, "late replies are ignored");
    assert.equal(caller.result.code, "NOT_CONFIRMED");
    assert.equal(
      h.port.posted.filter((m) => m.action === "finishReturn").length, 1,
      "no second handoff after expiry");
  });
});
