"use strict";

// Two header-boundary regressions proven by the live Copy diagnostics:
// 1. onHeadersReceived response names must never enter candidate.headers, which
//    is the outgoing request map captured by onBeforeSendHeaders.
// 2. an hls-synthesized primary must carry the winning candidate's request
//    headers so index.js promotes Referer/Origin/User-Agent onto mpv's CLI.

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");

const { buildPlan, synthesizeMaster } = require("../stream-plan");
const { planLaunchArgs } = require("../index");
const { sharedHeaderPromotion, promotedHeaderValues } = require("../sanitizer");

function loadBackground() {
  const file = path.join(__dirname, "..", "..", "browser-extension", "background.js");
  const code = fs.readFileSync(file, "utf8");
  const listeners = {};
  const noop = () => {};
  const listener = (name) => ({ addListener: (fn) => { listeners[name] = fn; } });
  const chrome = {
    runtime: { onMessage: listener("message"), onInstalled: listener("installed"), onStartup: listener("startup"), id: "test-extension" },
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
  vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "..", "browser-extension", "shared", "stream-score.js"), "utf8"), sandbox, { filename: "stream-score.js" });
  vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "..", "browser-extension", "shared", "launch-status.js"), "utf8"), sandbox, { filename: "launch-status.js" });
  vm.runInContext(code, sandbox, { filename: "background.js" });
  return { bg: sandbox, listeners };
}

describe("response headers stay out of candidate request headers", () => {
  it("keeps onBeforeSendHeaders values when onHeadersReceived reports response names", () => {
    const { bg, listeners } = loadBackground();
    const tabId = 71;
    const url = "https://hls.shegu.net/m3u8_proxy/video/8700/index.m3u8";
    bg.getState(tabId).page.url = "https://www.febbox.com/";

    listeners.beforeSendHeaders({
      tabId,
      url,
      frameId: 0,
      initiator: "https://www.febbox.com",
      requestHeaders: [
        { name: "Origin", value: "https://www.febbox.com" },
        { name: "Referer", value: "https://www.febbox.com/" },
        { name: "User-Agent", value: "RealBrowser/158" },
        { name: "Accept", value: "*/*" },
      ],
    });
    listeners.headersReceived({
      tabId,
      url,
      frameId: 0,
      statusCode: 200,
      responseHeaders: [
        { name: "cf-ray", value: "a1b2c3" },
        { name: "content-type", value: "application/vnd.apple.mpegurl" },
        { name: "edge-debug-id", value: "edge-42" },
        { name: "access-control-allow-origin", value: "*" },
      ],
    });

    const candidate = bg.getState(tabId).videos.find((item) => item.url === url);
    assert.ok(candidate, "the manifest must still be captured");
    assert.equal(candidate.headers.origin, "https://www.febbox.com");
    assert.equal(candidate.headers.referer, "https://www.febbox.com/");
    assert.equal(candidate.headers["user-agent"], "RealBrowser/158");
    assert.equal(candidate.headers.accept, "*/*");
    for (const name of ["cf-ray", "content-type", "edge-debug-id", "access-control-allow-origin"]) {
      assert.equal(name in candidate.headers, false, "response header leaked into candidate.headers: " + name);
    }
    assert.equal(candidate.response.headers["cf-ray"], "a1b2c3", "response metadata stays on response only");

    const diagnostics = bg.buildDiagnostics(tabId).candidates[0];
    for (const name of ["cf-ray", "content-type", "edge-debug-id", "access-control-allow-origin"]) {
      assert.equal(diagnostics.headerNames.includes(name), false, "Copy diagnostics called a response header a request header: " + name);
    }
    assert.equal(JSON.stringify(diagnostics.responseHeaderNames), JSON.stringify(["access-control-allow-origin", "cf-ray", "content-type", "edge-debug-id"]));
  });

  it("drops response-only names that an older session left on a candidate", () => {
    const { bg } = loadBackground();
    const tabId = 72;
    const url = "https://cdn.example.test/video.m3u8";
    bg.addVideo(tabId, url, {
      headers: {
        origin: "https://page.example.test",
        referer: "https://page.example.test/watch",
        "user-agent": "RealBrowser/158",
        "cf-ray": "a1b2c3",
        "content-type": "application/vnd.apple.mpegurl",
        "edge-debug-id": "edge-42",
      },
    });
    const candidate = bg.getState(tabId).videos.find((item) => item.url === url);
    assert.equal(candidate.headers.origin, "https://page.example.test");
    assert.equal(candidate.headers.referer, "https://page.example.test/watch");
    assert.equal(candidate.headers["user-agent"], "RealBrowser/158");
    for (const name of ["cf-ray", "content-type", "edge-debug-id"]) {
      assert.equal(name in candidate.headers, false, "response header survived a candidate merge: " + name);
    }
  });
});

const HLS_TYPE = { "content-type": "application/vnd.apple.mpegurl" };
const MEDIA = Buffer.from("#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6.0,\nseg-0.ts\n#EXT-X-ENDLIST\n");
const REQUEST_HEADERS = {
  accept: "*/*",
  Referer: "https://page.example.test/watch",
  Origin: "https://page.example.test",
  "User-Agent": "Mozilla/5.0 Brave/158",
};

function fakeResponse({ body = "", status = 200, headers = {}, url = "" } = {}) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
  return {
    status,
    url,
    headers: new Headers(headers),
    body: null,
    arrayBuffer: async () => Uint8Array.from(buf).buffer,
  };
}

function cliPromotion(entry) {
  const promote = sharedHeaderPromotion([entry]);
  const promoteValues = promotedHeaderValues(entry, promote);
  const args = planLaunchArgs("\\\\.\\pipe\\enhanced-mpv-header-test", [], entry, null, { promote, promoteValues });
  return { promote, args };
}

describe("hls-synthesized primary request headers and CLI promotion", () => {
  it("copies the winning video candidate headers onto the synthesized primary", async () => {
    const video = {
      url: "https://cdn.test/video.m3u8",
      kind: "hls-video-only",
      staticScore: 3000,
      headers: REQUEST_HEADERS,
    };
    const audio = {
      url: "https://cdn.test/audio.m3u8",
      kind: "hls-audio-only",
      staticScore: 100,
      headers: REQUEST_HEADERS,
    };
    const plan = await buildPlan(
      { pageUrl: "https://page.example.test/watch", candidates: [video, audio] },
      {},
      {
        synthesizedMasterTtlMs: 0,
        fetch: async (url) => {
          if (/\.m3u8/.test(url)) return fakeResponse({ body: MEDIA, headers: HLS_TYPE, url });
          return fakeResponse({ status: 206, body: Buffer.from([0x47]), headers: { "content-type": "video/mp2t" }, url });
        },
      }
    );
    const localPath = plan.primary && plan.primary.localPath;
    try {
      assert.equal(plan.primary.kind, "hls-synthesized");
      assert.equal(plan.primary.headers.Referer, REQUEST_HEADERS.Referer);
      assert.equal(plan.primary.headers.Origin, REQUEST_HEADERS.Origin);
      assert.equal(plan.primary.headers["User-Agent"], REQUEST_HEADERS["User-Agent"]);

      const { promote, args } = cliPromotion(plan.primary);
      for (const name of ["user-agent", "referer", "origin"]) {
        assert.equal(promote.includes(name), true, "missing promotion: " + name);
      }
      assert.equal(args.includes("--referrer=" + REQUEST_HEADERS.Referer), true);
      assert.equal(args.includes("--user-agent=" + REQUEST_HEADERS["User-Agent"]), true);
      assert.equal(args.includes("--http-header-fields=Origin: " + REQUEST_HEADERS.Origin), true);
    } finally {
      if (localPath) { try { fs.unlinkSync(localPath); } catch { /* already gone */ } }
    }
  });

  it("recovers the owning candidate headers when the entry carries none", () => {
    const videoUrl = "https://cdn.test/direct-video.m3u8";
    const audioUrl = "https://cdn.test/direct-audio.m3u8";
    const master = synthesizeMaster(
      {
        url: videoUrl,
        kind: "hls-video-only",
        audioFiles: [{ url: audioUrl, language: "en", name: "English" }],
      },
      {
        pageUrl: "https://page.example.test/watch",
        candidates: [
          { url: "https://cdn.test/unrelated.m3u8", kind: "hls-master", headers: { Referer: "https://other.example/" } },
          { url: videoUrl, kind: "hls-video-only", headers: REQUEST_HEADERS },
          { url: audioUrl, kind: "hls-audio-only", headers: REQUEST_HEADERS },
        ],
      },
      { synthesizedMasterTtlMs: 0 }
    );
    try {
      assert.equal(master.kind, "hls-synthesized");
      assert.equal(master.headers.Referer, REQUEST_HEADERS.Referer, "must use the owning candidate, not candidates[0]");
      assert.equal(master.headers.Origin, REQUEST_HEADERS.Origin);
      assert.equal(master.headers["User-Agent"], REQUEST_HEADERS["User-Agent"]);
    } finally {
      try { fs.unlinkSync(master.localPath); } catch { /* already gone */ }
    }
  });

  it("recovers candidate headers when a warm prepared result carries none", async () => {
    const video = {
      url: "https://cdn.test/warm-video.m3u8",
      kind: "hls-video-only",
      staticScore: 3000,
      headers: REQUEST_HEADERS,
    };
    const localPath = path.join(os.tmpdir(), "enhanced-mpv-" + crypto.randomBytes(8).toString("hex") + ".m3u8");
    fs.writeFileSync(localPath, "#EXTM3U\n", "utf8");
    try {
      const plan = await buildPlan(
        { pageUrl: "https://page.example.test/watch", currentTime: 12, candidates: [video] },
        {},
        {
          prepared: [{
            candidate: video,
            ok: true,
            prepared: true,
            kind: "hls-video-only",
            headers: {},
            effectiveUrl: video.url,
            synthesizedLocalPath: localPath,
          }],
        }
      );
      assert.equal(plan.primary.kind, "hls-synthesized");
      assert.equal(plan.primary.url, localPath);
      assert.equal(plan.primary.headers.Referer, REQUEST_HEADERS.Referer);
      assert.equal(plan.primary.headers.Origin, REQUEST_HEADERS.Origin);
      assert.equal(plan.primary.headers["User-Agent"], REQUEST_HEADERS["User-Agent"]);

      const { promote, args } = cliPromotion(plan.primary);
      assert.equal(promote.includes("referer"), true);
      assert.equal(args.includes("--referrer=" + REQUEST_HEADERS.Referer), true);
      assert.equal(args.includes("--http-header-fields=Origin: " + REQUEST_HEADERS.Origin), true);
    } finally {
      try { fs.unlinkSync(localPath); } catch { /* already gone */ }
    }
  });
});
