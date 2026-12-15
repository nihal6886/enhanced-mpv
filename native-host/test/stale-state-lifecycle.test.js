"use strict";

// Stale-state lifecycle: a page reload, a cross-origin hop and a finished mpv
// session must all drop the sticky per-tab evidence (telemetry, hot-attach
// markers, liveness verdicts, prepared plans) the previous page produced.
// background.js runs in a vm sandbox with a minimal chrome stub, mirroring
// tab-reset.test.js; the host side is exercised through the real modules.

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");

const prepare = require("../prepare-cache");
const { handle } = require("../index");

const LAUNCH_TELEMETRY_TTL_MS = 90_000; // mirrors background.js
const BASE_NOW = 1_700_000_000_000;

function createBackgroundHarness() {
  const code = fs.readFileSync(
    path.join(__dirname, "..", "..", "browser-extension", "background.js"), "utf8");

  const clock = { now: BASE_NOW };
  class FakeDate extends Date {
    static now() { return clock.now; }
  }

  const onUpdatedListeners = [];
  const onRemovedListeners = [];
  const onMessageListeners = [];
  const sessionStore = {};
  const nativePayloads = [];
  const ports = [];

  const noop = () => {};
  const emptyListener = { addListener: noop };
  const collect = (sink) => ({ addListener: (fn) => sink.push(fn) });

  const chrome = {
    runtime: {
      id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      lastError: null,
      onMessage: collect(onMessageListeners),
      onInstalled: emptyListener,
      onStartup: emptyListener,
      getManifest: () => ({ version: "test" }),
      sendMessage: async () => ({ ok: true }),
      sendNativeMessage: (_host, payload, cb) => {
        nativePayloads.push(payload);
        if (cb) cb({ ok: true });
      },
      connectNative: () => {
        const port = {
          onMessage: { addListener: (fn) => { port.receive = fn; } },
          onDisconnect: { addListener: (fn) => { port.lost = fn; } },
          postMessage: noop,
          disconnect: noop,
        };
        ports.push(port);
        return port;
      },
    },
    webRequest: {
      onBeforeRequest: emptyListener,
      onBeforeSendHeaders: emptyListener,
      onSendHeaders: emptyListener,
      onHeadersReceived: emptyListener,
    },
    contextMenus: { onClicked: emptyListener, removeAll: noop, create: noop },
    commands: { onCommand: emptyListener },
    tabs: {
      onRemoved: collect(onRemovedListeners),
      onUpdated: collect(onUpdatedListeners),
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
        get: async () => ({}),
        set: async () => {},
        remove: async () => {},
      },
      sync: { get: async () => ({ extension: { videoQuality: "best" } }) },
    },
    cookies: { getAll: async () => [] },
    notifications: { create: async () => {} },
    scripting: { executeScript: async () => [] },
  };

  const sandbox = {
    chrome,
    navigator: { userAgent: "test-agent" },
    URL,
    Date: FakeDate,
    fetch: async (url) => { throw new Error("Unexpected HTTP fetch: " + url); },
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
  // The worker loads the shared token-horizon module with importScripts; the vm
  // harness preloads the same file so expired signed URLs are really detected.
  vm.runInContext(
    fs.readFileSync(path.join(__dirname, "..", "..", "browser-extension", "shared", "token-horizon.js"), "utf8"),
    sandbox,
    { filename: "token-horizon.js" },
  );
  vm.runInContext(
    fs.readFileSync(path.join(__dirname, "..", "..", "browser-extension", "shared", "launch-status.js"), "utf8"),
    sandbox,
    { filename: "launch-status.js" },
  );
  vm.runInContext(code, sandbox, { filename: "background.js" });

  return {
    bg: sandbox,
    clock,
    onUpdatedListeners,
    onRemovedListeners,
    onMessageListeners,
    sessionStore,
    nativePayloads,
    ports,
    // Top-level `const` state lives in the context's global lexical scope, so a
    // second script in the same context can read the sticky structures.
    lexical: (expr) => vm.runInContext(expr, sandbox),
  };
}

async function flush() {
  await new Promise((resolve) => setImmediate(resolve));
}

function seedTelemetry(bg, tabId, pageUrl) {
  const state = bg.getState(tabId);
  state.page.url = pageUrl;
  state.videos.push({ url: "https://cdn.example/episode-1.m3u8", kind: "hls", score: 10 });
  state.nowPlaying = { title: "Episode 1", videoHeight: 720 };
  state.lastLaunch = { time: BASE_NOW - 1_000, url: "https://cdn.example/episode-1.m3u8" };
  return state;
}

describe("stale tab state lifecycle", () => {
  it("keeps captured captions when a relay is the only video", async () => {
    const h = createBackgroundHarness();
    const tabId = 91;
    const sub = { url: "https://subs.test/en.vtt", language: "en" };
    h.bg.chrome.tabs.sendMessage = async () => ({ ok: true, tracks: [{ mime: "video/mp4" }] });
    h.bg.getState(tabId).mse = true;
    h.bg.getState(tabId).mseFrameId = 0;
    let message;
    h.bg.openLaunchPort = async (plan) => { message = plan; return { result: { ok: true } }; };
    const result = h.bg.tryMseFallbackLaunch(tabId, { action: "play", tabId, subtitles: [sub] });
    await flush();
    h.ports[0].receive({ ok: true, token: String(tabId), videoRelayUrl: "http://127.0.0.1:11000/91/video" });
    await result;
    assert.equal(message.intent.tracks[0]?.url, sub.url);
    h.bg.stopMseRelay(tabId);
  });
  it("binds a live relay to the owning blob, frame, clock and speed without issuing an initial seek", async () => {
    const h = createBackgroundHarness();
    const tabId = 72;
    const src = "blob:https://player.example.test/source";
    const owner = h.bg.beginHandoff(tabId, 4, src);
    owner.rate = 1.25;
    h.bg.getState(tabId).mse = true;
    h.bg.chrome.tabs.sendMessage = async (_tab, message, target) => {
      if (message.type !== "mseStart") return null;
      assert.equal(target.frameId, 4);
      assert.equal(message.src, src);
      return { ok: true, offset: 2, tracks: [{ mime: "video/mp4" }] };
    };
    let launch;
    h.bg.openLaunchPort = async (plan, _payload, _attempt, _watch, bound) => {
      assert.equal(bound, owner);
      launch = plan;
      return { result: { ok: true } };
    };
    const result = h.bg.tryMseFallbackLaunch(tabId, { tabId, startTime: 14, action: "play" }, owner);
    await flush();
    h.ports[0].receive({ ok: true, token: "abcdef012345", videoRelayUrl: "http://127.0.0.1:11000/abcdef012345/video" });
    assert.equal((await result).ok, true);
    assert.equal(launch.handoffFeeder, true);
    assert.equal(launch.handoffRate, 1.25);
    assert.equal(owner.offset, 2);
    assert.equal(launch.intent.currentTime, 0);
    assert.equal(launch.start, 0);
    h.bg.stopMseRelay(tabId);
  });

  it("buffers early MSE appends only for the armed frame and drains in source order", async () => {
    for (const frameId of [0, 7]) {
      const h = createBackgroundHarness();
      const tabId = 51;
      const owner = h.bg.beginHandoff(tabId, frameId, "blob:https://media.test/source");
      h.bg.getState(tabId).mse = true;
      let relayAttemptId = null;
      h.bg.chrome.tabs.sendMessage = async (_tab, msg) => {
        if (msg && msg.type === "mseStart") relayAttemptId = msg.attemptId;
        return { ok: true, tracks: [{ mime: "video/mp4" }] };
      };
      h.bg.openLaunchPort = async () => ({ result: { ok: true } });
      const result = h.bg.tryMseFallbackLaunch(tabId, { tabId, action: "play" }, owner);
      const port = h.ports[0];
      const writes = [];
      port.postMessage = (message) => writes.push(message.action === "mseStart" ? "start" : message.kind);
      const append = (id, kind) => {
        let accepted;
        for (const listener of h.onMessageListeners) {
          listener({ type: "mseChunk", kind, attemptId: relayAttemptId, dataBase64: "YQ==" },
            { tab: { id: tabId }, frameId: id }, (reply) => { accepted = reply.ok; });
        }
        return accepted;
      };
      assert.equal(append(frameId + 1, "video"), false);
      assert.equal(append(frameId, "video"), true);
      await flush();
      assert.equal(append(frameId, "audio"), true);
      assert.deepEqual(writes, ["start"]);
      port.receive({ ok: true, token: "abcdef012345", videoRelayUrl: "http://127.0.0.1:11000/abcdef012345/video" });
      assert.ok((await result).ok);
      assert.equal(append(frameId, "video"), true);
      h.bg.stopMseRelay(tabId);
      assert.equal(append(frameId, "audio"), false);
      assert.deepEqual(writes, ["start", "video", "audio", "video"]);
    }
  });

  for (const invalidate of ["removed", "reset", "superseded", "disconnected"]) {
    it("cancels a pending MSE startup when " + invalidate, async () => {
      const h = createBackgroundHarness();
      const tabId = 41;
      const message = { action: "play", tabId, pageUrl: "https://player.example.test/watch" };
      const calls = [];
      const plans = [];
      h.bg.chrome.tabs.sendMessage = async (_tab, msg) => {
        calls.push(msg.type);
        return msg.type === "mseStart" ? { ok: true, tracks: [{ mime: "video/mp4" }] } : null;
      };
      h.bg.openLaunchPort = async (plan) => { plans.push(plan); return { result: { ok: true } }; };
      h.bg.getState(tabId).mse = true;
      h.bg.getState(tabId).mseFrameId = 0;
      const launch = h.bg.tryMseFallbackLaunch(tabId, message);
      await flush();
      const old = h.ports[0];
      assert.equal(typeof old.receive, "function");
      const sendReady = (port) => port.receive({
        ok: true, token: "abcdef012345", videoRelayUrl: "http://127.0.0.1:11000/abcdef012345/video",
      });
      let replacement;
      if (invalidate === "removed") h.onRemovedListeners[0](tabId);
      if (invalidate === "reset") h.bg.resetTabState(tabId);
      if (invalidate === "disconnected") {
        sendReady(old);
        old.lost();
      } else {
        if (invalidate === "superseded") {
          replacement = h.bg.tryMseFallbackLaunch(tabId, message);
          await flush();
          sendReady(h.ports[1]);
          assert.equal((await replacement).ok, true);
        }
        sendReady(old);
      }
      const stopCalls = calls.filter((type) => type === "mseStop").length;
      if (invalidate === "superseded") old.lost();
      const result = await launch;
      assert.equal(result, invalidate === "disconnected" ? null : h.lexical("MSE_LAUNCH_CANCELLED"));
      assert.equal(plans.length, replacement ? 1 : 0);
      assert.equal(h.lexical("activeMseTabs.has(41)"), Boolean(replacement));
      assert.equal(calls.filter((type) => type === "mseStop").length, stopCalls);
    });
  }
  it("a hard reload wipes nowPlaying and lastLaunch", () => {
    const h = createBackgroundHarness();
    seedTelemetry(h.bg, 7, "https://www.example.com/show/episode-1");

    h.onUpdatedListeners[0](7, {
      status: "loading",
      url: "https://www.example.com/show/episode-1",
    }, { id: 7, url: "https://www.example.com/show/episode-1" });

    const next = h.bg.getState(7);
    assert.equal(next.nowPlaying, null);
    assert.equal(next.lastLaunch, undefined);
    assert.equal(next.videos.length, 0);
    assert.equal(next.generation, 1, "a reset bumps the page epoch");
  });

  it("a cross-origin navigation wipes telemetry even inside the TTL", () => {
    const h = createBackgroundHarness();
    seedTelemetry(h.bg, 7, "https://www.example.com/show/episode-1");

    h.onUpdatedListeners[0](7, {
      status: "loading",
      url: "https://other.example.net/show/episode-2",
    }, { id: 7, url: "https://other.example.net/show/episode-2" });

    const next = h.bg.getState(7);
    assert.equal(next.nowPlaying, null);
    assert.equal(next.lastLaunch, undefined);
  });

  it("a same-origin spaNavigate still preserves telemetry inside the 90s TTL", async () => {
    const h = createBackgroundHarness();
    seedTelemetry(h.bg, 7, "https://www.example.com/show/episode-1");
    assert.ok(BASE_NOW - h.bg.getState(7).lastLaunch.time < LAUNCH_TELEMETRY_TTL_MS);

    const listener = h.onMessageListeners[0];
    let response;
    listener(
      { type: "spaNavigate", url: "https://www.example.com/show/episode-2" },
      { tab: { id: 7 }, frameId: 0 },
      (value) => { response = value; },
    );
    await flush();

    assert.equal(response && response.ok, true);
    const next = h.bg.getState(7);
    assert.deepEqual(next.nowPlaying, { title: "Episode 1", videoHeight: 720 });
    assert.equal(next.lastLaunch.url, "https://cdn.example/episode-1.m3u8");
    assert.equal(next.videos.length, 0);
  });

  it("a hard reload drops the previous page's hot-attach and liveness caches", () => {
    const h = createBackgroundHarness();
    seedTelemetry(h.bg, 7, "https://www.example.com/show/episode-1");
    h.lexical('hotAttached.add("7|https://cdn.example/episode-1.m3u8")');
    h.lexical('livenessCache.set("https://cdn.example/episode-1.m3u8",'
      + ' { status: 200, verified: true, cachedAt: 1 })');
    assert.equal(h.lexical('hotAttached.has("7|https://cdn.example/episode-1.m3u8")'), true);
    assert.equal(h.lexical("livenessCache.size"), 1);

    h.onUpdatedListeners[0](7, {
      status: "loading",
      url: "https://www.example.com/show/episode-1",
    }, { id: 7, url: "https://www.example.com/show/episode-1" });

    assert.equal(h.bg.getState(7).videos.length, 0);
    assert.equal(h.lexical('hotAttached.has("7|https://cdn.example/episode-1.m3u8")'), false);
    assert.equal(h.lexical("livenessCache.size"), 0);
  });

  it("mpv ended prunes expired URLs, clears hot-attach and invalidates caches", async () => {
    const h = createBackgroundHarness();
    const state = h.bg.getState(7);
    state.page.url = "https://www.example.com/watch";
    state.videos = [
      { url: "https://cdn.example/expired.m3u8?exp=1700000000", kind: "hls", score: 30 },
      { url: "https://cdn.example/live.m3u8", kind: "hls", score: 20 },
      { url: "https://cdn.example/failed.m3u8", kind: "hls", score: 10, failedAt: BASE_NOW - 500 },
    ];
    state.audioStreams = [{ url: "https://cdn.example/audio.m3u8", kind: "hls-audio-only" }];
    state.lastLaunch = { time: BASE_NOW - 1_000, url: "https://cdn.example/live.m3u8" };
    h.lexical('hotAttached.add("7|https://cdn.example/live.m3u8")');
    h.lexical('hotAttached.add("8|https://cdn.example/live.m3u8")');
    h.lexical('livenessCache.set("https://cdn.example/live.m3u8",'
      + ' { status: 200, verified: true, cachedAt: 1 })');

    const launch = h.bg.openLaunchPort({ intent: { tabId: 7, candidates: [] } });
    assert.equal(h.ports.length, 1, "the plan path opens one native port");
    h.ports[0].receive({ event: "started", pid: 4242 });
    h.ports[0].receive({ event: "ended", code: 0 });
    await launch;
    await flush();

    assert.equal(h.lexical('hotAttached.has("7|https://cdn.example/live.m3u8")'), false);
    assert.equal(h.lexical('hotAttached.has("8|https://cdn.example/live.m3u8")'), true,
      "another tab's marker is untouched");
    assert.equal(h.lexical('livenessCache.has("https://cdn.example/live.m3u8")'), false);
    assert.equal(h.bg.getState(7).videos.length, 1, "expired and failed candidates are pruned");
    assert.equal(h.bg.getState(7).videos[0].url, "https://cdn.example/live.m3u8");
    assert.equal(h.bg.getState(7).lastLaunch, null, "a clean end finishes the telemetry");

    const invalidate = h.nativePayloads.filter((payload) => payload && payload.action === "invalidatePrepare");
    assert.equal(invalidate.length, 1);
    assert.ok(invalidate[0].urls.includes("https://cdn.example/live.m3u8"));
    assert.ok(invalidate[0].urls.includes("https://cdn.example/expired.m3u8?exp=1700000000"),
      "the dead URL's prepared entry is dropped too");
  });

  it("host-lost prunes the tab but keeps the launch telemetry for diagnostics", async () => {
    const h = createBackgroundHarness();
    const state = h.bg.getState(7);
    state.videos = [{ url: "https://cdn.example/live.m3u8", kind: "hls", score: 20 }];
    state.lastLaunch = { time: BASE_NOW - 1_000, url: "https://cdn.example/live.m3u8" };
    h.lexical('hotAttached.add("7|https://cdn.example/live.m3u8")');

    const launch = h.bg.openLaunchPort({ intent: { tabId: 7, candidates: [] } });
    h.ports[0].receive({ event: "started", pid: 4242 });
    await launch;
    h.ports[0].lost();
    await flush();

    assert.equal(h.lexical('hotAttached.has("7|https://cdn.example/live.m3u8")'), false);
    assert.equal(h.bg.getState(7).lastLaunch.url, "https://cdn.example/live.m3u8");
  });
});

describe("prepare cache invalidation", () => {
  function seedPrepared() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "enhanced-mpv-invalidate-"));
    const cacheDir = path.join(dir, "prepare");
    const masterPath = path.join(dir, "enhanced-mpv-abc123.m3u8");
    fs.writeFileSync(masterPath, "#EXTM3U\n#EXT-X-ENDLIST\n");
    const url = "https://cdn.example.test/hls/master.m3u8?sig=1";
    prepare.writePrepared({
      candidate: { url, headers: {} },
      ok: true,
      reason: "playable",
      status: 206,
      kind: "hls-master",
      parsed: { kind: "hls-master", variants: [{ height: 1080, bandwidth: 5000000 }], duration: 900 },
      synthesizedMaster: { localPath: masterPath, expiresAt: BASE_NOW + 60_000 },
    }, { cacheDir, now: BASE_NOW });
    return { dir, cacheDir, masterPath, url };
  }

  it("removes both the JSON entry and its temp synthesized master", () => {
    const seeded = seedPrepared();
    try {
      const entryFile = prepare.entryFile(seeded.cacheDir, prepare.urlHash(seeded.url));
      assert.ok(fs.existsSync(entryFile));
      assert.ok(fs.existsSync(seeded.masterPath));

      assert.equal(prepare.invalidatePrepared([seeded.url], { cacheDir: seeded.cacheDir }), 1);

      assert.equal(fs.existsSync(entryFile), false);
      assert.equal(fs.existsSync(seeded.masterPath), false);
      assert.equal(prepare.readPrepared(seeded.url, { cacheDir: seeded.cacheDir, now: BASE_NOW }), null);
      assert.equal(prepare.invalidatePrepared([seeded.url], { cacheDir: seeded.cacheDir }), 1,
        "invalidating an already-empty slot is still a no-op success");
    } finally {
      fs.rmSync(seeded.dir, { recursive: true, force: true });
    }
  });

  it("is wired as the host's invalidatePrepare action", async () => {
    const seeded = seedPrepared();
    try {
      const result = await handle(
        { action: "invalidatePrepare", urls: [seeded.url] },
        { prepareCache: prepare, cacheDir: seeded.cacheDir },
      );
      assert.equal(result.ok, true);
      assert.equal(result.invalidated, 1);
      assert.equal(fs.existsSync(prepare.entryFile(seeded.cacheDir, prepare.urlHash(seeded.url))), false);
    } finally {
      fs.rmSync(seeded.dir, { recursive: true, force: true });
    }
  });
});
