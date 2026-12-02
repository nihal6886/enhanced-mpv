"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function loadBackground() {
  const listeners = {};
  const noop = () => {};
  const listener = (name) => ({ addListener: (fn) => { listeners[name] = fn; } });
  const chrome = {
    runtime: {
      onMessage: listener("message"),
      onInstalled: listener("installed"),
      onStartup: listener("startup"),
      id: "test-extension",
    },
    webRequest: {
      onBeforeRequest: listener("beforeRequest"),
      onBeforeSendHeaders: listener("beforeSendHeaders"),
      onHeadersReceived: listener("headersReceived"),
    },
    contextMenus: { onClicked: listener("menu"), removeAll: noop, create: noop },
    tabs: {
      onRemoved: listener("removed"),
      onUpdated: listener("updated"),
      query: async () => [],
      get: async () => null,
      sendMessage: async () => null,
    },
    action: { setBadgeBackgroundColor: noop, setBadgeTextColor: noop, setBadgeText: noop },
    storage: {
      session: { get: async () => ({}), set: async () => {} },
      local: { get: async () => ({}), set: async () => {} },
      sync: { get: async () => ({}) },
    },
    cookies: { getAll: async () => [] },
    notifications: { create: async () => {} },
    scripting: { executeScript: async () => [] },
  };
  const sandbox = {
    chrome,
    navigator: { userAgent: "TestUA" },
    URL,
    fetch: async () => ({ ok: false }),
    AbortController,
    setTimeout,
    clearTimeout,
    console,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  const scorerFile = path.join(__dirname, "..", "..", "browser-extension", "shared", "stream-score.js");
  const bgFile = path.join(__dirname, "..", "..", "browser-extension", "background.js");
  vm.runInContext(fs.readFileSync(scorerFile, "utf8"), sandbox, { filename: "stream-score.js" });
  vm.runInContext(fs.readFileSync(bgFile, "utf8"), sandbox, { filename: "background.js" });
  return { bg: sandbox, listeners };
}

describe("site-agnostic non-media junk filter", () => {
  it("rejects gstatic.com, googleapis.com, doubleclick.net, google-analytics.com, and /youtube/img/lottie/ on all sites", () => {
    const { bg, listeners } = loadBackground();
    const tabId = 41;
    bg.getState(tabId).page.url = "https://example.test/watch";

    const junkUrls = [
      "https://www.gstatic.com/youtube/img/lottie/like/lottie_light.json",
      "https://gstatic.com/something/static-asset",
      "https://googleapis.com/youtube/v3/videos",
      "https://fonts.googleapis.com/css2?family=Inter",
      "https://stats.g.doubleclick.net/beacon",
      "https://www.google-analytics.com/g/collect",
      "https://cdn.example.test/youtube/img/lottie/thumbs_up.json",
      "/youtube/img/lottie/sparkle.json",
      "https://cdn.example.test/img/hero.png",
      "https://cdn.example.test/images/banner.jpg",
      "https://cdn.example.test/emoji/smile.webp",
      "https://cdn.example.test/lottie/spinner",
      "https://cdn.example.test/avatars/user1.jpeg",
      "https://cdn.example.test/thumbnails/poster.gif",
      "https://cdn.example.test/sprites/sheet.svg",
      "https://cdn.example.test/fonts/ui.woff2",
      "https://cdn.example.test/fonts/ui.woff",
      "https://cdn.example.test/fonts/ui.ttf",
      "https://cdn.example.test/favicon.ico",
      "https://cdn.example.test/styles/app.css",
      "https://cdn.example.test/scripts/player.js",
    ];

    for (const url of junkUrls) {
      assert.equal(bg.isNonMediaAssetUrl(url), true, "expected non-media: " + url);
      bg.addVideo(tabId, url, { type: "progressive" });
      if (/^https?:\/\//i.test(url)) {
        listeners.headersReceived({
          tabId,
          url,
          frameId: 0,
          statusCode: 200,
          responseHeaders: [
            { name: "Accept-Ranges", value: "bytes" },
            { name: "Content-Length", value: "24576" },
          ],
        });
      }
    }

    assert.equal(bg.getState(tabId).videos.length, 0, "no non-media asset should enter videos");

    const realStream = "https://media.example.test/streams/feature/master.m3u8";
    bg.addVideo(tabId, realStream, { type: "m3u8" });
    assert.equal(bg.getState(tabId).videos.length, 1);
    assert.equal(bg.getState(tabId).videos[0].url, realStream);
  });
});
