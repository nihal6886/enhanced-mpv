"use strict";

// WP-21 bridge view: worker popup subscription, ownership-checked intents,
// popup radio isolation. The background harness mirrors
// extension-thin-host.test.js with onConnect support added.

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const taxonomy = require("../../browser-extension/shared/player-taxonomy.js");

function createFakeNativePort(eventsFor, { negotiated = false } = {}) {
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
      if (negotiated && msg && msg.action === "bridgeHello") {
        setTimeout(() => {
          for (const fn of messageListeners) fn({
            reply: "bridgeHello", requestId: msg.requestId, ok: true, code: "OK",
            data: {
              version: 2,
              features: ["events", "trace", "state2", "control2", "tracks2", "return2"],
            },
          });
        }, 0);
        return;
      }
      const isPlan = Boolean(msg && (msg.action === "launchPlan" || msg.action === "launchHandoff"));
      const sequence = ["attachLateSubtitles", "cancelLateSubtitles"].includes(msg && msg.action)
        || (negotiated && !isPlan)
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

function createViewPort(url) {
  const messageListeners = [];
  const disconnectListeners = [];
  const received = [];
  const port = {
    name: "bridge-view",
    sender: { url },
    received,
    onMessage: { addListener: (fn) => messageListeners.push(fn) },
    onDisconnect: { addListener: (fn) => disconnectListeners.push(fn) },
    postMessage: (msg) => { received.push(msg); },
    emitFromPopup: (msg) => { for (const fn of messageListeners) fn(msg); },
    disconnect: () => { for (const fn of disconnectListeners) fn(); },
  };
  return port;
}

function createBackgroundHarness({ videoState = null, launchEvents = defaultLaunchEvents, negotiated = false } = {}) {
  const file = path.join(__dirname, "..", "..", "browser-extension", "background.js");
  const code = fs.readFileSync(file, "utf8");
  const noop = () => {};
  const emptyListener = { addListener: noop };
  const sessionStore = {};
  const localStore = {};
  const onMessageListeners = [];
  const onConnectListeners = [];
  const ports = [];
  const viewPorts = [];
  const tabMessages = [];
  const chrome = {
    runtime: {
      id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      getURL: (resource = "") => "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/" + resource,
      lastError: null,
      onMessage: { addListener: (fn) => onMessageListeners.push(fn) },
      onConnect: { addListener: (fn) => onConnectListeners.push(fn) },
      onInstalled: emptyListener,
      onStartup: emptyListener,
      sendMessage: async () => ({ ok: true }),
      connect: (options) => {
        const port = createViewPort(chrome.runtime.getURL("popup.html"));
        port.name = options && options.name;
        viewPorts.push(port);
        for (const fn of onConnectListeners) fn(port);
        return port;
      },
      connectNative: (_host) => {
        const port = createFakeNativePort(launchEvents, { negotiated });
        ports.push(port);
        return port;
      },
      sendNativeMessage: (_host, payload, cb) => {
        if (payload && payload.action === "getConfig") {
          cb({ ok: true, error: null, code: "OK", config: {} });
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
      onRemoved: emptyListener,
      onUpdated: emptyListener,
      query: async () => [],
      get: async () => null,
      sendMessage: async (tabId, msg) => {
        tabMessages.push({ tabId, msg });
        if (msg && msg.type === "getVideoState") return videoState;
        if (msg && msg.type === "playbackHandoff" && msg.op === "confirmReturn") {
          return { ok: true, code: "OK", position: null, paused: true, unmapped: [] };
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
      sync: {
        get: async () => ({
          extension: negotiated
            ? { bridgeV2: true, videoQuality: "best" }
            : { videoQuality: "best" },
        }),
      },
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
    fetch: async () => { throw new Error("Unexpected HTTP fetch in bridge-view mode"); },
    AbortController,
    AbortSignal,
    setTimeout,
    clearTimeout,
    console: { log: noop, warn: noop, error: noop },
  };
  sandbox.globalThis = sandbox;
  sandbox.EnhancedMpvTaxonomy = taxonomy;
  vm.createContext(sandbox);
  vm.runInContext(
    fs.readFileSync(path.join(__dirname, "..", "..", "browser-extension", "shared", "token-horizon.js"), "utf8"),
    sandbox, { filename: "token-horizon.js" });
  vm.runInContext(fs.readFileSync(path.join(path.dirname(file), "shared/browser-subtitles.js"), "utf8"), sandbox);
  vm.runInContext(fs.readFileSync(path.join(path.dirname(file), "shared/launch-status.js"), "utf8"), sandbox);
  vm.runInContext(fs.readFileSync(path.join(path.dirname(file), "shared/bridge-session.js"), "utf8"), sandbox);
  vm.runInContext(code, sandbox, { filename: file });
  return {
    bg: sandbox, chrome, ports, viewPorts, onMessageListeners, tabMessages,
    runScript: (script) => vm.runInContext(script, sandbox),
  };
}

const TAB = { id: 12, url: "https://www.youtube.com/watch?v=O8yWDJDyu70" };
const SNAPSHOT = {
  launchId: "planned-test-1", attemptId: null, epoch: 1, seq: 1, revision: 1,
  phase: "playing", position: 5, duration: 60, paused: false, seeking: false,
  buffering: false, rate: 1, muted: false, volume: 0.5, aid: 1, sid: null,
  vid: 1, height: 720, seekable: true, tracks: [], choices: [],
};

function makePopupHarness(responder) {
  const elements = new Map();
  const sent = [];
  const makeEl = (id) => {
    const el = {
      id, children: [], listeners: {}, style: {}, dataset: {},
      classList: { _set: new Set(),
        add: (c) => el.classList._set.add(c),
        remove: (c) => el.classList._set.delete(c),
        toggle: (c, on) => { if (on) el.classList._set.add(c); else el.classList._set.delete(c); },
        contains: (c) => el.classList._set.has(c) },
      hidden: false, disabled: false, textContent: "", value: "", checked: false,
      firstChild: null,
      addEventListener(type, fn) { (el.listeners[type] ||= []).push(fn); },
      querySelector: () => null,
      querySelectorAll: () => [],
      appendChild(child) { el.children.push(child); el.firstChild = child; return child; },
      removeChild(child) {
        el.children = el.children.filter((c) => c !== child);
        el.firstChild = el.children[0] || null;
      },
      focus() {},
      click() { for (const fn of el.listeners.click || []) fn({}); },
    };
    return el;
  };
  const document = {
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, makeEl(id));
      return elements.get(id);
    },
    createElement: (tag) => Object.assign(makeEl("created:" + tag), { tagName: tag.toUpperCase() }),
    addEventListener: () => {},
    body: makeEl("body"),
  };
  document.body.classList = makeEl("body-classes").classList;
  const sandbox = {
    document,
    window: null,
    chrome: {
      tabs: { query: async () => [{ id: 12 }] },
      storage: { sync: { get: async () => ({}), set: async () => {} },
        session: { get: async () => ({}), set: async () => {} },
        local: { get: async () => ({}), set: async () => {} } },
      runtime: {
        id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        sendMessage: async (msg) => {
          sent.push(msg);
          return responder ? responder(msg) : null;
        },
        connect: () => { throw new Error("no port in this harness"); },
      },
    },
    navigator: { userAgent: "test-agent" },
    URL, TextEncoder, setTimeout, clearTimeout, console: { log() {}, warn() {}, error() {} },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.addEventListener = () => {};
  // popup.html ships #bridgeReturn disabled; mirror that before init binds.
  const presetReturn = makeEl("bridgeReturn");
  presetReturn.disabled = true;
  elements.set("bridgeReturn", presetReturn);
  vm.createContext(sandbox);
  vm.runInContext(
    fs.readFileSync(path.join(__dirname, "..", "..", "browser-extension", "popup.js"), "utf8"),
    sandbox, { filename: "popup.js" });
  return { sandbox, elements, sent, renderView: sandbox.__empBridgeRenderView };
}

async function flushPopup() {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
}

async function launchedHarness({ negotiated = true } = {}) {
  const h = createBackgroundHarness({ negotiated });
  const out = await h.bg.launch(TAB, TAB.url, "play", { startTime: 0, duration: 300 });
  assert.equal(out.result.ok, true);
  h.ports[0].emit({ event: "first-frame", launchId: "planned-test-1", ms: 10 });
  h.ports[0].emit({ event: "bridge-state", launchId: "planned-test-1", state: SNAPSHOT });
  await new Promise((resolve) => setImmediate(resolve));
  return h;
}

describe("bridge view", () => {
  it("closing the popup leaves playback owned", async () => {
    const h = await launchedHarness();
    const launchPosted = h.ports[0].posted.length;
    const port = h.chrome.runtime.connect({ name: "bridge-view" });
    port.emitFromPopup({ type: "watch", tabId: 12 });
    assert.ok(port.received.some((m) => m.type === "view" && m.state));
    port.disconnect();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(h.ports[0].posted.length, launchPosted + 0,
      "disconnect sends nothing to the launch port");
    assert.equal(h.bg.getLaunchStatus().state, "playing",
      "playback ownership survives the popup closing");
  });

  it("reopening obtains exactly the current snapshot", async () => {
    const h = await launchedHarness();
    const first = h.chrome.runtime.connect({ name: "bridge-view" });
    first.emitFromPopup({ type: "watch", tabId: 12 });
    first.disconnect();
    const second = h.chrome.runtime.connect({ name: "bridge-view" });
    second.emitFromPopup({ type: "watch", tabId: 12 });
    const view = second.received.find((m) => m.type === "view" && m.state);
    assert.ok(view, "reopen seeds a view immediately");
    assert.deepEqual(view.state, SNAPSHOT);
    assert.equal(view.code, "OK");
    assert.equal(view.connected, true);
  });

  it("V1 sessions never receive the V2 player panel", async () => {
    const h = await launchedHarness({ negotiated: false });
    // Even a stray bridge-state frame on the legacy port is ignored: the
    // worker never caches it, never forwards it, and the view stays V1.
    const status = h.bg.bridgeStatusFor(12);
    assert.equal(status.state, null, "no snapshot is cached for a V1 session");
    assert.equal(status.state2, false);
    assert.equal(status.control2, false);
    assert.equal(status.tracks2, false);
    assert.equal(status.return2, false);
    assert.equal(status.connected, false);
    const port = h.chrome.runtime.connect({ name: "bridge-view" });
    port.emitFromPopup({ type: "watch", tabId: 12 });
    const view = port.received.find((m) => m.type === "view");
    assert.ok(view, "the popup still gets a V1 view over the picker");
    assert.equal(view.state, null);
    assert.equal(view.state2, false);
  });

  it("V2 snapshot expiry hides state until a newer snapshot resynchronizes", async () => {
    const h = await launchedHarness();
    let status = h.bg.bridgeStatusFor(12);
    assert.deepEqual(status.state, SNAPSHOT);
    assert.equal(status.state2, true);
    assert.equal(status.control2, true);
    h.runScript("bridgeStateCache = { ...bridgeStateCache, receivedAt: Date.now() - 4000 };");
    status = h.bg.bridgeStatusFor(12);
    assert.equal(status.state, null, "an expired snapshot is never shown");
    assert.equal(status.code, "STATE_UNAVAILABLE");
    // Resynchronization is a fresh snapshot, never the expired one revived.
    h.ports[0].emit({
      event: "bridge-state", launchId: "planned-test-1",
      state: { ...SNAPSHOT, seq: 2, revision: 2, position: 9 },
    });
    await new Promise((resolve) => setImmediate(resolve));
    status = h.bg.bridgeStatusFor(12);
    assert.equal(status.state?.seq, 2);
    assert.equal(status.state?.position, 9);
    assert.equal(status.code, "OK");
  });

  it("a synthetic event or stale document cannot send a control", async () => {
    const h = await launchedHarness();
    const owner = h.bg.beginHandoff(12, 0, "https://media.example.test/movie.mp4");
    owner.doc = "doc-1";
    owner.route = 1;
    owner.release("finish");
    const postedBefore = h.ports[0].posted.length;
    const intent = (over, sender) => new Promise((resolve) => {
      h.onMessageListeners[0]({
        type: "bridgeIntent", doc: "doc-1", route: 1, id: owner.id,
        revision: 1, op: "pause", value: true, requestId: "intent-1", ...over,
      }, sender, resolve);
    });
    const valid = await intent({}, { tab: { id: 12 }, frameId: 0 });
    // The validated intent reaches the launch port exactly once; with no
    // host reply inside the client deadline it settles NOT_CONFIRMED.
    assert.equal(valid.code, "NOT_CONFIRMED");
    assert.equal(h.ports[0].posted.length, postedBefore + 1,
      "exactly one bridgeControl post for the validated intent");
    const forged = await intent({ doc: "doc-stale" }, { tab: { id: 12 }, frameId: 0 });
    assert.equal(forged.code, "BAD_MESSAGE", "stale document identity is refused");
    const wrongFrame = await intent({}, { tab: { id: 12 }, frameId: 7 });
    assert.equal(wrongFrame.code, "BAD_MESSAGE", "a sibling frame cannot steer the owner");
    assert.equal(h.ports[0].posted.length, postedBefore + 1,
      "refused intents never reach the launch port");
  });

  it("one thousand ticks cause no element seek", async () => {
    const contentSource = fs.readFileSync(
      path.join(__dirname, "..", "..", "browser-extension", "content.js"), "utf8");
    const start = contentSource.indexOf("let bridgeMirrorState");
    assert.ok(start > 0, "content mirror block exists");
    const listenerStart = contentSource.indexOf("chrome.runtime.onMessage.addListener(", start);
    const listenerEnd = contentSource.indexOf("\n});", listenerStart) + 4;
    const slice = contentSource.slice(start, listenerEnd);
    let currentTimeWrites = 0;
    const video = new EventTarget();
    Object.defineProperty(video, "currentTime", {
      get() { return this._t ?? 12; },
      set(value) { currentTimeWrites++; this._t = value; },
    });
    Object.assign(video, {
      currentSrc: "https://media.test/movie.mp4", src: "", paused: false,
      parentNode: { insertBefore() {} }, nextSibling: null,
    });
    const sent = [];
    const handlers = {};
    const fakeEl = () => ({
      style: {}, hidden: true, textContent: "", value: "",
      setAttribute() {}, append() {}, addEventListener() {}, remove() {},
      attachShadow: () => ({ append() {} }),
    });
    const context = {
      chrome: { runtime: { onMessage: { addListener(fn) { context.listener = fn; } } } },
      document: {
        createElement: () => fakeEl(),
        body: { insertBefore() {} },
        activeElement: null,
        addEventListener(type, fn) { (handlers[type] ||= []).push(fn); },
        dispatchEvent(event) { for (const fn of handlers[event.type] || []) fn(event); return true; },
      },
      EventTarget,
      __sent: sent,
      __owner: { id: "own-1", v: video, src: video.currentSrc, feeding: false },
    };
    vm.createContext(context);
    const preamble = "let handoffOwner = null; let returnOwner = null; let relayFeeder = null;\n" +
      "const empvDocId = 'doc-1'; let empvRoute = 1;\n" +
      "function empvIdentity() { return { doc: empvDocId, route: empvRoute }; }\n" +
      "function safeRuntimeSendMessage(m) { globalThis.__sent.push(m); }\n";
    vm.runInContext(preamble + slice + "\nreturnOwner = globalThis.__owner;\n", context);
    let okCount = 0;
    for (let i = 0; i < 1000; i++) {
      const reply = await new Promise((resolve) => {
        context.listener({
          type: "bridgeMirror", doc: "doc-1", route: 1, id: "own-1",
          state: { position: i * 0.01, duration: 60, paused: false, revision: 1 },
        }, {}, resolve);
      });
      if (reply && reply.ok) okCount++;
    }
    assert.equal(okCount, 1000, "every mirror tick is accepted for display");
    assert.equal(currentTimeWrites, 0, "mirror ticks never write the element clock");
    context.document.dispatchEvent({ type: "__empv_bridge_control", detail: { op: "pause", value: true } });
    assert.equal(sent.filter((m) => m.type === "bridgeIntent").length, 0,
      "a synthetic DOM event cannot issue a control");
  });

  it("changing subtitles leaves the video radio selected", () => {
    const elements = new Map();
    const makeEl = (id) => {
      const el = {
        id, children: [], listeners: {}, style: {}, dataset: {},
        classList: { _set: new Set(),
          add: (c) => el.classList._set.add(c),
          remove: (c) => el.classList._set.delete(c),
          toggle: (c, on) => { if (on) el.classList._set.add(c); else el.classList._set.delete(c); },
          contains: (c) => el.classList._set.has(c) },
        hidden: false, disabled: false, textContent: "", value: "", checked: false,
        firstChild: null,
        addEventListener(type, fn) { (el.listeners[type] ||= []).push(fn); },
        querySelector: () => null,
        querySelectorAll: () => [],
        appendChild(child) { el.children.push(child); el.firstChild = child; return child; },
        removeChild(child) { el.children = el.children.filter((c) => c !== child); },
        focus() {},
        click() { for (const fn of el.listeners.click || []) fn({}); },
      };
      return el;
    };
    const videoRadio = Object.assign(makeEl("video-radio"), { checked: true });
    const videosEl = Object.assign(makeEl("videos"), {
      querySelector: () => videoRadio,
      querySelectorAll: () => [videoRadio],
    });
    const document = {
      getElementById(id) {
        if (id === "videos") return videosEl;
        if (!elements.has(id)) elements.set(id, makeEl(id));
        return elements.get(id);
      },
      createElement: (tag) => Object.assign(makeEl("created:" + tag), { tagName: tag.toUpperCase() }),
      addEventListener: () => {},
      body: makeEl("body"),
    };
    document.body.classList = makeEl("body-classes").classList;
    const sandbox = {
      document,
      window: null,
      chrome: {
        tabs: { query: async () => [] },
        storage: { sync: { get: async () => ({}), set: async () => {} },
          session: { get: async () => ({}), set: async () => {} },
          local: { get: async () => ({}), set: async () => {} } },
        runtime: {
          id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          sendMessage: async () => null,
          connect: () => { throw new Error("no port in this harness"); },
        },
      },
      navigator: { userAgent: "test-agent" },
      URL, TextEncoder, setTimeout, clearTimeout, console: { log() {}, warn() {}, error() {} },
    };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    sandbox.addEventListener = () => {};
    vm.createContext(sandbox);
    const popupSource = fs.readFileSync(
      path.join(__dirname, "..", "..", "browser-extension", "popup.js"), "utf8");
    vm.runInContext(popupSource, sandbox, { filename: "popup.js" });
    assert.equal(typeof sandbox.__empBridgeRenderView, "function");
    sandbox.__empBridgeRenderView({
      connected: true, code: "OK", ageMs: 0, state2: true, control2: true, tracks2: true,
      state: { ...SNAPSHOT, sid: 4, tracks: [
        { id: 1, kind: "audio", language: "en", height: null, selected: true, external: false },
        { id: 4, kind: "sub", language: "en", height: null, selected: true, external: true },
      ] },
    });
    assert.equal(videoRadio.checked, true,
      "rendering a caption selection never touches the video radio group");
    assert.equal(elements.get("bridgeCaption").value, "4");
  });

  it("popup return sends one return with null only for a fresh eligible owner", async () => {
    let releaseSend;
    const h = makePopupHarness((msg) =>
      msg.type === "bridge:control" ? new Promise((r) => { releaseSend = r; }) : null);
    await flushPopup();
    const ret = h.elements.get("bridgeReturn");
    assert.equal(ret.disabled, true, "initially disabled before any eligible view");
    h.renderView({
      connected: true, code: "OK", ageMs: 0, state2: true, control2: true, tracks2: true,
      return2: true, returnUncertain: false,
      state: { ...SNAPSHOT, phase: "playing", revision: 7 },
    });
    assert.equal(ret.disabled, false);
    assert.equal(ret.textContent, "Back to browser");
    ret.click();
    await flushPopup();
    const controls = h.sent.filter((m) => m.type === "bridge:control");
    assert.equal(controls.length, 1, "exactly one return control");
    assert.equal(controls[0].op, "return");
    assert.equal(controls[0].value, null);
    assert.equal(controls[0].revision, 7);
    assert.equal(controls[0].tabId, 12);
    assert.equal("resume" in controls[0], false);
    ret.click();
    await flushPopup();
    assert.equal(h.sent.filter((m) => m.type === "bridge:control").length, 1,
      "duplicate clicks while pending send nothing");
    releaseSend({ ok: true, code: "OK", data: { state: { ...SNAPSHOT, phase: "playing", revision: 8 } } });
    await flushPopup();
  });

  it("pending, unsupported, stale and revoked views disable popup return", async () => {
    let releaseSend;
    const h = makePopupHarness((msg) =>
      msg.type === "bridge:control" ? new Promise((r) => { releaseSend = r; }) : null);
    await flushPopup();
    const ret = h.elements.get("bridgeReturn");
    const eligible = {
      connected: true, code: "OK", ageMs: 0, state2: true, control2: true, tracks2: true,
      return2: true, returnUncertain: false,
      state: { ...SNAPSHOT, phase: "playing", revision: 3 },
    };
    h.renderView(eligible);
    assert.equal(ret.disabled, false);
    ret.click();
    await flushPopup();
    h.renderView(eligible);
    assert.equal(ret.disabled, true, "pending control disables return");
    releaseSend({ ok: true, code: "OK", data: { state: eligible.state } });
    await flushPopup();
    h.renderView({ ...eligible, return2: false });
    assert.equal(ret.disabled, true, "unsupported (no return2) disables return");
    h.renderView({ ...eligible, code: "STATE_UNAVAILABLE" });
    assert.equal(ret.disabled, true, "stale view disables return");
    h.renderView({ connected: false, code: "STATE_UNAVAILABLE", state: null, return2: true });
    assert.equal(ret.disabled, true, "revoked/disconnected view disables return");
  });

  it("a V1 view never shows the V2 player panel", async () => {
    const popup = makePopupHarness(() => null);
    await flushPopup();
    const section = popup.elements.get("bridgePlayer");
    popup.renderView({ connected: true, code: "OK", ageMs: 0, state: { ...SNAPSHOT } });
    assert.equal(section.hidden, true, "a view without negotiated state2 stays hidden");
    assert.equal(popup.sandbox.document.body.classList.contains("bridge-active"), false);
    popup.renderView({
      connected: true, code: "OK", ageMs: 0,
      state2: false, control2: false, tracks2: false, return2: false,
      state: { ...SNAPSHOT },
    });
    assert.equal(section.hidden, true, "an explicitly unnegotiated view stays hidden");
    assert.equal(popup.sandbox.document.body.classList.contains("bridge-active"), false);
  });

  it("an expired V2 snapshot disables controls instead of sending on stale state", async () => {
    const popup = makePopupHarness(() => null);
    await flushPopup();
    popup.renderView({
      connected: true, code: "OK", ageMs: 4000,
      state2: true, control2: true, tracks2: true, return2: true, returnUncertain: false,
      state: { ...SNAPSHOT, revision: 4 },
    });
    assert.equal(popup.elements.get("bridgePlayer").hidden, false,
      "the negotiated panel stays visible while stale");
    assert.equal(popup.elements.get("bridgeToggle").disabled, true);
    assert.equal(popup.elements.get("bridgeNotice").textContent, "Player state unavailable");
    popup.elements.get("bridgeToggle").click();
    await flushPopup();
    assert.equal(popup.sent.filter((m) => m.type === "bridge:control").length, 0,
      "no control is sent from an expired snapshot");
  });

  it("a CONFLICT resynchronizes the popup and retains the visible control error", async () => {
    const fresh = {
      connected: true, code: "OK", ageMs: 0,
      state2: true, control2: true, tracks2: true, return2: true, returnUncertain: false,
      state: { ...SNAPSHOT, revision: 2, paused: true },
    };
    const popup = makePopupHarness((msg) => {
      if (msg.type === "bridge:control") return { ok: false, code: "CONFLICT", data: null };
      if (msg.type === "getStatus") return fresh;
      return null;
    });
    await flushPopup();
    popup.renderView({
      connected: true, code: "OK", ageMs: 0,
      state2: true, control2: true, tracks2: true, return2: true, returnUncertain: false,
      state: { ...SNAPSHOT, revision: 1, paused: false },
    });
    const toggle = popup.elements.get("bridgeToggle");
    assert.equal(toggle.disabled, false);
    assert.equal(toggle.textContent, "Pause");
    popup.sent.length = 0;
    toggle.click();
    await flushPopup();
    assert.ok(popup.sent.some((m) => m.type === "getStatus"),
      "the popup resynchronizes through getStatus after CONFLICT");
    assert.match(popup.elements.get("bridgeNotice").textContent, /changed|not confirmed/i,
      "the control error stays visible after resync");
    assert.equal(toggle.textContent, "Play", "the resynchronized snapshot repaints the toggle");
    assert.equal(toggle.disabled, false, "controls re-enable on the fresh snapshot");
  });

  it("reopening an uncertain popup confirms locally once and rejects stale takeover", async () => {
    const resume = {
      launchId: "planned-test-1", attemptId: "att-1", epoch: 1, returnId: "return-1",
    };
    const popup = makePopupHarness(() => ({ ok: true, code: "OK", data: { state: null } }));
    await flushPopup();
    popup.renderView({
      connected: false, code: "STATE_UNAVAILABLE", state: null,
      state2: true, control2: true, tracks2: true,
      return2: true, returnUncertain: true, resume,
    });
    const ret = popup.elements.get("bridgeReturn");
    assert.equal(ret.disabled, false, "Resume here wins without a live snapshot");
    assert.equal(ret.textContent, "Resume here");
    assert.equal(popup.elements.get("bridgeToggle").disabled, true,
      "other player controls are disabled while uncertain");
    ret.click();
    await flushPopup();
    const controls = popup.sent.filter((m) => m.type === "bridge:control");
    assert.equal(controls.length, 1);
    assert.equal(controls[0].op, "return");
    assert.equal(controls[0].value, null);
    assert.equal("revision" in controls[0], false, "takeover carries no revision");
    assert.deepEqual({ ...controls[0].resume }, resume);
    ret.click();
    await flushPopup();
    assert.equal(popup.sent.filter((m) => m.type === "bridge:control").length, 1,
      "the takeover confirms locally exactly once");

    // Worker side: exact resume identity confirms; stale takeover is refused
    // and never falls through to native dispatch.
    const h = await launchedHarness();
    const owner = h.bg.beginHandoff(12, 0, "https://media.example.test/movie.mp4");
    owner.release("finish");
    owner.returnUncertain = true;
    owner.returnResume = { ...resume };
    owner.returnState = { position: 30 };
    const sender = {
      id: h.chrome.runtime.id,
      url: h.chrome.runtime.getURL("popup.html"),
    };
    const drive = (resumeValue) => new Promise((resolve) => {
      h.onMessageListeners[0]({
        type: "bridge:control", tabId: 12, requestId: "takeover-1",
        op: "return", value: null, resume: resumeValue,
      }, sender, resolve);
    });
    const confirmsBefore = h.tabMessages.filter((m) => m.msg.op === "confirmReturn").length;
    const stale = await drive({ ...resume, returnId: "return-99" });
    assert.equal(stale.ok, false);
    assert.equal(stale.code, "BAD_MESSAGE", "stale takeover is rejected");
    assert.equal(h.tabMessages.filter((m) => m.msg.op === "confirmReturn").length, confirmsBefore,
      "stale takeover never reaches the page");
    assert.equal(h.ports[0].posted.some((m) => m.action === "bridgeControl"), false,
      "takeover never falls through to native dispatch");
    const matched = await drive(resume);
    assert.equal(matched.ok, true);
    assert.equal(h.tabMessages.filter((m) => m.msg.op === "confirmReturn").length, confirmsBefore + 1);
    const again = await drive(resume);
    assert.equal(again.ok, false, "a second takeover finds no retained transaction");
  });
});
