"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const taxonomy = require("../../browser-extension/shared/player-taxonomy.js");
const { createBridgePort } = require("../bridge-port");
const { createClient } = require("../../browser-extension/shared/bridge-session.js");

function fakePort() {
  const messageListeners = [];
  const disconnectListeners = [];
  const port = {
    posted: [],
    disconnected: false,
    onMessage: {
      addListener: (fn) => messageListeners.push(fn),
      removeListener: (fn) => {
        const i = messageListeners.indexOf(fn);
        if (i >= 0) messageListeners.splice(i, 1);
      },
    },
    onDisconnect: {
      addListener: (fn) => disconnectListeners.push(fn),
      removeListener: (fn) => {
        const i = disconnectListeners.indexOf(fn);
        if (i >= 0) disconnectListeners.splice(i, 1);
      },
    },
    postMessage: (msg) => { port.posted.push(msg); },
    disconnect: () => {
      port.disconnected = true;
      for (const fn of disconnectListeners.slice()) fn();
    },
    emit: (msg) => { for (const fn of messageListeners.slice()) fn(msg); },
  };
  return port;
}

// Minimal worker harness (mirrors extension-thin-host.test.js): the first
// native port is an old host that answers bridgeHello with a legacy-shaped
// reply; the second is a legacy host that starts the posted plan.
function createBridgeHarness({ helloMode = "legacy", videoState = null, handoffReply = null } = {}) {
  const file = path.join(__dirname, "..", "..", "browser-extension", "background.js");
  const code = fs.readFileSync(file, "utf8");
  const ports = [];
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
        const index = ports.length;
        const messageListeners = [];
        const disconnectListeners = [];
        const port = {
          posted: [],
          disconnected: false,
          onMessage: { addListener: (fn) => messageListeners.push(fn) },
          onDisconnect: { addListener: (fn) => disconnectListeners.push(fn) },
          postMessage: (msg) => {
            port.posted.push(msg);
            setTimeout(() => {
              if (index === 0 && msg && msg.action === "bridgeHello" && helloMode === "negotiated") {
                for (const fn of messageListeners) fn({
                  reply: "bridgeHello", requestId: msg.requestId, ok: true, code: "OK",
                  data: { version: 2, features: ["events", "trace"] },
                });
              } else if (index === 0 && msg && msg.action === "bridgeHello") {
                // Old host: no reply/requestId correlation at all.
                for (const fn of messageListeners) fn({ ok: false, error: "unknown action", code: "BAD_URL", command: [] });
              } else if (msg && (msg.action === "launchPlan" || msg.action === "launchHandoff")) {
                for (const fn of messageListeners) fn({ event: "planned", launchId: "planned-v2-1", primary: { kind: "page" }, fallbackCount: 0, reasons: [] });
                for (const fn of messageListeners) fn({ event: "started", launchId: "planned-v2-1", pid: 4242 });
              }
            }, 0);
          },
          disconnect: () => { port.disconnected = true; },
          emitDisconnect: () => { for (const fn of disconnectListeners) fn(); },
        };
        ports.push(port);
        return port;
      },
      sendNativeMessage: (_host, payload, cb) => {
        if (payload && payload.action === "getConfig") { cb({ ok: true, code: "OK", config: {} }); return; }
        cb({ ok: true, code: "OK" });
      },
    },
    webRequest: { onBeforeRequest: emptyListener, onBeforeSendHeaders: emptyListener, onHeadersReceived: emptyListener },
    contextMenus: { onClicked: emptyListener, removeAll: noop, create: noop },
    tabs: {
      onRemoved: emptyListener,
      onUpdated: emptyListener,
      query: async () => [],
      get: async () => null,
      sendMessage: async (_tabId, msg) => {
        if (msg && msg.type === "getVideoState") return videoState;
        if (msg && msg.type === "playbackHandoff") return handoffReply;
        return null;
      },
    },
    action: { setBadgeBackgroundColor: noop, setBadgeTextColor: noop, setBadgeText: noop },
    storage: {
      session: { get: async () => ({}), set: async () => {}, remove: async () => {} },
      local: { get: async () => ({}), set: async () => {}, remove: async () => {} },
      sync: { get: async () => ({ extension: { bridgeV2: true } }) },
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
  return { bg: sandbox, ports };
}

describe("bridge negotiation", () => {
  it("old unknown action reply triggers one unused-port downgrade", async () => {
    const h = createBridgeHarness();
    const out = await h.bg.launch({ id: 42, url: "https://page.test/watch" }, "https://other.test/watch", "play");
    assert.equal(out.result.ok, true);
    assert.equal(out.result.planned, true);
    assert.equal(h.ports.length, 2);
    assert.equal(h.ports[0].posted.length, 1);
    assert.equal(h.ports[0].posted[0].action, "bridgeHello");
    assert.equal(h.ports[0].disconnected, true);
    assert.equal(h.ports[1].posted.length, 1);
    assert.equal(h.ports[1].posted[0].bridge, undefined);
  });

  it("late hello does not consume the planned result", async () => {
    const port = fakePort();
    const seen = [];
    port.onMessage.addListener((msg) => seen.push(msg));
    const client = createClient(port);
    let settled = null;
    const hello = client.request("bridgeHello", { version: 2 }, 1000)
      .then((reply) => { settled = reply; return reply; });
    assert.equal(port.posted[0].action, "bridgeHello");
    const requestId = port.posted[0].requestId;
    port.emit({ reply: "bridgeHello", requestId: "req-999", ok: true, code: "OK", data: { version: 2, features: ["events"] } });
    port.emit({ event: "started", launchId: "planned-1", pid: 7 });
    port.emit({ ok: true, code: "OK", planned: true, command: [] });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(settled, null);
    port.emit({ reply: "bridgeHello", requestId, ok: true, code: "OK", data: { version: 2, features: ["events"] } });
    const reply = await hello;
    assert.equal(reply.ok, true);
    assert.deepEqual(reply.data, { version: 2, features: ["events"] });
    assert.ok(seen.some((m) => m.event === "started"));
    client.dispose();
  });

  it("seventeenth request gets BUSY and EOF rejects the outstanding sixteen", async () => {
    const port = fakePort();
    const client = createClient(port);
    const outstanding = [];
    for (let i = 0; i < 16; i++) outstanding.push(client.request("getConfig", {}, 5000));
    const seventeenth = client.request("getConfig", {}, 5000);
    assert.equal(port.posted.length, 16);
    const busy = await seventeenth;
    assert.equal(busy.ok, false);
    assert.equal(busy.code, "BUSY");
    assert.equal(busy.data, null);
    port.disconnect();
    const results = await Promise.all(outstanding);
    assert.equal(results.length, 16);
    assert.ok(results.every((r) => r.ok === false && r.code === "HOST_DISCONNECTED" && r.data === null));
    client.dispose();
  });

  it("two claims cannot spawn a second player", async () => {
    const sent = [];
    const host = createBridgePort({ send: (msg) => sent.push(msg), close: () => {}, now: Date.now });
    const first = await host.receive({
      action: "launchPlan", requestId: "plan-1", bridge: { version: 2, attemptId: "attempt-1" },
    });
    assert.equal(first, null);
    assert.equal(host.claim("attempt-2"), false);
    assert.equal(host.claim("attempt-1"), false);
    const duplicate = await host.receive({
      action: "launchPlan", requestId: "plan-2", bridge: { version: 2, attemptId: "attempt-2" },
    });
    assert.equal(duplicate.code, "BUSY");
    assert.equal(duplicate.requestId, "plan-2");
    assert.equal(sent.length, 1);
    assert.equal(sent[0].code, "BUSY");

    const port = fakePort();
    const client = createClient(port);
    const plan = { action: "launchPlan", intent: { candidates: [] }, bridge: { version: 2, attemptId: "attempt-9" } };
    client.claim(plan);
    client.claim(plan);
    client.claim({ ...plan, bridge: { version: 2, attemptId: "attempt-10" } });
    assert.equal(port.posted.length, 1);
    assert.equal(port.posted[0].bridge.attemptId, "attempt-9");
    client.dispose();
    host.dispose();
  });

  it("DRM early return disconnects the unused bridge port", async () => {
    const h = createBridgeHarness({
      helloMode: "negotiated",
      videoState: {
        videos: [{
          frameId: 0, src: "https://media.test/movie.mp4", paused: false,
          currentTime: 10, duration: 60, area: 1280 * 720, readyState: 4, ended: false,
        }],
      },
      handoffReply: { ok: false, protected: true },
    });
    const out = await h.bg.launch({ id: 42, url: "https://page.test/watch" }, "https://page.test/watch", "play");
    assert.equal(out.result.ok, false);
    assert.equal(out.result.code, "DRM");
    assert.equal(h.ports.length, 1);
    assert.equal(h.ports[0].posted[0].action, "bridgeHello");
    assert.equal(h.ports[0].posted.length, 1);
    assert.equal(h.ports[0].disconnected, true);
  });
});
