"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const taxonomy = require("../../browser-extension/shared/player-taxonomy.js");
const { validateLaunchPlan, sanitizeEvent } = require("../protocol");
const { buildPlan } = require("../stream-plan");

function createFakeNativePort(eventsFor) {
  const messageListeners = [];
  const disconnectListeners = [];
  const posted = [];
  let disconnected = false;
  const port = {
    posted,
    get disconnected() { return disconnected; },
    onMessage: { addListener: (fn) => messageListeners.push(fn) },
    onDisconnect: { addListener: (fn) => disconnectListeners.push(fn) },
    postMessage: (msg) => {
      posted.push(msg);
      const sequence = ["attachLateSubtitles", "cancelLateSubtitles"].includes(msg && msg.action)
        ? []
        : (typeof eventsFor === "function" ? eventsFor(msg) : (eventsFor || []));
      setTimeout(() => {
        for (const event of sequence) for (const fn of messageListeners) fn(event);
      }, 0);
    },
    disconnect: () => { disconnected = true; },
    emit: (msg) => { for (const fn of messageListeners) fn(msg); },
    emitDisconnect: () => {
      for (const fn of disconnectListeners) fn();
    },
  };
  return port;
}

function defaultLaunchEvents(msg) {
  const candidates = (msg && msg.intent && msg.intent.candidates) || [];
  const primary = candidates[0] || null;
  return [
    { event: "planned", primary: primary ? { url: primary.url, kind: primary.kind } : null, fallbackCount: Math.max(0, candidates.length - 1), reasons: [] },
    { event: "started", pid: 4242, launchId: "planned-test-1", frameId: primary?.frameId },
  ];
}

function createBackgroundHarness({ videoState = null, launchEvents = defaultLaunchEvents, fetchImpl = null } = {}) {
  const file = path.join(__dirname, "..", "..", "browser-extension", "background.js");
  const code = fs.readFileSync(file, "utf8");

  const nativeCalls = [];
  const fetchCalls = [];
  const tabMessages = [];
  const onUpdatedListeners = [];
  const onRemovedListeners = [];
  const onMessageListeners = [];
  const sessionStore = {};
  const localStore = {};
  const connectedHosts = [];
  const ports = [];
  const runtimeBroadcasts = [];

  const noop = () => {};
  const emptyListener = { addListener: noop };

  const chrome = {
    runtime: {
      id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      getURL: (resource = "") => "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/" + resource,
      lastError: null,
      onMessage: { addListener: (fn) => onMessageListeners.push(fn) },
      onInstalled: emptyListener,
      onStartup: emptyListener,
      sendMessage: async (msg) => { runtimeBroadcasts.push(msg); return { ok: true }; },
      connectNative: (host) => {
        connectedHosts.push(host);
        const port = createFakeNativePort(launchEvents);
        ports.push(port);
        return port;
      },
      sendNativeMessage: (_host, payload, cb) => {
        nativeCalls.push(payload);
        if (payload && payload.action === "getConfig") {
          cb({
            ok: true,
            error: null,
            code: "OK",
            config: {},
          });
          return;
        }
        if (payload && payload.action === "prewarm") {
          cb({ ok: true, error: null, code: "OK", started: true, videoId: payload.videoId || null });
          return;
        }
        if (payload && payload.action === "launch") {
          cb({ ok: true, error: null, code: "OK", pid: 4242, ipcPipe: "\\\\.\\pipe\\enhanced-mpv-4242" });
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
      onRemoved: { addListener: (fn) => onRemovedListeners.push(fn) },
      onUpdated: { addListener: (fn) => onUpdatedListeners.push(fn) },
      query: async () => [],
      get: async () => null,
      sendMessage: async (tabId, msg, target) => {
        tabMessages.push({ tabId, msg, target });
        if (msg && msg.type === "getVideoState") {
          return videoState;
        }
        if (msg && (msg.type === "startLateSubtitleCapture" ||
            msg.type === "extendLateSubtitleCapture" || msg.type === "stopLateSubtitleCapture")) {
          return { ok: true };
        }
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
      sync: { get: async () => ({ extension: { videoQuality: "best" } }) },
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
    fetch: async (url, init) => {
      fetchCalls.push({ url, init });
      if (typeof fetchImpl === "function") return fetchImpl(url, init);
      throw new Error("Unexpected HTTP fetch in thin-host mode: " + url);
    },
    AbortController,
    AbortSignal,
    setTimeout,
    clearTimeout,
    console: { log: noop, warn: noop, error: noop },
  };
  sandbox.globalThis = sandbox;
  sandbox.EnhancedMpvTaxonomy = taxonomy;
  vm.createContext(sandbox);
  // Same globals importScripts installs in the service worker.
  vm.runInContext(
    fs.readFileSync(path.join(__dirname, "..", "..", "browser-extension", "shared", "token-horizon.js"), "utf8"),
    sandbox,
    { filename: "token-horizon.js" }
  );
  vm.runInContext(fs.readFileSync(path.join(path.dirname(file), "shared/browser-subtitles.js"), "utf8"), sandbox);
  vm.runInContext(fs.readFileSync(path.join(path.dirname(file), "shared/launch-status.js"), "utf8"), sandbox);
  vm.runInContext(code, sandbox, { filename: file });

  return {
    bg: sandbox,
    nativeCalls,
    fetchCalls,
    tabMessages,
    onUpdatedListeners,
    onRemovedListeners,
    onMessageListeners,
    sessionStore,
    localStore,
    connectedHosts,
    ports,
    runtimeBroadcasts,
  };
}

it("pauses the frame at planning, then aligns and acknowledges its commit", async () => {
  const h = createBackgroundHarness({ launchEvents: () => [] });
  const tab = { id: 42, url: "https://page.test/watch" };
  const src = "https://media.test/movie.mp4";
  const frameOps = [];
  h.bg.chrome.tabs.sendMessage = async (_id, msg, target) => {
    if (msg.type !== "playbackHandoff") return null;
    assert.equal(target.frameId, 3);
    frameOps.push(msg.op);
    return { ok: true, paused: msg.op === "sample" || msg.op === "hold", position: 15, duration: 60, muted: true };
  };
  const owner = h.bg.beginHandoff(tab.id, 3, src);
  const result = h.bg.openLaunchPort({ action: "launchHandoff", intent: { tabId: tab.id, candidates: [] } },
    null, null, null, owner);
  const port = h.ports[0];
  const launchId = "planned-1";
  port.emit({ event: "planned", launchId });
  port.emit({ event: "started", launchId, pid: 1 });
  port.emit({ event: "failover", launchId, handoffEligible: true, from: 0, to: 1, reason: "error" });
  assert.equal(owner.current(), true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(frameOps, ["hold"], "a non-relay launch pauses before it starts");
  port.emit({ event: "first-frame", launchId, ms: 10 });
  port.emit({ event: "handoff", launchId: "old", stage: "position", position: 15 });
  assert.equal(h.sessionStore.launchStatus.state, "aligning");
  assert.equal(h.sessionStore.launchStatus.firstFrameMs, 10);
  assert.deepEqual(frameOps, ["hold"]);
  port.emit({ event: "handoff", launchId, stage: "position", position: 15, advancing: true });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(port.posted.at(-1).op, "commit");
  assert.equal(port.posted.at(-1).muted, true);
  port.emit({ event: "handoff", launchId, stage: "committed" });
  assert.equal((await result).result.ok, true);
  assert.equal(h.sessionStore.launchStatus.state, "playing");
  assert.deepEqual(frameOps, ["hold", "sample", "finish"]);
  assert.equal(port.posted.at(-1).op, "finish");
  port.emit({ event: "handoff", launchId, stage: "return", position: 20 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(frameOps.at(-1), "return");
  assert.equal(port.posted.at(-1).op, "returned");
  h.bg.forgetBrowserReturn(tab.id);
  port.emit({ event: "handoff", launchId, stage: "return", position: 21 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(frameOps.at(-1), "forget");
  assert.equal(port.posted.at(-1).op, "returnFailed");
});

it("requires a confirmed hold before accepting a stationary or legacy report", async () => {
  const h = createBackgroundHarness({ launchEvents: () => [] });
  const owner = h.bg.beginHandoff(42, 3, "https://media.test/movie.mp4");
  const out = h.bg.openLaunchPort({ intent: { tabId: 42 } }, null, null, null, owner);
  const port = h.ports[0];
  port.emit({ event: "planned", launchId: "entry-1" });
  port.emit({ event: "handoff", launchId: "entry-1", stage: "position", position: 12 });
  assert.equal((await out).result.code, "HANDOFF_CANCELLED");
  assert.deepEqual(h.tabMessages.filter((item) => item.msg.type === "playbackHandoff")
    .map((item) => item.msg.op), ["hold", "cancel"]);
  assert.ok(h.tabMessages.some((item) => item.msg.type === "quietOtherMedia"),
    "a refused hold still pauses the tab before the launch");
});

// The live YouTube report: a prewarm launch whose click carried no handoff (the
// sample was stale) kept the page playing behind mpv because only the handoff
// path paused anything.
it("pauses a playing tab before a non-relay launch that carries no handoff", async () => {
  const h = createBackgroundHarness({ launchEvents: () => [] });
  const payload = {
    tabId: 42, url: "https://www.youtube.com/watch?v=abcdefghijk",
    pageUrl: "https://www.youtube.com/watch?v=abcdefghijk", forcePageUrl: true,
    // The stale probe that produced the live report: the extension believed
    // the page was paused, so no handoff was armed.
    nowPlaying: { frameId: 0, paused: true, currentTime: 12, src: "blob:https://youtu.be/player" },
  };
  const originalSendMessage = h.bg.chrome.tabs.sendMessage;
  h.bg.chrome.tabs.sendMessage = async (tabId, msg, target) => {
    if (msg && msg.type === "quietOtherMedia") {
      h.tabMessages.push({ tabId, msg, target });
      return { ok: true, handled: true, paused: 1 };
    }
    return originalSendMessage(tabId, msg, target);
  };
  const pending = h.bg.launchPlanDispatch(payload);
  await new Promise(setImmediate);
  assert.ok(h.tabMessages.some(({ msg }) => msg.type === "quietOtherMedia"),
    "the page must stop before the host spawns its player");
  assert.equal(h.bg.getLaunchStatus().handoff.pause, "tab-paused");
  h.ports[0].emit({ event: "planned", launchId: "warm-1", primary: { kind: "youtube-extracted" } });
  h.ports[0].emit({ event: "started", launchId: "warm-1", pid: 4242 });
  h.ports[0].emit({ event: "first-frame", launchId: "warm-1", ms: 1244 });
  h.ports[0].emit({ event: "ended", launchId: "warm-1", code: 0 });
  await pending;
});

// Live Brave: tabs.sendMessage without a frameId answers with the first frame
// that replies, so a subframe ack skipped the executeScript fallback while the
// YouTube player in frame 0 kept streaming behind mpv.
it("pauses frame 0 itself instead of trusting a subframe acknowledgment", async () => {
  const h = createBackgroundHarness({ launchEvents: () => [] });
  const targets = [];
  h.bg.chrome.tabs.sendMessage = async (_tab, msg, target) => {
    if (msg.type !== "quietOtherMedia") return null;
    targets.push(target);
    // Only the subframe broadcast answers here.
    return target ? { ok: true, handled: false, paused: 0 } : { ok: true, handled: true, paused: 1 };
  };
  let injected = 0;
  h.bg.chrome.scripting.executeScript = async () => { injected++; return []; };
  assert.equal(await h.bg.quietOtherMedia(42), false);
  assert.deepEqual({ ...targets[0] }, { frameId: 0 }, "frame 0 is asked first and on its own");
  assert.equal(injected, 1, "a subframe ack cannot stand in for the launching frame");
});

it("records quiet-failed when the fallback quieting is refused", async () => {
  const h = createBackgroundHarness({ launchEvents: () => [] });
  h.bg.chrome.tabs.sendMessage = async (_tab, msg) => {
    if (msg.type !== "quietOtherMedia") return null;
    return { ok: true, handled: false, paused: 0 };
  };
  h.bg.chrome.scripting.executeScript = async () => [];
  assert.equal(await h.bg.pausePageForLaunch(42, null, {}), "quiet-failed");
  assert.equal(h.bg.currentLaunchHandoff().tabPaused, false);
});

it("stops at an acknowledged frame 0 and only then quiets sibling frames", async () => {
  const h = createBackgroundHarness({ launchEvents: () => [] });
  const targets = [];
  h.bg.chrome.tabs.sendMessage = async (_tab, msg, target) => {
    if (msg.type !== "quietOtherMedia") return null;
    targets.push(target);
    return { ok: true, handled: true, paused: 1 };
  };
  let injected = 0;
  h.bg.chrome.scripting.executeScript = async () => { injected++; return []; };
  assert.equal(await h.bg.quietOtherMedia(42), true);
  assert.equal(injected, 0, "an acknowledged pause needs no DOM injection");
  assert.deepEqual(JSON.parse(JSON.stringify(targets)), [{ frameId: 0 }],
    "with no known sibling frames, nothing else is messaged");
});

it("ignores a quiet request for a tab that no longer exists", async () => {
  const h = createBackgroundHarness({ launchEvents: () => [] });
  let sent = 0;
  h.bg.chrome.tabs.sendMessage = async () => { sent++; return { ok: true, handled: true }; };
  assert.equal(await h.bg.quietOtherMedia(-1), false);
  assert.equal(sent, 0);
});

it("leaves the page playing when Auto-Play is off", async () => {
  const h = createBackgroundHarness({ launchEvents: () => [] });
  const payload = {
    tabId: 42, url: "https://www.youtube.com/watch?v=abcdefghijk",
    pageUrl: "https://www.youtube.com/watch?v=abcdefghijk", forcePageUrl: true,
    nowPlaying: { frameId: 0, paused: true, currentTime: 12 },
  };
  const pending = h.bg.launchPlanDispatch(payload, null, { autoPlay: false });
  await new Promise(setImmediate);
  assert.ok(!h.tabMessages.some(({ msg }) => msg.type === "quietOtherMedia"));
  assert.equal(h.bg.getLaunchStatus().handoff.pause, "auto-play");
  h.ports[0].emit({ event: "started", launchId: "auto-1", pid: 4242 });
  h.ports[0].emit({ event: "ended", launchId: "auto-1", code: 0 });
  await pending;
});

it("reuses the acknowledged hold instead of a second tab pause", async () => {
  const h = createBackgroundHarness({ launchEvents: () => [] });
  let paused = false;
  h.bg.chrome.tabs.sendMessage = async (_tab, msg, _target) => {
    if (msg.type !== "playbackHandoff") return { ok: true };
    if (msg.op === "hold") paused = true;
    return { ok: true, paused, position: 12 };
  };
  const owner = h.bg.beginHandoff(42, 0, "blob:https://youtu.be/player");
  const pending = h.bg.launchPlanDispatch({
    tabId: 42, url: "https://www.youtube.com/watch?v=abcdefghijk",
    pageUrl: "https://www.youtube.com/watch?v=abcdefghijk", forcePageUrl: true,
  }, owner);
  await new Promise(setImmediate);
  assert.ok(paused, "the armed element is paused by its own hold");
  assert.ok(!h.tabMessages.some(({ msg }) => msg.type === "quietOtherMedia"));
  assert.equal(h.bg.getLaunchStatus().handoff.hold, "paused");
  const port = h.ports[0];
  port.emit({ event: "planned", launchId: "own-1", primary: { kind: "youtube-extracted" } });
  port.emit({ event: "handoff", launchId: "own-1", stage: "unlocked" });
  await new Promise(setImmediate);
  assert.equal(port.posted.at(-1).op, "loader");
  port.emit({ event: "handoff", launchId: "own-1", stage: "committed" });
  await pending;
});

it("plans an independent link without taking over unrelated playback in its tab", async () => {
  const h = createBackgroundHarness();
  const url = "https://other.test/watch";
  const out = await h.bg.launch({ id: 42, url: "https://page.test/watch" }, url, "play");
  assert.ok(out.result.planned);
  assert.equal(h.ports[0].posted[0].ladder[0].url, url);
  assert.ok(!h.tabMessages.some(({ msg }) => msg.type === "quietOtherMedia"));
  assert.equal(h.sessionStore.launchStatus.state, "starting");
  assert.equal(h.sessionStore.launchStatus.tabId, 42);
  assert.equal(h.sessionStore.launchStatus.firstFrameMs, null);
});

it("defaults to a ready capture in the playing frame and retains explicit page extraction", async () => {
  for (const kind of ["hls-master", "dash", "mp4"]) {
    const h = createBackgroundHarness();
    const tab = { id: 42, url: "https://vimeo.com/123" };
    const url = "https://media.test/movie";
    const state = h.bg.getState(tab.id);
    const player = { frameId: 0, src: "blob:https://media.test/movie", paused: true };
    state.nowPlaying = player;
    state.videos = [
      { url: "https://media.test/peer.mp4", frameId: 7, score: 8000, kind: "mp4" },
      { url, type: kind, kind, frameId: 0, score: 1204.6645, time: Date.now() },
    ];
    const [first, , page] = h.bg.viewState(tab.id, tab.url).videos;
    assert.equal(first.url, url);
    assert.equal(page.type, "ytdlp");
    const payload = await h.bg.buildPayload(tab, tab.url, { action: "play", player });
    assert.equal(payload.url, url);
    await h.bg.launchPlanDispatch(payload);
    const wire = h.ports[0].posted[0];
    assert.equal(wire.ladder, undefined);
    const { intent } = validateLaunchPlan(wire);
    assert.equal(intent.candidates[0].kind, kind);
    const explicit = await h.bg.buildPayload(tab, tab.url, { action: "play", player, candidate: page });
    await h.bg.launchPlanDispatch(explicit);
    assert.equal(h.ports[1].posted[0].ladder[0].kind, "page");
  }
});

it("classifies same-site media independently of page extractor support", async () => {
  const h = createBackgroundHarness();
  const tab = { id: 42, url: "https://vimeo.com/123" };
  const media = "https://video.vimeo.com/movie.mp4";
  h.bg.addVideo(tab.id, media, { frameId: 0 });
  const view = h.bg.viewState(tab.id, tab.url);
  assert.equal(view.videos[0].kind, "progressive");
  assert.equal((await h.bg.buildPayload(tab, tab.url)).url, media);
});

it("starts YouTube default Play through yt-dlp despite a late raw capture and preserves the active caption", async () => {
  const h = createBackgroundHarness({ launchEvents: () => [] });
  const tab = { id: 42, url: "https://youtu.be/abcdefghijk" };
  const player = { src: "blob:https://player.test/video", frameId: 0, paused: false, duration: 80, currentTime: 7 };
  const page = h.bg.viewState(tab.id, tab.url).videos[0];
  const video = "https://video.googlevideo.com/videoplayback";
  const audio = "https://audio.googlevideo.com/videoplayback";
  const caption = "https://media.test/en.vtt";
  h.bg.addVideo(tab.id, video, { frameId: 0, type: "youtube-extracted", isVideoOnly: true, height: 720 });
  h.bg.addAudioStream(tab.id, audio, { frameId: 7, source: "youtube-extracted" });
  assert.equal(h.bg.viewState(tab.id, tab.url).videos[0].type, "ytdlp");
  h.bg.addAudioStream(tab.id, audio, { frameId: 0, source: "youtube-extracted" });
  h.bg.addSub(tab.id, caption, { frameId: 0, language: "en", kind: "captions" });
  const ops = [];
  h.bg.chrome.tabs.sendMessage = async (_, { op }, target) => {
    assert.equal(target.frameId, player.frameId);
    ops.push(op);
    if (op === "hold") player.paused = true;
    return { ok: true, paused: player.paused, src: player.src, position: 7, duration: 80,
      caption: { url: caption, language: "en" } };
  };
  const run = h.bg.launch(tab, tab.url, "play", { automaticVideo: true, candidate: page, sampledTabId: tab.id, player });
  await new Promise(setImmediate);
  const port = h.ports[0];
  const wire = port.posted[0];
  const { intent, ladder } = validateLaunchPlan(wire);
  assert.equal(wire.handoffSource, tab.url);
  assert.equal(wire.usePrewarm, true);
  assert.equal(ladder[0].kind, "page");
  assert.deepEqual(Array.from(intent.candidates, (item) => item.url), [tab.url]);
  assert.equal(intent.subs[0].url, caption);
  assert.equal(intent.subs[0].selected, true);
  assert.equal(player.paused, false, "the tab keeps playing until mpv's first frame");
  assert.deepEqual(ops, ["arm"]);
  port.emit({ event: "planned", launchId: "test", primary: { kind: "page" } });
  port.emit({ event: "started", launchId: "test" });
  assert.equal(player.paused, false, "planned/started alone must not pause the tab");
  port.emit({ event: "first-frame", launchId: "test", ms: 15 });
  assert.equal(player.paused, true, "the first frame pauses the element at handoff");
  assert.deepEqual(ops, ["arm", "hold"]);
  port.emit({ event: "handoff", launchId: "test", stage: "unlocked" });
  await new Promise(setImmediate);
  assert.equal(port.posted.at(-1).op, "loader");
  port.emit({ event: "handoff", launchId: "test", stage: "committed" });
  assert.equal((await run).result.ok, true);
});

it("keeps a playing YouTube tab unpaused until mpv first-frame, then pauses at handoff", async () => {
  const h = createBackgroundHarness({ launchEvents: () => [] });
  const tab = { id: 42, url: "https://youtu.be/abcdefghijk" };
  const player = { src: "blob:https://player.test/video", frameId: 0, paused: false, duration: 80, currentTime: 7 };
  const page = h.bg.viewState(tab.id, tab.url).videos[0];
  const caption = "https://media.test/en.vtt";
  const sent = [];
  h.bg.addSub(tab.id, caption, { frameId: 0, language: "en", kind: "captions" });
  h.bg.chrome.tabs.sendMessage = async (_tabId, msg, target) => {
    sent.push({ type: msg.type, op: msg.op, frameId: target && target.frameId });
    if (msg.type === "quietOtherMedia") return { ok: true, handled: true, paused: 1 };
    if (msg.type === "playbackHandoff" && msg.op === "hold") player.paused = true;
    return { ok: true, paused: player.paused, src: player.src, position: 7, duration: 80,
      caption: { url: caption, language: "en" } };
  };
  const holds = () => sent.filter((item) => item.op === "hold").length;
  const quiets = () => sent.filter((item) => item.type === "quietOtherMedia").length;
  const run = h.bg.launch(tab, tab.url, "play",
    { automaticVideo: true, candidate: page, sampledTabId: tab.id, player });
  for (let i = 0; i < 50 && !h.ports[0]?.posted?.length; i++) await new Promise(setImmediate);
  const wire = h.ports[0].posted[0];
  assert.ok(wire, "the explicit launch posts its plan to the host");
  assert.equal(wire.usePrewarm, true);
  assert.equal(player.paused, false, "clicking Launch must not pause the playing tab");
  assert.equal(holds(), 0, "no hold is sent before mpv is ready");
  assert.equal(quiets(), 0, "the tab is not quieted before mpv is ready");

  const port = h.ports[0];
  port.emit({ event: "planned", launchId: "defer-1", primary: { kind: "page" } });
  port.emit({ event: "started", launchId: "defer-1", pid: 4242 });
  await new Promise(setImmediate);
  assert.equal(player.paused, false, "spawn alone must not pause the tab");
  assert.equal(holds(), 0);
  assert.equal(quiets(), 0);

  port.emit({ event: "first-frame", launchId: "defer-1", ms: 400 });
  assert.equal(holds(), 1, "the first frame pauses the armed element at handoff");
  assert.equal(player.paused, true);

  port.emit({ event: "handoff", launchId: "defer-1", stage: "unlocked" });
  await new Promise(setImmediate);
  assert.equal(port.posted.at(-1).op, "loader", "the loader reveal follows the deferred pause");
  port.emit({ event: "handoff", launchId: "defer-1", stage: "committed" });
  assert.equal((await run).result.ok, true);
});

it("explicit launch on a paused YouTube tab still enters the youtube-extracted prewarm join", async () => {
  const h = createBackgroundHarness({ launchEvents: () => [] });
  const tab = { id: 42, url: "https://youtu.be/abcdefghijk" };
  const player = { src: "blob:https://player.test/video", frameId: 0, paused: true, duration: 80, currentTime: 7 };
  const page = h.bg.viewState(tab.id, tab.url).videos[0];
  const video = "https://video.googlevideo.com/videoplayback";
  const audio = "https://audio.googlevideo.com/videoplayback";
  const caption = "https://media.test/en.vtt";
  h.bg.addVideo(tab.id, video, { frameId: 0, type: "youtube-extracted", isVideoOnly: true, height: 720 });
  h.bg.addAudioStream(tab.id, audio, { frameId: 0, source: "youtube-extracted" });
  h.bg.addSub(tab.id, caption, { frameId: 0, language: "en", kind: "captions" });
  h.bg.chrome.tabs.sendMessage = async (_tabId, msg, _target) => {
    if (msg && msg.type === "playbackHandoff") {
      return { ok: true, paused: true, src: player.src, position: 7, duration: 80,
        caption: { url: caption, language: "en" } };
    }
    return null;
  };
  const run = h.bg.launch(tab, tab.url, "play",
    { automaticVideo: true, candidate: page, sampledTabId: tab.id, player });
  for (let i = 0; i < 50 && !h.ports[0]?.posted?.length; i++) await new Promise(setImmediate);
  const wire = h.ports[0].posted[0];
  assert.ok(wire, "the explicit paused launch must post a plan to the host");
  assert.equal(wire.usePrewarm, true,
    "a paused tab at click time must not disable the youtube-extracted join");
  assert.equal(validateLaunchPlan(wire).ladder[0].kind, "page",
    "the wire ladder stays the page rung the host transforms via prewarm");
  h.ports[0].emit({ event: "started", launchId: "paused-yt", pid: 4242 });
  h.ports[0].emit({ event: "ended", launchId: "paused-yt", code: 0 });
  await run;
});

// Live Brave on ?t=..&v=.. skipped the warm extraction ("not-requested", 8923 ms
// cold) because the player reported its itag as the active track's identity and
// the gate read "140" as a dubbed language.
it("asks for the prewarm whenever the page exposes only its own audio track", async () => {
  const cases = [
    [{ id: "und", language: "und", isDefault: false }, true],
    [{ id: "140", language: "en", isDefault: true }, true],
    [{ id: "140" }, true],
    [{ id: "251-1" }, true],
    [{ id: "140", language: "" }, true],
    [{ id: "140", language: "English" }, true],
    // A bare language tag in the id is still a language, not an itag.
    [{ id: "en-US" }, false],
    [{ id: "140", language: "hi", isDefault: false }, false],
  ];
  for (const [selectedAudioTrack, expected] of cases) {
    const h = createBackgroundHarness({ launchEvents: () => [] });
    const tab = { id: 42, url: "https://www.youtube.com/watch?v=abcdefghijk" };
    h.bg.getState(tab.id).nowPlaying = { frameId: 0, src: "blob:https://media.test/movie", paused: true };
    const payload = await h.bg.buildPayload(tab, tab.url, { action: "play", selectedAudioTrack });
    const pending = h.bg.launchPlanDispatch(payload);
    await new Promise(setImmediate);
    assert.equal(Boolean(h.ports[0].posted[0].usePrewarm), expected,
      "a page's own track is not an explicit audio pick: " + JSON.stringify(selectedAudioTrack));
    h.ports[0].emit({ event: "failed", reason: "test", code: "TEST" });
    await pending;
  }
});

// forcePageUrl only rejects captured media URLs; the warm extraction is this
// page's own ytdl output, so an explicit page route still consumes it.
it("consumes the prewarm for an explicit page route with a t= offset", async () => {
  const h = createBackgroundHarness({ launchEvents: () => [] });
  const tab = { id: 42, url: "https://www.youtube.com/watch?t=26&v=ZO4ZKkZg_d0" };
  h.bg.getState(tab.id).nowPlaying = { frameId: 0, src: "blob:https://media.test/movie", paused: true };
  const payload = await h.bg.buildPayload(tab, tab.url, { action: "play", forcePageUrl: true,
    selectedAudioTrack: { id: "140" } });
  const pending = h.bg.launchPlanDispatch(payload);
  await new Promise(setImmediate);
  const wire = h.ports[0].posted[0];
  assert.equal(wire.usePrewarm, true);
  assert.equal(validateLaunchPlan(wire).ladder[0].kind, "page");
  h.ports[0].emit({ event: "failed", reason: "test", code: "TEST" });
  await pending;
});

it("reconnects an orphaned frame before pausing its page launch and recovers its captions", async () => {
  const h = createBackgroundHarness({ launchEvents: () => [] });
  const tab = { id: 42, url: "https://player.test/watch" };
  const frameId = 6;
  const src = "blob:https://player.test/movie";
  const caption = "https://player.test/english.vtt";
  const video = { src, paused: false, currentTime: 20, duration: 90, caption: { url: caption, language: "en" } };
  const injected = [];
  const ops = [];
  let reconnected = false;
  h.bg.chrome.scripting.executeScript = async ({ files }) => {
    injected.push(Array.from(files));
    if (files.includes("content.js")) reconnected = true;
    return [{ frameId: 0 }, { frameId }];
  };
  h.bg.chrome.tabs.sendMessage = async (_, { type, op }, target) => {
    if (!reconnected) throw new Error("Receiving end does not exist");
    if (type === "getVideoState") return { frameUrl: tab.url, videos: target.frameId === frameId ? [video] : [] };
    assert.equal(target.frameId, frameId);
    ops.push(op);
    if (op === "hold") video.paused = true;
    if (op === "cancel") video.paused = false;
    return { ok: true, src, paused: video.paused, position: video.currentTime, caption: video.caption };
  };

  const run = h.bg.launch(tab, tab.url, "play", { forcePageUrl: true });
  await new Promise(setImmediate);
  assert.deepEqual(injected, [["media-hook.js", "content-extractor.js"], ["shared/player-taxonomy.js", "content.js"]]);
  assert.deepEqual(ops, ["arm", "hold"]);
  assert.ok(video.paused);
  const port = h.ports[0];
  const { intent } = validateLaunchPlan(port.posted[0]);
  assert.equal(intent.candidates[0].frameId, frameId);
  assert.equal(intent.subs[0].url, caption);
  assert.equal(h.bg.getState(tab.id).nowPlaying.frameId, frameId);
  port.emit({ event: "failed", launchId: "orphan" });
  assert.equal((await run).result.ok, false);
  assert.equal(video.paused, false);
});

it("fails NO_PLAYER on a tied source in one frame without arming", async () => {
  const h = createBackgroundHarness({ launchEvents: () => [] });
  const tab = { id: 42, url: "https://page.test/watch" };
  const tied = {
    src: "https://cdn.example.test/movie.mp4", paused: false, muted: false,
    area: 100, readyState: 4, currentTime: 10, duration: 60,
  };
  h.bg.chrome.tabs.sendMessage = async (_tab, msg, target) => {
    if (msg.type === "getVideoState") return { frameUrl: tab.url, videos: [tied, { ...tied }] };
    h.tabMessages.push({ tabId: tab.id, msg, target });
    return { ok: true, paused: true, position: 10, duration: 60, src: tied.src };
  };
  const out = await h.bg.launch(tab, tab.url, "play", { candidate: { url: tied.src, frameId: 0 } });
  assert.equal(out.result.code, "NO_PLAYER");
  assert.ok(!h.tabMessages.some(({ msg }) => msg.type === "playbackHandoff"),
    "a tie must never arm an arbitrary element");
});

it("does not arm frame zero for unknown ownership", async () => {
  const h = createBackgroundHarness({ launchEvents: () => [] });
  const tab = { id: 42, url: "https://page.test/watch" };
  const state = h.bg.getState(tab.id);
  state.nowPlaying = {
    paused: false, playerSrc: "https://cdn.example.test/movie.mp4",
    currentTime: 5, duration: 60,
  };
  h.bg.chrome.tabs.sendMessage = async (_tab, msg, target) => {
    if (msg.type === "getVideoState") return { frameUrl: tab.url, videos: [] };
    h.tabMessages.push({ tabId: tab.id, msg, target });
    return { ok: true, paused: true, position: 5, duration: 60 };
  };
  const run = h.bg.launch(tab, tab.url, "play", {});
  for (let i = 0; i < 5; i++) await new Promise(setImmediate);
  assert.ok(!h.tabMessages.some(({ msg }) => msg.type === "playbackHandoff"),
    "unknown ownership must not fall back to arming frame zero");
  const port = h.ports[0];
  if (port) port.emit({ event: "failed", launchId: "unknown-owner" });
  await run.catch(() => {});
});

it("queue performs no arm", async () => {
  const h = createBackgroundHarness({ launchEvents: () => [] });
  const tab = { id: 42, url: "https://page.test/watch" };
  const out = await h.bg.launch(tab, tab.url, "queue", { startTime: 0, duration: 300, startTimeSource: "executeScript" });
  assert.equal(out.result.ok, true);
  assert.ok(!h.tabMessages.some(({ msg }) => msg.type === "playbackHandoff"));
});

it("both click entry shapes arm the same exact frame", async () => {
  const src = "https://cdn.example.test/movie.mp4";
  for (const extra of [
    { candidate: { url: src, frameId: 7 } },
    { sampledTabId: 42, player: { frameId: 7, src, paused: false, currentTime: 5, duration: 60, frameUrl: "https://page.test/watch" } },
  ]) {
    const h = createBackgroundHarness({ launchEvents: () => [] });
    const tab = { id: 42, url: "https://page.test/watch" };
    const video = { src, paused: false, currentTime: 5, duration: 60 };
    h.bg.chrome.tabs.sendMessage = async (_tab, msg, target) => {
      if (msg.type === "getVideoState") {
        return { frameUrl: tab.url, videos: target.frameId === 7 ? [video] : [] };
      }
      h.tabMessages.push({ tabId: tab.id, msg, target });
      return { ok: true, paused: true, position: 5, duration: 60, src };
    };
    const run = h.bg.launch(tab, tab.url, "play", extra);
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    const arms = h.tabMessages.filter(({ msg }) => msg.type === "playbackHandoff");
    assert.ok(arms.length > 0, "the exact player is armed");
    assert.ok(arms.every(({ target }) => target && target.frameId === 7),
      "every arm targets the exact owning frame");
    const port = h.ports[0];
    if (port) port.emit({ event: "failed", launchId: "entry-shape" });
    await run.catch(() => {});
  }
});

it("holds the owned element at every planned launch and rolls back before first frame", async () => {
  for (const fallback of [false, true]) {
    const h = createBackgroundHarness({ launchEvents: () => [] });
    const ops = [];
    let paused = false;
    h.bg.chrome.tabs.sendMessage = async (_tab, msg, target) => {
      assert.equal(target.frameId, 3);
      ops.push(msg.op);
      paused = msg.op === "hold";
      return { ok: true, paused, position: 42 };
    };
    const owner = h.bg.beginHandoff(42, 3, "blob:https://player.test/movie");
    const out = h.bg.openLaunchPort({ intent: { tabId: 42 } }, null, null, null, owner);
    const port = h.ports[0];
    const launchId = "slow-page";
    port.emit({ event: "planned", launchId, primary: { kind: fallback ? "mp4" : "page" } });
    assert.equal(paused, true, "a direct or page launch must pause the browser element");
    if (fallback) port.emit({ event: "failover", launchId, handoffEligible: true, pageFallback: true });
    port.emit({ event: "started", launchId });
    assert.equal(paused, true);
    assert.deepEqual(ops, ["hold"]);
    if (fallback) {
      owner.release("cancel");
      assert.equal((await out).result.code, "HANDOFF_CANCELLED");
      assert.equal(paused, false);
    } else {
      port.emit({ event: "first-frame", launchId, ms: 9836 });
      port.emit({ event: "handoff", launchId, stage: "position", position: 42, advancing: true });
      await new Promise(setImmediate);
      assert.equal(port.posted.at(-1).op, "loader");
      assert.deepEqual(ops, ["hold"]);
      port.emit({ event: "handoff", launchId, stage: "committed" });
      assert.equal((await out).result.ok, true);
    }
  }
});

it("uses a supervised page rung for a frame-owned extractor launch", async () => {
  const h = createBackgroundHarness({ launchEvents: () => [] });
  const pageUrl = "https://player.test/watch";
  // The pre-spawn pause now waits (bounded) for the frame's answer, so a refusing
  // frame aborts before the port exists. This launch is about the page rung.
  h.bg.chrome.tabs.sendMessage = async (_, msg) => (msg.op
    ? { ok: true, paused: true, position: 12, duration: 80 } : null);
  const owner = h.bg.beginHandoff(42, 3, "blob:https://player.test/movie");
  const out = h.bg.launchPlanDispatch({ tabId: 42, url: pageUrl, pageUrl, forcePageUrl: true, startTime: 12 }, owner);
  await new Promise((resolve) => setImmediate(resolve));
  const message = h.ports[0].posted[0];
  assert.equal(message.action, "launchHandoff");
  const plan = validateLaunchPlan(message);
  assert.equal(plan.ladder[0].kind, "page");
  assert.equal(plan.ladder[0].start, 12);
  assert.equal(message.handoffSource, pageUrl);
  owner.release("cancel");
  assert.equal((await out).code, "HANDOFF_CANCELLED");
});

it("restores browser ownership if the sampled rendition fails before commit", async () => {
  const h = createBackgroundHarness({ launchEvents: () => [] });
  const owner = h.bg.beginHandoff(42, 0, "https://media.test/movie.mp4");
  const result = h.bg.openLaunchPort({ intent: { tabId: 42 } }, null, null, null, owner);
  const port = h.ports[0];
  const launchId = "sampled-rendition";
  port.emit({ event: "planned", launchId });
  port.emit({ event: "handoff", launchId, stage: "position", position: 8, advancing: true });
  port.emit({ event: "failover", launchId, handoffEligible: true });
  assert.equal((await result).result.code, "HANDOFF_CANCELLED");
  assert.deepEqual(h.tabMessages.filter((m) => m.msg.type === "playbackHandoff").map((m) => m.msg.op),
    ["hold", "sample", "cancel"]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(h.tabMessages.some((m) => m.msg.type === "quietOtherMedia"),
    "a refused hold falls back to a tab-wide pause");
  assert.equal(port.posted.some((m) => m.op === "commit"), false);
});

it("pauses then cancels a pending handoff on failover", async () => {
  const h = createBackgroundHarness({ launchEvents: () => [] });
  const owner = h.bg.beginHandoff(42, 0, "https://media.test/movie.mp4");
  const result = h.bg.openLaunchPort({ action: "launchHandoff", intent: { tabId: 42 } }, null, null, null, owner);
  const port = h.ports[0];
  port.emit({ event: "planned", launchId: "planned-2" });
  port.emit({ event: "failover", launchId: "planned-2" });
  assert.equal((await result).result.code, "HANDOFF_CANCELLED");
  assert.equal(h.sessionStore.launchStatus.code, "HANDOFF_CANCELLED");
  assert.deepEqual(h.tabMessages.filter((m) => m.msg.type === "playbackHandoff").map((m) => m.msg.op),
    ["hold", "cancel"]);
  assert.equal(port.disconnected, true);
});

function createPopupHarness({
  launchResponse = { result: { ok: true } },
  startTime = 77.6,
  getStateResponse = { videos: [{ url: "https://www.youtube.com/watch?v=O8yWDJDyu70" }], subs: [] },
  tabScanResponse = null,
  launchStatus = null,
  lastLaunch = null,
} = {}) {
  const file = path.join(__dirname, "..", "..", "browser-extension", "popup.js");
  const code = fs.readFileSync(file, "utf8");

  const runtimeMessages = [];
  const runtimeMessageListeners = [];
  const fetchCalls = [];
  const docListeners = {};
  const copiedText = [];
  const announcementChanges = [];

  function makeClassList(initial = []) {
    const set = new Set(initial);
    return {
      add: (...cls) => cls.forEach((c) => set.add(c)),
      remove: (...cls) => cls.forEach((c) => set.delete(c)),
      toggle: (c, force) => (force === undefined ? (set.has(c) ? set.delete(c) : set.add(c)) : (force ? set.add(c) : set.delete(c))),
      contains: (c) => set.has(c),
    };
  }

  function makeElement(id) {
    const listeners = new Map();
    const attributes = new Map();
    return {
      id,
      hidden: false,
      disabled: false,
      checked: true,
      textContent: "",
      innerHTML: "",
      setAttribute: (name, value) => attributes.set(name, value),
      getAttribute: (name) => attributes.get(name) ?? null,
      style: {},
      classList: makeClassList(),
      addEventListener: (event, listener) => listeners.set(event, listener),
      dispatch: (event, target, key) => listeners.get(event)?.({
        target, key, preventDefault() {}, stopPropagation() {},
      }),
      querySelector: () => null,
      querySelectorAll: () => [],
    };
  }

  const steps = [1, 2, 3].map((n) => ({
    dataset: { step: String(n) },
    classList: makeClassList(),
  }));

  const launchProgress = makeElement("launchProgress");
  launchProgress.hidden = true;
  launchProgress.querySelectorAll = () => steps;
  launchProgress.querySelector = (sel) => {
    const m = /data-step="(\d+)"/.exec(sel);
    return m ? steps[Number(m[1]) - 1] : null;
  };

  const primaryActions = makeElement("primary-actions");
  const elements = new Map([
    ["launchProgress", launchProgress],
    ["errorBox", makeElement("errorBox")],
    ["errorText", makeElement("errorText")],
    ["play", makeElement("play")],
    ["queue", makeElement("queue")],
    ["fallback", makeElement("fallback")],
    ["options", makeElement("options")],
    ["autoIntercept", makeElement("autoIntercept")],
    ["autoPlay", makeElement("autoPlay")],
    ["copyCmd", makeElement("copyCmd")],
    ["copyDiagnostics", makeElement("copyDiagnostics")],
    ["linkExtension", makeElement("linkExtension")],
    ["linkDot", makeElement("linkDot")],
    ["linkText", makeElement("linkText")],
    ["pageTitle", makeElement("pageTitle")],
    ["count", makeElement("count")],
    ["videos", makeElement("videos")],
    ["subs", makeElement("subs")],
    ["includeSubtitles", makeElement("includeSubtitles")],
    ["launchStatus", makeElement("launchStatus")],
    ["launchStatusText", makeElement("launchStatusText")],
    ["launchAnnouncement", makeElement("launchAnnouncement")],
    ["firstLaunchStep", makeElement("firstLaunchStep")],
    ["telPlan", makeElement("telPlan")],
    ["telFirstFrame", makeElement("telFirstFrame")],
    ["telFailover", makeElement("telFailover")],
    ["telQuality", makeElement("telQuality")],
  ]);
  elements.get("errorBox").hidden = true;
  elements.get("launchStatus").hidden = true;
  elements.get("includeSubtitles").checked = true;
  Object.defineProperty(elements.get("launchAnnouncement"), "textContent", {
    get: () => announcementChanges.at(-1) || "",
    set: (value) => { announcementChanges.push(value); },
  });

  const document = {
    visibilityState: "visible",
    activeElement: null,
    getElementById: (id) => elements.get(id) || null,
    querySelector: (sel) => {
      if (sel === ".primary-actions") return primaryActions;
      const group = /^input\[name=(video-stream|sub-stream)\]:checked$/.exec(sel)?.[1];
      const list = elements.get(group === "video-stream" ? "videos" : "subs");
      return group ? list.querySelector('input[type="radio"]:checked') : null;
    },
    addEventListener: (ev, fn) => {
      docListeners[ev] = docListeners[ev] || [];
      docListeners[ev].push(fn);
    },
  };

  for (const id of ["videos", "subs"]) {
    const list = elements.get(id);
    let html = "";
    let rows = [];
    function replaceRows(nextHtml) {
      if (rows.some(({ radio, copy }) => [radio, copy].includes(document.activeElement))) {
        document.activeElement = null;
      }
      html = nextHtml;
      rows = Array.from(html.matchAll(/<input type="radio" ([^>]+)>.*?<button[^>]+data-url="([^"]*)"/g),
        ([, attrs, url]) => {
          const radio = makeElement();
          radio.value = /value="(\d+)"/.exec(attrs)[1];
          radio.name = /name="([^"]+)"/.exec(attrs)[1];
          radio.ariaLabel = /aria-label="([^"]*)"/.exec(attrs)?.[1];
          const copy = makeElement();
          copy.getAttribute = (name) => name === "data-url" ? url : null;
          const row = { querySelector: (sel) => sel === 'input[type="radio"]' ? radio : null };
          for (const control of [radio, copy]) {
            control.focus = () => { document.activeElement = control; };
            control.closest = (sel) => sel === ".stream-row" ? row : sel === ".copy-url" && control === copy ? copy : null;
          }
          let checked = /\bchecked\b/.test(attrs);
          Object.defineProperty(radio, "checked", {
            get: () => checked,
            set: (value) => {
              if (value) {
                for (const control of document.querySelectorAllRadios()) {
                  if (control !== radio && control.name === radio.name) control.checked = false;
                }
              }
              checked = value;
            },
          });
          return { radio, copy };
        });
    }
    Object.defineProperty(list, "innerHTML", { get: () => html, set: replaceRows });
    let emptyText = "";
    Object.defineProperty(list, "textContent", {
      get: () => emptyText,
      set: (value) => { emptyText = value; replaceRows(""); },
    });
    list.querySelectorAll = (sel) => sel === 'input[type="radio"]' ? rows.map(({ radio }) => radio)
      : sel === ".copy-url" ? rows.map(({ copy }) => copy) : [];
    list.querySelector = (sel) => sel === 'input[type="radio"]:checked'
      ? rows.find(({ radio }) => radio.checked)?.radio || null : null;
  }
  document.querySelectorAllRadios = () => ["videos", "subs"]
    .flatMap((id) => elements.get(id).querySelectorAll('input[type="radio"]'));

  const chrome = {
    runtime: {
      id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      openOptionsPage: () => {},
      onMessage: { addListener: (fn) => runtimeMessageListeners.push(fn) },
      sendMessage: async (msg) => {
        runtimeMessages.push(msg);
        if (msg && msg.type === "native" && msg.payload && msg.payload.action === "getConfig") {
          return {
            ok: true,
            config: {
              extensionId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            },
          };
        }
        if (msg && msg.type === "getState") {
          return getStateResponse;
        }
        if (msg && msg.type === "REQUEST_TAB_SCAN") {
          return tabScanResponse;
        }
        if (msg && msg.type === "launch") {
          return typeof launchResponse === "function" ? launchResponse(msg) : launchResponse;
        }
        return { ok: true };
      },
    },
    tabs: {
      query: async () => [{ id: 7, url: "https://www.youtube.com/watch?v=O8yWDJDyu70", title: "Test" }],
      sendMessage: async () => null,
    },
    scripting: {
      executeScript: async () => [{
        frameId: 0,
        result: {
          frameUrl: "https://www.youtube.com/watch?v=O8yWDJDyu70",
          videos: [{
            index: 0,
            src: "blob:https://www.youtube.com/abc",
            currentTime: startTime,
            duration: 600,
            area: 1280 * 720,
            readyState: 4,
            paused: false,
            ended: false,
          }],
        },
      }],
    },
    storage: {
      sync: {
        get: async () => ({ autoIntercept: false, autoPlay: true }),
        set: async () => {},
      },
      local: {
        get: async () => ({ lastLaunch }),
      },
      session: {
        get: async () => (launchStatus ? { launchStatus } : {}),
        set: async () => {},
      },
    },
  };

  const sandbox = {
    chrome,
    document,
    window: { addEventListener: () => {}, matchMedia: () => ({ matches: true }) },
    navigator: { clipboard: { writeText: async (value) => copiedText.push(value) } },
    URL,
    AbortSignal,
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
    performance: { now: () => 0 },
    console: { log: () => {}, warn: () => {}, error: () => {} },
    fetch: async (url) => {
      fetchCalls.push(url);
      throw new Error("Unexpected popup fetch: " + url);
    },
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: "popup.js" });

  return {
    popup: sandbox,
    elements,
    primaryActions,
    launchProgress,
    steps,
    runtimeMessages,
    runtimeMessageListeners,
    fetchCalls,
    docListeners,
    copiedText,
    announcementChanges,
  };
}

describe("Card S1b: copied diagnostics redaction", () => {
  it("keeps candidate URLs, query values, and header values out of copied JSON", () => {
    const h = createBackgroundHarness();
    const state = h.bg.getState(71);
    state.videos = [{
      url: "https://media.example.test/private/episode-42.m3u8?token=secret-token&expire=1800000000&sig=secret-signature",
      kind: "hls-video-only",
      type: "m3u8",
      score: 5000,
      frameId: 4,
      headers: { Cookie: "session-secret", Authorization: "Bearer secret", Referer: "https://ref.example.test/private" },
      request: { headers: { "X-Trace": "trace-secret" } },
      response: {
        status: 206,
        contentType: "application/vnd.apple.mpegurl",
        headers: { "Content-Type": "application/vnd.apple.mpegurl", "Set-Cookie": "response-secret" },
      },
    }];
    state.nowPlaying = {
      duration: 10,
      width: 320,
      height: 180,
      currentTime: 3,
      frameUrl: "https://frame.example.test/watch?token=frame-secret",
      paused: false,
    };
    state.frameResources.set(4, [{ type: "manifest", url: "https://media.example.test/private?token=resource-secret" }]);

    h.bg.setLaunchHandoff({ pause: "tab-paused", hold: "paused", tabPaused: true });
    h.bg.emitLaunchStatus({ state: "started", tabId: 71, events: [] });
    const diagnostics = h.bg.buildDiagnostics(71);
    const text = JSON.stringify(diagnostics);
    const candidate = diagnostics.candidates[0];
    assert.equal(JSON.stringify(diagnostics.launch.handoff),
      JSON.stringify({ pause: "tab-paused", hold: "paused", tabPaused: true, reveal: "" }),
      "copy diagnostics must say whether the page stopped before the player");

    assert.equal(candidate.host, "media.example.test");
    assert.equal(candidate.pathShape, "/*/*.m3u8");
    assert.equal(JSON.stringify(candidate.queryParameterNames), JSON.stringify(["expire", "sig", "token"]));
    assert.equal(JSON.stringify(candidate.expiryTimestamps), JSON.stringify([1800000000000]));
    assert.equal(JSON.stringify(candidate.headerNames), JSON.stringify(["authorization", "cookie", "referer", "x-trace"]));
    assert.equal(JSON.stringify(candidate.responseHeaderNames), JSON.stringify(["content-type", "set-cookie"]));
    assert.equal(candidate.status, 206);
    assert.equal(candidate.contentType, "application/vnd.apple.mpegurl");
    assert.ok(text.length < 50 * 1024);
    for (const secret of ["secret-token", "secret-signature", "session-secret", "Bearer secret", "trace-secret", "response-secret", "frame-secret"]) {
      assert.equal(text.includes(secret), false, `diagnostics leaked ${secret}`);
    }
  });
});

describe("Card S4b: launchPlan message and host event status", () => {
  it("builds a launchPlan intent from the captured candidates and nowPlaying", () => {
    const h = createBackgroundHarness();
    const msg = h.bg.buildLaunchPlanMessage({
      action: "play",
      url: "https://page.example.test/watch",
      pageUrl: "https://page.example.test/watch",
      tabId: 9,
      title: "Big Buck Bunny\n(2008)",
      startTime: 42.9,
      duration: 300,
      height: 720,
      nowPlaying: { currentTime: 42.9, duration: 300, width: 1280, height: 720, frameUrl: "https://frame.test/?token=frame-secret" },
      candidates: [
        {
          url: "https://cdn.example.test/a/master.m3u8?token=secret-token",
          kind: "hls-master",
          title: "Big Buck Bunny",
          headers: { Referer: "https://page.example.test/watch", Cookie: "sid=secret-cookie" },
          frameId: 3,
          score: 5040.4,
        },
        { url: "blob:https://page.example.test/1", kind: "blob", headers: {} },
        { url: "https://cdn.example.test/b/clip.mp4", kind: "mp4", headers: {}, frameId: null, score: "12" },
      ],
    });

    assert.equal(msg.action, "launchPlan");
    // The thin fallback payload must survive on the plan message.
    assert.equal(msg.url, "https://page.example.test/watch");
    assert.equal(msg.mode, "play");
    assert.equal(msg.start, 42);
    assert.equal(msg.intent.pageUrl, "https://page.example.test/watch");
    assert.equal(msg.intent.tabId, 9);
    assert.equal(msg.intent.currentTime, 42.9);
    assert.equal(msg.intent.duration, 300);
    assert.equal(msg.intent.nowPlaying.height, 720);
    assert.equal(msg.prefs.maxHeight, 720);
    assert.deepEqual(msg.intent.candidates.map((c) => c.kind), ["hls-master", "mp4"]);
    assert.equal(msg.intent.candidates[0].headers.Referer, "https://page.example.test/watch");
    assert.equal(msg.intent.candidates[0].headers.Cookie, "sid=secret-cookie");
    assert.equal(msg.intent.candidates[0].staticScore, 5040);
    assert.equal(msg.intent.candidates[0].frameId, 3);
    assert.equal(msg.intent.candidates[1].staticScore, 12);
    // The planned launch names its window from intent.title / candidate.title.
    assert.equal(msg.intent.title, "Big Buck Bunny\n(2008)");
    assert.equal(msg.intent.candidates[0].title, "Big Buck Bunny");
    assert.equal(msg.intent.candidates[1].title, "", "a candidate without a title sends an empty string");
    assert.equal(JSON.stringify(msg).includes("frame-secret"), false);

    const empty = h.bg.buildLaunchPlanMessage({ url: "https://page.example.test/watch", candidates: [] });
    assert.equal(empty.intent.candidates.length, 0);
  });

  it("replaces a stale stream with the tab's live player URL before planning", async () => {
    const h = createBackgroundHarness({
      videoState: {
        videos: [
          { url: "https://cdn.example.test/live.m3u8", kind: "hls-media", currentTime: 53, duration: 900 },
          { url: "https://cdn.example.test/idle.mp4", kind: "mp4", currentTime: 0, duration: 20 },
        ],
      },
      fetchImpl: (url) => ({ ok: !url.includes("stale"), status: url.includes("stale") ? 403 : 200 }),
    });
    const payload = {
      action: "play",
      tabId: 7,
      pageUrl: "https://page.example.test/share/abc",
      candidates: [
        { url: "https://cdn.example.test/stale.m3u8", kind: "hls-media", headers: { Referer: "https://page.example.test/share/abc" } },
        { url: "https://cdn.example.test/backup.mp4", kind: "mp4", headers: {} },
      ],
    };
    const result = await h.bg.refreshStaleCandidate(payload);

    assert.equal(result.pageLaunch, false);
    assert.equal(result.refreshed, true);
    assert.equal(payload.candidates[0].url, "https://cdn.example.test/live.m3u8");
    assert.equal(payload.candidates[0].verified, true);
    assert.equal(payload.candidates[1].url, "https://cdn.example.test/backup.mp4");
    assert.deepEqual(h.fetchCalls.map((call) => call.url), [
      "https://cdn.example.test/stale.m3u8",
      "https://cdn.example.test/live.m3u8",
    ]);
    assert.equal(h.fetchCalls[0].init.method, "GET");
    assert.equal(h.fetchCalls[0].init.headers.Referer, "https://page.example.test/share/abc");
    assert.equal(h.fetchCalls[0].init.headers.Range, "bytes=0-0");
    assert.equal(h.tabMessages.some((entry) => entry.msg.type === "getVideoState"), true);
  });

  it("leaves a live stream untouched and never asks the tab", async () => {
    const h = createBackgroundHarness({ fetchImpl: () => ({ ok: true, status: 206 }) });
    const payload = {
      action: "play",
      tabId: 7,
      pageUrl: "https://page.example.test/watch",
      candidates: [{ url: "https://cdn.example.test/a.m3u8", kind: "hls-media" }],
    };
    const result = await h.bg.refreshStaleCandidate(payload);
    assert.equal(result.checked, true);
    assert.equal(result.pageLaunch, false);
    assert.equal(h.tabMessages.length, 0);
    assert.equal(payload.candidates[0].url, "https://cdn.example.test/a.m3u8");
  });

  it("falls back to the page rung when a stale stream cannot be refreshed", async () => {
    const h = createBackgroundHarness({
      videoState: { videos: [] },
      fetchImpl: () => ({ ok: false, status: 403 }),
    });
    const payload = {
      action: "play",
      tabId: 7,
      pageUrl: "https://www.bilibili.com/video/BV1xx411c7mD",
      candidates: [{ url: "https://cdn.example.test/stale.m3u8", kind: "hls-media" }],
    };
    const result = await h.bg.refreshStaleCandidate(payload);
    assert.equal(result.pageLaunch, true);
    assert.equal(payload.candidates[0].verified, false);
  });

  it("launches the page rung through the host when the click-time probe finds a dead stream", async () => {
    const h = createBackgroundHarness({
      videoState: { videos: [] },
      fetchImpl: () => ({ ok: false, status: 403 }),
    });
    const result = await h.bg.launchPlanDispatch({
      action: "play",
      tabId: 7,
      pageUrl: "https://www.bilibili.com/video/BV1xx411c7mD",
      candidates: [{ url: "https://cdn.example.test/stale.m3u8", kind: "hls-media" }],
    });
    assert.ok(!h.nativeCalls.some((message) => message.action === "launch"));
    assert.equal(h.ports[0].posted[0].ladder[0].kind, "page");
    assert.equal(h.ports[0].posted[0].ladder[0].url, "https://www.bilibili.com/video/BV1xx411c7mD");
    assert.equal(result.ok, true);
  });

  it("carries the paired audio playlist and capture time into the plan intent", () => {
    const h = createBackgroundHarness();
    const msg = h.bg.buildLaunchPlanMessage({
      action: "play",
      url: "https://www.febbox.com/share/abc",
      pageUrl: "https://www.febbox.com/share/abc",
      tabId: 7,
      candidates: [{
        url: "https://hls.shegu.net/m3u8_proxy/1/video.m3u8?sign=a",
        kind: "hls-video-only",
        headers: { Referer: "https://www.febbox.com/share/abc" },
        audioUrl: "https://hls.shegu.net/m3u8_proxy/1/audio.m3u8?sign=b",
        audioHeaders: { Origin: "https://www.febbox.com" },
        capturedAt: 1796097800000,
        score: 8732,
      }],
    });
    const candidate = msg.intent.candidates[0];
    assert.equal(candidate.audioUrl, "https://hls.shegu.net/m3u8_proxy/1/audio.m3u8?sign=b");
    assert.equal(candidate.audioHeaders.Origin, "https://www.febbox.com");
    assert.equal(candidate.capturedAt, 1796097800000);
  });

  it("skips the click-time probe for a capture that is only seconds old", async () => {
    const h = createBackgroundHarness({
      fetchImpl: () => { throw new Error("a fresh capture must not be re-probed"); },
    });
    const result = await h.bg.refreshStaleCandidate({
      action: "play",
      tabId: 7,
      pageUrl: "https://www.febbox.com/share/abc",
      candidates: [{
        url: "https://hls.shegu.net/m3u8_proxy/1/video.m3u8?sign=a",
        kind: "hls-media",
        capturedAt: Date.now() - 1500,
      }],
    });
    assert.equal(result.skipped, "fresh");
    assert.equal(result.pageLaunch, false);
    assert.equal(h.fetchCalls.length, 0);
  });

  it("refreshes a near-expiry token from the live player before planning", async () => {
    const exp = Math.floor(Date.now() / 1000) + 6;
    const h = createBackgroundHarness({
      videoState: {
        videos: [{ url: "https://cdn.example.test/rotated.m3u8?exp=" + (exp + 600), kind: "hls-media", currentTime: 12, duration: 300 }],
      },
      fetchImpl: () => { throw new Error("a near-expiry token must not be probed"); },
    });
    const payload = {
      action: "play",
      tabId: 7,
      pageUrl: "https://page.example.test/watch",
      candidates: [{ url: "https://cdn.example.test/live.m3u8?exp=" + exp, kind: "hls-media" }],
    };
    const result = await h.bg.refreshStaleCandidate(payload);
    assert.equal(result.nearExpiry, true);
    assert.equal(result.refreshed, true);
    assert.equal(payload.candidates[0].url, "https://cdn.example.test/rotated.m3u8?exp=" + (exp + 600));
    assert.equal(payload.candidates[0].verified, true);
    assert.equal(h.fetchCalls.length, 0);
  });

  it("does not spend a near-expiry token on a probe when the tab has no live copy", async () => {
    const exp = Math.floor(Date.now() / 1000) + 4;
    const h = createBackgroundHarness({
      fetchImpl: () => { throw new Error("a near-expiry token must not be probed"); },
    });
    const result = await h.bg.refreshStaleCandidate({
      action: "play",
      tabId: 7,
      pageUrl: "https://page.example.test/watch",
      candidates: [{ url: "https://cdn.example.test/live.m3u8?exp=" + exp, kind: "hls-media" }],
    });
    assert.equal(result.nearExpiry, true);
    assert.equal(result.pageLaunch, false);
    assert.equal(h.fetchCalls.length, 0);
    assert.equal(h.tabMessages.some((entry) => entry.msg.type === "getVideoState"), true);
  });

  it("does not probe a signed manifest with a real webRequest capture", async () => {
    const h = createBackgroundHarness({
      fetchImpl: () => { throw new Error("a signed manifest must not be probed"); },
    });
    const result = await h.bg.refreshStaleCandidate({
      action: "play",
      tabId: 7,
      pageUrl: "https://www.febbox.com/share/abc",
      candidates: [{
        url: "https://hls.shegu.net/m3u8_proxy/video/1/video.m3u8?KEY2=1893456000&KEY0=2&sign=abc",
        kind: "hls-video-only",
        // accept proves a real request; the Origin/Referer/UA trio is also what
        // backfillStreamHeaders synthesizes, so it alone is not evidence.
        headers: {
          accept: "*/*",
          Referer: "https://www.febbox.com/share/abc",
          Origin: "https://www.febbox.com",
          "User-Agent": "Mozilla/5.0 Brave/158",
        },
      }],
    });
    assert.equal(result.skipped, "signed");
    assert.equal(result.pageLaunch, false);
    assert.equal(h.fetchCalls.length, 0);
  });

  it("does not probe an extensionless signed proxy manifest", async () => {
    const h = createBackgroundHarness({
      fetchImpl: () => { throw new Error("an extensionless signed proxy manifest must not be probed"); },
    });
    const result = await h.bg.refreshStaleCandidate({
      action: "play",
      tabId: 7,
      pageUrl: "https://www.febbox.com/share/abc",
      candidates: [{
        url: "https://hls.shegu.net/m3u8_proxy/video/8700?KEY2=1893456000&KEY0=2&sign=abc",
        kind: "hls-video-only",
        headers: {
          accept: "*/*",
          Referer: "https://www.febbox.com/share/abc",
          Origin: "https://www.febbox.com",
          "User-Agent": "Mozilla/5.0 Brave/158",
        },
      }],
    });
    assert.equal(result.skipped, "signed");
    assert.equal(result.pageLaunch, false);
    assert.equal(h.fetchCalls.length, 0);
  });

  it("does not probe a liveBoosted candidate on click", async () => {
    const h = createBackgroundHarness({
      fetchImpl: () => { throw new Error("a live-boosted candidate must not be probed"); },
    });
    const result = await h.bg.refreshStaleCandidate({
      action: "play",
      tabId: 7,
      pageUrl: "https://page.example.test/watch",
      candidates: [{
        url: "https://cdn.example.test/live/video.m3u8",
        kind: "hls-media",
        liveBoosted: true,
        capturedAt: Date.now() - 60000,
      }],
    });
    assert.equal(result.skipped, "signed");
    assert.equal(result.pageLaunch, false);
    assert.equal(h.fetchCalls.length, 0);
  });

  it("plans a YouTube page rung even without a frame sample", async () => {
    const h = createBackgroundHarness();
    const result = await h.bg.launchPlanDispatch({
      action: "play",
      tabId: 7,
      pageUrl: "https://www.youtube.com/watch?v=O8yWDJDyu70",
      url: "https://rr1---sn.googlevideo.example/videoplayback?expire=1",
      candidates: [{
        url: "https://rr1---sn.googlevideo.example/videoplayback?expire=1",
        kind: "hls-video-only",
      }],
    });
    assert.equal(result.ok, true);
    assert.equal(h.fetchCalls.length, 0);
    const launch = h.ports[0].posted[0];
    assert.equal(launch.requirePlan, true);
    assert.equal(launch.ladder[0].url, launch.intent.pageUrl);
    assert.equal(launch.ladder[0].kind, "page");
    assert.equal(h.nativeCalls.length, 0);
  });

  it("retries once with the tab's live URL when the planned manifest 403s", async () => {
    let portNumber = 0;
    const h = createBackgroundHarness({
      videoState: {
        videos: [
          { url: "https://cdn.example.test/stale.m3u8", kind: "hls-media", currentTime: 0, duration: 900 },
          { url: "https://cdn.example.test/live.m3u8", kind: "hls-media", currentTime: 53, duration: 900 },
        ],
      },
      fetchImpl: () => ({ ok: true, status: 206 }),
      launchEvents: () => {
        portNumber += 1;
        if (portNumber === 1) {
          return [
            { event: "planned", primary: { url: "https://cdn.example.test/stale.m3u8", kind: "hls-media" }, fallbackCount: 0, reasons: [] },
            { event: "started", pid: 11 },
            { event: "failed", reason: "mpv exited before playback [curl] HTTP error 403", code: "PLAN_NO_FRAME" },
          ];
        }
        return [
          { event: "planned", primary: { url: "https://cdn.example.test/live.m3u8", kind: "hls-media" }, fallbackCount: 0, reasons: [] },
          { event: "started", pid: 12 },
        ];
      },
    });
    const result = await h.bg.launchPlanDispatch({
      action: "play",
      tabId: 7,
      pageUrl: "https://www.febbox.com/share/abc",
      candidates: [{
        url: "https://cdn.example.test/stale.m3u8",
        kind: "hls-media",
        headers: { Referer: "https://www.febbox.com/share/abc" },
      }],
    });
    for (let i = 0; i < 50 && h.ports.length < 2; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(h.ports.length, 2, "one planned attempt plus one live retry");
    assert.equal(h.ports[1].posted[0].intent.candidates[0].url, "https://cdn.example.test/live.m3u8");
    assert.equal(result.ok, true);
  });

  it("does not relaunch twice when the 403 arrives before started", async () => {
    let portNumber = 0;
    const h = createBackgroundHarness({
      videoState: {
        videos: [{ url: "https://cdn.example.test/live.m3u8", kind: "hls-media", currentTime: 53, duration: 900 }],
      },
      fetchImpl: () => ({ ok: true, status: 206 }),
      launchEvents: () => {
        portNumber += 1;
        if (portNumber === 1) {
          return [
            { event: "planned", primary: { url: "https://cdn.example.test/stale.m3u8", kind: "hls-media" }, fallbackCount: 0, reasons: [] },
            { event: "failed", reason: "HTTP error 403", code: "PLAN_NO_FRAME" },
          ];
        }
        return [
          { event: "planned", primary: { url: "https://cdn.example.test/live.m3u8", kind: "hls-media" }, fallbackCount: 0, reasons: [] },
          { event: "started", pid: 12 },
        ];
      },
    });
    const result = await h.bg.launchPlanDispatch({
      action: "play",
      tabId: 7,
      pageUrl: "https://www.febbox.com/share/abc",
      candidates: [{ url: "https://cdn.example.test/stale.m3u8", kind: "hls-media" }],
    });
    for (let i = 0; i < 50 && h.ports.length < 2; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(h.ports.length, 2, "exactly one retry, never two");
    assert.equal(result.ok, true);
  });

  it("marks an ended launch without a frame as failed and labels host retries", () => {
    const h = createBackgroundHarness();
    let status = h.bg.applyLaunchEvent(null, { event: "started", pid: 1234, thin: false }, 1000);
    status = h.bg.applyLaunchEvent(status, { event: "ended", code: null, cause: "quit" }, 2000);
    assert.equal(status.state, "failed");
    assert.equal(status.code, "PLAN_NO_FRAME");
    assert.match(status.error, /without rendering a frame/);
    assert.equal(status.firstFrameMs, null);

    const thin = h.bg.applyLaunchEvent(null, { event: "started", pid: 77, thin: true }, 1000);
    assert.equal(thin.thinFallback, true);

    // Playback that rendered a frame still ends normally.
    let played = h.bg.applyLaunchEvent(null, { event: "started", pid: 1234 }, 1000);
    played = h.bg.applyLaunchEvent(played, { event: "first-frame", ms: 850 }, 1500);
    played = h.bg.applyLaunchEvent(played, { event: "ended", code: 0, cause: "eof" }, 3000);
    assert.equal(played.state, "ended");
    assert.equal(played.code, null);
  });

  it("ignores late events from a superseded launch id", () => {
    const h = createBackgroundHarness();
    let status = h.bg.applyLaunchEvent(null, {
      event: "planned", launchId: "planned-1-1", primary: null, fallbackCount: 0, reasons: [],
    }, 1000);
    assert.equal(status.launchId, "planned-1-1");

    status = h.bg.applyLaunchEvent(status, { event: "started", launchId: "planned-2-1", pid: 222 }, 2000);
    status = h.bg.applyLaunchEvent(status, { event: "first-frame", launchId: "planned-2-1", ms: 900 }, 2500);
    status = h.bg.applyLaunchEvent(status, { event: "ended", launchId: "planned-2-1", code: 0 }, 3000);
    assert.equal(status.state, "planned");
    assert.equal(status.events.length, 1, "superseded events are dropped");

    status = h.bg.applyLaunchEvent(status, { event: "started", launchId: "planned-1-1", pid: 111 }, 4000);
    assert.equal(status.state, "starting");
    assert.equal(status.events.length, 2);
  });

  it("moves launch status through planned, started, first-frame, failover, quality and ended", () => {
    const h = createBackgroundHarness();
    let status = h.bg.applyLaunchEvent(null, {
      event: "planned",
      primary: { url: "https://cdn.example.test/a/master.m3u8?token=secret-token", kind: "hls-master" },
      fallbackCount: 2,
      reasons: ["top score"],
    }, 1000);
    assert.equal(status.state, "planned");
    assert.equal(status.planned.kind, "hls-master");
    assert.equal(status.planned.fallbackCount, 2);
    assert.equal(status.planned.primary.host, "cdn.example.test");
    assert.equal(JSON.stringify(status).includes("secret-token"), false);

    status = h.bg.applyLaunchEvent(status, { event: "started", pid: 99 }, 1100);
    assert.equal(status.state, "starting");
    status = h.bg.applyLaunchEvent(status, { event: "first-frame", ms: 225 }, 1300);
    assert.equal(status.state, "playing");
    assert.equal(status.firstFrameMs, 225);
    status = h.bg.applyLaunchEvent(status, { event: "failover", from: 0, to: 1, reason: "error", position: 12.5 }, 1400);
    assert.equal(status.state, "failover");
    assert.equal(status.failoverCount, 1);
    assert.equal(status.lastFailover.from, 0);
    assert.equal(status.lastFailover.to, 1);
    assert.equal(status.lastFailover.reason, "error");
    status = h.bg.applyLaunchEvent(status, { event: "quality", height: 720, bitrate: 2500 }, 1500);
    assert.equal(status.quality.height, 720);
    assert.equal(status.events.length, 5);
    status = h.bg.applyLaunchEvent(status, { event: "ended", code: 0 }, 2000);
    assert.equal(status.state, "ended");
    assert.equal(status.exitCode, 0);
    // A fallback/port-disconnect end has no known code; null must not become 0
    // (that produced the misleading "ended (code: 0)" while mpv was playing).
    const unknown = h.bg.applyLaunchEvent(status, { event: "ended", code: null }, 2100);
    assert.equal(unknown.exitCode, null);
    assert.equal(unknown.events[unknown.events.length - 1].code, null);

    const failed = h.bg.applyLaunchEvent(null, { event: "failed", reason: "HTTP 403", code: "PLAN_LOAD_FAILED" }, 5);
    assert.equal(failed.state, "failed");
    assert.equal(failed.error, "HTTP 403");
    assert.equal(failed.code, "PLAN_LOAD_FAILED");

    const ignored = h.bg.applyLaunchEvent(null, { event: "bogus-event" }, 6);
    assert.equal(ignored.events.length, 0);
  });

  it("launches play over a native port and stores host events in session storage", async () => {
    const h = createBackgroundHarness();
    const pageUrl = "https://page.example.test/watch";
    const streamUrl = "https://cdn.example.test/a/master.m3u8?token=secret-token";
    const tab = { id: 12, url: pageUrl, title: "Episode" };
    const state = h.bg.getState(12);
    state.videos = [{
      id: "v1",
      url: streamUrl,
      kind: "hls-master",
      score: 5000,
      headers: { referer: pageUrl, cookie: "sid=secret-cookie" },
      frameId: 0,
      currentTime: 40,
    }];
    state.nowPlaying = { currentTime: 40, duration: 300, width: 1280, height: 720, paused: false };

    const out = await h.bg.launch(tab, streamUrl, "play", { startTime: 40, duration: 300, startTimeSource: "executeScript" });
    assert.equal(out.result.ok, true);
    assert.equal(h.connectedHosts.length, 1);
    assert.equal(h.connectedHosts[0], "com.enhanced.mpv.host");

    const plan = h.ports[0].posted[0];
    assert.equal(plan.action, "launchPlan");
    assert.equal(plan.intent.tabId, 12);
    assert.equal(plan.intent.candidates.length, 1);
    assert.equal(plan.intent.candidates[0].url, streamUrl);
    assert.equal(plan.intent.candidates[0].kind, "hls-master");
    assert.equal(plan.intent.candidates[0].headers.Referer, pageUrl);
    assert.equal(plan.intent.candidates[0].headers.Cookie, "sid=secret-cookie");
    assert.equal(plan.intent.nowPlaying.height, 720);
    assert.equal(plan.prefs.maxHeight, 720);
    assert.equal(h.nativeCalls.filter((c) => c.action === "launch").length, 0);

    await new Promise((r) => setTimeout(r, 10));
    assert.equal(h.sessionStore.launchStatus.state, "starting");
    assert.ok(h.runtimeBroadcasts.some((m) => m.type === "launchStatus"));

    h.ports[0].emit({ event: "first-frame", ms: 225 });
    assert.equal(h.sessionStore.launchStatus.state, "playing");
    assert.equal(h.sessionStore.launchStatus.firstFrameMs, 225);

    h.ports[0].emit({ event: "failover", from: 0, to: 1, reason: "error", position: 0 });
    assert.equal(h.sessionStore.launchStatus.state, "failover");
    assert.equal(h.sessionStore.launchStatus.failoverCount, 1);

    h.ports[0].emit({ event: "ended", code: 0 });
    assert.equal(h.ports[0].disconnected, true);
    assert.equal(h.sessionStore.launchStatus.state, "ended");
    assert.equal(h.bg.getLaunchStatus().state, "ended");
  });

  it("reports port and plan failures without silently launching a second player", async () => {
    const h = createBackgroundHarness({ launchEvents: [{ event: "failed", reason: "HTTP 403", code: "PLAN_LOAD_FAILED" }] });
    const pageUrl = "https://page.example.test/watch";
    const streamUrl = "https://cdn.example.test/a/master.m3u8";
    const tab = { id: 13, url: pageUrl, title: "Episode" };
    h.bg.getState(13).videos = [{ id: "v2", url: streamUrl, kind: "hls-master", score: 5000, headers: { referer: pageUrl } }];

    const failed = await h.bg.launch(tab, streamUrl, "play", { startTime: 0 });
    assert.equal(failed.result.ok, false);
    assert.equal(failed.result.code, "PLAN_LOAD_FAILED");
    assert.equal(h.ports[0].disconnected, true);
    assert.equal(h.sessionStore.launchStatus.state, "failed");
    assert.equal(h.sessionStore.launchStatus.error, "HTTP 403");

    const broken = createBackgroundHarness();
    broken.bg.chrome.runtime.connectNative = undefined;
    broken.bg.getState(13).videos = [{ id: "v3", url: streamUrl, kind: "hls-master", score: 5000, headers: { referer: pageUrl } }];
    const disconnected = await broken.bg.launch(tab, streamUrl, "play", { startTime: 0 });
    assert.equal(disconnected.result.code, "HOST_DISCONNECTED");
    assert.ok(!broken.nativeCalls.some((c) => c.action === "launch"));
  });
});

describe("Card 6b: host getConfig omits daemon settings", () => {
  it("omits legacy daemon config and creds even when daemon.json exists", { timeout: 60000 }, async () => {
    const { DEFAULTS } = require("../config");
    const legacyFlag = "use" + "Daemon";
    assert.equal(Object.hasOwn(DEFAULTS, legacyFlag), false);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "empv-cfg-6b-"));
    const prevDir = process.env.ENHANCED_MPV_CONFIG_DIR;
    process.env.ENHANCED_MPV_CONFIG_DIR = tmpDir;
    try {
      fs.writeFileSync(
        path.join(tmpDir, "daemon.json"),
        JSON.stringify({ port: 54321, token: "0123456789abcdef0123456789abcdef" }),
        "utf8"
      );
      const { handle } = require("../index");
      const res = await handle({ action: "getConfig" });
      assert.equal(res.ok, true);
      assert.equal(Object.hasOwn(res.config, legacyFlag), false);
      assert.equal(res.config.daemonPort, undefined);
      assert.equal(res.config.daemonToken, undefined);
    } finally {
      if (prevDir === undefined) delete process.env.ENHANCED_MPV_CONFIG_DIR;
      else process.env.ENHANCED_MPV_CONFIG_DIR = prevDir;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("Card 3b: extension thin-host dispatch and YouTube prewarm", () => {
  it("captures streams without rejecting for invalid or non-HTTP page URLs", async () => {
    for (const pageUrl of ["", "about:blank", "blob:https://example.test/id", "data:text/plain,stream", "/relative"]) {
      const h = createBackgroundHarness();
      const tabId = 73;
      h.bg.getState(tabId).page.url = pageUrl;

      const response = await new Promise((resolve) => {
        h.onMessageListeners[0]({
          type: "extractedStreams",
          data: {
            videoStreams: [{
              url: "https://media.example.test/video.mp4",
              approxDuration: 60000,
              height: 720,
              width: 1280,
              bitrate: 1000000,
            }],
            audioStreams: [{
              url: "https://media.example.test/audio.m4a",
              bitrate: 128000,
            }],
          },
        }, { tab: { id: tabId } }, resolve);
      });

      assert.equal(response.ok, true, pageUrl || "empty URL");
      const state = h.bg.getState(tabId);
      assert.equal(state.videos[0].headers.origin, "", pageUrl || "empty URL");
      assert.equal(state.audioStreams[0].headers.origin, "", pageUrl || "empty URL");
    }
  });

  it("ingests captionTracks timedtext URLs into state.subs and the launch payload", async () => {
    const h = createBackgroundHarness();
    const tabId = 74;
    const pageUrl = "https://www.youtube.com/watch?v=abc";
    h.bg.getState(tabId).page.url = pageUrl;
    const videoUrl = "https://media.example.test/youtube.mp4";
    const english = "https://www.youtube.com/api/timedtext?v=abc&lang=en&fmt=vtt";
    const spanish = "https://www.youtube.com/api/timedtext?v=abc&lang=es&fmt=vtt";
    const tab = { id: tabId, url: pageUrl, title: "Captain video" };

    const response = await new Promise((resolve) => {
      h.onMessageListeners[0]({
        type: "extractedStreams",
        data: {
          videoStreams: [{
            url: videoUrl,
            approxDuration: 60000,
            height: 720,
            width: 1280,
            bitrate: 1000000,
          }],
          captions: [
            { url: english, language: "en", label: "English", kind: "subtitles" },
            { url: spanish, language: "es", label: "Español", kind: "subtitles" },
          ],
        },
      }, { tab: { id: tabId } }, resolve);
    });

    assert.equal(response.ok, true);
    const state = h.bg.getState(tabId);
    assert.equal(state.subs.length, 2, "every caption track must survive the same timedtext path");
    assert.deepEqual([...state.subs.map((sub) => sub.url)], [english, spanish]);
    assert.deepEqual([...state.subs.map((sub) => sub.language)], ["en", "es"]);
    assert.deepEqual([...state.subs.map((sub) => sub.kind)], ["vtt", "vtt"]);

    const payload = await h.bg.buildPayload(tab, videoUrl, { action: "play" });
    assert.equal(payload.subtitles.length, 2);
    assert.deepEqual([...payload.subtitles.map((sub) => sub.url)], [english, spanish]);
    assert.deepEqual([...payload.subtitles.map((sub) => sub.language)], ["en", "es"]);
  });

  it("plans playback and queues via sendNativeMessage without HTTP calls", { timeout: 60000 }, async () => {
    const h = createBackgroundHarness();
    const tab = { id: 12, url: "https://www.youtube.com/watch?v=O8yWDJDyu70", title: "Dubbed Video" };

    const out = await h.bg.launch(tab, tab.url, "play", { startTime: 42.9, duration: 300, startTimeSource: "executeScript" });
    assert.equal(out.result.ok, true);
    assert.equal(h.fetchCalls.length, 0);

    const launchCall = h.ports[0].posted[0];
    assert.equal(launchCall.action, "launchPlan");
    assert.equal(launchCall.ladder[0].url, tab.url);
    assert.equal(launchCall.ladder[0].start, 42);
    assert.equal(launchCall.requirePlan, true);

    const qOut = await h.bg.launch(tab, tab.url, "queue", { startTime: 0, duration: 300, startTimeSource: "executeScript" });
    assert.equal(qOut.result.ok, true);
    const queueLaunch = h.nativeCalls.find((c) => c.action === "launch");
    assert.equal(queueLaunch.mode, "queue");
    assert.equal(queueLaunch.start, 0);

    await h.bg.prewarmNative();
    assert.equal(h.fetchCalls.length, 0);

    for (const msg of [
      { type: "player:seek", timePos: 15 },
      { type: "player:pause", paused: true },
      { type: "player:switch-quality", index: 1 },
      { type: "native", payload: { action: "prewarm" } },
      { type: "native", payload: { action: "play", url: tab.url, startTime: 19 } },
    ]) {
      await new Promise((resolve) => {
        h.onMessageListeners[0](msg, {}, resolve);
      });
    }
    assert.equal(h.fetchCalls.length, 0);
    assert.equal(h.ports[1].posted[0].ladder[0].start, 19);
    assert.equal(h.nativeCalls.filter((c) => c.action === "launch").length, 1);
  });

  it("bridge controls reject page senders and accept extension UI senders", async () => {
    const h = createBackgroundHarness();
    const tab = { id: 12, url: "https://www.youtube.com/watch?v=O8yWDJDyu70" };
    await h.bg.launch(tab, tab.url, "play", { startTime: 0, duration: 300 });
    const postedBefore = h.ports.reduce((n, p) => n + p.posted.length, 0);

    const pageReply = await new Promise((resolve) => {
      h.onMessageListeners[0]({ type: "bridge:control", tabId: 12, requestId: "c-page-1",
        revision: 0, op: "pause", value: true },
      { id: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", url: "https://evil.example/popup.html",
        tab: { id: 12 } }, resolve);
    });
    assert.equal(pageReply.ok, false);
    assert.equal(pageReply.code, "BAD_MESSAGE", "a page sender cannot mutate playback");

    const pagePathReply = await new Promise((resolve) => {
      h.onMessageListeners[0]({ type: "bridge:control", tabId: 12, requestId: "c-page-2",
        revision: 0, op: "pause", value: true },
      { id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", url: "https://www.youtube.com/watch?v=O8yWDJDyu70",
        tab: { id: 12 } }, resolve);
    });
    assert.equal(pagePathReply.code, "BAD_MESSAGE",
      "the extension id with a page origin path is still not an owned UI sender");

    const legacyReply = await new Promise((resolve) => {
      h.onMessageListeners[0]({ type: "player:pause", tabId: 12, paused: "yes" },
      { id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        url: "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/popup.html",
        tab: { id: 12 } }, resolve);
    });
    assert.equal(legacyReply.code, "BAD_MESSAGE",
      "legacy player:pause requires an explicit paused boolean");

    assert.equal(h.ports.reduce((n, p) => n + p.posted.length, 0), postedBefore,
      "no control reaches the native port from rejected senders");
  });

  it("reads tab currentTime via getVideoState when launch is called without startTime", { timeout: 60000 }, async () => {
    const h = createBackgroundHarness({
      videoState: { videos: [{ currentTime: 95.8, duration: 600, ended: false }] },
    });
    const tab = { id: 15, url: "https://www.youtube.com/watch?v=O8yWDJDyu70", title: "Shortcut" };

    const out = await h.bg.launch(tab, tab.url, "play");
    assert.equal(out.result.ok, true);
    assert.equal(h.ports[0].posted[0].intent.currentTime, 95);
    assert.equal(h.fetchCalls.length, 0);
  });

  it("prewarms YouTube watch pages once per video id as soon as tab URL is known", { timeout: 60000 }, async () => {
    const h = createBackgroundHarness();
    const listener = h.onUpdatedListeners[0];
    assert.equal(typeof listener, "function");

    listener(1, { status: "loading", url: "https://www.youtube.com/watch?v=O8yWDJDyu70" }, { id: 1, url: "https://www.youtube.com/watch?v=O8yWDJDyu70" });
    await new Promise((r) => setTimeout(r, 20));
    listener(1, { title: "Title loaded" }, { id: 1, url: "https://www.youtube.com/watch?v=O8yWDJDyu70" });
    listener(2, { status: "loading", url: "https://www.youtube.com/watch?v=O8yWDJDyu70&t=12s" }, { id: 2, url: "https://www.youtube.com/watch?v=O8yWDJDyu70&t=12s" });
    listener(3, { status: "loading", url: "https://example.com/watch?v=notyoutube" }, { id: 3, url: "https://example.com/watch?v=notyoutube" });
    listener(1, { url: "https://www.youtube.com/watch?v=jNQXAC9IVRw" }, { id: 1, url: "https://www.youtube.com/watch?v=jNQXAC9IVRw" });
    await new Promise((r) => setTimeout(r, 20));

    const prewarms = h.nativeCalls.filter((c) => c.action === "prewarm");
    assert.deepEqual(prewarms.map((c) => c.videoId), ["O8yWDJDyu70", "jNQXAC9IVRw"]);
    assert.equal(h.fetchCalls.length, 0);
  });

});

describe("site-agnostic header backfill (empty headerNames)", () => {
  it("restores referer, origin and user-agent on capture and launchPlan candidates", () => {
    const h = createBackgroundHarness();
    const tabId = 91;
    const pageUrl = "https://page.example.test/watch/123";
    h.bg.getState(tabId).page.url = pageUrl;
    const streamUrl = "https://media.example.test/movie.mp4";

    // MAIN-world capture with no webRequest entry: headers start completely empty.
    h.bg.addVideo(tabId, streamUrl, { type: "mp4" });
    const captured = h.bg.getState(tabId).videos.find((v) => v.url === streamUrl);
    assert.ok(captured, "empty-header candidate must still be captured");
    assert.equal(captured.headers.referer, pageUrl);
    assert.equal(captured.headers.origin, "https://page.example.test");
    assert.equal(captured.headers["user-agent"], "test-agent");
    assert.equal(captured.headers.cookie, undefined);

    // Real captured headers always win, including their original casing.
    h.bg.addVideo(tabId, "https://media.example.test/other.mp4", {
      headers: { Referer: "https://real.example.test/page", origin: "https://real.example.test", "user-agent": "RealBrowser" },
    });
    const preserved = h.bg.getState(tabId).videos.find((v) => v.url.endsWith("/other.mp4"));
    assert.equal(preserved.headers.Referer, "https://real.example.test/page");
    assert.equal(preserved.headers.referer, undefined);
    assert.equal(preserved.headers.origin, "https://real.example.test");
    assert.equal(preserved.headers["user-agent"], "RealBrowser");

    // launchPlan assembly must backfill again for candidates captured before a
    // reload or injected without any request metadata.
    const msg = h.bg.buildLaunchPlanMessage({
      url: streamUrl,
      pageUrl,
      candidates: [{ url: streamUrl, kind: "hls-video-only", headers: {} }],
    });
    const sent = msg.intent.candidates[0].headers;
    assert.equal(sent.referer, pageUrl);
    assert.equal(sent.origin, "https://page.example.test");
    assert.equal(sent["user-agent"], "test-agent");

    // Same-origin streams do not need a synthetic Origin.
    const same = h.bg.buildLaunchPlanMessage({
      url: "https://page.example.test/clip.mp4",
      pageUrl,
      candidates: [{ url: "https://page.example.test/clip.mp4", headers: {} }],
    });
    assert.equal(same.intent.candidates[0].headers.origin, undefined);
    assert.equal(same.intent.candidates[0].headers.referer, pageUrl);
  });
});

describe("Card 3b: popup go() start parameter, thin-host guard, and failure rollback", () => {
  it("does not make HTTP calls on popup load", { timeout: 60000 }, async () => {
    const p = createPopupHarness();
    await p.popup.refreshLinkStatus();
    assert.equal(p.fetchCalls.length, 0);
    assert.equal(p.runtimeMessages.some((m) => m.payload && m.payload.action === "ping"), false);
    assert.equal(p.runtimeMessages.some((m) => m.payload && m.payload.action === "prewarm"), false);
  });

  it("passes start from tab currentTime and rolls back pending UI on failure", { timeout: 60000 }, async () => {
    const p = createPopupHarness({
      startTime: 77.6,
      launchResponse: { result: { ok: false, error: "mpv launch failed", code: "LAUNCH_FAILED" } },
    });

    await p.popup.go("play");

    const launchMsg = p.runtimeMessages.find((m) => m.type === "launch");
    assert.ok(launchMsg, "expected launch message from popup");
    assert.equal(launchMsg.start, 77.6);
    assert.equal(launchMsg.startTime, 77.6);

    assert.equal(p.launchProgress.hidden, true);
    assert.equal(p.primaryActions.style.display, "");
    assert.equal(p.elements.get("play").disabled, false);
    assert.equal(p.elements.get("queue").disabled, false);
    assert.equal(p.elements.get("fallback").disabled, false);
    assert.equal(p.elements.get("errorBox").hidden, false);
    assert.equal(p.elements.get("errorText").textContent, "mpv launch failed");
    assert.equal(p.steps[2].classList.contains("done"), false);
  });
});

describe("Card 5: popup go() pending state and parallel awaits", () => {
  it("shows pending state before first await and avoids redundant tabs.query or sequential audio-track wait", { timeout: 60000 }, async () => {
    const p = createPopupHarness({ startTime: 42.5 });
    let tabsQueryCount = 0;
    let pendingVisibleAtFirstAwait = false;
    const events = [];

    const origQuery = p.popup.chrome.tabs.query;
    p.popup.chrome.tabs.query = async (...args) => {
      tabsQueryCount += 1;
      pendingVisibleAtFirstAwait =
        p.launchProgress.hidden === false &&
        p.elements.get("play").disabled === true &&
        p.steps[0].classList.contains("active");
      events.push("tabs.query");
      return origQuery(...args);
    };

    const origSendMsg = p.popup.chrome.runtime.sendMessage;
    p.popup.chrome.runtime.sendMessage = async (msg) => {
      if (msg && msg.type === "getState") events.push("getState");
      if (msg && msg.type === "launch") events.push("launch");
      return origSendMsg(msg);
    };

    const origExec = p.popup.chrome.scripting.executeScript;
    p.popup.chrome.scripting.executeScript = async (spec) => {
      if (spec && spec.world === "MAIN") events.push("audioTrack");
      else if (spec && spec.target && spec.target.allFrames) events.push("collectFrames");
      else events.push("pauseFrame");
      return origExec(spec);
    };

    await p.popup.go("play");

    assert.equal(pendingVisibleAtFirstAwait, true);
    assert.equal(tabsQueryCount, 1);
    assert.ok(events.includes("audioTrack") && events.includes("getState") && events.includes("collectFrames"));
    assert.equal(events.includes("pauseFrame"), false, "the worker owns the pause");
    assert.equal(events[events.length - 1], "launch");
  });
});

describe("Card 6d: popup stream list rendering", () => {
  it("renders 2 stream rows from a fake background response with 2 streams", { timeout: 60000 }, async () => {
    const p = createPopupHarness({
      getStateResponse: {
        videos: [
          { url: "https://www.youtube.com/watch?v=O8yWDJDyu70", label: "YouTube page (yt-dlp)", primary: true, type: "ytdlp" },
          { url: "https://cdn.example.com/master.m3u8", height: 1080, type: "hls" },
        ],
        subs: [],
      },
    });

    await p.popup.load();

    const videosEl = p.elements.get("videos");
    assert.equal(videosEl.classList.contains("muted"), false);
    const rows = videosEl.innerHTML.match(/class="stream-row/g) || [];
    assert.equal(rows.length, 2);
    assert.equal(p.elements.get("count").textContent, "2");
    assert.equal(p.elements.get("pageTitle").textContent, "");
    assert.equal(p.elements.get("pageTitle").hidden, true);
  });

  it("renders empty state when background returns no streams", { timeout: 60000 }, async () => {
    const p = createPopupHarness({
      getStateResponse: { videos: [], subs: [] },
    });

    await p.popup.load();

    const videosEl = p.elements.get("videos");
    assert.equal(videosEl.classList.contains("muted"), true);
    assert.equal(videosEl.textContent, "None yet. Play the page video once.");
    assert.equal(p.elements.get("count").textContent, "0");
  });
});

describe("Popup UI polish", () => {
  const videoA = { url: "https://media.example/low.mp4" };
  const videoB = { url: "https://media.example/high.mp4" };
  const videoC = { url: "https://media.example/standard.mp4" };
  const subA = { url: "https://media.example/en.vtt", language: "en" };
  const subB = { url: "https://media.example/fr.vtt", label: 'French "CC"', language: "fr" };
  const subC = { url: "https://media.example/es.vtt", language: "es" };

  for (const [path, video] of [
    ["identified player", { src: videoB.url }],
    ["unidentified player", {}],
    ["empty frame", null],
  ]) {
    it(`samples ${path} once and delegates ownership to the worker`, async () => {
      for (const action of ["queue", "play"]) {
        const p = createPopupHarness({ getStateResponse: { videos: [videoA, videoB], subs: [] } });
        await p.popup.load();
        p.elements.get("videos").querySelectorAll('input[type="radio"]')[1].checked = true;
        const pauses = [];
        let collected = 0;
        p.popup.chrome.tabs.sendMessage = async (_tabId, { type }, target) => {
          if (type === "getVideoState") return { videos: [] };
          pauses.push(type === "pauseVideos" ? `pauseVideos:${target?.frameId ?? "tab"}` : type);
          return null;
        };
        p.popup.chrome.scripting.executeScript = async ({ func }) => {
          if (func.name === "collectPlaybackFrame") {
            collected += 1;
            return [{ frameId: 5, result: {
              videos: video ? [{ ...video, currentTime: 40, duration: 120 }] : [],
            } }];
          }
          if (func.name === "pausePlaybackFrame") pauses.push(func.name);
          return [];
        };

        await p.popup.go(action);

        const launch = p.runtimeMessages.find((msg) => msg.type === "launch");
        assert.equal(launch.action, action);
        assert.equal(launch.candidate.url, videoB.url);
        assert.equal(launch.start, video ? 40 : undefined);
        assert.equal(launch.duration, video ? 120 : undefined);
        assert.equal(collected, 1);
        assert.deepEqual(pauses, []);
        assert.equal(launch.player?.frameId, video ? 5 : undefined);
        assert.equal(
          p.elements.get("firstLaunchStep").textContent,
          "Reading playback position",
        );
      }
    });
  }

  it("keeps selections and focus on reordered rows, with separately named radios and Copy", async () => {
    let completeScan;
    const p = createPopupHarness({
      getStateResponse: { videos: [videoA, videoB, videoC], subs: [subA, subB, subC] },
      tabScanResponse: new Promise((resolve) => { completeScan = resolve; }),
    });
    await p.popup.load();
    const videos = p.elements.get("videos");
    const subs = p.elements.get("subs");
    const radios = (list) => list.querySelectorAll('input[type="radio"]');
    const first = radios(videos)[0];
    p.popup.renderList(videos, [videoA, videoB, videoC], "", "video-stream");
    assert.equal(radios(videos)[0], first);
    videos.dispatch("keydown", first, "End");
    assert.equal(radios(videos)[2].checked, true);
    videos.dispatch("keydown", radios(videos)[2], "Home");
    assert.equal(first.checked, true);
    radios(videos)[1].checked = true;
    radios(subs)[1].checked = true;
    radios(subs)[1].focus();

    completeScan({ videos: [videoC, videoA, videoB], subs: [subC, subB, subA] });
    await new Promise(setImmediate);

    assert.equal(radios(videos)[0].name, "video-stream");
    assert.equal(radios(subs)[0].name, "sub-stream");
    assert.equal(radios(videos)[2].ariaLabel, "media.example/high.mp4");
    assert.equal(radios(subs)[1].ariaLabel, "French &quot;CC&quot;");
    assert.equal(radios(videos)[2].checked, true);
    assert.equal(radios(subs)[1].checked, true);
    assert.equal(p.popup.document.activeElement, radios(subs)[1]);

    await videos.dispatch("click", videos.querySelectorAll(".copy-url")[1]);
    assert.deepEqual(p.copiedText, [videoA.url]);
    assert.equal(radios(videos)[2].checked, true);
    assert.equal(radios(subs)[1].checked, true);

    await videos.dispatch("click", radios(videos)[1]);
    assert.equal(radios(videos)[1].checked, true);
    assert.equal(radios(subs)[1].checked, true);
  });

  it("selects the first available replacement when each checked item disappears", async () => {
    let completeScan;
    const p = createPopupHarness({
      getStateResponse: { videos: [videoA, videoB], subs: [subA, subB] },
      tabScanResponse: new Promise((resolve) => { completeScan = resolve; }),
    });
    await p.popup.load();
    const videos = p.elements.get("videos");
    const subs = p.elements.get("subs");
    videos.querySelectorAll('input[type="radio"]')[1].focus();
    subs.querySelectorAll('input[type="radio"]')[1].checked = true;

    completeScan({ videos: [videoA], subs: [subA] });
    await new Promise(setImmediate);

    assert.equal(videos.querySelector('input[type="radio"]:checked').value, "0");
    assert.equal(subs.querySelector('input[type="radio"]:checked').value, "0");
    assert.equal(p.popup.document.activeElement, videos.querySelectorAll('input[type="radio"]')[0]);
  });

  it("restores only active-tab errors and clears them when a newer state supersedes them", async () => {
    const result = { ok: false, error: "Could not open stream" };
    const foreign = createPopupHarness({
      lastLaunch: { payload: { tabId: 8 }, result, at: 10 },
      launchStatus: { tabId: 8, state: "failed", error: result.error, updatedAt: 10 },
    });
    await foreign.popup.load();
    assert.equal(foreign.elements.get("errorBox").hidden, true);
    assert.deepEqual(foreign.announcementChanges, []);

    const own = createPopupHarness({ lastLaunch: { payload: { tabId: 7 }, result, at: 10 } });
    await own.popup.load();
    assert.equal(own.elements.get("errorText").textContent, result.error);
    const listener = own.runtimeMessageListeners[0];
    listener({ type: "launchStatus", status: { tabId: 8, state: "playing", updatedAt: 30 } });
    assert.equal(own.elements.get("errorBox").hidden, false);
    listener({ type: "launchStatus", status: { tabId: 7, state: "planning", updatedAt: 20 } });
    assert.equal(own.elements.get("errorBox").hidden, true);
    assert.deepEqual(own.announcementChanges, [result.error, "Planning stream…"]);

    const superseded = createPopupHarness({
      lastLaunch: { payload: { tabId: 7 }, result, at: 10 },
      launchStatus: { tabId: 7, state: "playing", updatedAt: 20 },
    });
    await superseded.popup.load();
    assert.equal(superseded.elements.get("errorBox").hidden, true);
    assert.deepEqual(superseded.announcementChanges, ["Playing"]);

    const recovered = createPopupHarness({
      lastLaunch: { payload: { tabId: 7 }, result: { ok: true }, at: 20 },
      launchStatus: { tabId: 7, state: "failed", error: result.error, updatedAt: 10 },
    });
    await recovered.popup.load();
    assert.equal(recovered.elements.get("errorBox").hidden, true);
    assert.equal(recovered.elements.get("launchStatus").hidden, true);
    assert.deepEqual(recovered.announcementChanges, []);
  });

  it("restores errors from the five-field launch summary shape", async () => {
    const summary = createPopupHarness({
      lastLaunch: { at: 10, tabId: 7, ok: false, code: "HOST_DISCONNECTED", stage: "sent" },
    });
    await summary.popup.load();
    assert.equal(summary.elements.get("errorText").textContent, "Player controls disconnected. Use the player window.");
  });

  it("announces failover, first frame and errors once despite telemetry and repeated events", async () => {
    const p = createPopupHarness({
      launchStatus: { tabId: 7, state: "failover", firstFrameMs: null, updatedAt: 10 },
    });
    await p.popup.load();
    assert.equal(p.elements.get("launchStatusText").textContent, "Trying backup source…");
    assert.equal(p.elements.get("telFirstFrame").textContent, "–");
    const status = (state, detail) => p.runtimeMessageListeners[0]({
      type: "launchStatus", status: { tabId: 7, state, ...detail },
    });
    status("failover", { updatedAt: 11, quality: { height: 720 } });
    status("playing", { updatedAt: 12, firstFrameMs: 230 });
    assert.equal(p.elements.get("telFirstFrame").textContent, "230 ms");
    status("failed", { updatedAt: 13, error: "Player closed unexpectedly" });
    status("failed", { updatedAt: 14, error: "Player closed unexpectedly" });
    assert.deepEqual(p.announcementChanges, ["Trying backup source…", "Playing", "Player closed unexpectedly"]);
  });

  it("announces one failure when both the launch reply and the live event report it", async () => {
    const error = { ok: false, error: "Player closed unexpectedly" };
    const p = createPopupHarness({
      launchResponse: () => {
        p.runtimeMessageListeners[0]({
          type: "launchStatus",
          status: { tabId: 7, state: "failed", error: error.error, updatedAt: Date.now() },
        });
        return { result: error };
      },
    });
    await p.popup.load();
    await p.popup.go("play");
    assert.deepEqual(p.announcementChanges, ["Reading playback position", error.error]);
    assert.equal(p.elements.get("errorBox").hidden, false);
  });
});

describe("Card S4b: popup live launch status", () => {
  it("renders the stored playing status and telemetry without a spinner", { timeout: 60000 }, async () => {
    const p = createPopupHarness({
      launchStatus: {
        tabId: 7,
        state: "playing",
        firstFrameMs: 225,
        failoverCount: 1,
        planned: { kind: "hls-master", fallbackCount: 2 },
        quality: { height: 720, bitrate: 2500 },
        events: [],
      },
    });

    await p.popup.load();

    assert.equal(p.elements.get("launchStatus").hidden, false);
    assert.equal(p.elements.get("launchStatusText").textContent, "Playing");
    assert.equal(p.elements.get("telPlan").textContent, "2 fallbacks");
    assert.equal(p.elements.get("telFirstFrame").textContent, "225 ms");
    assert.equal(p.elements.get("telFailover").textContent, "1");
    assert.equal(p.elements.get("telQuality").textContent, "720p");
    assert.equal(p.launchProgress.hidden, true);
  });

  it("shows the failover state and a dash for missing telemetry values", { timeout: 60000 }, async () => {
    const p = createPopupHarness({
      launchStatus: {
        tabId: 7,
        state: "failover",
        firstFrameMs: null,
        failoverCount: 1,
        planned: { kind: "hls-master", fallbackCount: 0 },
        quality: null,
        events: [],
      },
    });

    await p.popup.load();

    assert.equal(p.elements.get("launchStatusText").textContent, "Trying backup source…");
    assert.equal(p.elements.get("telPlan").textContent, "0 fallbacks");
    assert.equal(p.elements.get("telFirstFrame").textContent, "–");
    assert.equal(p.elements.get("telQuality").textContent, "–");
  });

  it("shows a live failed event from the background as an actionable error", { timeout: 60000 }, async () => {
    const p = createPopupHarness();
    await p.popup.load();
    const listener = p.runtimeMessageListeners[0];
    assert.equal(typeof listener, "function");

    listener({ type: "launchStatus", status: { tabId: 7, state: "failed", error: "HTTP 403", code: "PLAN_LOAD_FAILED" } });

    assert.equal(p.elements.get("launchStatus").hidden, false);
    assert.equal(p.elements.get("launchStatusText").textContent, "Player failed");
    assert.equal(p.elements.get("launchStatus").classList.contains("failed"), true);
    assert.equal(p.elements.get("errorBox").hidden, false);
    assert.equal(p.elements.get("errorText").textContent, "HTTP 403");
  });
});

function messageBackground(harness, msg, sender) {
  return new Promise((resolve) => {
    harness.onMessageListeners[0](msg, sender, resolve);
  });
}

it("takes player archetype from the selected capture frame through the planner strategy context", async () => {
  const h = createBackgroundHarness();
  const tab = { id: 73, url: "https://page.example.test/watch" };
  const selected = "https://media.example.test/watch/master.m3u8";
  const other = "https://media.example.test/preview/manifest.mpd";
  for (const [frameId, masterUrl, engine] of [[3, selected, "hls.js"], [5, other, "shaka"]]) {
    await messageBackground(h, { type: "tracks", tracks: [], playerGraphs: [{ masterUrl, engine }] }, { tab, frameId });
  }
  const outgoing = h.bg.buildLaunchPlanMessage(await h.bg.buildPayload(tab, selected));
  assert.equal(outgoing.intent.candidates[0].url, selected);
  assert.equal(outgoing.intent.playerArchetype, "hls-js");
  for (const [intent, expected] of [
    [outgoing.intent, "hls-js"],
    [{ ...outgoing.intent, playerArchetype: undefined }, "unknown"],
    [{ ...outgoing.intent, playerArchetype: "https://other.example.test/shaka" }, "unknown"],
  ]) {
    const validated = validateLaunchPlan({ ...outgoing, intent });
    assert.equal(validated.ok, true);
    assert.equal(validated.intent.playerArchetype, expected);
    let player;
    await buildPlan(validated.intent, validated.prefs, {
      probe: async (candidate) => ({ ok: true, kind: "progressive", effectiveUrl: candidate.url }),
      originStrategy: { rankArms: (_host, arms, context) => { player = context.playerArchetype; return arms; } },
    });
    assert.equal(player, expected);
  }
});

describe("behavioral autoPrewarm intent", () => {
  it("schedules nothing from a background tab", async () => {
    const h = createBackgroundHarness();
    const scheduled = [];
    h.bg.schedulePrepareHint = (tabId) => scheduled.push(tabId);
    h.bg.getState(7).nowPlaying = { paused: false, currentTime: 12, decodedByteGrowth: 0 };
    const result = await messageBackground(
      h,
      { type: "autoPrewarm", playing: true },
      { tab: { id: 7, active: false } },
    );
    assert.equal(result.scheduled, false);
    assert.equal(result.intentScore < 0.70, true);
    assert.deepEqual(scheduled, []);
  });

  it("schedules an active playing tab through the prepare hint", async () => {
    const h = createBackgroundHarness();
    const scheduled = [];
    h.bg.schedulePrepareHint = (tabId) => scheduled.push(tabId);
    h.bg.getState(9).nowPlaying = { paused: false, currentTime: 20, decodedByteGrowth: 10 };
    const result = await messageBackground(
      h,
      { type: "autoPrewarm", playing: true },
      { tab: { id: 9, active: true } },
    );
    assert.equal(result.scheduled, true);
    assert.equal(result.intentScore, 0.75);
    assert.deepEqual(scheduled, [9]);
  });

  it("does not prewarm an active tab with no playback evidence", async () => {
    const h = createBackgroundHarness();
    const scheduled = [];
    h.bg.schedulePrepareHint = (tabId) => scheduled.push(tabId);
    const result = await messageBackground(
      h,
      { type: "autoPrewarm", playing: false },
      { tab: { id: 11, active: true } },
    );
    assert.equal(result.scheduled, false);
    assert.equal(result.intentScore, 0.45);
    assert.deepEqual(scheduled, []);
  });

  it("prewarms from a single tracks sample once the 750 ms intent timer fires", async () => {
    const h = createBackgroundHarness();
    const url = "https://www.youtube.com/watch?v=dQw4w9WgXcQ";
    const tab = { id: 13, active: true, url };
    const calls = [];
    h.bg.maybePrewarmPageUrl = async (tabId, pageUrl) => { calls.push([tabId, pageUrl]); };
    // The 600 ms speculative scan lands before the 750 ms intent gate opens:
    // the first playing sample has advanced ~0 ms, so nothing fires yet.
    // No second tracks message follows: the scheduled timer alone must
    // re-check the gate once 750 ms of playback have elapsed.
    await messageBackground(
      h,
      { type: "tracks", tracks: [], nowPlaying: { paused: false, currentTime: 0, decodedByteGrowth: 0 } },
      { tab, frameId: 0 },
    );
    assert.deepEqual(calls, []);
    await new Promise((resolve) => setTimeout(resolve, 850));
    assert.deepEqual(calls, [[13, url]]);
  });
});

describe("Card O5-8: pointer prewarm on the Launch button", () => {
  it("sends one prepare hint for a hover/focus burst and never launches", async () => {
    const p = createPopupHarness();
    await p.popup.prewarmOnPointer();
    await p.popup.prewarmOnPointer();
    await p.popup.prewarmOnPointer();
    const hints = p.runtimeMessages.filter((msg) => msg && msg.type === "prewarmHint");
    assert.equal(hints.length, 1, "a burst must produce exactly one hint");
    assert.equal(hints[0].tabId, 7, "the hint names the active tab");
    assert.equal(p.runtimeMessages.some((msg) => msg && msg.type === "launch"), false,
      "prewarm must never start a launch");
  });

  it("does nothing when pointerPrewarm is false", async () => {
    const p = createPopupHarness();
    const original = p.popup.chrome.runtime.sendMessage;
    p.popup.chrome.runtime.sendMessage = async (msg) => {
      if (msg && msg.type === "native") return { ok: true, config: { pointerPrewarm: false } };
      return original(msg);
    };
    await p.popup.loadPointerPrewarm();
    await p.popup.prewarmOnPointer();
    assert.equal(p.runtimeMessages.filter((msg) => msg && msg.type === "prewarmHint").length, 0);
  });
});

describe("Phase 2: browser manifest handoff", () => {
  it("stores manifestBody in memory and attaches it without persisting to storage.session", async () => {
    const h = createBackgroundHarness();
    const url = "https://cdn.example.test/master.m3u8";
    const body = "#EXTM3U\n#EXTINF:6.0,\nseg0.ts\n";
    const tab = { id: 5, url: "https://page.example.test/watch", title: "Test page" };
    const ack = await messageBackground(
      h,
      { type: "mediaObserved", url, kind: "fetch", manifestBody: body },
      { tab, frameId: 0 },
    );
    assert.equal(ack.ok, true);
    const payload = await h.bg.buildPayload(tab, url, {});
    const candidate = payload.candidates.find((item) => item.url === url);
    assert.ok(candidate, "the observed manifest must be a candidate");
    assert.equal(candidate.manifestBody, body, "the planner needs the captured body");
    const planMsg = h.bg.buildLaunchPlanMessage(payload);
    const planCandidate = planMsg.intent.candidates.find((item) => item.url === url);
    assert.equal(planCandidate.manifestBody, body, "the launchPlan intent must carry the body");
    assert.equal(planMsg.candidates.some((item) => item.manifestBody), false,
      "the thin fallback copy must not ship a second body");
    assert.equal(JSON.stringify(h.sessionStore).includes("#EXTM3U"), false,
      "a manifest body must never be persisted to storage.session");
  });
});

describe("Phase 3: live player introspection", () => {
  it("rejects thumbnail/metadata tracks and /api/thumbs URLs from subtitle capture", async () => {
    const h = createBackgroundHarness();
    const tabId = 41;
    const tab = { id: tabId, url: "https://page.example.test/watch", title: "Test page" };
    const ack = await messageBackground(
      h,
      {
        type: "tracks",
        tracks: [
          { src: "https://bingr.st/api/thumbs?v=1.vtt", kind: "metadata" },
          { src: "https://cdn.example.test/thumbs/sprite.vtt", kind: "subtitles" },
          { src: "https://cdn.example.test/subs/en.vtt", srclang: "en", kind: "subtitles" },
        ],
      },
      { tab, frameId: 0 },
    );
    assert.equal(ack.ok, true);
    const urls = h.bg.getState(tabId).subs.map((s) => s.url);
    assert.equal(urls.join(","), "https://cdn.example.test/subs/en.vtt",
      "only real subtitle tracks may be captured");
  });

  it("preserves a known language and label when a later scan reports und and no label", async () => {
    const h = createBackgroundHarness();
    const tabId = 43;
    const tab = { id: tabId, url: "https://page.example.test/watch", title: "Test page" };
    const unknown = "https://cdn.example.test/subs/unknown.vtt";
    const english = "https://cdn.example.test/subs/english.vtt";

    // The unlabeled duplicate is stored first, so payload order proves sorting.
    await messageBackground(
      h,
      { type: "tracks", tracks: [{ src: unknown, srclang: "und", label: "", kind: "subtitles" }] },
      { tab, frameId: 0 },
    );
    await messageBackground(
      h,
      { type: "tracks", tracks: [{ src: english, srclang: "en", label: "English", kind: "subtitles" }] },
      { tab, frameId: 0 },
    );
    await messageBackground(
      h,
      {
        type: "tracks",
        tracks: [{ src: english + "?token=2", srclang: "und", label: "", kind: "subtitles" }],
      },
      { tab, frameId: 0 },
    );

    const entry = h.bg.getState(tabId).subs.find((s) => s.url.split("?")[0] === english);
    assert.equal(entry.language, "en", "a later und scan must not erase the language");
    assert.equal(entry.label, "English", "a later empty label must not erase the label");

    const payload = await h.bg.buildPayload(tab);
    assert.equal(payload.subtitles.map((s) => s.url.split("?")[0]).join(","), [english, unknown].join(","),
      "the labelled track must reach the planner before the unlabeled one");
  });

  it("applyPlayerGraphs promotes hls-master above video-only rungs and pairs active audio", async () => {
    const h = createBackgroundHarness();
    const tabId = 42;
    const tab = { id: tabId, url: "https://page.example.test/watch", title: "Test page" };
    const state = h.bg.getState(tabId);
    state.videos = [{
      url: "https://cdn.example.test/720p/index.m3u8",
      kind: "hls-video-only",
      type: "m3u8",
      score: 4500,
      headers: {},
    }];

    await messageBackground(
      h,
      {
        type: "tracks",
        tracks: [],
        playerGraphs: [{
          engine: "hls.js",
          masterUrl: "https://cdn.example.test/master.m3u8",
          levels: [{
            url: "https://cdn.example.test/720p/index.m3u8",
            height: 720,
            videoCodec: "avc1",
            audioCodec: "mp4a",
            active: true,
          }],
          audioTracks: [],
          subtitleTracks: [{
            url: "https://cdn.example.test/en.vtt",
            lang: "en",
            name: "English",
            active: true,
          }],
        }],
      },
      { tab, frameId: 0 },
    );

    const payload = await h.bg.buildPayload(tab);
    assert.equal(payload.candidates[0].url, "https://cdn.example.test/master.m3u8",
      "the introspected master must outrank the video-only rung");
    assert.equal(payload.candidates[0].kind, "hls-master");
    assert.equal(
      payload.subtitles.some((s) => s.url === "https://cdn.example.test/en.vtt"),
      true,
      "player-graph subtitle tracks must be captured",
    );
  });
});

describe("Phase 4: inline config streams", () => {
  it("tracks.inlineStreams registers pre-play manifest candidates before video playback", async () => {
    const h = createBackgroundHarness();
    const tabId = 51;
    const tab = { id: tabId, url: "https://page.example.test/watch", title: "Movie" };

    const ack = await messageBackground(
      h,
      {
        type: "tracks",
        page: { title: "Movie", url: "https://page.example.test/watch" },
        videos: [],
        tracks: [],
        inlineStreams: ["https://cdn.example.test/preplay/master.m3u8"],
      },
      { tab, frameId: 0 },
    );
    assert.equal(ack.ok, true);

    const payload = await h.bg.buildPayload(tab);
    assert.equal(
      payload.candidates.some((c) => c.url === "https://cdn.example.test/preplay/master.m3u8"),
      true,
      "an inline config manifest must be a pre-play candidate",
    );
  });
});

it("shows the full selected media title as text and expands it without announcing it twice", () => {
  const p = createPopupHarness();
  const title = "<Finale> — " + "The Long Road Home ".repeat(10).trim();
  p.popup.applyPopupState({ videos: [{ url: "https://media.example.test/episode.mp4", title }], subs: [] });
  const element = p.elements.get("pageTitle");
  assert.equal(element.textContent, title);
  assert.equal(element.innerHTML, "");
  assert.equal(element.getAttribute("aria-expanded"), "false");
  element.dispatch("click");
  assert.equal(element.getAttribute("aria-expanded"), "true");
  assert.equal(element.textContent, title);
  assert.equal(p.elements.get("launchAnnouncement").textContent, "");
});

it("resolves player metadata before relevant structured and document titles", () => {
  const source = fs.readFileSync(path.join(__dirname, "../../browser-extension/content.js"), "utf8");
  const start = source.indexOf("function normalizeMediaTitle(");
  const end = source.indexOf("async function collect()", start);
  const url = "https://page.example.test/watch";
  const active = { src: "https://media.example.test/episode.mp4", paused: false, title: "Episode 2 - First Flight" };
  const meta = new Map([
    ["og:site_name", "Example Video"],
    ["og:title", "OG Episode - Example Video"],
    ["og:url", url],
  ]);
  const scripts = [
    { textContent: "truncated {" },
    { textContent: JSON.stringify({ "@type": "VideoObject", name: "Unrelated trailer", url: "/trailer" }) },
    { textContent: JSON.stringify([{ "@graph": [
      { "@type": ["Thing", "VideoObject"], name: "Structured Episode - Pilot", contentUrl: active.src },
    ] }]) },
  ];
  const document = {
    title: "Document Episode | Example Video",
    querySelector: (selector) => ({ content: meta.get(selector.split('"')[1]) }),
    querySelectorAll: () => scripts,
  };
  const navigator = { mediaSession: { metadata: { title: "Session Episode" } } };
  const ctx = vm.createContext({ document, URL, location: { href: url }, navigator,
    lastRouteTitles: new Set(), previousRouteTitles: new Set(), previousMediaSrc: "", lastMediaSrc: "" });
  const resolve = vm.runInContext(source.slice(start, end) + "\ntitleForMedia", ctx);
  ctx.previousRouteTitles.add(active.title);
  assert.equal(resolve(active, url), "Episode 2 - First Flight");
  ctx.previousRouteTitles.add("Document Episode");
  ctx.previousMediaSrc = "https://media.example.test/previous.mp4";
  assert.equal(resolve({ ...active, title: "" }, url), "Session Episode");
  assert.equal(resolve({ ...active, title: "", paused: true }, url), "OG Episode");
  meta.set("og:url", "https://page.example.test/previous");
  assert.equal(resolve({ ...active, title: "", paused: true }, url), "Structured Episode - Pilot");
  scripts.pop();
  assert.equal(resolve({ ...active, title: "", paused: true }, url), "Document Episode");
  document.title = "C:\\temp\\enhanced-mpv-master.m3u8";
  assert.equal(resolve({ ...active, title: "", paused: true }, url), "");
});

it("extracts the YouTube player title and keeps it with its matching route and streams", async () => {
  const file = path.join(__dirname, "../../browser-extension/content-extractor.js");
  const source = fs.readFileSync(file, "utf8");
  const videoId = "dQw4w9WgXcQ";
  const url = "https://www.youtube.com/embed/" + videoId;
  const media = "https://video.googlevideo.com/videoplayback";
  const playerResponse = {
    videoDetails: { videoId, title: "The actual title — Episode 2" },
    streamingData: { formats: [{ url: media, mimeType: "video/mp4", audioQuality: true }] },
  };
  const window = {
    ytInitialPlayerResponse: playerResponse,
    addEventListener() {},
    postMessage(message) { window.last = message; },
  };
  const document = {
    title: "Generic headline", readyState: "complete", visibilityState: "visible",
    querySelector: () => null, getElementById: () => null, addEventListener() {},
  };
  vm.runInNewContext(source, { window, document, URL, location: { href: url }, console,
    XMLHttpRequest: class {}, HTMLMediaElement: class {}, setInterval: () => 0, setTimeout: () => 0 });
  const data = window.last.data;
  assert.equal(data.title, playerResponse.videoDetails.title);

  const h = createBackgroundHarness();
  const tab = { id: 83, url, title: document.title };
  const capture = { url, documentStartedAt: 1, route: 0, sequence: 1 };
  await messageBackground(h, { type: "extractedStreams", capture, data }, { tab, frameId: 0 });
  const payload = await h.bg.buildPayload(tab, media);
  assert.equal(payload.title, data.title);
  await messageBackground(h, { type: "extractedStreams", capture: { ...capture, sequence: 2 },
    data: { ...data, videoId: "anotherItem", title: "Late previous item" } }, { tab, frameId: 0 });
  assert.equal((await h.bg.buildPayload(tab, media)).title, data.title);
});

it("associates split proxy manifests with the sole blob player and its DOM engine", async () => {
  const h = createBackgroundHarness();
  const tab = { id: 77, url: "https://page.example.test/watch" };
  const src = "blob:https://player.example.test/video";
  const resources = ["video", "audio"].map((name) => ({ type: "manifest", url: "https://media.example.test/" + name + ".m3u8" }));
  await messageBackground(h, { type: "tracks", videos: [{ src }], tracks: [], pageResources: resources,
    mediaTitle: { src, title: "The Detective Is Already Dead", solePlayer: true, engine: "artplayer" } }, { tab, frameId: 3 });
  const payload = await h.bg.buildPayload(tab, resources[0].url);
  assert.equal(payload.title, "The Detective Is Already Dead");
  assert.equal(payload.playerArchetype, "artplayer");
  const captured = h.bg.getState(tab.id).videos.find((v) => v.url === resources[0].url);
  const opaque = { ...captured, url: "https://media.example.test/proxy/AWabcdefgh0123456789", liveBoosted: true,
    segmentEvidence: { playing: true, lastSeen: Date.now() } };
  const state = h.bg.getState(tab.id);
  assert.equal(h.bg.titleForCapturedVideo(state, opaque), "The Detective Is Already Dead");
  await messageBackground(h, { type: "tracks", page: { url: tab.url, title: "Watch The Detective Is Already Dead" },
    capture: { url: tab.url, documentStartedAt: 10, route: 0, sequence: 1 },
    tracks: [] }, { tab, frameId: 0 });
  await messageBackground(h, { type: "tracks", videos: [{ src }], tracks: [], pageResources: resources,
    mediaTitle: { src, title: "", solePlayer: true, engine: "artplayer" } }, { tab, frameId: 3 });
  assert.equal(h.bg.titleForCapturedVideo(state, opaque), "Watch The Detective Is Already Dead");
  assert.equal(h.bg.capturedPlayerArchetype(state, opaque), "artplayer");
});

it("page launches keep the tab's captured HLS ladder ahead of MSE", async () => {
  const h = createBackgroundHarness();
  const tab = { id: 41, url: "https://page.test/watch" };
  const state = h.bg.getState(tab.id);
  state.mse = true;
  state.videos = Array.from({ length: 12 }, (_, i) => ({
    url: "https://cdn.test/video/" + i + ".m3u8", kind: "hls-video-only",
    score: 1200 - i, verified: true, frameId: 7, response: { status: 200 },
  }));
  const payload = await h.bg.buildPayload(tab, tab.url, { action: "play" });
  assert.equal(payload.url, "https://cdn.test/video/0.m3u8");
  assert.ok(payload.candidates.length >= 2);
  assert.equal(payload.candidates[0].frameId, 7);
  assert.equal(await h.bg.tryMseFallbackLaunch(tab.id, payload), null);
  assert.ok(!h.tabMessages.some((m) => m.type === "mseStart"));
});

it("the launch keeps a protected sidecar's iframe headers after the request cache rolls over", async () => {
  const h = createBackgroundHarness();
  const tab = { id: 42, url: "https://page.test/watch" };
  const url = "https://subs.test/english.vtt";
  const frame = "https://player.test/embed";
  const state = h.bg.getState(tab.id);
  h.bg.captureRequestMetadata(tab.id, { url, frameId: 7, requestHeaders: [{ name: "Referer", value: frame }] });
  h.bg.addSub(tab.id, url, { kind: "captions", frameId: 7 });
  state.requestHeaders.clear();
  const payload = await h.bg.buildPayload(tab, tab.url, { action: "play" });
  assert.equal(payload.subtitles[0].headers.referer, frame);
});

it("a browser-local caption reaches the planner as timed text without probing its blob URL", async () => {
  const h = createBackgroundHarness();
  const tab = { id: 43, url: "https://page.test/watch" };
  const url = "blob:https://player.test/caption";
  const video = { url: "https://media.test/file.mp4", kind: "progressive", score: 99 };
  h.bg.getState(tab.id).videos.push(video);
  h.bg.addSub(tab.id, url, { kind: "captions", frameId: 7 });
  h.bg.chrome.scripting.executeScript = async ({ func, args, target }) => {
    assert.deepEqual([...target.frameIds], [7]);
    const document = { querySelectorAll: () => [{ src: url, kind: "captions",
      track: { cues: { 0: { startTime: 445, endTime: 447, text: "You scum." }, length: 1 } } }] };
    return [{ result: await vm.runInNewContext("(" + func + ")", { document })(...args) }];
  };
  const payload = await h.bg.buildPayload(tab, video.url, { action: "play", selectedSubtitleUrl: url });
  const validated = validateLaunchPlan(h.bg.buildLaunchPlanMessage(payload));
  const plan = await buildPlan(validated.intent, {}, { probe: async (candidate) =>
    ({ ok: true, candidate, effectiveUrl: candidate.url, kind: "mp4" }) });
  assert.match(plan.subs[0]?.inlineVtt || "", /00:07:25\.000 --> 00:07:27\.000\nYou scum\./);
});

it("refreshes only the selected frame on a matching launch, once, and discards a reply after navigation", async () => {
  for (const navigated of [false, true]) {
    const h = createBackgroundHarness({ launchEvents: () => [] });
    const selected = { selected: true, url: "https://media.test/sub.vtt", frameId: 3 };
    const plan = h.bg.buildLaunchPlanMessage({ tabId: 42, candidates: [{ url: "https://media.test/v.mp4" }],
      subtitles: [selected] });
    let resolveCues;
    let reads = 0;
    h.bg.browserSubtitleCues = async (tabId, sub) => {
      assert.equal(tabId, 42);
      assert.equal(sub.frameId, 3);
      reads++;
      return new Promise((resolve) => { resolveCues = resolve; });
    };
    const out = h.bg.openLaunchPort(plan, { subtitles: [selected] });
    const port = h.ports[0];
    port.emit({ event: "planned", launchId: "launch-1" });
    port.emit({ event: "started", launchId: "launch-1" });
    port.emit({ event: "caption-request", launchId: "other" });
    for (let i = 0; i < 2; i++) port.emit({ event: "caption-request", launchId: "launch-1" });
    assert.equal(reads, 1);
    if (navigated) h.bg.resetTabState(42);
    const cues = "WEBVTT\n\n00:00.000 --> 00:02.000\nLive\n";
    resolveCues(cues);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(port.posted.at(-1).action, "browserCaptionReply");
    assert.equal(port.posted.at(-1).inlineVtt, navigated ? "" : cues);
    assert.equal((await out).result.ok, true);
  }
});

it("keeps the identity of a checked blob whose timed cues have not arrived", () => {
  const h = createBackgroundHarness();
  const url = "blob:https://frame.test/captions";
  const plan = h.bg.buildLaunchPlanMessage({ candidates: [{ url: "https://media.test/v.mp4" }],
    subtitles: [{ selected: true, url, label: "Spanish", language: "es" }] });
  assert.equal(plan.intent.tracks.length, 0);
  const { intent } = validateLaunchPlan(plan);
  assert.equal(intent.requestSelectedCues, true);
  assert.equal(intent.pendingCaption.url, url);
  assert.equal(intent.pendingCaption.language, "es");
});

it("materializes the selected HTTP track from its frame when native HTTP is denied or empty", async () => {
  const h = createBackgroundHarness();
  const tab = { id: 42, url: "https://page.test/watch" };
  const url = "https://media.test/english.vtt";
  const video = { url: "https://media.test/video.mp4", frameId: 3, kind: "mp4" };
  h.bg.getState(42).videos = [video];
  h.bg.getState(42).subs = [{ url, frameId: 3, kind: "captions" }];
  h.bg.chrome.scripting.executeScript = async ({ func, args, target }) => {
    assert.deepEqual([...target.frameIds], [3]);
    const document = { querySelectorAll: () => [{ src: url, kind: "captions",
      track: { cues: [{ startTime: 0, endTime: 2, text: "From player" }] } }] };
    return [{ result: await vm.runInNewContext("(" + func + ")", { document })(...args) }];
  };
  const payload = await h.bg.buildPayload(tab, video.url, { selectedSubtitleUrl: url });
  const validated = validateLaunchPlan(h.bg.buildLaunchPlanMessage(payload));
  const plan = await buildPlan(validated.intent, {}, { probe: async (candidate) => ({ ok: true, candidate, kind: "mp4" }) });
  for (const response of [null, "", "WEBVTT\n\n00:00.000 --> 00:02.000\nComplete download\n"]) {
    const files = await require("../mpv-launcher").materializeSubtitles({ subtitles: plan.subs }, {
      download: async () => { if (response === null) throw Error("denied"); return Buffer.from(response); },
    });
    try {
      assert.equal(files.length, 1);
      assert.ok(fs.readFileSync(files[0], "utf8").includes(response ? "Complete download" : "From player"));
    } finally { for (const file of files) fs.unlinkSync(file); }
  }
});

it("a popup subtitle choice survives the launch handoff", async () => {
  const subs = ["en", "es"].map((language) => ({ language, url: "https://subs.test/" + language + ".srt" }));
  const p = createPopupHarness({ getStateResponse: { videos: [], subs } });
  await p.popup.load();
  const list = p.elements.get("subs");
  list.dispatch("click", list.querySelectorAll('input[type="radio"]')[1]);
  await p.popup.go("play");
  const choice = p.runtimeMessages.find((m) => m.type === "launch").selectedSubtitleUrl;
  assert.equal(choice, subs[1].url);
  const h = createBackgroundHarness();
  const tab = { id: 44, url: "https://page.test/watch" };
  h.bg.getState(tab.id).subs = subs;
  const payload = await h.bg.buildPayload(tab, tab.url, { action: "play", selectedSubtitleUrl: choice });
  assert.equal(payload.subtitles[0].url, choice);
  assert.equal(h.bg.buildLaunchPlanMessage(payload).intent.tracks[0].selected, true);
});

it("attaches a late frame subtitle over the owning launch port and deduplicates it", async () => {
  const launchId = "planned-late-sub-1";
  const frameId = 7;
  const h = createBackgroundHarness({ launchEvents: [
    { event: "planned", launchId, primary: { url: "https://media.test/episode.m3u8", kind: "hls-media" }, fallbackCount: 0, reasons: [] },
    { event: "started", launchId, pid: 4242, frameId },
  ] });
  const tab = { id: 47, url: "https://watch.example.test/episode" };
  const frameUrl = "https://player.example.test/embed";
  const videoUrl = "https://media.test/episode.m3u8";
  h.bg.getState(tab.id).videos.push({
    url: videoUrl, kind: "hls-media", type: "m3u8", score: 1200,
    frameId, time: Date.now(), capturedAt: Date.now(), headers: {},
  });
  const payload = await h.bg.buildPayload(tab, videoUrl, { action: "play" });
  assert.equal(payload.subtitles.length, 0);
  const result = await h.bg.launchPlanDispatch(payload);
  assert.equal(result.ok, true);
  assert.equal(h.ports[0].posted[0].intent.allowLateSubtitles, true);
  const start = h.tabMessages.find((entry) => entry.msg.type === "startLateSubtitleCapture");
  assert.equal(start.target.frameId, frameId, "the observer is armed only in the selected media frame");

  const subtitleUrls = Array.from({ length: 9 }, (_, index) =>
    "https://subs.example.test/en-" + index + ".vtt?token=late");
  const sendLateCapture = (sequence) => messageBackground(h, {
    type: "lateSubtitleCapture",
    watchId: start.msg.watchId,
    capture: { url: frameUrl, documentStartedAt: 100, route: 0, sequence, startedAt: Date.now() },
    tracks: subtitleUrls.map((src, index) => ({
      src, srclang: "en", label: "English " + index, kind: "subtitles",
    })),
    playerGraphs: [],
  }, { tab, frameId, url: frameUrl });
  await sendLateCapture(1);
  await new Promise((resolve) => setTimeout(resolve, 60));
  const attach = h.ports[0].posted.filter((entry) => entry.action === "attachLateSubtitles");
  assert.equal(attach.length, 2, "the host batch limit is respected without dropping later captions");
  assert.equal(attach.every((entry) => entry.subtitles.length <= 8), true);
  assert.equal(attach[0].launchId, launchId);
  assert.equal(attach[0].tabId, tab.id);
  assert.equal(attach[0].frameId, frameId);
  assert.equal(attach[0].subtitles[0].url, subtitleUrls[0]);
  assert.equal(attach[0].subtitles[0].language, "en");
  assert.ok(Object.keys(attach[0].subtitles[0].headers).some((name) => name.toLowerCase() === "referer"));
  assert.ok(Object.keys(attach[0].subtitles[0].headers).some((name) => name.toLowerCase() === "origin"));

  await sendLateCapture(2);
  await new Promise((resolve) => setTimeout(resolve, 10));
  const attached = h.ports[0].posted.filter((entry) => entry.action === "attachLateSubtitles")
    .flatMap((entry) => entry.subtitles);
  assert.equal(attached.length, 9, "each late track is sent once even when DOM and player APIs repeat it");
  assert.equal(h.ports[0].posted.filter((entry) => entry.action === "attachLateSubtitles").length, 2,
    "duplicate DOM and player API observations attach only once");

  await messageBackground(h, {
    type: "spaNavigate", url: "https://player.example.test/next",
    capture: { url: "https://player.example.test/next", documentStartedAt: 100, route: 1, sequence: 3, startedAt: Date.now() },
  }, { tab, frameId, url: frameUrl });
  assert.equal(h.bg.cancelLateSubtitleWatch(), false, "navigation already cancelled the active watch");
  assert.ok(h.tabMessages.some((entry) => entry.msg.type === "stopLateSubtitleCapture"));
  assert.ok(h.ports[0].posted.some((entry) => entry.action === "cancelLateSubtitles"),
    "navigation closes the host-side attachment capability on the same launch port");
  h.bg.cancelLateSubtitleWatch();
});

it("does not arm late capture for YouTube, existing captions, queues or an explicit no-subtitles choice", () => {
  const h = createBackgroundHarness();
  const planMessage = { intent: { candidates: [{ url: "https://media.test/v.mp4", frameId: 0 }], subs: [] } };
  const base = { action: "play", pageUrl: "https://watch.example.test/episode", url: "https://media.test/v.mp4",
    tabId: 48, subtitles: [] };
  assert.equal(h.bg.canWatchLateSubtitles(base, planMessage), true);
  assert.equal(h.bg.canWatchLateSubtitles({ ...base, subtitles: [{ url: "https://subs.test/en.vtt" }] }, planMessage), false);
  assert.equal(h.bg.canWatchLateSubtitles({ ...base, pageUrl: "https://www.youtube.com/watch?v=abc" }, planMessage), false);
  assert.equal(h.bg.canWatchLateSubtitles({ ...base, url: "https://r1.googlevideo.com/videoplayback" }, planMessage), false);
  assert.equal(h.bg.canWatchLateSubtitles({ ...base, action: "queue" }, planMessage), false);
  assert.equal(h.bg.canWatchLateSubtitles({ ...base, subtitlesDisabled: true }, planMessage), false);
});

it("passes the popup's explicit no-subtitles choice through the launch message", async () => {
  const p = createPopupHarness();
  p.elements.get("includeSubtitles").checked = false;
  await p.popup.go("play");
  const launch = p.runtimeMessages.find((message) => message.type === "launch");
  assert.equal(launch.subtitlesDisabled, true);
});

it("large caption tracks fit the native message and keep the selected track", () => {
  const h = createBackgroundHarness();
  const subtitles = Array.from({ length: 8 }, (_, i) => ({
    url: "blob:https://frame.test/" + i, inlineVtt: "WEBVTT\n\n" + "字".repeat(85000), selected: i === 0,
  }));
  const message = h.bg.buildLaunchPlanMessage({ candidates: [{ url: "https://media.test/v.mp4" }], subtitles });
  assert.ok(Buffer.byteLength(JSON.stringify(message)) <= require("../protocol").MAX_MESSAGE);
  assert.equal(validateLaunchPlan(message).intent.subs[0].inlineVtt, subtitles[0].inlineVtt);
});

it("a late HTTP capture replaces an empty snapshot before opening an MSE relay", async () => {
  const h = createBackgroundHarness();
  const tabId = 58;
  const pageUrl = "https://page.test/watch";
  const state = h.bg.getState(tabId);
  state.mse = true;
  const payload = await h.bg.buildPayload({ id: tabId, url: pageUrl }, pageUrl, { action: "play" });
  const url = "https://media.test/new.m3u8";
  state.videos.push({ url, kind: "hls-media", score: 1500, time: Date.now() });
  const result = await h.bg.launchPlanDispatch(payload);
  assert.ok(result.ok);
  assert.equal(h.ports[0]?.posted[0]?.intent?.candidates[0]?.url, url);
});

it("an MSE player that ends before first frame reports a launch failure", async () => {
  const h = createBackgroundHarness({ launchEvents: [
    { event: "started", pid: 42 }, { event: "ended", code: 0, cause: "eof" },
  ] });
  const message = h.bg.buildLaunchPlanMessage({ tabId: 59, candidates: [{ url: "http://127.0.0.1/video" }] });
  const outcome = await h.bg.openLaunchPort(message, null, {});
  assert.equal(outcome.result.ok, false);
  assert.equal(outcome.result.code, "PLAN_NO_FRAME");
});

it("hands the popup's checked English blob to launchPlanned when the player exposes no native cues", async (t) => {
  const tab = { id: 72, url: "https://miruro.cx/watch/episode" };
  const cdn = "https://lane.cedarcloudmarsh.top";
  const track = "blob:" + cdn + "/english";
  const caption = "WEBVTT\r\n\r\n00:07:25.000 --> 00:07:27.000\r\nYou scum.\r\n";
  const videos = ["main", "mirror", "backup"].map((name, i) => ({
    id: name, url: cdn + "/" + name + ".m3u8", kind: "hls-media", score: 1200 - i, time: Date.now(),
  }));
  const h = createBackgroundHarness();
  h.bg.getState(tab.id).videos = videos;
  h.bg.addSub(tab.id, track, { kind: "captions", language: "en", label: "English", frameId: 7 });
  h.bg.chrome.scripting.executeScript = async ({ func, args, target }) => {
    if (!args?.includes(track)) return [];
    assert.deepEqual([...target.frameIds], [7]);
    const document = { querySelectorAll: () => [{ src: track, kind: "captions", track: { cues: null } }] };
    const fetch = async (src) => {
      assert.equal(src, track);
      return new Response(caption, { headers: { "Content-Length": String(Buffer.byteLength(caption)) } });
    };
    const frame = { document, fetch, URL, location: new URL(cdn), TextDecoder, AbortSignal };
    return [{ result: await vm.runInNewContext("(" + func + ")", frame)(...args) }];
  };
  h.bg.chrome.tabs.query = async () => [tab];
  const p = createPopupHarness({
    getStateResponse: h.bg.viewState(tab.id, tab.url),
    launchResponse: (msg) => new Promise((resolve) => h.onMessageListeners[0](msg, {}, resolve)),
  });
  p.popup.chrome.tabs.query = async () => [tab];
  await p.popup.load();
  const list = p.elements.get("subs");
  const checked = list.querySelector('input[type="radio"]:checked');
  assert.ok(checked.ariaLabel.startsWith("English"));
  await p.popup.go("play");

  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "empv-selected-caption-"));
  const previous = process.env.ENHANCED_MPV_CONFIG_DIR;
  process.env.ENHANCED_MPV_CONFIG_DIR = configDir;
  t.after(() => {
    if (previous === undefined) delete process.env.ENHANCED_MPV_CONFIG_DIR;
    else process.env.ENHANCED_MPV_CONFIG_DIR = previous;
    fs.rmSync(configDir, { recursive: true, force: true });
  });
  const wire = JSON.parse(JSON.stringify(h.ports[0].posted[0]));
  const { launchPlanned } = require("../index");
  await launchPlanned(wire, () => {}, {
    config: {}, findMpv: () => null, materializeSubtitles: async () => [],
    planOptions: { probe: async (candidate) => ({ ok: true, candidate, kind: "hls-media" }) },
  });
  const log = fs.readFileSync(path.join(configDir, "last-launch.log"), "utf8");
  assert.match(log, /source=probe decision_ms=\d+ candidates=3 primary=yes fallbacks=2 subtitles=1 planned_subtitles=1/);
  const [sub] = validateLaunchPlan(wire).intent.subs;
  assert.match(sub.inlineVtt, /00:07:25\.000 --> 00:07:27\.000\nYou scum\./);
  assert.deepEqual([sub.url, sub.label, sub.language, sub.selected], [track, "English", "en", true]);
});

it("recovers the checked blob from its owner when the captured frame has gone away", async () => {
  const h = createBackgroundHarness();
  const origin = "https://player.test";
  const url = "blob:" + origin + "/english";
  const source = "WEBVTT - English\r\n\r\n00:00.000 --> 00:02.000\r\nHello.\r\n";
  const targets = [];
  const reads = [];
  h.bg.chrome.scripting.executeScript = async ({ func, target, args }) => {
    targets.push(target);
    if (target.frameIds) throw new Error("No such frame");
    return Promise.all(["https://page.test", origin].map(async (frameOrigin) => {
      const context = {
        document: { querySelectorAll: () => [] }, URL, location: new URL(frameOrigin), TextDecoder,
        fetch: async (src) => { reads.push([frameOrigin, src]); return new Response(source); },
      };
      return { result: await vm.runInNewContext("(" + func + ")", context)(...args) };
    }));
  };
  // WP-04: an owned track (known frameId) is read only from its own frame, so
  // a gone captured frame yields nothing instead of borrowing another frame.
  const owned = { url, frameId: 7, selected: true };
  assert.equal(await h.bg.browserSubtitleCues(42, owned), "");
  assert.deepEqual(JSON.parse(JSON.stringify(targets)), [{ tabId: 42, frameIds: [7] }]);
  // Legacy unowned tracks keep the all-frames recovery path.
  const unowned = { url, selected: true };
  assert.match(await h.bg.browserSubtitleCues(42, unowned), /^WEBVTT\n\n00:00.000 --> 00:02.000\nHello\./);
  assert.deepEqual(reads, [[origin, url]]);
  assert.equal(targets.length, 2);
});

it("keeps oversized, cue-less and revoked caption blobs out of the native message", async () => {
  const h = createBackgroundHarness();
  const origin = "https://player.test";
  const url = "blob:" + origin + "/english";
  const candidate = { url: origin + "/video.mp4" };
  const body = "WEBVTT\n\n00:00.000 --> 00:01.000\n";
  for (const content of [body + "x".repeat(262144), "WEBVTT\n\nNOTE no dialogue", null]) {
    h.bg.chrome.scripting.executeScript = async ({ func, args }) => {
      const frame = {
        document: { querySelectorAll: () => [] }, location: new URL(origin), URL, TextDecoder,
        fetch: async () => {
          if (content === null) throw new TypeError("Revoked blob");
          return new Response(content);
        },
      };
      return [{ result: await vm.runInNewContext("(" + func + ")", frame)(...args) }];
    };
    const inlineVtt = await h.bg.browserSubtitleCues(42, { url, selected: true });
    const wire = h.bg.buildLaunchPlanMessage({ candidates: [candidate], subtitles: [{ url, inlineVtt }] });
    assert.equal(wire.intent.tracks.length, 0);
  }
});

describe("frame-owned launches from capture to native commit", () => {
  const tab = { id: 52, url: "https://site.test/watch" };
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const movie = "https://media.test/feature.mp4";
  const subtitle = "https://media.test/english.vtt";
  const cues = "WEBVTT\n\n00:00:01.000 --> 00:00:04.000\nHello\n\n";

  for (const [kind, frameId, media] of [
    ["progressive", 0, movie], ["dash", 5, "https://media.test/movie.mpd"],
    ["hls-master", 0, "https://media.test/master.m3u8"], ["hls-video-only", 12, "https://media.test/video.m3u8"],
    ["page", 0, "https://youtu.be/example"], ["fallback", 9, tab.url],
  ]) {
    it("requires advancing video and a pause acknowledgment for " + kind, async () => {
      const h = createBackgroundHarness({ launchEvents: () => [] });
      const page = kind === "page" ? { ...tab, url: media } : tab;
      const src = media === movie ? movie : "blob:https://site.test/movie";
      const player = { src, paused: false, currentTime: 4, duration: 0 };
      const state = h.bg.getState(tab.id);
      await messageBackground(h, { type: "tracks", nowPlaying: { ...player, subLang: "en" },
        tracks: [{ src: subtitle, kind: "captions", srclang: "en" }], videos: [player] }, { tab: page, frameId });
      const diag = h.bg.buildDiagnostics(tab.id);
      assert.equal(diag.frames[0].frameId, frameId);
      assert.equal(diag.nowPlaying.frameId, frameId);
      if (media === movie) assert.equal(state.videos[0].frameId, 0);
      const candidate = kind === "page" ? h.bg.viewState(tab.id, media).videos[0] :
        kind === "fallback" ? null : { url: media, kind, frameId, score: 500,
          ...(kind === "hls-video-only" ? { audioUrl: "https://media.test/audio.m3u8" } : {}) };
      const ops = [];
      h.bg.chrome.tabs.sendMessage = async (_, msg, target) => {
        if (msg.type === "getVideoState") return { videos: target.frameId === frameId ? [player] : [] };
        if (msg.type !== "playbackHandoff") return null;
        assert.equal(target.frameId, frameId);
        ops.push(msg.op);
        return { ok: true, paused: msg.op === "sample" || msg.op === "hold", position: 4, duration: null, rate: 1 };
      };
      h.bg.chrome.scripting.executeScript = async ({ target }) => {
        assert.deepEqual([...target.frameIds], [frameId]);
        return [{ result: cues }];
      };
      const pending = h.bg.launch(page, media, "play", { candidate, forcePageUrl: kind === "fallback",
        ...(frameId === 0 ? { sampledTabId: tab.id, player: { ...player, frameId } } : {}) });
      await settle();
      const port = h.ports[0];
      const wire = port.posted[0];
      assert.equal(wire.action, "launchHandoff");
      const plan = validateLaunchPlan(wire);
      assert.equal(plan.intent.candidates[0].frameId, frameId);
      assert.equal(plan.intent.subs[0].inlineVtt, cues);
      assert.equal(plan.intent.subs[0].selected, true);
      if (candidate?.audioUrl) assert.equal(plan.intent.candidates[0].audioUrl, candidate.audioUrl);
      if (kind === "page" || kind === "fallback") assert.equal(plan.ladder[0].kind, "page");
      const launchId = "owned";
      port.emit({ event: "planned", launchId });
      port.emit({ event: "started", launchId });
      port.emit({ event: "first-frame", launchId, ms: 18 });
      const extracting = kind === "page" || kind === "fallback";
      assert.deepEqual(ops, ["arm", "hold"]);
      assert.equal(h.bg.getLaunchStatus().state, "aligning");
      port.emit({ event: "handoff", launchId, stage: "position", position: 4, advancing: true });
      await settle();
      assert.equal(port.posted.at(-1).op, extracting ? "loader" : "commit");
      port.emit({ event: "handoff", launchId, stage: "committed" });
      assert.equal((await pending).result.planned, true);
      assert.equal(h.bg.getLaunchStatus().canReturn, true);
      assert.equal(h.bg.buildDiagnostics(tab.id).nowPlaying.paused, true);
      const expectedOps = ["arm", "hold", ...(extracting ? [] : ["sample"]), "finish"];
      assert.deepEqual(ops, expectedOps);
      port.emit({ event: "failover", launchId, handoffEligible: true, from: 0, to: 1 });
      assert.equal(h.bg.getLaunchStatus().canReturn, false);
      port.emit({ event: "handoff", launchId: "stale", stage: "recovered" });
      assert.equal(h.bg.getLaunchStatus().canReturn, false);
      port.emit({ event: "handoff", launchId, stage: "recovered" });
      assert.equal(h.bg.getLaunchStatus().canReturn, true);
      assert.deepEqual(ops, expectedOps);
      port.emit({ event: "failover", launchId, from: 1, to: 2 });
      port.emit({ event: "handoff", launchId, stage: "recovered" });
      assert.equal(h.bg.getLaunchStatus().canReturn, false);
      assert.equal(h.nativeCalls.some((msg) => msg.action === "launch"), false);
      port.emit({ event: "ended", launchId });
      assert.equal(h.bg.getLaunchStatus().canReturn, false);
    });
  }

  it("keeps one reversible plan across frame, motion, buffering and source changes", async () => {
    const file = path.join(__dirname, "../../browser-extension/content.js");
    const script = new vm.Script(fs.readFileSync(file, "utf8"), { filename: file });
    for (const frameId of [0, 7]) for (const decodedByteGrowth of [0, undefined, 4096]) {
      for (const mode of ["direct", "stationary", "drift", "missing", "rotated", "buffering", "disabled", "unlocked", "injected"]) {
        const h = createBackgroundHarness({ launchEvents: () => [] });
        const page = tab;
        const src = frameId ? movie : "blob:https://youtu.be/player";
        const time = 1676.007;
        const state = h.bg.getState(tab.id);
        state.nowPlaying = { frameId, currentTime: time, duration: 2558.841, decodedByteGrowth, paused: false };
        const player = { ...state.nowPlaying, src: mode === "rotated" ? "blob:previous" : src };
        class Video extends EventTarget {
          pause() { this.paused = true; }
          async play() {
            if (this.refused) throw new Error("Playback refused");
            this.paused = false;
          }
          getBoundingClientRect() { return { width: 640, height: 360 }; }
        }
        const v = Object.assign(new Video(), player, { currentSrc: src, isConnected: true, muted: false, volume: 0.5,
          playbackRate: 1.25, readyState: mode === "buffering" ? 1 : 4, seekable: { length: 1, start: () => 0, end: () => 2558 },
          textTracks: [{ mode: "showing", kind: "captions", label: "Showing", language: "en" }] });
        const peer = Object.assign(new Video(), { paused: false, currentSrc: "blob:peer", isConnected: true });
        const audio = Object.assign(new Video(), { paused: false });
        let receive;
        script.runInNewContext({
          performance, location: { href: page.url }, window: new EventTarget(), AbortController, HTMLVideoElement: Video,
          MutationObserver: class { observe() {} }, setInterval() {}, setTimeout, clearTimeout,
          hookRequest: async () => null,
          document: Object.assign(new EventTarget(), { querySelectorAll: (sel) => sel === "audio" ? [audio] : [v, peer] }),
          chrome: { runtime: { onMessage: { addListener: (fn) => { receive = fn; } } } },
        });
        if (mode === "disabled") h.bg.chrome.storage.sync.get = async () => ({ extension: { seamlessHandoff: false } });
        h.bg.chrome.tabs.sendMessage = async (id, msg, target) => {
          assert.equal(id, tab.id);
          if (msg.type === "getVideoState") return null;
          if (mode === "injected" && msg.op === "arm") throw new Error("Script not registered");
          // A tab-wide pause always addresses the launching frame first: a
          // subframe ack used to swallow frame 0's pause.
          assert.equal(target.frameId, msg.type === "quietOtherMedia" ? 0 : frameId);
          return new Promise((resolve) => receive(msg, {}, resolve));
        };
        h.bg.chrome.scripting.executeScript = async () => [{ result: cues }];
        const run = h.bg.launch(page, page.url, "play", {
          candidate: { url: movie, kind: "progressive", frameId },
          sampledTabId: page.id, player: mode === "missing" ? null : player,
        });
        await settle();
        const port = h.ports[0];
        const wire = port.posted[0];
        assert.equal(wire.action, "launchHandoff", mode);
        assert.equal(Boolean(wire.handoffLoader), ["missing", "rotated", "buffering", "disabled", "injected"].includes(mode));
        const plan = validateLaunchPlan(wire);
        assert.equal(plan.intent.candidates[0].frameId, frameId);
        assert.equal(plan.intent.currentTime, time);
        assert.equal(plan.intent.subs[0].selected, true);
        assert.equal(plan.intent.subs[0].inlineVtt, cues);
        const launchId = "owned";
        for (const event of ["planned", "started", "first-frame"]) port.emit({ event, launchId });
        assert.equal(v.paused, true, "a non-relay launch pauses during planning");
        const offer = (stage) => port.emit({ event: "handoff", launchId, stage, advancing: mode !== "stationary",
          position: mode === "drift" ? time - 10 : time });
        for (let i = 0; i < (mode === "drift" ? 3 : 1); i++) {
          if (mode === "drift" && i < 2) {
            v.seeking = i === 0;
            v.dispatchEvent(new Event(v.seeking ? "seeking" : "seeked"));
          }
          offer("position");
          await settle();
        }
        if (mode === "unlocked") { offer("unlocked"); await settle(); }
        assert.equal(port.posted.at(-1).op, mode === "direct" ? "commit" : "loader", mode);
        assert.equal(v.paused, true);
        v.dispatchEvent(new Event("pause"));
        port.emit({ handoffReply: true, ok: true });
        offer("committed");
        assert.equal((await run).result.planned, true);
        assert.ok(peer.paused && audio.paused);
        assert.equal(h.ports.length, 1);
        assert.ok(!h.bg.getLaunchStatus().thinFallback && h.bg.getLaunchStatus().canReturn);
        assert.ok(!h.nativeCalls.some((msg) => msg.action === "launch"));
        offer("return-request");
        assert.equal(port.posted.at(-1).op, "beginReturn");
        v.refused = true;
        offer("return");
        await settle();
        assert.equal(port.posted.at(-1).op, "returnFailed");
        assert.ok(v.paused);
        v.refused = false;
        offer("return-request");
        offer("return");
        await settle();
        assert.equal(port.posted.at(-1).op, "returned");
        assert.equal(v.paused, false);
        h.bg.forgetBrowserReturn(page.id);
        // A feeder keeps playing silently, including when the rest of
        // the tab is paused. Cancellation restores its original mute state.
        const send = (op) => new Promise((resolve) =>
          receive({ type: "playbackHandoff", id: "relay", src, op }, {}, resolve));
        assert.ok((await send("arm")).ok);
        assert.ok((await send("holdFeeder")).paused);
        v.dispatchEvent(new Event("volumechange"));
        receive({ type: "quietOtherMedia" }, {}, () => {});
        assert.ok(v.muted && !v.paused);
        assert.ok((await send("cancel")).ok);
        assert.ok(!v.muted && !v.paused);
        assert.ok((await send("arm")).ok);
        v.dispatchEvent(new Event("ratechange"));
        assert.equal((await send("hold")).ok, false);
        await send("cancel");
      }
    }
  });

  it("reserves cancellation for a changed player and refuses protected media before launching", async () => {
    const h = createBackgroundHarness();
    const player = { frameId: 0, src: movie, paused: false };
    const options = { sampledTabId: tab.id, player };
    const changed = await h.bg.launch(tab, movie, "play", { ...options, candidate: { url: movie + ".other", frameId: 8 } });
    assert.equal(changed.result.code, "HANDOFF_CANCELLED");
    h.bg.chrome.tabs.sendMessage = async () => ({ ok: false, protected: true });
    assert.equal((await h.bg.launch(tab, movie, "play", options)).result.code, "DRM");
    assert.equal(h.ports.length, 0);
    const peer = { ...player, frameId: 3, area: 9000 };
    const sound = { ...peer, src: "https://media.test/sound.aac" };
    for (const list of [[sound, peer, player], [player, peer, sound]]) {
      assert.equal(h.bg.selectPlayer(list, { frameId: 0 }, peer), player);
      assert.equal(h.bg.selectPlayer(list, null, null), peer);
      assert.equal(h.bg.selectPlayer([peer, { ...peer, frameId: 0 }], null, null).frameId, 0);
    }
  });

  it("never silently spawns a thin player for a supervised plan or a changed handoff source", async () => {
    const { launchPlanned } = require("../index");
    const { sanitizeEvent } = require("../protocol");
    const unlocked = sanitizeEvent({ event: "handoff", stage: "unlocked", position: 100 });
    assert.equal(unlocked.stage, "unlocked");
    assert.equal(unlocked.position, undefined);
    for (const action of ["launchPlan", "launchHandoff"]) {
      for (const invalid of [true, false]) {
        const events = [];
        const out = await launchPlanned({ action, requirePlan: true, url: movie, handoffSource: movie,
          intent: { pageUrl: tab.url, candidates: invalid ? [] : [{ url: movie, kind: "mp4" }] } },
        (event) => events.push(event), { config: {}, buildPlan: async () => null,
          launchThin: () => assert.fail("detached launch"), spawn: () => assert.fail("empty plan") });
        assert.equal(out.ok, false);
        assert.equal(events.filter((event) => event.event !== "bridge-stage").at(-1).event, "failed");
        assert.ok(events.every((event) => !event.thin));
      }
    }
    const changed = await launchPlanned({ action: "launchHandoff", handoffSource: movie,
      intent: { candidates: [{ url: movie, kind: "mp4" }] } }, () => {}, { config: {},
      buildPlan: async () => ({ primary: { url: movie + ".other" } }), spawn: () => assert.fail("changed source") });
    assert.equal(changed.code, "HANDOFF_CANCELLED");
  });

  it("keeps browser launch deadlines beyond the host 8500 ms extraction budget", () => {
    const root = path.join(__dirname, "..", "..");
    const bg = fs.readFileSync(path.join(root, "browser-extension", "background.js"), "utf8");
    const launchMs = Number(/const LAUNCH_PORT_TIMEOUT_MS = (\d+);/.exec(bg)?.[1]);
    assert.ok(launchMs > 8500,
      "the browser launch-port timeout must outlive the host join, got " + launchMs);
    const handoffMs = Number(
      /const LAUNCH_HANDOFF_TIMEOUT_MS = (\d+);/.exec(bg)?.[1] || /handoff \? (\d+) :/.exec(bg)?.[1]);
    assert.ok(handoffMs > 8500 && handoffMs >= launchMs,
      "the handoff port timeout must outlive the extraction budget, got " + handoffMs);
    assert.match(bg, /const BRIDGE_V2_DEFAULT = false;/, "V2 stays opt-in");
    const handoffSession = fs.readFileSync(path.join(root, "native-host", "handoff-session.js"), "utf8");
    const aligningMs = Number(/ALIGNING_TIMEOUT_MS = (\d+);/.exec(handoffSession)?.[1]);
    assert.ok(aligningMs > 8500, "the host aligning watchdog outlives the join, got " + aligningMs);
    assert.ok(handoffMs > 8500 && aligningMs > 8500 && launchMs > 8500,
      "host, handoff and browser deadlines are coordinated on the 8500 ms budget");
    const clean = sanitizeEvent({
      event: "ended", code: 0, cause: "eof", launchId: "planned-1-2",
      termination: {
        exitCode: 0, signal: null, elapsedMs: 42, initiator: "mpv", rungReason: "",
        stderr: "https://cdn.example.test/secret?token=SECRETTOKEN123",
      },
    });
    assert.equal(JSON.stringify(clean).includes("SECRETTOKEN123"), false);
    assert.equal(JSON.stringify(clean).includes("cdn.example.test"), false);
    assert.equal(clean.termination?.initiator, "mpv");
  });

  it("distinguishes a lost host or port from motion failure without a detached retry", async () => {
    for (const mode of ["throw", "absent", "write", "timeout", "ended", "failed", "disconnect"]) {
      const h = createBackgroundHarness({ launchEvents: () => [] });
      const payload = { tabId: tab.id, pageUrl: tab.url, forcePageUrl: true };
      const connect = h.bg.chrome.runtime.connectNative;
      let expire;
      h.bg.chrome.runtime.connectNative = () => {
        if (mode === "throw") throw new Error("No host");
        if (mode === "absent") return null;
        const port = connect();
        if (mode === "write") port.postMessage = () => { throw new Error("Closed"); };
        return port;
      };
      if (mode === "timeout") h.bg.setTimeout = (fn) => { expire = fn; };
      // A refused hold now aborts before the port opens, so this launch needs a
      // frame that acknowledges the pause to reach the host at all.
      h.bg.chrome.tabs.sendMessage = async (_, msg) => (msg.op
        ? { ok: true, paused: true, position: 12 } : null);
      const owner = mode === "ended" || mode === "failed" ? h.bg.beginHandoff(tab.id, 0, movie) : null;
      const launch = h.bg.launchPlanDispatch(payload, owner);
      if (owner || mode === "disconnect") {
        // The pre-launch pause yields before the port opens.
        await new Promise(setImmediate);
        const port = h.ports[0];
        port.emit({ event: "planned", launchId: "id" });
        if (owner) port.emit({ event: mode, code: "PLAN_NO_FRAME", launchId: "id" });
        else port.emitDisconnect();
      }
      if (mode === "timeout") {
        // The pre-launch pause yields before the port opens, so the host reply
        // timer exists one tick later.
        await new Promise(setImmediate);
        expire();
      }
      const out = await launch;
      // The default harness refuses the pre-launch hold, so an armed handoff can
      // also abort as HANDOFF_CANCELLED when the refusal lands after the port
      // opened. Either way the launch never gains a detached retry.
      const expected = owner ? ["PLAN_NO_FRAME", "HANDOFF_CANCELLED"]
        : mode === "timeout" ? ["HOST_TIMEOUT"] : ["HOST_DISCONNECTED"];
      assert.ok(expected.includes(out.code), mode + " -> " + out.code);
      assert.ok(!h.nativeCalls.some((m) => m.action === "launch"));
    }
  });

  // A cold launch holds the armed element twice: once while the plan is built
  // and again through the forced pre-spawn pause. The second call used to
  // rewrite an acknowledged hold as "pending", so diagnostics claimed the page
  // had not stopped while index.js waited for a live position it never sent.
  it("keeps an acknowledged hold and binds a paused handoff at the first frame", async () => {
    const h = createBackgroundHarness({ launchEvents: () => [] });
    const owner = h.bg.beginHandoff(tab.id, 0, movie);
    h.bg.chrome.tabs.sendMessage = async () => ({ ok: true, paused: true, position: 12.5 });
    const planned = { event: "planned", primary: { kind: "youtube-extracted" } };
    h.bg.holdPageHandoff(owner, planned, true);
    await owner.pageHold;
    assert.equal(owner.holdPaused, true);
    assert.equal(h.bg.currentLaunchHandoff().hold, "paused");
    h.bg.holdPageHandoff(owner, planned, true);
    assert.equal(h.bg.currentLaunchHandoff().hold, "paused",
      "a repeat forced hold must not downgrade the settled note");
    const plan = { intent: { tabId: tab.id, currentTime: 12.5 } };
    h.bg.bindHandoffSource(plan, owner, movie);
    assert.equal(plan.handoffPaused, true, "the host must reveal without live alignment");
    assert.equal(plan.handoffLoader, undefined, "the alignment protocol stays untouched");
    assert.equal(h.bg.currentLaunchHandoff().reveal, "first-frame");
    owner.release("cancel");
  });

  // Live Brave: pause=handoff-pending with hold=paused, because the frame's ack
  // landed a tick after pausePageForLaunch read it. Waiting for that answer is
  // what turns the reveal into the first ready frame instead of live alignment.
  it("waits out a hold ack that lands after the pause was consulted", async () => {
    const h = createBackgroundHarness({ launchEvents: () => [] });
    const owner = h.bg.beginHandoff(tab.id, 0, movie);
    let answer;
    h.bg.chrome.tabs.sendMessage = async () => new Promise((resolve) => { answer = resolve; });
    const planned = { event: "planned", primary: { kind: "youtube-extracted" } };
    h.bg.holdPageHandoff(owner, planned, true);
    assert.equal(owner.holdPaused, undefined, "the frame has not answered yet");
    const waiting = h.bg.awaitPendingHold(owner);
    setTimeout(() => answer({ ok: true, paused: true, position: 12.5 }), 20);
    assert.equal(await waiting, true);
    await owner.pageHold;
    assert.equal(owner.holdPaused, true);
    const plan = { intent: { tabId: tab.id, currentTime: 12.5 } };
    h.bg.bindHandoffSource(plan, owner, movie);
    assert.equal(plan.handoffPaused, true);
    owner.release("cancel");
  });

  it("resolves a handoff-pending pause once the frame answers it", async () => {
    const h = createBackgroundHarness({ launchEvents: () => [] });
    const owner = h.bg.beginHandoff(tab.id, 0, movie);
    let answer;
    h.bg.chrome.tabs.sendMessage = async () => new Promise((resolve) => { answer = resolve; });
    const planned = { event: "planned", primary: { kind: "youtube-extracted" } };
    h.bg.holdPageHandoff(owner, planned, true);
    const pause = h.bg.pausePageForLaunch(tab.id, owner, {});
    setTimeout(() => answer({ ok: true, paused: true, position: 12.5 }), 20);
    assert.equal(await pause, "acknowledged");
    assert.equal(owner.holdPaused, true);
    owner.release("cancel");
  });

  it("aborts a launch whose hold was refused before the port opens", async () => {
    const h = createBackgroundHarness({ launchEvents: () => [] });
    const owner = h.bg.beginHandoff(tab.id, 0, movie);
    h.bg.chrome.tabs.sendMessage = async () => null;
    const out = await h.bg.launchPlanDispatch({ tabId: tab.id, url: tab.url, pageUrl: tab.url,
      forcePageUrl: true, startTime: 12 }, owner);
    assert.equal(out.code, "HANDOFF_CANCELLED");
    assert.equal(h.ports.length, 0, "a refused hold never opens a player port");
    assert.equal(owner.pagePaused, true, "the refused hold still paused the tab");
  });

  it("never blocks the plan on a hold no frame answers", async () => {
    const h = createBackgroundHarness({ launchEvents: () => [] });
    const owner = h.bg.beginHandoff(tab.id, 0, movie);
    h.bg.chrome.tabs.sendMessage = async () => new Promise(() => {});
    h.bg.holdPageHandoff(owner, { event: "planned", primary: { kind: "youtube-extracted" } }, true);
    const startedAt = Date.now();
    assert.equal(await h.bg.awaitPendingHold(owner), false);
    assert.ok(Date.now() - startedAt < 1200, "the bounded wait must end the launch");
    assert.equal(await h.bg.awaitPendingHold({}), false);
    owner.release("cancel");
    assert.equal(h.bg.getLaunchStatus(), null);
  });

  it("does not claim a paused reveal when the hold was never acknowledged", async () => {
    const h = createBackgroundHarness({ launchEvents: () => [] });
    const owner = h.bg.beginHandoff(tab.id, 0, movie);
    owner.holdPaused = false;
    const plan = { intent: { tabId: tab.id, currentTime: 12.5 } };
    h.bg.bindHandoffSource(plan, owner, movie);
    assert.equal(plan.handoffPaused, undefined);
    owner.release("cancel");
  });

  it("cancels relay work on supersession and keeps its time offset out of the native start", async () => {
    const h = createBackgroundHarness({ launchEvents: () => [] });
    const owner = h.bg.beginHandoff(tab.id, 0, "blob:movie");
    owner.feeder = true;
    const plan = { intent: { tabId: tab.id, currentTime: 45 }, start: 45 };
    h.bg.bindHandoffSource(plan, owner, movie);
    assert.ok(plan.handoffFeeder && plan.intent.currentTime === 0 && plan.start === 0);
    const attempt = {};
    const opening = h.bg.openLaunchPort(plan, null, attempt, null, owner);
    attempt.stopLaunch();
    assert.equal((await opening).result.code, "MSE_RELAY_CLOSED");
    owner.release("cancel");
    const payload = { action: "play", pageUrl: tab.url, tabId: tab.id };
    h.bg.tryMseFallbackLaunch = async () => vm.runInContext("MSE_LAUNCH_CANCELLED", h.bg);
    assert.equal((await h.bg.launchPlanDispatch(payload)).code, "LAUNCH_SUPERSEDED");
    h.bg.tryMseFallbackLaunch = async () => ({ ok: false, code: "MSE_RELAY_CLOSED" });
    assert.equal((await h.bg.launchPlanDispatch(payload)).code, "MSE_RELAY_CLOSED");
  });

  it("ends an unrendered start on disconnect and closes its late caption watch", async () => {
    const h = createBackgroundHarness({ launchEvents: () => [] });
    const watch = { tabId: tab.id, frameId: 0, id: "watch" };
    const opening = h.bg.openLaunchPort({ intent: { tabId: tab.id } }, null, null, watch);
    const port = h.ports[0];
    watch.port = port;
    port.emit({ event: "started", launchId: "test" });
    assert.ok((await opening).result.ok);
    port.emit({ lateSubtitleReply: true, ok: false });
    port.emitDisconnect();
    assert.equal(h.bg.getLaunchStatus().state, "failed");
  });

  it("releases an armed frame on payload failure and keeps other native actions separate", async () => {
    const h = createBackgroundHarness();
    const ops = [];
    h.bg.chrome.tabs.sendMessage = async (_, msg) => { ops.push(msg.op); return { ok: true, position: 3 }; };
    assert.ok((await h.bg.launch(tab, tab.url, "getConfig", { startTime: 0 })).result.ok);
    h.bg.buildPayload = async () => { throw new Error("Capture lost"); };
    await assert.rejects(h.bg.launch(tab, tab.url, "play", { sampledTabId: tab.id,
      player: { frameId: 0, src: movie, paused: false } }), /Capture lost/);
    assert.deepEqual(ops, ["arm", "cancel"]);
    assert.equal(h.ports.length, 0);
  });

  it("uses the loader if playback begins during discovery and quiets legacy frames", async () => {
    const h = createBackgroundHarness();
    const state = h.bg.getState(tab.id);
    const media = [{ paused: false, muted: false }, { paused: false, muted: true }];
    for (const el of media) el.pause = () => { el.paused = true; };
    const build = h.bg.buildPayload;
    h.bg.buildPayload = async (...args) => {
      state.nowPlaying = { paused: false, frameId: 0, decodedByteGrowth: 0 };
      return build(...args);
    };
    h.bg.document = { querySelectorAll: () => media };
    h.bg.chrome.scripting.executeScript = async ({ func }) => func();
    const out = await h.bg.launch(tab, tab.url, "play");
    await settle();
    assert.ok(out.result.planned);
    assert.equal(h.ports[0].posted[0].requirePlan, true);
    assert.equal(media[0].paused, true);
    assert.equal(media[1].paused, false);
    assert.ok(!h.bg.getLaunchStatus().canReturn);
  });

  it("never retries an incompatible host as detached playback", async () => {
    for (const failure of ["disconnected", "unsupported"]) {
      const h = createBackgroundHarness({ launchEvents: () => [] });
      const state = h.bg.getState(tab.id);
      state.nowPlaying = { paused: false, frameId: 0, currentTime: 16 };
      state.nowPlaying.playerSrc = movie;
      h.bg.chrome.tabs.sendMessage = async (_, msg) => (msg.op
        ? { ok: true, paused: true, position: 16 } : null);
      h.bg.chrome.notifications.create = async () => { throw new Error("Notifications disabled"); };
      const launch = h.bg.launch(tab, tab.url, "play");
      await settle();
      if (failure === "disconnected") h.ports[0].emitDisconnect();
      if (failure === "unsupported") h.ports[0].emit({ ok: false, code: "BAD_URL", error: "unknown action" });
      assert.equal((await launch).result.ok, false);
      assert.equal(state.nowPlaying.paused, false);
      assert.equal(h.nativeCalls.some((msg) => msg.action === "launch"), false);
      assert.ok(h.ports.length <= 1);
    }
  });

  it("ignores audio fragments and previews irrespective of capture order and boost", async () => {
    const h = createBackgroundHarness();
    const state = h.bg.getState(tab.id);
    for (const score of [1, 10800, Number.MAX_SAFE_INTEGER]) {
      for (const path of ["probe.mp3", "probe.aac", "probe.m4a", "preview.mp4", "previews/clip.m3u8", "storyboard.mp4"]) {
        const probe = { url: "https://media.test/" + path, score, kind: "progressive", liveBoosted: true };
        const video = { url: movie, score: 50, kind: "progressive", frameId: 0 };
        const sound = { url: "https://media.test/audio.m3u8", kind: "hls-audio-only", score };
        for (const order of [[probe, sound, video], [video, probe, sound]]) {
          state.videos = order;
          assert.deepEqual([...h.bg.viewState(tab.id, tab.url).videos].map((item) => item.url), [movie]);
          const payload = await h.bg.buildPayload(tab, tab.url, {});
          assert.equal(payload.candidates[0].url, movie);
          // A split audio file is valid as a sibling only. Previews and
          // unrelated audio probes must not enter the video race at all.
          const sibling = payload.candidates.find((item) => item.url === probe.url);
          if (/\.(?:aac|m4a)$/.test(path)) assert.equal(sibling?.kind, "audio");
          else assert.ok(!sibling);
        }
      }
    }
  });

  it("ranks showing and preferred captions ahead of arbitrary automatic tracks before truncation", async () => {
    const h = createBackgroundHarness();
    const state = h.bg.getState(tab.id);
    state.nowPlaying = { frameId: 0, paused: true, subLang: "de" };
    state.subs = Array.from({ length: 24 }, (_, n) => ({ url: "https://media.test/" + n + ".vtt",
      language: "fr", label: "French (auto-generated)", frameId: 0 }));
    const active = "https://media.test/german.vtt";
    h.bg.addSub(tab.id, subtitle, { language: "en-US", frameId: 0 });
    h.bg.addSub(tab.id, active, { language: "de", frameId: 0 });
    assert.deepEqual([...h.bg.viewState(tab.id, tab.url).subs].slice(0, 2).map((s) => s.url), [active, subtitle]);
    const payload = await h.bg.buildPayload(tab, tab.url, { selectedSubtitleUrl: subtitle });
    assert.equal(payload.subtitles[0].url, subtitle);
    assert.equal(payload.subtitles[0].selected, true);
    assert.equal(payload.subtitles.length, 20);
  });

  it("materializes a script-created showing track from its player only", async () => {
    const h = createBackgroundHarness();
    const player = { src: movie, frameId: 8, paused: false, caption: { language: "en", label: "CC" } };
    const textTracks = [{ mode: "showing", kind: "captions", language: "en", label: "CC",
      cues: [{ startTime: 1, endTime: 4, text: "Hello" }] }];
    h.bg.chrome.scripting.executeScript = async ({ func, args, target }) => {
      assert.deepEqual([...target.frameIds], [8]);
      const document = { querySelectorAll: (selector) => selector === "track" ? [] :
        [{ currentSrc: "other", textTracks: [] }, { currentSrc: movie, textTracks }] };
      return [{ result: await vm.runInNewContext("(" + func + ")", { document })(...args) }];
    };
    const payload = await h.bg.buildPayload(tab, tab.url, { player, forcePageUrl: true });
    const plan = validateLaunchPlan({ ...h.bg.buildLaunchPlanMessage(payload), ladder: [{ kind: "page", url: tab.url }] });
    assert.equal(plan.intent.subs[0].inlineVtt, cues);
    assert.equal(plan.intent.subs[0].selected, true);
  });
});

it("budgets four whole rows per picker and a single fixed status slot in every popup state", () => {
  const html = fs.readFileSync(path.join(__dirname, "../../browser-extension/popup.html"), "utf8");
  const body = html.slice(html.indexOf(".terminal-body {")).split("}")[0];
  const compact = html.slice(html.indexOf(".terminal-body:has(")).split("}")[0];
  const px = (block, name) => Number(block.split(name + ": ")[1].split("px")[0]);
  assert.match(html, /class="terminal-window"/);
  assert.match(html, /class="eyebrow">Active tab probe/);
  assert.match(html, /class="folder-glyph"/);
  assert.match(html, /#videos\.list > \.stream-row,\s*#subs\.list > \.stream-row \{[\s\S]*?height: var\(--row\);/);
  assert.match(html, /\.feedback:not\(:has\(> :not\(\[hidden\]\)\)\) \{[\s\S]*?display: none;/);
  assert.match(html, /\.feedback:has\(#launchStatus:not\(\[hidden\]\)\) #launchProgress,[\s\S]*?> :not\(#errorBox\) \{[\s\S]*?display: none;/);
  assert.ok(body.includes("--list: calc(4 * var(--row) + 9px)"));
  assert.match(html, /max-height: var\(--list\)/);
  assert.ok(px(body, "--row") >= 24);
  assert.ok(px(compact, "--row") >= 24 && px(compact, "--row") <= px(body, "--row"));
  const feedback = html.split('<section class="feedback">')[1].split("</section>")[0];
  for (const id of ["launchProgress", "launchStatus", "errorBox", "returnHint"]) {
    assert.ok(feedback.includes('id="' + id + '"'));
  }
});

it("samples short and unbounded playing videos before paused resumable previews", () => {
  const p = createPopupHarness();
  for (const duration of [0, 4, 15, Infinity]) {
    const picked = p.popup.pickBestPlayback([
      { frameId: 0, result: { videos: [{ paused: true, duration: 600, currentTime: 50, area: 500 }] } },
      { frameId: 6, result: { videos: [{ paused: false, duration, currentTime: 1, area: 50 }] } },
    ], false);
    assert.equal(picked.frameId, 6);
  }
});

it("supervises paused extractor launches without requesting direct reveal or return", async () => {
  const tab = { id: 71, url: "https://youtu.be/example" };
  const src = "blob:https://player.test/movie";
  const h = createBackgroundHarness({ videoState: { videos: [{ src, paused: true, duration: 90, currentTime: 12 }] } });
  const label = "Showing captions";
  const file = path.join(__dirname, "../../browser-extension/content-extractor.js");
  const url = "https://media.test/dialogue.vtt";
  const window = {
    movie_player: { getOption: () => ({ languageCode: "fr" }) },
    ytInitialPlayerResponse: { videoDetails: { videoId: "example" }, captions: {
      playerCaptionsTracklistRenderer: { captionTracks: [
        { baseUrl: "https://media.test/auto.vtt", kind: "asr", languageCode: "en" },
        { baseUrl: url, languageCode: "fr", name: { simpleText: label } },
      ] },
    } },
    addEventListener() {}, postMessage(message) { window.last = message; },
  };
  const document = { readyState: "complete", visibilityState: "visible",
    querySelector: () => null, getElementById: () => null, addEventListener() {} };
  vm.runInNewContext(fs.readFileSync(file, "utf8"), { window, document, URL, location: { href: tab.url }, console,
    XMLHttpRequest: class {}, HTMLMediaElement: class {}, setInterval: () => 0, setTimeout: () => 0 });
  await messageBackground(h, { type: "extractedStreams", data: window.last.data }, { tab, frameId: 0 });
  const view = h.bg.viewState(tab.id, tab.url);
  assert.equal(view.subs[0].label, label);
  assert.equal(view.subs[0].frameId, 0);
  const out = await h.bg.launch(tab, tab.url, "play", { candidate: view.videos[0] });
  assert.equal(out.result.ok, true);
  const wire = h.ports[0].posted[0];
  assert.equal(wire.action, "launchPlan");
  assert.equal(wire.ladder[0].kind, "page");
  assert.equal(wire.intent.tracks[0].selected, true);
  assert.equal(wire.intent.tracks[0].label, label);
  assert.ok(!wire.handoffSource);
  assert.ok(!h.bg.getLaunchStatus().canReturn);
});

it("cannot commit an aligned sample without a positive browser pause acknowledgment", async () => {
  const h = createBackgroundHarness({ launchEvents: () => [] });
  const owner = h.bg.beginHandoff(42, 0, "https://media.test/movie.mp4");
  h.bg.chrome.tabs.sendMessage = async () => ({ ok: true, paused: false, position: 8 });
  const launch = h.bg.openLaunchPort({ action: "launchHandoff", intent: { tabId: 42 } }, null, null, null, owner);
  const port = h.ports[0];
  const launchId = "no-pause";
  port.emit({ event: "planned", launchId });
  for (let i = 0; i < 3; i++) {
    port.emit({ event: "handoff", launchId, stage: "position", position: 8, advancing: true });
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal((await launch).result.code, "HANDOFF_CANCELLED");
  assert.ok(!port.posted.some((msg) => msg.op === "commit"));
  assert.ok(!h.bg.getLaunchStatus().canReturn);
});

it("re-arms a player that starts during a cold manifest refresh using the content script's src field", async () => {
  const tab = { id: 42, url: "https://site.test/watch" };
  const src = "https://new-media.test/movie.mp4";
  const h = createBackgroundHarness({ fetchImpl: () => ({ ok: false, status: 403 }) });
  h.bg.chrome.tabs.get = async () => tab;
  const calls = [];
  h.bg.chrome.tabs.sendMessage = async (_, msg, target) => {
    calls.push([msg.type, msg.op, target?.frameId]);
    if (msg.type === "getVideoState") return { videos: [{ src, paused: false, currentTime: 10 }] };
    return { ok: false };
  };
  const result = await h.bg.launchPlanDispatch({ action: "play", tabId: tab.id, pageUrl: tab.url,
    candidates: [{ url: "https://old-media.test/expired.mp4", kind: "mp4", frameId: 0 }] });
  assert.equal(result.planned, true);
  assert.deepEqual(calls[1], ["playbackHandoff", "arm", 0]);
  assert.equal(h.ports.length, 1);
  assert.equal(h.ports[0].posted[0].intent.candidates[0].url, src);
  assert.ok(!h.nativeCalls.some((msg) => msg.action === "launch"));
});

it("rejects a live payload sent directly to dispatch without a frame transaction", async () => {
  const h = createBackgroundHarness();
  for (const frameId of [0, 4, null]) {
    const result = await h.bg.launchPlanDispatch({ action: "play", tabId: 11, pageUrl: "https://media.test/watch",
      candidates: [{ url: "https://media.test/movie.mp4", frameId }], nowPlaying: { paused: false } });
    assert.equal(result.code, "HANDOFF_CANCELLED");
  }
  assert.equal(h.ports.length, 0);
  assert.equal(h.nativeCalls.length, 0);
});

describe("universal pause invariant and page prewarm lifecycle", () => {
  const movie = "https://media.test/movie.mp4";
  const genericPage = "https://stream.test/watch/series/1";
  const settle = () => new Promise((resolve) => setImmediate(resolve));

  function frameRecorder(h, trace, reply = {}, targets = []) {
    h.bg.chrome.tabs.sendMessage = async (_id, msg, target) => {
      if (msg && msg.type === "playbackHandoff") {
        trace.push("frame:" + msg.op);
        targets.push(target && target.frameId);
        return { ok: true, paused: msg.op !== "arm", position: 30, duration: 120,
          muted: true, volume: 0.5, frameId: target?.frameId, ...reply };
      }
      return null;
    };
  }

  it("pauses an MSE-flagged tab before a non-relay launch starts", async () => {
    const trace = [];
    const h = createBackgroundHarness({ launchEvents: (msg) => { trace.push("native:" + msg.action); return []; } });
    const tab = { id: 42, url: genericPage };
    const targets = [];
    frameRecorder(h, trace, {}, targets);
    h.bg.getState(tab.id).mse = true;
    h.bg.recoverCapturedLadder = async (payload) => payload;
    const owner = h.bg.beginHandoff(tab.id, 0, movie);
    const launch = h.bg.launchPlanDispatch({ action: "play", tabId: tab.id, pageUrl: tab.url,
      candidates: [{ url: movie, kind: "mp4", frameId: 0 }] }, owner);
    await settle();
    assert.deepEqual(trace.slice(0, 2), ["frame:hold", "native:launchHandoff"],
      "the browser element is paused before the host is even asked to start");
    assert.notEqual(owner.feeder, true, "a captured stream never becomes a relay feeder");
    const port = h.ports[0];
    port.emit({ event: "started", launchId: "p1", pid: 1 });
    port.emit({ event: "failed", launchId: "p1", code: "PLAN_NO_FRAME" });
    await launch;
    assert.equal(trace.filter((entry) => entry === "frame:hold").length, 1, "one hold per launch");
    // frameId 0 is a real frame id, never a broadcast or "all frames" request.
    assert.ok(targets.length > 0 && targets.every((id) => id === 0),
      "frameId 0 is a real frame id, never a broadcast to every frame");
  });

  it("unmutes and pauses a muted relay feeder that fails over to the page", async () => {
    const trace = [];
    const h = createBackgroundHarness({ launchEvents: () => [] });
    const tab = { id: 42, url: genericPage };
    frameRecorder(h, trace);
    h.bg.getState(tab.id).mse = true;
    h.bg.recoverCapturedLadder = async (payload) => payload;
    h.bg.tryMseFallbackLaunch = async (_tabId, _payload, handoff) => {
      handoff.feeder = true;
      return { ok: false, code: "MSE_RELAY_CLOSED" };
    };
    const owner = h.bg.beginHandoff(tab.id, 0, "blob:https://stream.test/relay");
    const launch = h.bg.launchPlanDispatch({ action: "play", tabId: tab.id, pageUrl: tab.url, candidates: [] }, owner);
    await settle();
    assert.equal(owner.feeder, false, "the muted feeder is released before the page retry");
    assert.deepEqual(trace.slice(0, 1), ["frame:hold"]);
    const port = h.ports[0];
    assert.equal(port.posted[0].intent.candidates[0].url, genericPage);
    port.emit({ event: "started", launchId: "p2", pid: 1 });
    port.emit({ event: "failed", launchId: "p2", code: "PLAN_NO_FRAME" });
    await launch;
  });

  it("never force-pauses a launch when Auto-Play in MPV is off", async () => {
    const trace = [];
    const h = createBackgroundHarness({ launchEvents: () => [] });
    const tab = { id: 42, url: genericPage };
    frameRecorder(h, trace);
    h.bg.getState(tab.id).mse = true;
    h.bg.recoverCapturedLadder = async (payload) => payload;
    const owner = h.bg.beginHandoff(tab.id, 0, movie);
    owner.autoPlay = false;
    const launch = h.bg.launchPlanDispatch({ action: "play", tabId: tab.id, pageUrl: tab.url,
      candidates: [{ url: movie, kind: "mp4", frameId: 0 }] }, owner);
    await settle();
    assert.deepEqual(trace, [], "the browser keeps playing when Auto-Play is off");
    assert.equal(owner.pageHold, undefined);
    const port = h.ports[0];
    port.emit({ event: "started", launchId: "p3", pid: 1 });
    port.emit({ event: "failed", launchId: "p3", code: "PLAN_NO_FRAME" });
    await launch;
  });

  it("prewarms an extractor watch page and skips anything that is not media", async () => {
    const h = createBackgroundHarness();
    assert.equal(h.bg.prewarmPageUrl("https://www.vimeo.com/123456?utm_source=feed"), "https://www.vimeo.com/123456?utm_source=feed");
    assert.equal(h.bg.prewarmPageUrl("https://www.youtube.com/feed/subscriptions"), "");
    assert.equal(h.bg.prewarmPageUrl("https://vimeo.com/channels/staffpicks"), "");
    assert.equal(h.bg.prewarmPageUrl("https://example.com/watch/1"), "");
    assert.equal(h.bg.prewarmPageUrl("https://media.test/movie.m3u8"), "");
    assert.equal(h.bg.normalizePrewarmPageUrl("https://www.vimeo.com/123456?utm_source=feed#t=3"),
      h.bg.normalizePrewarmPageUrl("https://vimeo.com/123456"));
    await h.bg.maybePrewarmPageUrl(7, "https://www.vimeo.com/123456?utm_source=feed");
    await h.bg.maybePrewarmPageUrl(7, "https://www.youtube.com/feed/subscriptions");
    const prewarms = h.nativeCalls.filter((call) => call.action === "prewarm");
    assert.deepEqual(prewarms.map((call) => call.url), ["https://www.vimeo.com/123456?utm_source=feed"]);
    assert.equal(prewarms[0].videoId, undefined, "only YouTube sends a bare video id");
    // A second visit within the refresh window never spawns a second worker.
    await h.bg.maybePrewarmPageUrl(7, "https://vimeo.com/123456");
    assert.equal(h.nativeCalls.filter((call) => call.action === "prewarm").length, 1);
  });

  it("cancels a tab's prewarm without invalidating a page another tab still shows", async () => {
    const h = createBackgroundHarness();
    const shared = "https://vimeo.com/31415926";
    await h.bg.maybePrewarmPageUrl(1, shared);
    await h.bg.maybePrewarmPageUrl(2, shared);
    h.onRemovedListeners[0](1);
    await settle();
    assert.equal(h.nativeCalls.filter((call) => call.action === "cancelPrewarm").length, 0,
      "the second tab still owns that worker and its entry");
    h.onRemovedListeners[0](2);
    await settle();
    const cancels = h.nativeCalls.filter((call) => call.action === "cancelPrewarm");
    assert.deepEqual(cancels.map((call) => call.url), [shared]);
    assert.equal(cancels[0].invalidate, undefined, "a tab close keeps the completed entry");
  });

  it("invalidates a tab's prewarm when its route changes", async () => {
    const h = createBackgroundHarness();
    const url = "https://vimeo.com/27182818";
    await h.bg.maybePrewarmPageUrl(5, url);
    h.bg.resetTabState(5, { preserveTelemetry: null });
    await settle();
    const cancels = h.nativeCalls.filter((call) => call.action === "cancelPrewarm");
    assert.equal(cancels.length, 1);
    assert.equal(cancels[0].url, url);
    assert.equal(cancels[0].invalidate, true);
    // The next page in the same tab warms only after the cancel has landed.
    await h.bg.maybePrewarmPageUrl(5, "https://vimeo.com/16180339");
    const actions = h.nativeCalls.map((call) => call.action).filter((action) => action !== "getConfig");
    assert.deepEqual(actions.slice(-2), ["cancelPrewarm", "prewarm"]);
  });
});
