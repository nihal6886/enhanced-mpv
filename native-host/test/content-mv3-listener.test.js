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
  assert.match(body, /pauseVideos[\s\S]{0,200}return true;/);
  assert.match(body, /getVideoState[\s\S]{0,200}return true;/);
});

test("repeated takeover and MSE relay handoff preserve the source player's playback state", async () => {
  const video = { currentSrc: "blob:https://page.test/video", paused: false, muted: false,
    play() { this.paused = false; return Promise.resolve(); }, pause() { this.paused = true; } };
  let listener;
  const context = { chrome: { runtime: { onMessage: { addListener(fn) { listener = fn; } } } },
    deepVideos: () => [video], hookRequest: async () => ({ ok: true }) };
  require("node:vm").runInNewContext("let takeoverRestore = [];\n" + listenerBody(), context);
  const send = (type) => new Promise((resolve) => listener({ type }, {}, resolve));
  await send("TAKEOVER_PAUSE");
  await send("TAKEOVER_PAUSE");
  await send("mseStart");
  await send("mseFeed");
  assert.equal(video.paused, false, "the browser must keep producing relay chunks");
  assert.equal(video.muted, true);
  await send("mseStop");
  assert.equal(video.paused, true);
  await send("TAKEOVER_RESUME");
  assert.equal(video.paused, false);
  assert.equal(video.muted, false);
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
