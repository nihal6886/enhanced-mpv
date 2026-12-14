"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const taxonomy = require("../../browser-extension/shared/player-taxonomy.js");
const { buildPlan, pickReady } = require("../stream-plan");

const evidence = (extra = {}) => ({
  ageMs: 10, status: 206, advancing: true, paired: true,
  qualityEpoch: 3, origin: "response", ...extra,
});

function createBackgroundHarness() {
  const file = path.join(__dirname, "..", "..", "browser-extension", "background.js");
  const code = fs.readFileSync(file, "utf8");
  const noop = () => {};
  const emptyListener = { addListener: noop };
  const chrome = {
    runtime: {
      id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      lastError: null,
      onMessage: emptyListener,
      onInstalled: emptyListener,
      onStartup: emptyListener,
      sendMessage: async () => ({ ok: true }),
      connectNative: () => ({
        posted: [], disconnected: false,
        onMessage: { addListener: noop }, onDisconnect: { addListener: noop },
        postMessage: noop, disconnect: noop,
      }),
      sendNativeMessage: (_host, payload, cb) => cb({ ok: true, code: "OK", config: {} }),
    },
    webRequest: { onBeforeRequest: emptyListener, onBeforeSendHeaders: emptyListener, onHeadersReceived: emptyListener },
    contextMenus: { onClicked: emptyListener, removeAll: noop, create: noop },
    tabs: {
      onRemoved: emptyListener,
      onUpdated: emptyListener,
      query: async () => [],
      get: async () => null,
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
    Headers,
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
  for (const name of ["token-horizon.js", "browser-subtitles.js", "bridge-session.js", "intent-policy.js"]) {
    vm.runInContext(fs.readFileSync(path.join(shared, name), "utf8"), sandbox, { filename: name });
  }
  vm.runInContext(code, sandbox, { filename: file });
  return { bg: sandbox };
}

describe("ready selection", () => {
  it("fresh muxed MP4 uses one targeted read and zero probes", async () => {
    let probes = 0;
    const candidate = {
      url: "https://cdn.example.test/movie.mp4", kind: "mp4", headers: {},
      evidence: evidence(),
    };
    assert.deepEqual(pickReady(
      { candidates: [candidate] }, { qualityEpoch: 3 }), { index: 0, reason: "direct" });
    const plan = await buildPlan(
      { pageUrl: "https://page.test/watch", candidates: [candidate] },
      { qualityEpoch: 3 },
      {
        probe: async () => { probes++; throw new Error("must not probe"); },
        fetchImpl: async () => { throw new Error("must not fetch"); },
      });
    assert.equal(probes, 0);
    assert.equal(plan.primary.url, candidate.url);
  });

  it("a silent high rung loses to the audible master", () => {
    const silent = {
      url: "https://cdn.example.test/video.m3u8", kind: "hls-video-only", headers: {},
      evidence: evidence({ paired: false }),
    };
    const master = {
      url: "https://cdn.example.test/master.m3u8", kind: "hls-master", headers: {},
      evidence: evidence({ paired: true }),
    };
    assert.deepEqual(
      pickReady({ candidates: [silent, master] }, { qualityEpoch: 3 }),
      { index: 1, reason: "manifest" });
  });

  it("an explicit page beats a ready capture", async () => {
    const h = createBackgroundHarness();
    const tab = { id: 42, url: "https://page.test/watch" };
    const state = h.bg.getState(42);
    state.videos.push({
      id: "v1", url: "https://cdn.example.test/movie.mp4", kind: "mp4",
      headers: {}, time: Date.now(), score: 100,
    });
    const payload = await h.bg.buildPayload(tab, tab.url, { forcePageUrl: true, action: "play" });
    assert.equal(payload.url, tab.url);
    assert.equal(payload.forcePageUrl, true);
  });

  it("stale generation or audio mismatch cannot bypass extraction", () => {
    const candidate = {
      url: "https://cdn.example.test/movie.mp4", kind: "mp4", headers: {},
      audioLanguage: "es", evidence: evidence(),
    };
    assert.equal(pickReady({ candidates: [candidate] }, { qualityEpoch: 4 }), null);
    assert.equal(pickReady(
      { candidates: [candidate] },
      { qualityEpoch: 3, selectedAudioTrack: { language: "en" } }), null);
    assert.equal(pickReady(
      { candidates: [{ ...candidate, evidence: evidence({ ageMs: 2001 }) }] },
      { qualityEpoch: 3 }), null);
  });

  it("a slow unselected subtitle cannot delay posting", async () => {
    const h = createBackgroundHarness();
    let cueReads = 0;
    h.bg.chrome.scripting.executeScript = async () => {
      cueReads++;
      await new Promise((resolve) => setTimeout(resolve, 400));
      return [{ result: "WEBVTT\n\n00:00.000 --> 00:01.000\nLate" }];
    };
    const tab = { id: 42, url: "https://page.test/watch" };
    const state = h.bg.getState(42);
    state.videos.push({
      id: "v1", url: "https://cdn.example.test/movie.mp4", kind: "mp4",
      headers: {}, time: Date.now(), score: 100,
    });
    state.subs.push(
      { url: "blob:https://page.test/selected", language: "en", label: "English", frameId: 0 },
      { url: "blob:https://page.test/unselected", language: "es", label: "Spanish", frameId: 0 });
    const started = Date.now();
    const payload = await h.bg.buildPayload(tab, tab.url, { action: "play" });
    assert.ok(Date.now() - started < 300, "posting must not wait on unselected cue reads");
    assert.equal(cueReads, 0, "unselected blob cues are never read on the posting path");
    assert.equal(payload.subtitles.length, 2);
  });
});
