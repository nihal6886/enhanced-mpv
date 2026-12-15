"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const taxonomy = require("../../browser-extension/shared/player-taxonomy.js");
const { createTrace } = require("../bridge-trace");

// Background harness mirroring extension-thin-host.test.js / bridge-port
// tests: fake native ports that start the posted plan, with launch events.
function createBackgroundHarness({ bridgeV2 = false } = {}) {
  const file = path.join(__dirname, "..", "..", "browser-extension", "background.js");
  const code = fs.readFileSync(file, "utf8");
  const ports = [];
  const localStore = {};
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
              if (msg && (msg.action === "launchPlan" || msg.action === "launchHandoff")) {
                for (const fn of messageListeners) fn({ event: "planned", launchId: "planned-trace-1", primary: { kind: "page" }, fallbackCount: 0, reasons: [] });
                for (const fn of messageListeners) fn({ event: "started", launchId: "planned-trace-1", pid: 4242 });
              }
            }, 0);
          },
          disconnect: () => { port.disconnected = true; },
          emit: (msg) => { for (const fn of messageListeners.slice()) fn(msg); },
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
      sendMessage: async () => null,
    },
    action: { setBadgeBackgroundColor: noop, setBadgeTextColor: noop, setBadgeText: noop },
    storage: {
      session: { get: async () => ({}), set: async () => {}, remove: async () => {} },
      local: {
        get: async () => ({ ...localStore }),
        set: async (obj) => Object.assign(localStore, obj),
        remove: async () => {},
      },
      sync: { get: async () => ({ extension: bridgeV2 ? { bridgeV2: true } : { videoQuality: "best" } }) },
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
  return { bg: sandbox, ports, localStore };
}

// Popup harness mirroring extension-thin-host.test.js: copyCommand answers
// UNAVAILABLE, as after the 60 s worker-RAM copy window expires.
function createPopupHarness() {
  const file = path.join(__dirname, "..", "..", "browser-extension", "popup.js");
  const code = fs.readFileSync(file, "utf8");
  const noop = () => {};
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
      dataset: {},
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
      focus: noop,
      closest: () => null,
    };
  }
  const steps = [1, 2, 3].map((n) => ({ dataset: { step: String(n) }, classList: makeClassList() }));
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
    ["perfectStamp", makeElement("perfectStamp")],
    ["returnHint", makeElement("returnHint")],
  ]);
  elements.get("errorBox").hidden = true;
  elements.get("launchStatus").hidden = true;
  elements.get("includeSubtitles").checked = true;
  const document = {
    visibilityState: "visible",
    activeElement: null,
    getElementById: (id) => elements.get(id) || null,
    querySelector: (sel) => (sel === ".primary-actions" ? primaryActions : null),
    addEventListener: noop,
  };
  const copiedText = [];
  const chrome = {
    runtime: {
      id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      openOptionsPage: noop,
      onMessage: { addListener: noop },
      sendMessage: async (msg) => {
        if (msg && msg.type === "copyCommand") {
          return { ok: false, error: "No launch command is available.", code: "UNAVAILABLE", command: [] };
        }
        if (msg && msg.type === "native" && msg.payload && msg.payload.action === "getConfig") {
          return { ok: true, config: { extensionId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" } };
        }
        return { ok: true };
      },
    },
    tabs: {
      query: async () => [{ id: 7, url: "https://www.youtube.com/watch?v=O8yWDJDyu70", title: "Test" }],
      sendMessage: async () => null,
    },
    scripting: { executeScript: async () => [] },
    storage: {
      sync: { get: async () => ({ autoIntercept: false, autoPlay: true }), set: async () => {} },
      local: { get: async () => ({}) },
      session: { get: async () => ({}), set: async () => {} },
    },
  };
  const sandbox = {
    chrome,
    document,
    window: { addEventListener: noop, matchMedia: () => ({ matches: true }) },
    navigator: { clipboard: { writeText: async (value) => copiedText.push(value) } },
    URL,
    AbortSignal,
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval: noop,
    performance: { now: () => 0 },
    console: { log: noop, warn: noop, error: noop },
    fetch: async () => { throw new Error("unexpected popup fetch"); },
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: "popup.js" });
  return { popup: sandbox, elements, copiedText };
}

describe("bridge trace", () => {
  it("out of order stale stages cannot move the displayed attempt", async () => {
    const h = createBackgroundHarness();
    const pending = h.bg.openLaunchPort(
      { action: "launchPlan", intent: { tabId: 42, candidates: [] } }, null, null, null, null);
    const port = h.ports[0];
    const stage = (attemptId, launchId, stageName, extra = {}) => port.emit({
      event: "bridge-stage", attemptId, launchId, epoch: 1, stage: stageName, ms: 5, code: "OK", ...extra,
    });
    stage("attempt-1", "launch-1", "received");
    stage("attempt-1", "launch-1", "plan");
    stage("attempt-old", "launch-1", "ended", { code: "BAD_PLAN" });
    stage("attempt-1", "launch-old", "spawn");
    stage("attempt-1", "launch-1", "plan");
    let status = h.bg.getLaunchStatus();
    assert.deepEqual([...status.trace.stages], ["received", "plan"]);
    assert.equal(status.trace.stage, "plan");
    stage("attempt-1", "launch-1", "motion");
    status = h.bg.getLaunchStatus();
    assert.deepEqual([...status.trace.stages], ["received", "plan", "motion"]);
    await pending;
  });

  it("ten thousand events retain at most sixty four history entries", () => {
    const h = createBackgroundHarness();
    let status = {};
    for (let i = 0; i < 10000; i++) {
      status = h.bg.applyLaunchEvent(status, { event: "started", launchId: "launch-1", pid: 1 }, 1000 + i);
    }
    assert.equal(status.events.length, 64);
  });

  it("saved summaries contain only five approved fields", async () => {
    const h = createBackgroundHarness();
    const out = await h.bg.launch({ id: 42, url: "https://page.test/watch" }, "https://other.test/watch", "play");
    assert.equal(out.result.ok, true);
    const saved = h.localStore.lastLaunch;
    assert.deepEqual(Object.keys(saved).sort(), ["at", "code", "ok", "stage", "tabId"]);
    assert.equal(saved.tabId, 42);
    assert.equal(saved.ok, true);
    assert.ok(["gesture", "discovery", "hold", "sent", "revealAck", "returned"].includes(saved.stage));
    assert.ok(!JSON.stringify(saved).includes("other.test"));
    // The trace helper itself is bounded and deduplicated.
    let nowMs = 1000;
    const trace = createTrace(() => nowMs);
    trace.mark("received");
    nowMs += 7;
    trace.mark("received");
    trace.mark("plan", "NOT_A_CODE");
    assert.deepEqual(trace.snapshot(), [
      { stage: "received", ms: 0, code: "OK" },
      { stage: "plan", ms: 7, code: "UNAVAILABLE" },
    ]);
  });

  it("the popup reports a disconnected host after copy expiry", async () => {
    const p = createPopupHarness();
    p.elements.get("copyCmd").dispatch("click");
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(p.elements.get("errorBox").hidden, false);
    assert.equal(p.elements.get("errorText").textContent, "Player controls disconnected. Use the player window.");
    assert.deepEqual(p.copiedText, []);
  });
});
