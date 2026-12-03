"use strict";

// The toolbar click now injects a page-level shadow popover instead of opening
// Chromium's square action popup. These tests pin the manifest contract that
// makes that possible and the restricted-page fallback in background.js.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const EXTENSION_DIR = path.join(__dirname, "..", "..", "browser-extension");
const EXTENSION_ID = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

function readManifest() {
  return JSON.parse(fs.readFileSync(path.join(EXTENSION_DIR, "manifest.json"), "utf8"));
}

function contentScriptFiles(manifest, file) {
  const entries = (manifest.content_scripts || []).filter((entry) => (entry.js || []).includes(file));
  return entries;
}

function loadBackground({ sendMessageImpl, executeScriptImpl, tab } = {}) {
  const actionClickListeners = [];
  const windowCreateCalls = [];
  const tabMessages = [];
  const executedScripts = [];
  const noop = () => {};
  const emptyListener = { addListener: noop };
  const getURL = (rel) => `chrome-extension://${EXTENSION_ID}/${rel}`;

  const chrome = {
    runtime: {
      id: EXTENSION_ID,
      lastError: null,
      getURL,
      getManifest: () => readManifest(),
      onMessage: { addListener: noop },
      onInstalled: emptyListener,
      onStartup: emptyListener,
      onConnect: emptyListener,
      sendMessage: async () => ({ ok: true }),
      connectNative: () => ({ postMessage: noop, disconnect: noop, onMessage: emptyListener, onDisconnect: emptyListener }),
      sendNativeMessage: (_host, _payload, cb) => { if (typeof cb === "function") cb({ ok: true }); },
    },
    alarms: { create: noop, clear: noop, onAlarm: emptyListener },
    webRequest: {
      onBeforeRequest: emptyListener,
      onBeforeSendHeaders: emptyListener,
      onHeadersReceived: emptyListener,
      onSendHeaders: emptyListener,
    },
    contextMenus: { onClicked: emptyListener, removeAll: noop, create: noop },
    tabs: {
      onRemoved: emptyListener,
      onUpdated: emptyListener,
      query: async () => (tab ? [tab] : []),
      get: async () => tab || null,
      sendMessage: async (tabId, msg) => {
        tabMessages.push({ tabId, msg });
        if (typeof sendMessageImpl === "function") return sendMessageImpl(tabId, msg);
        return { ok: true };
      },
    },
    action: {
      onClicked: { addListener: (fn) => actionClickListeners.push(fn) },
      setBadgeBackgroundColor: noop,
      setBadgeTextColor: noop,
      setBadgeText: noop,
    },
    commands: { onCommand: emptyListener },
    windows: {
      create: async (opts) => { windowCreateCalls.push(opts); return { id: 7, ...opts }; },
    },
    storage: {
      session: { get: async () => ({}), set: async () => {}, remove: async () => {} },
      local: { get: async () => ({}), set: async () => {}, remove: async () => {} },
      sync: { get: async () => ({}) },
    },
    cookies: { getAll: async () => [] },
    notifications: { create: async () => {} },
    scripting: {
      executeScript: async (opts) => {
        executedScripts.push(opts);
        if (typeof executeScriptImpl === "function") return executeScriptImpl(opts);
        return [];
      },
    },
  };

  const sandbox = {
    chrome,
    navigator: { userAgent: "test-agent" },
    URL,
    fetch: async () => { throw new Error("network is unavailable in unit tests"); },
    AbortController,
    AbortSignal,
    setTimeout,
    clearTimeout,
    console: { log: noop, warn: noop, error: noop },
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(
    fs.readFileSync(path.join(EXTENSION_DIR, "background.js"), "utf8"),
    sandbox,
    { filename: "background.js" },
  );

  return { actionClickListeners, windowCreateCalls, tabMessages, executedScripts, getURL };
}

// Objects created inside the vm context have a different realm's prototypes, so
// normalize before strict structural comparisons.
function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

async function settle() {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
    await new Promise((resolve) => setImmediate(resolve));
  }
}

test("manifest exposes the shadow popover and its iframe assets to pages", () => {
  const manifest = readManifest();

  assert.equal(manifest.action.default_popup, undefined, "toolbar click must fall through to action.onClicked");

  const popoverEntries = contentScriptFiles(manifest, "content-popover.js");
  assert.equal(popoverEntries.length, contentScriptFiles(manifest, "content.js").length);
  assert.equal(popoverEntries.length, 1);
  assert.deepEqual([...popoverEntries[0].matches], ["<all_urls>"]);
  assert.equal(popoverEntries[0].all_frames, false, "only the top frame may host the popover");

  const resources = (manifest.web_accessible_resources || [])
    .filter((entry) => (entry.matches || []).includes("<all_urls>"))
    .flatMap((entry) => entry.resources || []);
  assert.ok(resources.includes("popup.html"), "popup.html must be embeddable as a page iframe");
  assert.ok(resources.includes("icons/stickers/*.png"), "popover sticker easter eggs need sprite access");

  assert.ok(fs.existsSync(path.join(EXTENSION_DIR, "content-popover.js")));
  assert.ok(fs.existsSync(path.join(EXTENSION_DIR, "popup.html")));
});

test("action.onClicked toggles the in-page popover instead of opening a window", async () => {
  const harness = loadBackground();
  assert.equal(harness.actionClickListeners.length, 1);

  harness.actionClickListeners[0]({ id: 42, url: "https://example.test/watch" });
  await settle();

  assert.deepEqual(plain(harness.tabMessages), [{ tabId: 42, msg: { type: "toggle-popover" } }]);
  assert.equal(harness.windowCreateCalls.length, 0);
});

test("action.onClicked falls back to an extension popup window on restricted pages", async () => {
  const harness = loadBackground({
    sendMessageImpl: async () => { throw new Error("Could not establish connection. Receiving end does not exist."); },
  });

  harness.actionClickListeners[0]({ id: 3, url: "chrome://settings/" });
  await settle();

  assert.equal(harness.tabMessages.length, 1);
  assert.equal(harness.executedScripts.length, 0, "browser-owned pages cannot host a content script");
  assert.equal(harness.windowCreateCalls.length, 1);
  assert.deepEqual(plain(harness.windowCreateCalls[0]), {
    url: harness.getURL("popup.html"),
    type: "popup",
    width: 420,
    height: 620,
  });
});

test("action.onClicked injects the popover script into an already-open tab and retries", async () => {
  let injected = false;
  const harness = loadBackground({
    sendMessageImpl: async () => {
      if (!injected) throw new Error("Could not establish connection. Receiving end does not exist.");
      return { ok: true };
    },
    executeScriptImpl: async () => {
      injected = true;
      return [{ result: undefined }];
    },
  });

  harness.actionClickListeners[0]({ id: 42, url: "https://www.youtube.com/watch?v=abc" });
  await settle();

  assert.deepEqual(plain(harness.executedScripts), [{ target: { tabId: 42 }, files: ["content-popover.js"] }]);
  assert.equal(harness.tabMessages.length, 2, "the toggle is retried after injection");
  assert.equal(harness.windowCreateCalls.length, 0, "a web page must never open an OS popup window");
});

test("action.onClicked falls back when the active tab has no addressable id", async () => {
  const harness = loadBackground();

  harness.actionClickListeners[0](undefined);
  await settle();

  assert.equal(harness.tabMessages.length, 0);
  assert.equal(harness.windowCreateCalls.length, 1);
  assert.equal(harness.windowCreateCalls[0].type, "popup");
});
