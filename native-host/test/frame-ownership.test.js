"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const taxonomy = require("../../browser-extension/shared/player-taxonomy.js");

function createBackgroundHarness() {
  const file = path.join(__dirname, "..", "..", "browser-extension", "background.js");
  const code = fs.readFileSync(file, "utf8");
  const ports = [];
  const tabMessages = [];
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
      connectNative: () => {
        const port = {
          posted: [],
          disconnected: false,
          onMessage: { addListener: noop },
          onDisconnect: { addListener: noop },
          postMessage: (msg) => { port.posted.push(msg); },
          disconnect: () => { port.disconnected = true; },
        };
        ports.push(port);
        return port;
      },
      sendNativeMessage: (_host, payload, cb) => cb({ ok: true, code: "OK", config: {} }),
    },
    webRequest: { onBeforeRequest: emptyListener, onBeforeSendHeaders: emptyListener, onHeadersReceived: emptyListener },
    contextMenus: { onClicked: emptyListener, removeAll: noop, create: noop },
    tabs: {
      onRemoved: emptyListener,
      onUpdated: emptyListener,
      query: async () => [],
      get: async () => null,
      sendMessage: async (tabId, msg, target) => {
        tabMessages.push({ tabId, msg, target });
        if (msg && msg.type === "playbackHandoff") {
          return { ok: true, paused: true, position: 1, duration: 60, muted: true };
        }
        if (msg && msg.type === "quietOtherMedia") return { ok: true, handled: true, paused: 1 };
        return null;
      },
    },
    action: { setBadgeBackgroundColor: noop, setBadgeTextColor: noop, setBadgeText: noop },
    storage: {
      session: { get: async () => ({}), set: async () => {}, remove: async () => {} },
      local: { get: async () => ({}), set: async () => {}, remove: async () => {} },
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
  for (const name of ["token-horizon.js", "browser-subtitles.js", "bridge-session.js", "launch-status.js"]) {
    vm.runInContext(fs.readFileSync(path.join(shared, name), "utf8"), sandbox, { filename: name });
  }
  vm.runInContext(code, sandbox, { filename: file });
  return { bg: sandbox, ports, tabMessages };
}

describe("frame ownership", () => {
  it("a reused frame with a new doc rejects a delayed hold", async () => {
    const h = createBackgroundHarness();
    const state = h.bg.getState(42);
    h.bg.touchFrameGraph(state, { frameId: 3, doc: "doc-1", route: 1 });
    const owner = h.bg.beginHandoff(42, 3, "https://media.test/movie.mp4");
    h.bg.touchFrameGraph(state, { frameId: 3, doc: "doc-2", route: 1 });
    const reply = await owner.frame("hold", 0);
    assert.equal(reply.ok, false);
    assert.equal(reply.code, "FRAME_CHANGED");
    assert.equal(h.tabMessages.filter((m) => m.msg.type === "playbackHandoff").length, 0);
  });

  it("frame zero decides before siblings two and seven", async () => {
    const h = createBackgroundHarness();
    const state = h.bg.getState(42);
    for (const frameId of [0, 2, 7]) h.bg.touchFrameGraph(state, { frameId });
    assert.equal(await h.bg.quietOtherMedia(42), true);
    const targets = h.tabMessages
      .filter((m) => m.msg.type === "quietOtherMedia")
      .map((m) => m.target);
    assert.deepEqual(JSON.parse(JSON.stringify(targets)), [{ frameId: 0 }, { frameId: 2 }, { frameId: 7 }]);
    const mutationTypes = new Set(["playbackHandoff", "mseStart", "mseStop", "mseChunk", "quietOtherMedia"]);
    assert.ok(
      h.tabMessages.filter((m) => m.msg && mutationTypes.has(m.msg.type))
        .every((m) => m.target && Number.isInteger(m.target.frameId)),
      "no tabs.sendMessage mutation lacks a numeric frameId");
  });

  it("a closed shadow player survives an SVG sibling", () => {
    const source = fs.readFileSync(
      path.join(__dirname, "..", "..", "browser-extension", "content.js"), "utf8");
    class Video extends EventTarget {}
    class Host extends EventTarget {}
    const video = new Video();
    const icon = { nodeName: "svg" };
    const host = new Host();
    const shadow = { querySelectorAll: () => [video] };
    const document = { querySelectorAll: () => [icon, host] };
    const context = {
      document,
      HTMLVideoElement: Video,
      HTMLElement: Host,
      chrome: {
        dom: {
          openOrClosedShadowRoot(el) {
            if (!(el instanceof Host)) throw new Error("not an HTMLElement");
            return shadow;
          },
        },
      },
    };
    vm.runInNewContext(
      source.slice(source.indexOf("function shadowRootOf"), source.indexOf("function elementArea")), context);
    assert.deepEqual(context.deepVideos(undefined, [], true), [video]);
  });

  it("unknown MSE origin sends no start stop or chunk", async () => {
    const h = createBackgroundHarness();
    const state = h.bg.getState(42);
    state.mse = true;
    state.videos = [];
    const result = await h.bg.tryMseFallbackLaunch(42, { action: "play", tabId: 42 }, null);
    assert.equal(result, null);
    assert.equal(h.ports.length, 0);
    assert.equal(h.tabMessages.some((m) => m.msg.type === "mseStart"), false);
    assert.equal(h.tabMessages.some((m) => m.msg.type === "mseStop"), false);
    assert.equal(h.tabMessages.some((m) => m.msg.type === "mseChunk"), false);
  });

  it("a missing selected track never borrows another frame", async () => {
    const file = path.join(__dirname, "..", "..", "browser-extension", "shared", "browser-subtitles.js");
    const code = fs.readFileSync(file, "utf8");
    const targets = [];
    const sandbox = {
      chrome: {
        scripting: {
          executeScript: async ({ target }) => {
            targets.push(target);
            return [{ result: "" }];
          },
        },
      },
      document: { querySelectorAll: () => [] },
      TextDecoder,
      fetch: async () => { throw new Error("unexpected fetch"); },
    };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(code, sandbox, { filename: file });
    const cues = await sandbox.browserSubtitleCues(42, {
      url: "blob:https://page.test/track", frameId: 3, selected: true, playerSrc: "",
    });
    assert.equal(cues, "");
    assert.deepEqual(JSON.parse(JSON.stringify(targets)), [{ tabId: 42, frameIds: [3] }]);
  });
});
