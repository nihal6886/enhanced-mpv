"use strict";

// In-player quality upgrades (720p -> 1080p): the promoted rung has to beat the
// liveness-verified rung it replaced, its split audio must be re-bound for the
// new quality epoch, and a prepared master for the old rung must stop answering.

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const prepare = require("../prepare-cache");

const NOW = 1_700_000_000_000;
const V720 = "https://cdn.test/hls/720/index.m3u8";
const V1080 = "https://cdn.test/hls/1080/index.m3u8";
const AUDIO_720 = "https://cdn.test/hls/720/audio.m3u8";
const AUDIO_1080 = "https://cdn.test/hls/1080/audio.m3u8";

function createHarness() {
  const source = path.join(__dirname, "..", "..", "browser-extension");
  const noop = () => {};
  const listener = { addListener: noop };
  const onMessageListeners = [];
  const clock = { now: NOW };
  class FakeDate extends Date {
    static now() { return clock.now; }
  }
  const chrome = {
    runtime: {
      id: "test-extension",
      lastError: null,
      onMessage: { addListener: (fn) => onMessageListeners.push(fn) },
      onInstalled: listener,
      onStartup: listener,
      getManifest: () => ({ version: "test" }),
      sendMessage: async () => ({ ok: true }),
      sendNativeMessage: (_host, _payload, cb) => { if (cb) cb({ ok: true }); },
      connectNative: () => ({ onMessage: listener, onDisconnect: listener, postMessage: noop, disconnect: noop }),
    },
    webRequest: {
      onBeforeRequest: listener,
      onBeforeSendHeaders: listener,
      onSendHeaders: listener,
      onHeadersReceived: listener,
    },
    contextMenus: { onClicked: listener, removeAll: noop, create: noop },
    commands: { onCommand: listener },
    tabs: {
      onRemoved: listener,
      onUpdated: listener,
      query: async () => [],
      get: async () => null,
      sendMessage: async () => null,
    },
    action: { setBadgeBackgroundColor: noop, setBadgeTextColor: noop, setBadgeText: noop },
    storage: {
      session: { get: async () => ({}), set: async () => {}, remove: async () => {} },
      local: { get: async () => ({}), set: async () => {}, remove: async () => {} },
      sync: { get: async () => ({}) },
    },
    cookies: { getAll: async () => [] },
    notifications: { create: async () => {} },
    scripting: { executeScript: async () => [] },
  };
  const sandbox = {
    chrome,
    navigator: { userAgent: "test" },
    URL,
    Date: FakeDate,
    fetch: async () => { throw new Error("unexpected fetch"); },
    AbortController,
    AbortSignal,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    console: { log: noop, warn: noop, error: noop, debug: noop },
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  for (const file of ["shared/stream-score.js", "shared/token-horizon.js", "shared/launch-status.js"]) {
    vm.runInContext(fs.readFileSync(path.join(source, file), "utf8"), sandbox, { filename: file });
  }
  vm.runInContext(fs.readFileSync(path.join(source, "background.js"), "utf8"), sandbox, { filename: "background.js" });
  return {
    bg: sandbox,
    clock,
    onMessageListeners,
    lexical: (expr) => vm.runInContext(expr, sandbox),
  };
}

async function sendToBackground(harness, tabId, msg) {
  const listener = harness.onMessageListeners[0];
  assert.ok(listener, "background must register a runtime.onMessage listener");
  let response;
  listener(msg, { tab: { id: tabId }, frameId: 0 }, (value) => { response = value; });
  await new Promise((resolve) => setImmediate(resolve));
  return response;
}

describe("quality switch promotion", () => {
  it("promotes the new 1080p rung over a liveness-verified 720p rung and re-binds split audio", async () => {
    const h = createHarness();
    const tabId = 7;
    const state = h.bg.getState(tabId);
    state.page.url = "https://page.test/watch";
    state.nowPlaying = { videoHeight: 720, videoWidth: 1280, currentTime: 30 };
    state.videos = [{
      id: "rung-720",
      url: V720,
      kind: "hls-video-only",
      score: 9000, // +5000 liveness and +4000 sticky live boost
      liveBoosted: true,
      height: 720,
      headers: {},
      manifestInfo: { isMaster: false },
      segmentEvidence: { directory: "x", lastSeen: 0, siblings: 3, playing: true },
    }];
    state.audioStreams = [{
      url: AUDIO_720,
      kind: "hls-audio-only",
      score: 100,
      bitrate: 128000,
      qualityEpoch: 0,
      headers: {},
    }];

    const response = await sendToBackground(h, tabId, { type: "qualityChanged", width: 1920, height: 1080, src: "" });

    assert.equal(response.ok, true);
    assert.equal(response.qualityEpoch, 1);
    const after = h.bg.getState(tabId);
    assert.equal(after.nowPlaying.videoHeight, 1080);
    assert.equal(after.nowPlaying.videoWidth, 1920);
    assert.equal(after.videos[0].liveBoosted, false, "the stale live boost decays");
    assert.ok(after.videos[0].score < 9000, `the old rung loses its boost (${after.videos[0].score})`);

    const probed = (key) => h.lexical(`audioProbeDone.has(${JSON.stringify(key)})`);
    await h.bg.ensureAudioRecovery(tabId, V720, {}, 0);
    assert.equal(probed(`7|1|${V720}`), true,
      "recovery re-runs for the new epoch even though audioStreams is not empty");
    assert.equal(probed(`7|0|${V720}`), false);

    h.bg.addAudioStream(tabId, AUDIO_1080, { bitrate: 192000, headers: {} });
    const scored = h.bg.scoreStreamCandidate(V1080, {}, tabId, after.videos, after.audioStreams, 0, { height: 1080 });
    assert.ok(scored.score > 5000, `promoted rung must outrank the old one (${scored.score})`);
    assert.ok((scored.reasons || []).includes("quality promotion"));
    assert.equal(scored.audioUrl, AUDIO_1080, "the higher rung pairs to its own audio sibling");

    h.bg.upsert(after.videos, {
      url: V1080,
      kind: "hls-video-only",
      score: scored.score,
      audioUrl: scored.audioUrl,
      height: 1080,
      headers: {},
    }, (video) => video.url.split("?")[0]);
    after.videos.sort((a, b) => b.score - a.score);
    assert.equal(after.videos[0].url, V1080);

    h.bg.rekindleAudioPairing(tabId, V1080);
    assert.equal(after.videos.find((video) => video.url === V1080).audioUrl, AUDIO_1080);
  });

  it("player:switch-quality opens a new epoch for the requested rung", async () => {
    const h = createHarness();
    const response = await sendToBackground(h, 5, {
      type: "player:switch-quality",
      width: 1920,
      height: 1080,
      url: "https://cdn.test/master.m3u8?q=1080",
    });
    assert.equal(response.ok, true);
    assert.equal(response.qualityEpoch, 1);
    const state = h.bg.getState(5);
    assert.equal(state.qualityChangedAt, NOW);
    assert.equal(state.nowPlaying.videoHeight, 1080);
    assert.ok(state.videos.some((video) => video.url === "https://cdn.test/master.m3u8?q=1080"));
  });

  it("a query change on the same path drops stale verified/manifestInfo/playUrl", () => {
    const h = createHarness();
    const base = "https://cdn.test/master.m3u8";
    const list = [{
      url: base + "?sig=old",
      id: "candidate",
      verified: true,
      manifestInfo: { isMaster: true },
      playUrl: "https://127.0.0.1/synth.m3u8",
      preResolvedAt: NOW - 1000,
      qualities: [{ label: "1080p" }],
      audioUrl: AUDIO_720,
      audioHeaders: { referer: "https://page.test" },
      score: 9000,
    }];

    h.bg.upsert(list, { url: base + "?sig=new", score: 10 }, (video) => video.url.split("?")[0]);

    assert.equal(list.length, 1);
    assert.equal(list[0].url, base + "?sig=new");
    assert.equal(list[0].verified, false);
    for (const key of ["manifestInfo", "playUrl", "preResolvedAt", "qualities", "audioHeaders"]) {
      assert.equal(list[0][key], undefined, `${key} must not survive a token/query change`);
    }

    h.bg.upsert(list, { url: base + "?sig=new", score: 12, verified: true }, (video) => video.url.split("?")[0]);
    assert.equal(list[0].verified, true, "the same URL keeps its verdict");
  });
});

describe("prepared plan freshness", () => {
  it("rejects a cached plan when the target height or paired audio changes", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "enhanced-mpv-quality-"));
    const cacheDir = path.join(dir, "prepare");
    const url = "https://cdn.test/hls/index.m3u8?sig=1";
    try {
      prepare.writePrepared({
        candidate: { url, headers: {}, audioUrl: AUDIO_720 },
        ok: true,
        reason: "playable",
        status: 206,
        kind: "hls-media",
        parsed: { kind: "hls-media", variants: [{ height: 1080, bandwidth: 5000000 }], duration: 900 },
      }, { cacheDir, now: NOW, targetHeight: 1080 });

      const options = { cacheDir, now: NOW };
      const read = (intentOverrides = {}, candidateOverrides = {}) => prepare.preparedResults({
        candidates: [{ url, headers: {}, ...candidateOverrides }],
        currentHeight: 1080,
        ...intentOverrides,
      }, {}, options);

      assert.equal(read().length, 1, "matching height and audio hit");
      assert.equal(read({ currentHeight: 720 }).length, 0, "a 720p click must not reuse the 1080p master");
      assert.equal(read({}, { audioUrl: AUDIO_1080 }).length, 0, "another audio sibling must miss");
      assert.equal(read({}, { audioUrl: AUDIO_720 }).length, 1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
