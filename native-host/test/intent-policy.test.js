"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const taxonomy = require("../../browser-extension/shared/player-taxonomy.js");
const { decide, createWarmLease } = require("../../browser-extension/shared/intent-policy.js");

const PREFS = { pointerPrewarm: true, prepareStreams: true, keepWarm: true };

describe("intent policy", () => {
  it("one hundred inactive updates cause zero native requests", async () => {
    const file = path.join(__dirname, "..", "..", "browser-extension", "background.js");
    const code = fs.readFileSync(file, "utf8");
    const noop = () => {};
    const emptyListener = { addListener: noop };
    const updatedListeners = [];
    let nativeCalls = 0;
    let connects = 0;
    const chrome = {
      runtime: {
        id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        lastError: null,
        onMessage: emptyListener,
        onInstalled: emptyListener,
        onStartup: emptyListener,
        sendMessage: async () => ({ ok: true }),
        connectNative: () => { connects++; return { postMessage: noop, onMessage: emptyListener, onDisconnect: emptyListener, disconnect: noop }; },
        sendNativeMessage: (_host, payload, cb) => { nativeCalls++; cb({ ok: true, code: "OK", config: {} }); },
      },
      webRequest: { onBeforeRequest: emptyListener, onBeforeSendHeaders: emptyListener, onHeadersReceived: emptyListener },
      contextMenus: { onClicked: emptyListener, removeAll: noop, create: noop },
      tabs: {
        onRemoved: emptyListener,
        onUpdated: { addListener: (fn) => updatedListeners.push(fn) },
        onActivated: emptyListener,
        query: async () => [],
        get: async (id) => ({ id, active: false, url: "https://www.youtube.com/watch?v=O8yWDJDyu70" }),
        sendMessage: async () => null,
      },
      action: { setBadgeBackgroundColor: noop, setBadgeTextColor: noop, setBadgeText: noop },
      storage: {
        session: { get: async () => ({}), set: async () => {}, remove: async () => {} },
        local: { get: async () => ({}), set: async () => {}, remove: async () => {} },
        sync: { get: async () => ({ extension: {} }) },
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
      fetch: async () => { throw new Error("unexpected fetch"); },
      AbortController,
      AbortSignal,
      setTimeout,
      clearTimeout,
      console: { log: noop, warn: noop, error: noop },
    };
    sandbox.globalThis = sandbox;
    sandbox.EnhancedMpvTaxonomy = taxonomy;
    vm.createContext(sandbox);
    const shared = path.join(__dirname, "..", "..", "browser-extension", "shared");
    for (const name of ["token-horizon.js", "browser-subtitles.js", "bridge-session.js", "intent-policy.js", "launch-status.js"]) {
      vm.runInContext(fs.readFileSync(path.join(shared, name), "utf8"), sandbox, { filename: name });
    }
    vm.runInContext(code, sandbox, { filename: file });
    const listener = updatedListeners[updatedListeners.length - 1];
    assert.equal(typeof listener, "function");
    for (let i = 0; i < 100; i++) {
      listener(1, { status: "loading", url: "https://www.youtube.com/watch?v=O8yWDJDyu70" },
        { id: 1, active: false, url: "https://www.youtube.com/watch?v=O8yWDJDyu70" });
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(nativeCalls, 0);
    assert.equal(connects, 0);
    for (let i = 0; i < 100; i++) {
      assert.equal(decide({ active: false, visible: true, playing: true, advancedMs: 5000 }, PREFS).level, "none");
    }
  });

  it("hover without the preference is inert", () => {
    const decision = decide(
      { active: true, visible: true, playing: false, hoverAgeMs: 10 },
      { pointerPrewarm: false, prepareStreams: true, keepWarm: true });
    assert.equal(decision.level, "none");
    assert.equal(decision.extract, false);
    assert.equal(decision.prime, false);
  });

  it("two samples spanning 750 ms start exactly one warm operation", () => {
    const first = decide({ active: true, visible: true, playing: true, advancedMs: 0 }, PREFS);
    assert.equal(first.level, "observe");
    const second = decide({ active: true, visible: true, playing: true, advancedMs: 750 }, PREFS);
    assert.equal(second.level, "warm");
    let now = 10000;
    const lease = createWarmLease(() => now);
    assert.equal(lease.tryStart("page-1", 1), true);
    assert.equal(lease.tryStart("page-1", 1), true);
    assert.equal(lease.isActive(), true);
    lease.release(1);
    now += 1000;
    assert.equal(lease.tryStart("page-1", 1), false, "cooldown blocks an immediate restart");
  });

  it("hidden tabs stop extraction and release unclaimed work", () => {
    assert.equal(decide({ active: true, visible: false, playing: true, advancedMs: 5000 }, PREFS).level, "none");
    const lease = createWarmLease(() => 0);
    assert.equal(lease.tryStart("page-1", 7), true);
    lease.release(7);
    assert.equal(lease.isActive(), false);
    const extractor = fs.readFileSync(
      path.join(__dirname, "..", "..", "browser-extension", "content-extractor.js"), "utf8");
    assert.match(extractor, /visibilitychange[\s\S]{0,200}pauseExtractionIfIdle/);
    assert.match(extractor, /function pauseExtractionIfIdle\(\) \{[^}]*stopIdleExtraction\(\)/);
    assert.doesNotMatch(extractor, /setInterval\(/);
  });

  it("two tabs sharing identity do not cancel the surviving lease", () => {
    const lease = createWarmLease(() => 1000);
    assert.equal(lease.tryStart("page-1", 1), true);
    assert.equal(lease.tryStart("page-1", 2), true);
    lease.release(1);
    assert.equal(lease.isActive(), true);
    assert.equal(lease.identity(), "page-1");
    lease.release(2);
    assert.equal(lease.isActive(), false);
  });
});
