"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

class FakeTrackElement {
  constructor(src, language, label, kind = "subtitles") {
    this.src = src;
    this.srclang = language;
    this.label = label;
    this.kind = kind;
  }
  getAttribute(name) {
    return name === "srclang" ? this.srclang : "";
  }
}

class FakeMutationObserver {
  constructor(callback) {
    this.callback = callback;
    this.disconnected = false;
    FakeMutationObserver.latest = this;
  }
  observe() {}
  disconnect() { this.disconnected = true; }
}

function createContentWatcher() {
  const source = fs.readFileSync(path.join(__dirname, "../../browser-extension/content.js"), "utf8");
  const start = source.indexOf("let lateSubtitleCapture = null;");
  const end = source.indexOf("function isResumable", start);
  assert.ok(start >= 0 && end > start, "content late capture block should be present");
  const listeners = new Map();
  const sent = [];
  const hookCalls = [];
  const trackElements = [];
  const intervals = new Map();
  const document = {
    documentElement: {},
    querySelectorAll: () => trackElements,
    addEventListener: (name, listener) => listeners.set(name, listener),
    removeEventListener: (name) => listeners.delete(name),
  };
  const context = {
    document,
    location: { href: "https://player.example.test/embed" },
    titleRoute: 0,
    HTMLTrackElement: FakeTrackElement,
    MutationObserver: FakeMutationObserver,
    clearInterval: (id) => intervals.delete(id),
    clearTimeout,
    setTimeout,
    setInterval(callback, delay) {
      intervals.set(1, { callback, delay });
      return 1;
    },
    deepVideos: () => [],
    hookRequest: async (op) => { hookCalls.push(op); return { ok: true }; },
    mediaCapture: (() => {
      let sequence = 0;
      return () => ({
        url: "https://player.example.test/embed",
        documentStartedAt: 100,
        route: 0,
        sequence: ++sequence,
        startedAt: Date.now(),
      });
    })(),
    requestPlayerGraphs: async () => [],
    empvIdentity: () => ({ doc: "late-doc", route: 1 }),
    refreshMediaRoute() {},
    safeRuntimeSendMessage: (message) => { sent.push(message); return Promise.resolve(); },
  };
  vm.runInNewContext(source.slice(start, end) +
    "\nthis.startLateSubtitleCapture = startLateSubtitleCapture;" +
    "\nthis.stopLateSubtitleCapture = stopLateSubtitleCapture;", context);
  return { context, hookCalls, intervals, listeners, sent, trackElements };
}

async function until(predicate, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("condition not met in time");
}

test("the armed frame reports a late DOM track from its mutation event and cleans up", async () => {
  const watcher = createContentWatcher();
  try {
    assert.equal(watcher.context.startLateSubtitleCapture("watch-1", 9000), true);
    await until(() => watcher.sent.some((message) => message.type === "lateSubtitleCapture"));

    watcher.trackElements.push(new FakeTrackElement(
      "blob:https://player.example.test/caption-1", "en", "English"));
    FakeMutationObserver.latest.callback([]);
    await until(() => watcher.sent.some((message) =>
      message.type === "lateSubtitleCapture" && message.tracks.length === 1));

    const capture = watcher.sent.find((message) =>
      message.type === "lateSubtitleCapture" && message.tracks.length === 1);
    assert.deepEqual({ ...capture.tracks[0] }, {
      src: "blob:https://player.example.test/caption-1",
      srclang: "en",
      label: "English",
      kind: "subtitles",
    });
    assert.equal(watcher.context.stopLateSubtitleCapture("watch-1", true), true);
    assert.equal(FakeMutationObserver.latest.disconnected, true);
    assert.equal(watcher.intervals.size, 0, "the bounded fallback interval is cleared on stop");
    assert.equal(watcher.listeners.has("__empv_subtitle_update"), false);
    assert.ok(watcher.hookCalls.includes("lateSubsStop"));
    assert.ok(watcher.sent.some((message) => message.type === "lateSubtitleWatchEnded"));
  } finally {
    watcher.context.stopLateSubtitleCapture("watch-1", true);
  }
});
