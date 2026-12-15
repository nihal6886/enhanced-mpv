"use strict";

// MV3 closes the runtime message channel when the listener returns anything
// other than `true` synchronously. An `async` listener returns a Promise, so
// sendResponse in the async branches never reached the caller. These locks keep
// the listener synchronous and the async work inside an IIFE.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..", "..");
const source = fs.readFileSync(path.join(ROOT, "browser-extension", "content.js"), "utf8");

function listenerBody() {
  const start = source.indexOf("chrome.runtime.onMessage.addListener(");
  assert.ok(start > 0, "content.js must register a runtime message listener");
  const end = source.indexOf("\n});", start);
  assert.ok(end > start, "the listener must be a closed function block");
  return source.slice(start, end + 4);
}

test("the runtime message listener is synchronous", () => {
  const body = listenerBody();
  assert.equal(/addListener\(\s*async\b/.test(body), false,
    "an async listener returns a Promise and MV3 closes the channel");
});

test("every async branch keeps the channel open with a synchronous return true", () => {
  const body = listenerBody();
  assert.match(body, /if \(msg\.type === "scan"\) \{\s*\n\s*\(async \(\) => \{/,
    "scan must run inside an IIFE so return true is synchronous");
  const scan = body.slice(body.indexOf('if (msg.type === "scan")'));
  assert.ok(scan.indexOf("return true;") > scan.indexOf("(async () => {"));
  assert.doesNotMatch(body, /pauseVideos/, "the broadcast pause handler is retired (WP-04)");
  assert.match(body, /getVideoState[\s\S]{0,200}return true;/);
  assert.match(body, /quietOtherMedia[\s\S]{0,2000}return true;/,
    "quietOtherMedia answers after the MAIN-world pause, so it must hold the channel open");
});

test("one SVG icon cannot hide every video from the shadow walk", () => {
  // chrome.dom.openOrClosedShadowRoot throws for anything that is not an HTML
  // element. The walk kept a single try/catch around the whole loop, so the
  // first inline <svg> (YouTube is built from them) emptied the list while the
  // MAIN-world hook still saw the playing video. Per-node isolation keeps it.
  class Video extends EventTarget {}
  const video = new Video();
  const icon = { nodeName: "svg" };
  const document = { querySelectorAll: () => [icon, video] };
  const context = {
    document,
    HTMLVideoElement: Video,
    HTMLElement: Object,
    chrome: { dom: { openOrClosedShadowRoot(el) {
      if (!(el instanceof Video)) throw new Error("Error in invocation of dom.openOrClosedShadowRoot(HTMLElement element)");
      return null;
    } } },
  };
  require("node:vm").runInNewContext(
    source.slice(source.indexOf("function shadowRootOf"), source.indexOf("function elementArea")), context);
  assert.deepEqual(context.deepVideos(undefined, [], false), [video]);
  assert.deepEqual(context.deepVideos(undefined, [], true), [video],
    "the closed-root pass must survive the same refusal");
});

test("a tab-wide quiet pauses through the hook and keeps the relay feeder playing", async () => {
  class Video extends EventTarget {}
  const player = Object.assign(new Video(), { currentSrc: "blob:https://page.test/player", paused: false,
    pause() { this.paused = true; } });
  const feeder = Object.assign(new Video(), { currentSrc: "blob:https://page.test/feed", paused: false, muted: true,
    pause() { this.paused = true; } });
  const calls = [];
  const context = {
    chrome: { runtime: { onMessage: { addListener(fn) { context.listener = fn; } } } },
    deepVideos: () => [player, feeder],
    pageFeeder: feeder,
    document: { querySelectorAll: () => [] },
    hookRequest: async (op, extra) => { calls.push({ op, extra }); return { paused: 1, known: 2 }; },
  };
  require("node:vm").runInNewContext("let relayFeeder = null; function releaseFeeder() {}\n" + listenerBody() +
    "\nrelayFeeder = { feeding: true, v: globalThis.pageFeeder };\n", context);
  let resolve;
  const reply = new Promise((done) => { resolve = done; });
  assert.equal(context.listener({ type: "quietOtherMedia" }, {}, resolve), true,
    "an async sendResponse needs a synchronous return true");
  assert.deepEqual({ ...(await reply) }, { ok: true, paused: 2, known: 3, handled: true });
  assert.equal(player.paused, true);
  assert.equal(feeder.paused, false, "the relay feeder is the stream mpv is reading");
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [{ op: "pause", extra: { keepSrc: "blob:https://page.test/feed" } }],
    "only the hook can reach a closed-shadow player");
});

test("starting and stopping an MSE reader leaves the live producer running", async () => {
  const context = { chrome: { runtime: { onMessage: { addListener(fn) { context.listener = fn; } } } },
    hookRequest: async () => ({ ok: true }) };
  require("node:vm").runInNewContext(
    "let relayFeeder = null; let relayAttemptId = null; function empvIdentity() { return { doc: 'd', route: 1 }; } function releaseFeeder() {}\n" + listenerBody(), context);
  for (const type of ["mseStart", "mseStop"]) {
    assert.equal((await new Promise((res) => context.listener({ type }, {}, res))).ok, true);
  }
  assert.doesNotMatch(listenerBody(), /TAKEOVER_PAUSE|TAKEOVER_RESUME|mseFeed/);
});

test("WP-22 return ops keep the message channel open and carry doc and route", async () => {
  const seen = [];
  const context = {
    chrome: { runtime: { onMessage: { addListener(fn) { context.listener = fn; } } } },
    hookRequest: async () => ({ ok: true }),
  };
  require("node:vm").runInNewContext(
    "let relayFeeder = null; let relayAttemptId = null;" +
    "function empvIdentity() { return { doc: 'd1', route: 3 }; }" +
    "function returnReply(ok, code, position, paused, unmapped) { return { ok, code, position, paused, unmapped }; }" +
    "async function returnTxnOp(msg) { globalThis.__seen.push(msg.op); return { ok: true, code: 'OK' }; }" +
    "\n" + listenerBody(), { ...context, __seen: seen });
  for (const op of ["prepareReturn", "applyReturn", "abortReturn", "confirmReturn"]) {
    let reply = null;
    const keptOpen = context.listener(
      { type: "playbackHandoff", op, id: "a", returnId: "return-1" }, {},
      (value) => { reply = value; });
    assert.equal(keptOpen, true, op + " must return true synchronously");
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(reply.ok, true);
    assert.equal(reply.doc, "d1", op + " reply carries the document identity");
    assert.equal(reply.route, 3);
  }
  assert.deepEqual(seen, ["prepareReturn", "applyReturn", "abortReturn", "confirmReturn"]);
});

test("return playback requires the original element and a seekable timestamp, and survives play rejection", async () => {
  const video = Object.assign(new EventTarget(), { currentSrc: "https://media.test/movie.mp4",
    isConnected: true, currentTime: 12, duration: 60, playbackRate: 1, readyState: 4,
    paused: false, volume: 0.4, muted: false, pause() { this.paused = true; },
    seekable: { length: 1, start: () => 4, end: () => 60 },
    async play() { if (this.denied) throw Error("blocked"); this.paused = false; } });
  const context = { deepVideos: () => [video], location: { href: "https://page.test/watch" },
    performance: { now: () => 0 }, AbortController, setTimeout, clearTimeout, safeRuntimeSendMessage() {} };
  const block = source.slice(source.indexOf("let relayFeeder"), source.indexOf("const titleDocumentStartedAt"));
  require("node:vm").runInNewContext(block, context);
  const send = (op, position = 12) => context.handoffMessage({ id: "a", src: video.currentSrc, op, position });
  send("arm"); send("sample"); send("finish");
  const back = (position) => context.returnPlayback({ id: "a", position });
  assert.equal((await back(0)).ok, false);
  context.location.href += "/next";
  assert.equal((await back(30)).ok, false);
  context.location.href = "https://page.test/watch";
  video.denied = true;
  assert.equal((await back(30)).ok, false);
  assert.equal(video.currentTime, 12);
  assert.equal(video.paused, true);
  video.denied = false;
  assert.equal((await back(31)).ok, true);
  assert.equal(video.currentTime, 31);
  assert.equal(video.paused, false);
  assert.equal((await back(32)).ok, false);
});

test("an offset MSE producer transfers only its audio and releases its mute when a newer owner supersedes it", () => {
  let time = 0;
  const video = Object.assign(new EventTarget(), { currentSrc: "blob:https://media.test/movie",
    isConnected: true, currentTime: 4, duration: Infinity, playbackRate: 1.5,
    readyState: 4, paused: false, volume: 0.5, muted: false });
  const context = { deepVideos: () => [video], location: { href: "https://page.test/watch" },
    performance: { now: () => time }, AbortController, safeRuntimeSendMessage() {} };
  const block = source.slice(source.indexOf("let relayFeeder"), source.indexOf("const titleDocumentStartedAt"));
  require("node:vm").runInNewContext(block, context);
  const send = (id, op, position) => context.handoffMessage({ id, op, src: video.currentSrc, position });
  assert.equal(send("old", "arm").rate, 1.5);
  time = 1000;
  video.currentTime = 5.5;
  assert.equal(send("old", "sampleFeeder", 5.5).muted, false);
  assert.equal(video.muted, true);
  assert.equal(video.paused, false);
  assert.equal(send("new", "arm").ok, true);
  assert.equal(video.muted, false);
  assert.equal(send("old", "cancel").ok, false);
});

test("handoff samples and pauses only the original advancing element, then restores it on cancellation", () => {
  const video = Object.assign(new EventTarget(), { currentSrc: "https://media.test/movie.mp4",
    isConnected: true, currentTime: 12, duration: 60, playbackRate: 1, readyState: 4,
    paused: false, volume: 0.5, muted: false, pause() { this.paused = true; },
    play() { this.paused = false; return Promise.resolve(); } });
  const context = { deepVideos: () => [video], location: { href: "https://page.test/watch" },
    performance: { now: () => 0 }, AbortController, safeRuntimeSendMessage() {} };
  const block = source.slice(source.indexOf("let handoffOwner"), source.indexOf("const titleDocumentStartedAt"));
  require("node:vm").runInNewContext(block, context);
  const send = (op, position, id = "a") => context.handoffMessage({ op, id, src: video.currentSrc, position });
  assert.equal(send("arm").ok, true);
  assert.equal(send("sample", 12, "old").ok, false);
  assert.equal(send("sample", 10).paused, false);
  assert.equal(send("sample", 12).paused, true);
  assert.equal(video.paused, true);
  send("cancel");
  assert.equal(video.paused, false);
  send("arm");
  video.dispatchEvent(new Event("seeking"));
  assert.equal(send("sample", 12).ok, false);
  send("cancel");
  send("arm");
  context.location.href += "/next";
  assert.equal(send("sample", 12).ok, false);
  assert.equal(video.paused, false);
});

test("seeks rebase only during browser ownership at each supported rate and mute state", () => {
  for (const rate of [0.25, 0.5, 1, 1.25, 2, 4, 16]) for (const muted of [false, true]) {
    let time = 0;
    const video = Object.assign(new EventTarget(), { currentSrc: "https://media.test/movie.mp4",
      isConnected: true, currentTime: 1, duration: 120, playbackRate: rate, readyState: 4,
      paused: false, volume: 0.5, muted, pause() { this.paused = true; },
      async play() { this.paused = false; } });
    const context = { deepVideos: () => [video], location: { href: "https://page.test/watch" },
      performance: { now: () => time }, AbortController, safeRuntimeSendMessage() {} };
    const block = source.slice(source.indexOf("let relayFeeder"), source.indexOf("const titleDocumentStartedAt"));
    require("node:vm").runInNewContext(block, context);
    const send = (op, position) => context.handoffMessage({ id: "owner", src: video.currentSrc, op, position });
    assert.ok(send("arm").ok);
    video.currentTime = 30;
    video.seeking = true;
    video.dispatchEvent(new Event("seeking"));
    assert.equal(send("sample", 30).paused, false);
    assert.equal(video.paused, false);
    video.seeking = false;
    video.dispatchEvent(new Event("seeked"));
    time += 1000;
    video.currentTime += rate;
    video.seekable = { length: 1 };
    assert.equal(send("sample", video.currentTime - 0.12).paused, false);
    assert.equal(send("sample", video.currentTime).paused, true);
    send("cancel");
    assert.equal(video.paused, false);
    assert.equal(video.muted, muted);
    assert.equal(video.playbackRate, rate);
  }
});

function handoffContext(overrides = {}, contextOverrides = {}) {
  const video = Object.assign(new EventTarget(), {
    currentSrc: "https://media.test/movie.mp4", isConnected: true, currentTime: 30, duration: 120,
    playbackRate: 1, readyState: 4, paused: false, volume: 0.5, muted: false,
    pause() { this.paused = true; }, play() { this.paused = false; return Promise.resolve(); },
    seekable: { length: 1, start: () => 0, end: () => 120 }, ...overrides,
  });
  const context = { deepVideos: () => [video], location: { href: "https://page.test/watch" },
    performance: { now: () => 0 }, AbortController, setTimeout, clearTimeout, safeRuntimeSendMessage() {},
    ...contextOverrides };
  const block = source.slice(source.indexOf("let relayFeeder"), source.indexOf("const titleDocumentStartedAt"));
  require("node:vm").runInNewContext(block, context);
  const send = (op, position) => context.handoffMessage({ id: "a", op, src: video.currentSrc, position });
  return { video, context, send };
}

test("a relay feeder that falls back to a page is unmuted and paused before the retry", async () => {
  const { video, context, send } = handoffContext();
  assert.equal(send("arm").ok, true);
  assert.equal(send("sampleFeeder", 30).ok, true);
  assert.equal(video.muted, true, "the relay mutes its own feeder");
  assert.equal(video.paused, false);
  const held = send("hold");
  assert.equal(held.ok, true);
  assert.equal(held.paused, true);
  assert.equal(video.paused, true, "the browser must stop streaming behind mpv");
  assert.equal(video.muted, false, "the audio mute belonged to the relay and is released");
  // A paused held launch stays reversible: Ctrl+Alt+B resumes it with sound.
  send("finish");
  const back = await context.returnPlayback({ id: "a", position: 44 });
  assert.equal(back.ok, true);
  assert.equal(video.currentTime, 44);
  assert.equal(video.paused, false);
  assert.equal(video.muted, false);
});

test("Ctrl+Alt+B unmutes and seeks a feeder that is still playing", async () => {
  const { video, context, send } = handoffContext();
  send("arm");
  send("sampleFeeder", 30);
  assert.equal(video.muted, true);
  send("finish");
  const back = await context.returnPlayback({ id: "a", position: 58 });
  assert.equal(back.ok, true);
  assert.equal(video.muted, false, "browser audio returns with the element");
  assert.equal(video.currentTime, 58);
  assert.equal(video.paused, false);
});

// YouTube rotates its MSE blob between the arm reply and the hold. Refusing the
// pause there left the page playing (unpaused audio) for the whole cold launch.
test("a rotated player source still pauses the armed element", async () => {
  const { video, context, send } = handoffContext();
  assert.equal(send("arm").ok, true);
  video.currentSrc = "blob:https://page.test/rotated";
  const held = send("hold");
  assert.equal(held.ok, true);
  assert.equal(held.paused, true);
  assert.equal(video.paused, true, "the page must stop before mpv starts");
  assert.equal(send("sample", video.currentTime).ok, true, "the commit adopts the rotated source");
  send("finish");
  const back = await context.returnPlayback({ id: "a", position: 44 });
  assert.equal(back.ok, true);
  assert.equal(video.paused, false);
});

test("a buffering resume before the hold does not disable the pause", () => {
  const sent = [];
  const { video, send } = handoffContext({}, {
    safeRuntimeSendMessage: (message) => sent.push(message),
  });
  assert.equal(send("arm").ok, true);
  video.paused = true;
  video.paused = false;
  video.dispatchEvent(new Event("play"));
  video.dispatchEvent(new Event("emptied"));
  assert.equal(video.paused, false, "the page's own player still owns the element");
  const held = send("hold");
  assert.equal(held.ok, true);
  assert.equal(held.paused, true);
  assert.equal(video.paused, true);
  assert.deepEqual(sent, [], "a page resume is not an interruption before the hold");
});

test("a resume after the hold still cancels the transfer", () => {
  const sent = [];
  const { video, send } = handoffContext({}, {
    safeRuntimeSendMessage: (message) => sent.push(message),
  });
  assert.equal(send("arm").ok, true);
  assert.equal(send("hold").ok, true);
  video.paused = false;
  video.dispatchEvent(new Event("play"));
  assert.deepEqual(sent.map((message) => message.type), ["cancelPlaybackHandoff"]);
});

test("a held element pauses and only commits from an aligned paused position", () => {
  const { video, send } = handoffContext();
  assert.equal(send("arm").ok, true);
  const held = send("hold");
  assert.equal(held.paused, true);
  assert.equal(video.paused, true, "a direct launch pauses before the host starts");
  const aligned = send("sample", video.currentTime);
  assert.equal(aligned.ok, true);
  assert.equal(aligned.paused, true);
  const drifted = send("sample", video.currentTime + 9);
  assert.equal(drifted.ok, true);
  assert.equal(drifted.paused, false, "a mismatched clock keeps the loader");
  assert.equal(video.paused, true, "sampling never resumes the browser element");
});
