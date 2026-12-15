"use strict";

// Per-page and SPA route resets (RST-1..RST-4). background.js is executed in a
// vm sandbox with a minimal chrome stub, mirroring extension-thin-host.test.js.
// A Date subclass gives the launch-telemetry TTL a deterministic clock.

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const LAUNCH_TELEMETRY_TTL_MS = 90_000; // mirrors background.js

function createBackgroundHarness() {
  const code = fs.readFileSync(
    path.join(__dirname, "..", "..", "browser-extension", "background.js"), "utf8");

  const clock = { now: 1_700_000_000_000 };
  class FakeDate extends Date {
    static now() { return clock.now; }
  }

  const onUpdatedListeners = [];
  const onRemovedListeners = [];
  const onMessageListeners = [];
  const onBeforeRequestListeners = [];
  const sessionStore = {};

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
      sendNativeMessage: (_host, _payload, cb) => { if (cb) cb({ ok: true }); },
      connectNative: () => ({
        onMessage: emptyListener,
        onDisconnect: emptyListener,
        postMessage: noop,
        disconnect: noop,
      }),
    },
    webRequest: {
      onBeforeRequest: collect(onBeforeRequestListeners),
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
  vm.runInContext(
    fs.readFileSync(path.join(__dirname, "..", "..", "browser-extension", "shared", "launch-status.js"), "utf8"),
    sandbox, { filename: "launch-status.js" });
  vm.runInContext(code, sandbox, { filename: "background.js" });

  return { bg: sandbox, clock, onUpdatedListeners, onRemovedListeners, onMessageListeners, onBeforeRequestListeners, sessionStore };
}

function seedCandidate(bg, tabId, url) {
  const state = bg.getState(tabId);
  state.videos.push({ url, kind: "hls", score: 10 });
  return state;
}

async function sendToBackground(h, tabId, msg, frameId = 0) {
  const listener = h.onMessageListeners[0];
  assert.ok(listener, "background must register a runtime.onMessage listener");
  let response;
  listener(msg, { tab: { id: tabId }, frameId }, (value) => { response = value; });
  await new Promise((resolve) => setImmediate(resolve));
  return response;
}

describe("tab state reset", () => {
  it("(a) loading a new URL clears captured candidates", () => {
    const h = createBackgroundHarness();
    seedCandidate(h.bg, 7, "https://cdn.example/episode-1.m3u8");
    assert.equal(h.bg.getState(7).videos.length, 1);

    h.onUpdatedListeners[0](7, {
      status: "loading",
      url: "https://www.example.com/show/episode-2",
    }, { id: 7, url: "https://www.example.com/show/episode-2" });

    assert.equal(h.bg.getState(7).videos.length, 0);
  });

  it("(b) spaNavigate clears candidates but keeps telemetry inside the TTL", async () => {
    const h = createBackgroundHarness();
    const state = seedCandidate(h.bg, 7, "https://cdn.example/episode-1.m3u8");
    state.page.url = "https://www.example.com/show/episode-1";
    state.nowPlaying = { title: "Episode 1" };
    state.lastLaunch = { time: h.clock.now - 1_000, url: "https://cdn.example/episode-1.m3u8" };

    const response = await sendToBackground(h, 7, {
      type: "spaNavigate",
      url: "https://www.example.com/show/episode-2",
    });

    assert.equal(response && response.ok, true);
    const next = h.bg.getState(7);
    assert.equal(next.videos.length, 0);
    assert.deepEqual(next.nowPlaying, { title: "Episode 1" });
    assert.equal(next.lastLaunch.url, "https://cdn.example/episode-1.m3u8");
    assert.equal(next.page.url, "https://www.example.com/show/episode-2");
  });

  it("(c) telemetry is dropped past LAUNCH_TELEMETRY_TTL_MS", async () => {
    const h = createBackgroundHarness();
    const state = seedCandidate(h.bg, 7, "https://cdn.example/episode-1.m3u8");
    state.page.url = "https://www.example.com/show/episode-1";
    state.nowPlaying = { title: "Episode 1" };
    state.lastLaunch = { time: h.clock.now, url: "https://cdn.example/episode-1.m3u8" };

    h.clock.now += LAUNCH_TELEMETRY_TTL_MS + 1;
    await sendToBackground(h, 7, {
      type: "spaNavigate",
      url: "https://www.example.com/show/episode-2",
    });

    const next = h.bg.getState(7);
    assert.equal(next.nowPlaying, null);
    assert.equal(next.lastLaunch, undefined);
  });

  it("(d) cross-origin navigation never preserves telemetry", async () => {
    const h = createBackgroundHarness();
    const state = seedCandidate(h.bg, 7, "https://cdn.example/episode-1.m3u8");
    state.page.url = "https://www.example.com/show/episode-1";
    state.nowPlaying = { title: "Episode 1" };
    state.lastLaunch = { time: h.clock.now, url: "https://cdn.example/episode-1.m3u8" };

    await sendToBackground(h, 7, {
      type: "spaNavigate",
      url: "https://other.example.net/show/episode-2",
    });

    const next = h.bg.getState(7);
    assert.equal(next.nowPlaying, null);
    assert.equal(next.lastLaunch, undefined);
    assert.equal(next.page.url, "");
  });

  it("(e) a late async verify cannot write into a reset state", () => {
    const h = createBackgroundHarness();
    const stale = seedCandidate(h.bg, 9, "https://cdn.example/late.m3u8");

    // The verifier closure captured `state` before the reset and re-checks
    // state.videos.findIndex against that captured array.
    const lateVerify = (state, url) => {
      const index = state.videos.findIndex((v) => v.url === url);
      if (index < 0) return false;
      state.videos[index].verified = true;
      return true;
    };

    h.bg.resetTabState(9, { preserveTelemetry: null });
    assert.equal(lateVerify(stale, "https://cdn.example/late.m3u8"), true);

    const live = h.bg.getState(9);
    assert.notEqual(live, stale);
    assert.equal(live.videos.length, 0);
    assert.equal(live.videos.findIndex((v) => v.verified), -1);
  });

  it("(f) a sub-frame spaNavigate cannot wipe the main frame captures", async () => {
    const h = createBackgroundHarness();
    const state = seedCandidate(h.bg, 7, "https://cdn.example/episode-1.m3u8");
    state.page.url = "https://www.example.com/show/episode-1";

    const response = await sendToBackground(h, 7, {
      type: "spaNavigate",
      url: "https://ads.example.net/iframe-route",
    }, 3);

    assert.equal(response.ok, true);
    assert.equal(response.ignored, true);
    assert.equal(h.bg.getState(7).videos.length, 1, "an ad iframe must not clear tab media");
    assert.equal(h.bg.getState(7).page.url, "https://www.example.com/show/episode-1");
  });
});
it("keeps titles with matching frame media and ignores late scans after a frame route", async (t) => {
  const h = createBackgroundHarness();
  const tabId = 95;
  t.after(() => h.onRemovedListeners[0](tabId));
  const top = "https://page.example.test/series";
  const player = "https://player.example.test/episode";
  const next = "https://player.example.test/next";
  const media = "https://cdn.example.test/episode.mp4";
  const send = (frameId, url, route, sequence, src, title) => sendToBackground(h, tabId, {
    type: "tracks", page: { url, title: frameId ? "Embed page" : "Series headline" },
    capture: { url, documentStartedAt: 100, route, sequence },
    videos: src ? [{ src }] : [], mediaTitle: { title, src },
  }, frameId);
  await send(0, top, 0, 1, "", "");
  await send(3, player, 0, 1, media, "Actual episode");
  await send(8, "https://ad.example.test", 0, 1, "https://ad.example.test/spot.mp4", "Advert");
  h.onUpdatedListeners[0](tabId, { title: "New generic headline" }, { url: top });
  assert.equal((await h.bg.buildPayload({ id: tabId, url: top }, media)).title, "Actual episode");
  assert.equal((await h.bg.buildPayload({ id: tabId, url: top }, "https://cdn.example.test/unseen.mp4")).title, "");
  await sendToBackground(h, tabId, {
    type: "spaNavigate", url: next, capture: { url: next, documentStartedAt: 100, route: 1, sequence: 2 },
  }, 3);
  await send(3, player, 0, 3, media, "Delayed old episode");
  assert.equal((await h.bg.buildPayload({ id: tabId, url: top }, media)).title, "");
  await send(3, next, 1, 4, media, "New episode");
  assert.equal((await h.bg.buildPayload({ id: tabId, url: top }, media)).title, "New episode");
  assert.equal(h.bg.getState(tabId).page.url, top);
  const outgoing = h.bg.buildLaunchPlanMessage(await h.bg.buildPayload({ id: tabId, url: top }, media));
  const { validateLaunchPlan } = require("../protocol");
  const validated = validateLaunchPlan(outgoing);
  assert.equal(validated.ok, true);
  assert.equal(validated.intent.title, "New episode");
  assert.equal(validated.intent.candidates.find((candidate) => candidate.url === media).title, "New episode");
  h.onBeforeRequestListeners[0]({ tabId, frameId: 3, type: "sub_frame", timeStamp: 500, url: player });
  await send(3, next, 1, 5, media, "Stale document");
  assert.equal((await h.bg.buildPayload({ id: tabId, url: top }, media)).title, "");
  assert.equal((await h.bg.buildPayload({ id: tabId, url: top }, "https://ad.example.test/spot.mp4")).title, "Advert");
  await sendToBackground(h, tabId, {
    type: "tracks", page: { url: player },
    capture: { url: player, documentStartedAt: 490, route: 0, sequence: 1, startedAt: 530 },
    videos: [{ src: media }], mediaTitle: { title: "Iframe reload", src: media },
  }, 3);
  assert.equal((await h.bg.buildPayload({ id: tabId, url: top }, media)).title, "Iframe reload");
});
