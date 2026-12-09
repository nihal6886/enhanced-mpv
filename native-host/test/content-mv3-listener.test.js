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
