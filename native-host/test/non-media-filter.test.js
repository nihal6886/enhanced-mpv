"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const shared = require("../../browser-extension/shared/stream-score.js");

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
  vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "..", "browser-extension", "shared", "launch-status.js"), "utf8"), sandbox, { filename: "launch-status.js" });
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

  it("rejects junk schemes and queried scripts but keeps signed manifests", () => {
    const { bg } = loadBackground();
    const tabId = 42;
    bg.getState(tabId).page.url = "https://example.test/watch";

    const junk = [
      "chrome-extension://abcdefghijklmnop/player.js",
      "moz-extension://abcdefghijklmnop/player.js",
      "view-source:https://example.test/watch",
      "blob:https://example.test/6f7e6d5c",
      "data:video/mp4;base64,AAAA",
      "https://cdn.example.test/app.js?v=1",
      "https://cdn.example.test/styles/theme.css?v=2",
      "https://cdn.example.test/fonts/ui.woff2#v3",
      "https://cdn.example.test/manifest.json?build=7",
    ];
    for (const url of junk) {
      assert.equal(shared.isNonMediaAssetUrl(url), true, "shared classifier: " + url);
      assert.equal(bg.isNonMediaAssetUrl(url), true, "background classifier: " + url);
      assert.equal(bg.classifyStreamCandidate(url), "junk", "classification: " + url);
      bg.addVideo(tabId, url, { type: "progressive" });
    }
    assert.equal(bg.getState(tabId).videos.length, 0, "junk never reaches candidates");

    const signed = "https://cdn.example.test/hls/master.m3u8?token=SECRET&expires=4102444800";
    assert.equal(shared.isMediaManifestUrl(signed), true);
    assert.equal(bg.isNonMediaAssetUrl(signed), false);
    assert.equal(bg.classifyStreamCandidate(signed), "hls");
    bg.addVideo(tabId, signed, { type: "m3u8" });
    assert.equal(bg.getState(tabId).videos.length, 1);
    assert.equal(bg.getState(tabId).videos[0].url, signed);
  });

  it("a non-media request never reads or mutates tab state", () => {
    const { bg, listeners } = loadBackground();
    const tabId = 43;
    let stateReads = 0;
    const realGetState = bg.getState;
    bg.getState = (id) => { stateReads++; return realGetState(id); };

    const asset = "https://cdn.example/img/avatar.png";
    listeners.beforeRequest({ tabId, url: asset, frameId: 0 });
    listeners.headersReceived({ tabId, url: asset, frameId: 0, statusCode: 200, responseHeaders: [] });
    assert.equal(stateReads, 0, "non-media requests must be gated before state is touched");

    listeners.beforeRequest({ tabId, url: "https://cdn.example/streams/master.m3u8", frameId: 0 });
    assert.ok(stateReads > 0, "media requests must still reach the state path");
  });

  it("does not classify small Accept-Ranges: bytes octet-stream blobs as progressive", () => {
    const { bg } = loadBackground();
    assert.equal(bg.classifyStreamCandidate("https://cdn.test/blob.bin", {
      "accept-ranges": "bytes",
      "content-type": "application/octet-stream",
      "content-length": "4096",
    }), "unknown");
    assert.equal(bg.classifyStreamCandidate("https://cdn.test/blob.bin", {
      "accept-ranges": "bytes",
      "content-type": "application/octet-stream",
      "content-length": String(512 * 1024),
    }), "progressive");
    const gated = shared.scoreCandidate({
      url: "https://cdn.test/tiny.mp4",
      kind: "progressive",
      contentLength: 128 * 1024,
    });
    assert.equal(gated.gated, true);
    assert.equal(gated.score, 0);
  });

  it("blocks and removes adUrls reported by tracks from viewState", async () => {
    const { bg, listeners } = loadBackground();
    const tabId = 44;
    bg.getState(tabId).page.url = "https://example.test/watch";
    const adUrl = "https://cdn.test/video/bumper.mp4?token=1";
    const mainUrl = "https://cdn.test/feature/movie.mp4";
    bg.addVideo(tabId, adUrl, { type: "mp4" });
    bg.addVideo(tabId, mainUrl, { type: "mp4" });
    assert.equal(bg.viewState(tabId).videos.length, 2);

    await new Promise((resolve) => {
      listeners.message({
        type: "tracks",
        tabId,
        adUrls: [adUrl],
        videos: [],
        tracks: [],
      }, { tab: { id: tabId }, frameId: 0 }, resolve);
    });

    const urls = Array.from(bg.viewState(tabId).videos.map((v) => v.url));
    assert.deepEqual(urls, [mainUrl]);
    bg.addVideo(tabId, "https://cdn.test/video/bumper.mp4?token=2", { type: "mp4" });
    assert.deepEqual(Array.from(bg.viewState(tabId).videos.map((v) => v.url)), [mainUrl]);
  });

  it("filters unknown/zero-score/ad items and deduplicates same-path query variants in viewState", () => {
    const { bg } = loadBackground();
    const tabId = 45;
    const state = bg.getState(tabId);
    state.page.url = "https://example.test/watch";
    state.videos = [
      { url: "https://cdn.test/unknown.bin", kind: "unknown", score: 100 },
      { url: "https://cdn.test/zero.mp4", kind: "progressive", score: 0 },
      { url: "https://cdn.test/ad.mp4", kind: "progressive", score: 500, isAd: true },
      { url: "https://cdn.test/hls/master.m3u8?token=old", kind: "hls-master", verified: true, score: 800 },
      { url: "https://cdn.test/hls/master.m3u8?token=new", kind: "hls-master", verified: true, score: 950 },
      { url: "https://cdn.test/hls/720p.m3u8", kind: "hls", verified: false, score: 400 },
    ];

    const visible = bg.viewState(tabId).videos;
    assert.deepEqual(Array.from(visible.map((v) => v.url)), ["https://cdn.test/hls/master.m3u8?token=new"]);
  });
});
