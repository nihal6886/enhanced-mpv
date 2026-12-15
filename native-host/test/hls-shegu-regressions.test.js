"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("os");
const path = require("path");
const vm = require("vm");

const { sanitizeEvent } = require("../protocol");
const { buildPlan, headerMap } = require("../stream-plan");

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

function createFakeNativePort(eventsFor) {
  const messageListeners = [];
  const disconnectListeners = [];
  const posted = [];
  const port = {
    posted,
    onMessage: { addListener: (fn) => messageListeners.push(fn) },
    onDisconnect: { addListener: (fn) => disconnectListeners.push(fn) },
    postMessage: (msg) => {
      posted.push(msg);
      const sequence = typeof eventsFor === "function" ? eventsFor(msg) : (eventsFor || []);
      setTimeout(() => {
        for (const event of sequence) for (const fn of messageListeners) fn(event);
      }, 0);
    },
    disconnect: () => {},
  };
  return port;
}

function createHarness({ cookiesByUrl = {}, tabSendMessage = null, executeScript = null, launchEvents = null } = {}) {
  const file = path.join(__dirname, "..", "..", "browser-extension", "background.js");
  const code = fs.readFileSync(file, "utf8");
  const listeners = {};
  const nativeCalls = [];
  const ports = [];
  const tabMessages = [];
  const noop = () => {};
  const listener = (name) => ({ addListener: (fn) => { listeners[name] = fn; } });

  const chrome = {
    runtime: {
      id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      lastError: null,
      onMessage: listener("message"),
      onInstalled: listener("installed"),
      onStartup: listener("startup"),
      sendMessage: async () => ({ ok: true }),
      connectNative: () => {
        const port = createFakeNativePort(launchEvents || []);
        ports.push(port);
        return port;
      },
      sendNativeMessage: (_host, payload, cb) => {
        nativeCalls.push(payload);
        cb({ ok: true, error: null, code: "OK" });
      },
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
      get: async (tabId) => ({ id: tabId, url: "https://www.febbox.com/share/fixture", title: "FebBox Fixture" }),
      sendMessage: async (tabId, msg, opts) => {
        tabMessages.push({ tabId, msg, opts: opts || null });
        if (typeof tabSendMessage === "function") return tabSendMessage(tabId, msg, opts);
        return null;
      },
    },
    action: { setBadgeBackgroundColor: noop, setBadgeTextColor: noop, setBadgeText: noop },
    storage: {
      session: { get: async () => ({}), set: async () => {}, remove: async () => {} },
      local: { get: async () => ({}), set: async () => {} },
      sync: { get: async () => ({}) },
    },
    cookies: {
      getAll: async ({ url }) => {
        const key = Object.keys(cookiesByUrl).find((prefix) => String(url || "").startsWith(prefix));
        return key ? cookiesByUrl[key] : [];
      },
    },
    notifications: { create: async () => {} },
    scripting: {
      executeScript: async (opts) => (typeof executeScript === "function" ? executeScript(opts) : []),
    },
  };

  const sandbox = {
    chrome,
    navigator: { userAgent: "Mozilla/5.0 TestBrowser/158" },
    URL,
    Headers,
    fetch: async () => ({ ok: false, status: 403 }),
    AbortController,
    AbortSignal,
    setTimeout,
    clearTimeout,
    console,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(
    fs.readFileSync(path.join(__dirname, "..", "..", "browser-extension", "shared", "stream-score.js"), "utf8"),
    sandbox,
    { filename: "stream-score.js" }
  );
  vm.runInContext(
    fs.readFileSync(path.join(__dirname, "..", "..", "browser-extension", "shared", "launch-status.js"), "utf8"),
    sandbox,
    { filename: "launch-status.js" }
  );
  vm.runInContext(code, sandbox, { filename: "background.js" });
  return { bg: sandbox, listeners, nativeCalls, ports, tabMessages };
}

describe("hls.shegu.net end-to-end regressions", () => {
  it("preserves hls-synthesized planned.primary without leaking os.tmpdir() path", () => {
    const localPath = path.join(os.tmpdir(), "enhanced-mpv-11223344aabbccdd.m3u8");
    const sourceUrl = "https://hls.shegu.net/m3u8_proxy/video/40123557/dv1942975/video_4k_hdr.m3u8?KEY2=1796219594&sign=fixture";
    const event = sanitizeEvent({
      event: "planned",
      launchId: "planned-1-1",
      primary: {
        url: localPath,
        localPath,
        sourceUrl,
        kind: "hls-synthesized",
      },
      fallbackCount: 1,
      reasons: [],
    });

    assert.ok(event.primary, "planned.primary must not collapse to null for hls-synthesized");
    assert.equal(event.primary.kind, "hls-synthesized");
    assert.equal(event.primary.url, sourceUrl);
    assert.equal(JSON.stringify(event).includes(os.tmpdir()), false);
    assert.equal(JSON.stringify(event).includes("enhanced-mpv-"), false);
  });

  it("never lets hls-audio-only steal the race winner and block fallbackManifestResult", async () => {
    const videoUrl = "https://hls.shegu.net/m3u8_proxy/video/1/video_4k_hdr.m3u8?KEY2=1796219594&sign=v";
    const audioUrl = "https://hls.shegu.net/m3u8_proxy/video/1/audio_128.m3u8?KEY2=1796219594&sign=a";
    const headers = {
      accept: "*/*",
      Referer: "https://www.febbox.com/share/fixture",
      Origin: "https://www.febbox.com",
      "User-Agent": "Mozilla/5.0 TestBrowser/158",
    };

    const plan = await buildPlan(
      {
        pageUrl: "https://www.febbox.com/share/fixture",
        candidates: [
          { url: videoUrl, kind: "hls-video-only", staticScore: 3000, headers, audioUrl },
          { url: audioUrl, kind: "hls-audio-only", staticScore: 100, headers },
        ],
      },
      {},
      {
        synthesizedMasterTtlMs: 0,
        probe: async (candidate) => {
          if (candidate.kind === "hls-audio-only") {
            return {
              candidate,
              ok: true,
              kind: "hls-audio-only",
              parsed: null,
              headers: headerMap(candidate.headers),
              effectiveUrl: candidate.url,
              completedAt: Date.now(),
            };
          }
          return {
            candidate,
            ok: false,
            status: 403,
            reason: "not playable",
            completedAt: Date.now(),
          };
        },
        raceBudgetMs: 100,
      }
    );

    assert.ok(plan.primary, "audio probe winning must not yield primary: null");
    assert.equal(plan.primary.kind, "hls-synthesized");
    try {
      const text = fs.readFileSync(plan.primary.localPath, "utf8");
      assert.ok(text.includes(videoUrl));
      assert.ok(text.includes(audioUrl));
    } finally {
      try { fs.unlinkSync(plan.primary.localPath); } catch { /* already gone */ }
    }
  });

  it("drops a verified-403 split audio URL when the video playlist is verified playable", async () => {
    const videoUrl = "https://hls.shegu.net/m3u8_proxy/video/1/video_4k_hdr.m3u8?KEY2=1796219594&sign=v";
    const badAudioUrl = "https://hls.shegu.net/m3u8_proxy/audio/1/video_4k_hdr.m3u8?KEY2=1796219594&sign=v";
    const headers = {
      accept: "*/*",
      Referer: "https://www.febbox.com/share/fixture",
      Origin: "https://www.febbox.com",
      "User-Agent": "Mozilla/5.0 TestBrowser/158",
    };
    const MEDIA = "#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\nseg0.ts\n#EXT-X-ENDLIST\n";

    const plan = await buildPlan(
      {
        pageUrl: "https://www.febbox.com/share/fixture",
        candidates: [
          { url: videoUrl, kind: "hls-video-only", staticScore: 3000, headers, audioUrl: badAudioUrl },
          { url: badAudioUrl, kind: "hls-audio-only", staticScore: 100, headers },
        ],
      },
      {},
      {
        synthesizedMasterTtlMs: 0,
        fetch: async (url) => {
          if (url === badAudioUrl) return fakeResponse({ status: 403, body: "forbidden", url });
          if (url === videoUrl) return fakeResponse({ status: 200, body: MEDIA, headers: { "content-type": "application/vnd.apple.mpegurl" }, url });
          return fakeResponse({ status: 206, body: Buffer.from([0x47]), headers: { "content-type": "video/mp2t" }, url });
        },
      }
    );

    assert.ok(plan.primary);
    assert.equal(plan.primary.kind, "hls-media", "must not synthesize a master pointing at a verified-403 audio URL");
    assert.equal(plan.primary.url, videoUrl);
    assert.equal(plan.primary.audioFiles.length, 0);
  });

  it("updates audioStreams with onSendHeaders metadata and preserves iframe Referer across manifestUrl", async () => {
    const { bg, listeners } = createHarness({
      cookiesByUrl: {
        "https://www.febbox.com": [{ name: "feb_sess", value: "page-only" }],
        "https://hls.shegu.net": [{ name: "cdn_tok", value: "cdn-only" }],
      },
    });
    const tabId = 91;
    const iframeUrl = "https://player.febbox.test/embed/40123557?view=1";
    const videoUrl = "https://hls.shegu.net/m3u8_proxy/video/1/video_4k_hdr.m3u8?KEY2=1796219594&sign=v";
    const audioUrl = "https://hls.shegu.net/m3u8_proxy/audio/1/audio_128?KEY2=1796219594&sign=a";
    bg.getState(tabId).page.url = "https://www.febbox.com/share/fixture";

    // Browser requests video & extensionless audio from inside the player iframe.
    listeners.beforeRequest({ tabId, url: videoUrl, frameId: 5 });
    listeners.beforeSendHeaders({
      tabId,
      url: videoUrl,
      frameId: 5,
      requestHeaders: [
        { name: "Origin", value: "https://player.febbox.test" },
        { name: "Referer", value: iframeUrl },
        { name: "User-Agent", value: "Mozilla/5.0 RealBrowser/158" },
        { name: "Accept", value: "*/*" },
      ],
    });
    listeners.headersReceived({
      tabId,
      url: videoUrl,
      frameId: 5,
      statusCode: 200,
      responseHeaders: [{ name: "content-type", value: "application/vnd.apple.mpegurl" }],
    });

    listeners.beforeRequest({ tabId, url: audioUrl, frameId: 5 });
    listeners.beforeSendHeaders({
      tabId,
      url: audioUrl,
      frameId: 5,
      requestHeaders: [
        { name: "Origin", value: "https://player.febbox.test" },
        { name: "Referer", value: iframeUrl },
        { name: "User-Agent", value: "Mozilla/5.0 RealBrowser/158" },
        { name: "Accept", value: "*/*" },
      ],
    });
    listeners.headersReceived({
      tabId,
      url: audioUrl,
      frameId: 5,
      statusCode: 200,
      responseHeaders: [{ name: "content-type", value: "application/vnd.apple.mpegurl" }],
    });

    // MAIN-world hook later reports manifestUrl with top-page URL context.
    let messageHandler = null;
    listeners.message({ type: "manifestUrl", url: videoUrl, playerType: "hls.js" }, { tab: { id: tabId, url: "https://www.febbox.com/share/fixture" }, frameId: 5 }, (r) => { messageHandler = r; });
    await new Promise((r) => setTimeout(r, 10));
    void messageHandler;

    const state = bg.getState(tabId);
    assert.equal(state.audioStreams.length, 1, "extensionless audio proxy must be captured onHeadersReceived");
    assert.equal(state.audioStreams[0].headers.referer, iframeUrl);
    assert.equal(state.videos[0].headers.referer, iframeUrl, "manifestUrl must not overwrite real iframe Referer");

    const payload = await bg.buildPayload({ id: tabId, url: "https://www.febbox.com/share/fixture", title: "Test" }, videoUrl, { action: "play" });
    const cand = payload.candidates[0];
    assert.equal(cand.headers.Referer, iframeUrl);
    assert.equal(cand.audioUrl, audioUrl);
    assert.equal(cand.audioHeaders.Referer, iframeUrl);
    assert.equal(String(cand.headers.Cookie || "").includes("feb_sess"), false, "page cookies must not leak onto cross-origin hls.shegu.net");
    assert.equal(String(cand.headers.Cookie || "").includes("cdn_tok"), true, "candidate origin cookies should attach");
    assert.equal(String(cand.audioHeaders.Cookie || "").includes("feb_sess"), false, "page cookies must not leak onto cross-origin audio");
  });

  it("keeps a split-audio pair when a video-only manifest is promoted to hls-master", async () => {
    const { bg, listeners } = createHarness();
    const tabId = 94;
    const videoUrl = "https://cdn.example.test/show/master.m3u8";
    const variantUrl = "https://cdn.example.test/show/variant.m3u8";
    const audioUrl = "https://cdn.example.test/show/audio.m3u8";
    const headers = {
      Referer: "https://player.example.test/embed/1",
      Origin: "https://player.example.test",
      "User-Agent": "Mozilla/5.0 TestBrowser/158",
    };
    const MASTER = "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=1280x720\n" +
      variantUrl + "\n";
    const VARIANT = "#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\nseg0.ts\n#EXT-X-ENDLIST\n";
    const response = (body, status = 200) => ({
      ok: status >= 200 && status < 300,
      status,
      headers: new Headers({ "content-type": "application/vnd.apple.mpegurl" }),
      body: null,
      text: async () => body,
    });
    bg.fetch = async (url) => {
      if (url === videoUrl) return response(MASTER);
      if (url === variantUrl) return response(VARIANT);
      return response("", 206);
    };

    const state = bg.getState(tabId);
    state.requestHeaders.set(videoUrl, headers);
    bg.addVideo(tabId, videoUrl, { classification: "hls", headers, frameId: 5 });
    bg.addAudioStream(tabId, audioUrl, { frameId: 5, headers });
    assert.equal(bg.getState(tabId).videos[0].audioUrl, audioUrl, "capture must pair the audio sibling");

    listeners.headersReceived({
      tabId,
      url: videoUrl,
      frameId: 5,
      statusCode: 200,
      responseHeaders: [{ name: "content-type", value: "application/vnd.apple.mpegurl" }],
    });

    let video = null;
    for (let attempt = 0; attempt < 60; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      video = bg.getState(tabId).videos.find((v) => v.url.split("?")[0] === videoUrl);
      if (video && video.kind === "hls-master" && video.manifestInfo) break;
    }
    assert.ok(video, "the captured video must remain in state");
    assert.equal(video.kind, "hls-master");
    assert.equal(video.manifestInfo.isMuxed, false);
    assert.equal(video.manifestInfo.hasAudio, false);
    assert.equal(video.audioUrl, audioUrl, "video-only master promotion must keep the pair");

    const payload = await bg.buildPayload(
      { id: tabId, url: "https://www.febbox.com/share/fixture", title: "Test" },
      videoUrl,
      { action: "play" },
    );
    const candidate = payload.candidates.find((c) => c.url === videoUrl);
    assert.ok(candidate, "the promoted master candidate must be in the payload");
    assert.equal(candidate.audioUrl, audioUrl);
    assert.equal(candidate.audioHeaders.Referer, headers.Referer);
  });

  it("does not re-fetch a signed manifest on capture", async () => {
    const { bg, listeners } = createHarness();
    const tabId = 95;
    const videoUrl = "https://hls.shegu.net/m3u8_proxy/video/40123557/dv1942975/video_4k_hdr.m3u8?KEY2=1796219594&sign=v";
    const requestHeaders = {
      accept: "*/*",
      referer: "https://www.febbox.com/share/fixture",
      origin: "https://www.febbox.com",
      "user-agent": "Mozilla/5.0 RealBrowser/158",
    };
    const state = bg.getState(tabId);
    state.page.url = "https://www.febbox.com/share/fixture";
    state.requestHeaders.set(videoUrl, requestHeaders);
    let fetchCalls = 0;
    bg.fetch = async () => {
      fetchCalls += 1;
      return { ok: false, status: 403, text: async () => "" };
    };

    listeners.headersReceived({
      tabId,
      url: videoUrl,
      frameId: 5,
      statusCode: 200,
      responseHeaders: [{ name: "content-type", value: "application/vnd.apple.mpegurl" }],
    });
    await new Promise((resolve) => setTimeout(resolve, 20));

    assert.equal(fetchCalls, 0, "a signed manifest must not be fetched again at capture time");
    assert.equal(state.videos.length, 1, "the captured candidate must still be recorded");
  });

  it("passes the captured user-agent to a non-signed manifest verification", async () => {
    const { bg, listeners } = createHarness();
    const tabId = 97;
    const videoUrl = "https://cdn.example.test/show/master.m3u8";
    const variantUrl = "https://cdn.example.test/show/variant.m3u8";
    const requestHeaders = {
      accept: "*/*",
      referer: "https://player.example.test/embed/1",
      origin: "https://player.example.test",
      "user-agent": "Mozilla/5.0 RealBrowser/158",
    };
    const state = bg.getState(tabId);
    state.requestHeaders.set(videoUrl, requestHeaders);
    const seen = [];
    const response = (body, status = 200) => ({
      ok: status >= 200 && status < 300,
      status,
      headers: new Headers({ "content-type": "application/vnd.apple.mpegurl" }),
      body: null,
      text: async () => body,
    });
    bg.fetch = async (url, init = {}) => {
      seen.push((init.headers && init.headers["User-Agent"]) || "");
      if (url === videoUrl) return response("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000000\n" + variantUrl + "\n");
      if (url === variantUrl) return response("#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\nseg0.ts\n#EXT-X-ENDLIST\n");
      return response("", 206);
    };

    listeners.headersReceived({
      tabId,
      url: videoUrl,
      frameId: 5,
      statusCode: 200,
      responseHeaders: [{ name: "content-type", value: "application/vnd.apple.mpegurl" }],
    });
    for (let attempt = 0; attempt < 60 && seen.length === 0; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    assert.ok(seen.length > 0, "a non-signed manifest still gets verified at capture time");
    assert.equal(seen[0], "Mozilla/5.0 RealBrowser/158",
      "the captured lower-case user-agent header must reach the probe");
  });

  it("pairs a late hls-audio-only capture with a promoted video-only master", async () => {
    const { bg, listeners } = createHarness();
    const tabId = 98;
    const videoUrl = "https://cdn.example.test/show/master.m3u8";
    const variantUrl = "https://cdn.example.test/show/variant.m3u8";
    const audioUrl = "https://cdn.example.test/show/audio.m3u8";
    const headers = {
      Referer: "https://player.example.test/embed/1",
      Origin: "https://player.example.test",
      "User-Agent": "Mozilla/5.0 TestBrowser/158",
    };
    const response = (body, status = 200) => ({
      ok: status >= 200 && status < 300,
      status,
      headers: new Headers({ "content-type": "application/vnd.apple.mpegurl" }),
      body: null,
      text: async () => body,
    });
    bg.fetch = async (url) => {
      if (url === videoUrl) {
        return response("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=1280x720\n" + variantUrl + "\n");
      }
      if (url === variantUrl) return response("#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\nseg0.ts\n#EXT-X-ENDLIST\n");
      return response("", 206);
    };

    const state = bg.getState(tabId);
    state.requestHeaders.set(videoUrl, headers);
    bg.addVideo(tabId, videoUrl, { classification: "hls", headers, frameId: 5 });
    listeners.headersReceived({
      tabId,
      url: videoUrl,
      frameId: 5,
      statusCode: 200,
      responseHeaders: [{ name: "content-type", value: "application/vnd.apple.mpegurl" }],
    });
    let video = null;
    for (let attempt = 0; attempt < 60; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      video = state.videos.find((v) => v.url.split("?")[0] === videoUrl);
      if (video && video.kind === "hls-master" && video.playUrl && video.manifestInfo) break;
    }
    assert.ok(video && video.kind === "hls-master", "the video-only manifest must be promoted first");
    assert.equal(video.audioUrl, null);
    // promoteToMaster() is the path that sets playUrl; emulate the promotion
    // state the old `!v.playUrl` pairing guard skipped.
    video.playUrl = variantUrl;

    // The audio playlist only shows up after the promotion.
    bg.addAudioStream(tabId, audioUrl, { frameId: 5, headers });
    assert.equal(bg.getState(tabId).videos[0].audioUrl, audioUrl,
      "a promoted video-only master must still accept its late split-audio pair");
  });

  it("gives fallback video candidates origin cookies when split audio fills the pool", async () => {
    const { bg } = createHarness({
      cookiesByUrl: {
        "https://cdn.example.test": [{ name: "cdn_tok", value: "cdn-only" }],
        "https://other.example.test": [{ name: "other_tok", value: "other-only" }],
      },
    });
    const tabId = 99;
    const headers = {
      Referer: "https://player.example.test/embed/1",
      Origin: "https://player.example.test",
      "User-Agent": "Mozilla/5.0 TestBrowser/158",
    };
    const state = bg.getState(tabId);
    state.page.url = "https://www.febbox.com/share/fixture";
    state.videos = [
      { url: "https://cdn.example.test/a/video.m3u8", kind: "hls-video-only", score: 900, time: Date.now(), headers: { ...headers }, frameId: 5 },
      { url: "https://other.example.test/b/video.m3u8", kind: "hls-media", score: 100, time: Date.now(), headers: { ...headers }, frameId: 5 },
    ];
    state.audioStreams = [
      { url: "https://cdn.example.test/a/audio-en.m3u8", kind: "hls-audio-only", score: 200, time: Date.now(), headers: { ...headers } },
      { url: "https://cdn.example.test/a/audio-de.m3u8", kind: "hls-audio-only", score: 150, time: Date.now(), headers: { ...headers } },
    ];

    const payload = await bg.buildPayload(
      { id: tabId, url: "https://www.febbox.com/share/fixture", title: "Fallback cookie test" },
      "https://cdn.example.test/a/video.m3u8",
      { action: "play" },
    );

    assert.ok(payload.candidates.length >= 4, "probe race keeps the selected video, two audio tracks and the fallback");
    const fallback = payload.candidates.find((c) => c.url === "https://other.example.test/b/video.m3u8");
    assert.ok(fallback, "the fallback video must still be offered");
    assert.equal(String(fallback.headers.Cookie || "").includes("other_tok"), true,
      "the fallback video keeps its own origin cookies even behind two audio candidates");
    assert.equal(String(fallback.headers.Cookie || "").includes("cdn_tok"), false);
  });

  it("does not fabricate an unverified siblingAudioUrl for signed video_4k_hdr manifests", async () => {
    const { bg } = createHarness({
      executeScript: async () => [{ frameId: 5, result: [] }],
    });
    const tabId = 92;
    const videoUrl = "https://hls.shegu.net/m3u8_proxy/video/40123557/dv1942975/video_4k_hdr.m3u8?KEY2=1796219594&sign=v";
    await bg.ensureAudioRecovery(tabId, videoUrl, { referer: "https://www.febbox.com/" }, 5);
    assert.equal(bg.getState(tabId).audioStreams.length, 0, "must not invent an unverified signed /m3u8_proxy/audio/... URL");
  });

  it("preserves capitalized headers in httpHeaderObject", () => {
    const { bg } = createHarness();
    const out = bg.httpHeaderObject({
      Referer: "https://player.febbox.test/embed/1",
      Origin: "https://player.febbox.test",
      "User-Agent": "UA",
      Cookie: "c=1",
    });
    assert.equal(out.Referer, "https://player.febbox.test/embed/1");
    assert.equal(out.Origin, "https://player.febbox.test");
    assert.equal(out["User-Agent"], "UA");
    assert.equal(out.Cookie, "c=1");
  });

  it("queries iframe getVideoState when retrying a 403 launch from an iframe player", async () => {
    const oldUrl = "https://hls.shegu.net/m3u8_proxy/video/1/video.m3u8?KEY2=1796219594&sign=old";
    const freshUrl = "https://hls.shegu.net/m3u8_proxy/video/1/video.m3u8?KEY2=1796219999&sign=fresh";
    const audioUrl = "https://hls.shegu.net/m3u8_proxy/video/1/audio_128.m3u8?KEY2=1796219999&sign=aud";
    const iframeHeaders = {
      accept: "*/*",
      Referer: "https://player.febbox.test/embed/1",
      Origin: "https://player.febbox.test",
      "User-Agent": "Mozilla/5.0 TestBrowser/158",
    };

    const { bg, ports } = createHarness({
      tabSendMessage: async (_tabId, msg, opts) => {
        if (msg.type === "getVideoState") {
          // Frame 0 (and unframed sendMessage) only sees the empty top page.
          if (!opts || opts.frameId === 0) return { videos: [] };
          if (opts.frameId === 5) return { videos: [{ url: freshUrl, currentTime: 42, duration: 3600 }] };
        }
        return null;
      },
      launchEvents: (msg) => {
        const first = msg.intent.candidates[0];
        if (first && first.url === oldUrl) {
          return [
            { event: "planned", primary: { url: first.url, kind: first.kind }, fallbackCount: 0, reasons: [] },
            { event: "started", pid: 1001 },
            { event: "failed", code: "PLAN_NO_FRAME", reason: "mpv exited before playback mpv stderr: [curl] HTTP error 403", stderrTail: ["[curl] HTTP error 403"] },
          ];
        }
        return [
          { event: "planned", primary: { url: first.url, kind: first.kind }, fallbackCount: 0, reasons: [] },
          { event: "started", pid: 1002 },
          { event: "first-frame", ms: 200 },
        ];
      },
    });

    const tabId = 93;
    bg.getState(tabId).frameResources.set(5, [{ type: "manifest", url: oldUrl }]);
    const result = await bg.launchPlanDispatch({
      action: "play",
      tabId,
      pageUrl: "https://www.febbox.com/share/fixture",
      url: oldUrl,
      candidates: [{
        url: oldUrl,
        kind: "hls-video-only",
        frameId: 5,
        headers: iframeHeaders,
        audioUrl,
        audioHeaders: iframeHeaders,
        capturedAt: Date.now(),
        score: 3000,
      }],
    });
    assert.equal(result.ok, true);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(ports.length, 2, "403 must trigger retryWithLiveCandidate using iframe frameId 5");
    const retried = ports[1].posted[0].intent.candidates[0];
    assert.equal(retried.url, freshUrl);
    assert.equal(retried.kind, "hls-video-only");
    assert.equal(retried.audioUrl, audioUrl);
    assert.equal(retried.headers.Referer, "https://player.febbox.test/embed/1");
  });

  it("stitches cross-frame audio only when the graph score clears 35", () => {
    const { bg } = createHarness();
    const tabId = 120;
    const state = bg.getState(tabId);
    state.page.selectedAudioTrack = { language: "en-US" };
    const video = {
      url: "https://cdn.example.test/show/ep1/master.m3u8",
      kind: "hls-video-only",
      frameId: 5,
      headers: {},
      score: 1000,
    };
    state.audioStreams = [
      {
        url: "https://cdn.example.test/show/ep1/audio/en.m3u8",
        kind: "hls-audio-only", frameId: 9, audioTrack: { language: "en" },
        score: 100, headers: {},
      },
      {
        url: "https://cdn.example.test/other/audio.m3u8",
        kind: "hls-audio-only", frameId: 9, audioTrack: { language: "ja" },
        score: 900, headers: {},
      },
    ];

    const best = bg.bestAudioForVideo(state, video, { language: "en-US" });
    assert.equal(best.url, "https://cdn.example.test/show/ep1/audio/en.m3u8",
      "the shared path plus selected language must beat a higher-scored wrong-language dub");

    state.page.selectedAudioTrack = null;
    const bare = bg.bestAudioForVideo(state, video, null);
    assert.equal(bare, null,
      "without language evidence a cross-frame prefix score of 20 is below the 35 threshold");
  });

  it("records iframe origin, parent, active video and audio language in the frame graph", async () => {
    const { bg, listeners } = createHarness();
    const tabId = 121;
    await new Promise((resolve) => {
      listeners.message({
        type: "tracks",
        page: { title: "Embed", url: "https://player.example.test/embed/9" },
        videos: [{
          src: "https://cdn.example.test/show/a.m3u8",
          currentTime: 12,
          duration: 60,
          paused: false,
          audioLang: "en-US",
        }],
        tracks: [{ src: "https://cdn.example.test/show/en.vtt", srclang: "en", label: "English" }],
        nowPlaying: { audioLang: "en-US", paused: false, currentTime: 12 },
      }, { tab: { id: tabId, url: "https://www.example.test/watch" }, frameId: 9 }, resolve);
    });
    const node = bg.getState(tabId).frameGraph.get("9");
    assert.ok(node);
    assert.equal(node.origin, "https://player.example.test");
    assert.equal(node.parentFrameId, 0);
    assert.equal(node.activeVideo.url, "https://cdn.example.test/show/a.m3u8");
    assert.equal(node.audioTrack.language, "en-US");
    assert.equal(node.tracks[0].language, "en");

    // webRequest still names the origin and parent when no content script can
    // run inside the player frame.
    listeners.beforeRequest({
      tabId,
      url: "https://cdn.example.test/show/a.m3u8?token=1",
      frameId: 10,
      parentFrameId: 0,
      documentUrl: "https://embed.example.test/player",
    });
    const requestNode = bg.getState(tabId).frameGraph.get("10");
    assert.equal(requestNode.origin, "https://embed.example.test");
    assert.equal(requestNode.parentFrameId, 0);
  });

  it("waits a bounded 300 ms for a first-click audio pairing when the pool is empty", async () => {
    const videoUrl = "https://hls.shegu.net/m3u8_proxy/video/1/video_4k_hdr.m3u8";
    const audioUrl = "https://hls.shegu.net/m3u8_proxy/audio/1/video_4k_hdr.m3u8";
    // Recovery finds the audio sibling 120 ms after the click: inside the
    // window, but far enough that a fire-and-forget recovery would miss it.
    const { bg } = createHarness({
      executeScript: () => new Promise((resolve) => setTimeout(() => resolve([]), 120)),
    });
    const tabId = 122;
    const state = bg.getState(tabId);
    state.page.url = "https://www.febbox.com/share/fixture";
    state.videos = [{
      url: videoUrl,
      kind: "hls-video-only",
      score: 900,
      time: Date.now(),
      headers: { Referer: "https://player.febbox.test/embed/1" },
      frameId: 5,
    }];
    state.audioStreams = [];

    const payload = await bg.buildPayload(
      { id: tabId, url: "https://www.febbox.com/share/fixture", title: "First click" },
      videoUrl,
      { action: "play" },
    );

    assert.equal(payload.audioUrl, audioUrl,
      "the first click must carry the audio sibling recovered inside the 300 ms window");
  });

  it("does not hold a first click longer than 300 ms when audio recovery hangs", async () => {
    const videoUrl = "https://hls.shegu.net/m3u8_proxy/video/1/video_4k_hdr.m3u8";
    const { bg } = createHarness({
      // A frame that never answers: the click must not wait for it.
      executeScript: () => new Promise(() => {}),
    });
    const tabId = 123;
    const state = bg.getState(tabId);
    state.page.url = "https://www.febbox.com/share/fixture";
    state.videos = [{
      url: videoUrl,
      kind: "hls-video-only",
      score: 900,
      time: Date.now(),
      headers: { Referer: "https://player.febbox.test/embed/1" },
      frameId: 5,
    }];
    state.audioStreams = [];

    const startedAt = Date.now();
    const payload = await bg.buildPayload(
      { id: tabId, url: "https://www.febbox.com/share/fixture", title: "Hung recovery" },
      videoUrl,
      { action: "play" },
    );
    const elapsed = Date.now() - startedAt;

    assert.ok(elapsed < 1500, `a hung audio recovery must not stall the click (took ${elapsed} ms)`);
    assert.equal(payload.url, videoUrl);
  });

  it("pairs a DASH or progressive video candidate with its audio sibling on the first pass", async () => {
    const pageUrl = "https://www.example.test/watch";
    const videoUrl = "https://cdn.example.test/dash/video.mpd";
    const audioUrl = "https://cdn.example.test/dash/audio.m4a";
    const headers = { Referer: pageUrl, Origin: "https://www.example.test" };
    const { bg } = createHarness();
    const tabId = 131;
    const state = bg.getState(tabId);
    state.page.url = pageUrl;
    state.videos = [{
      url: videoUrl, kind: "dash", score: 800, time: Date.now(), headers, frameId: 4,
    }];
    state.audioStreams = [{
      url: audioUrl, kind: "hls-audio-only", score: 100, time: Date.now(), headers, frameId: 4,
    }];

    const scored = bg.legacyScoreStreamCandidate(
      videoUrl, headers, tabId, state.videos, state.audioStreams, 4);
    assert.equal(scored.audioUrl, audioUrl, "a scored DASH capture must keep its audio sibling");

    const payload = await bg.buildPayload(
      { id: tabId, url: pageUrl, title: "DASH split" }, videoUrl, { action: "play" });
    assert.equal(payload.candidates[0].kind, "dash");
    assert.equal(payload.candidates[0].audioUrl, audioUrl);
    assert.equal(payload.audioUrl, audioUrl);

    const message = bg.buildLaunchPlanMessage(payload);
    assert.equal(message.intent.candidates[0].audioUrl, audioUrl,
      "the paired audio must reach the host plan, not only the thin payload");
  });

  it("still awaits a bounded audio recovery when the pool holds an unmatched entry", async () => {
    const videoUrl = "https://hls.shegu.net/m3u8_proxy/video/1/video_4k_hdr.m3u8";
    const audioUrl = "https://hls.shegu.net/m3u8_proxy/audio/1/video_4k_hdr.m3u8";
    const { bg } = createHarness({
      executeScript: () => new Promise((resolve) =>
        setTimeout(() => resolve([{ frameId: 5, result: [audioUrl] }]), 120)),
    });
    const tabId = 132;
    const state = bg.getState(tabId);
    state.page.url = "https://www.febbox.com/share/fixture";
    state.videos = [{
      url: videoUrl,
      kind: "hls-video-only",
      score: 900,
      time: Date.now(),
      headers: { Referer: "https://player.febbox.test/embed/1" },
      frameId: 5,
    }];
    // A stale sibling from another frame and host: bestAudioForVideo rejects it,
    // and its mere presence used to skip the 300 ms first-click wait entirely.
    state.audioStreams = [{
      url: "https://stale.example.test/audio/old.m3u8",
      kind: "hls-audio-only",
      score: 100,
      time: Date.now(),
      headers: {},
      frameId: 9,
    }];

    const payload = await bg.buildPayload(
      { id: tabId, url: "https://www.febbox.com/share/fixture", title: "Stale pool" },
      videoUrl,
      { action: "play" },
    );

    assert.equal(payload.audioUrl, audioUrl,
      "an unmatched pool entry must not skip the first-click recovery wait");
  });

  it("pairs extensionless Content-Type streams and preserves language/name/isVideoOnly", async () => {
    const pageUrl = "https://www.example.test/watch";
    const videoUrl = "https://cdn.example.test/media/stream-v";
    const audioUrl = "https://cdn.example.test/media/stream-a";
    const headers = { Referer: pageUrl, Origin: "https://www.example.test" };
    const { bg } = createHarness();
    const tabId = 133;
    const state = bg.getState(tabId);
    state.page.url = pageUrl;

    bg.addVideo(tabId, audioUrl, {
      headers,
      responseHeaders: { "content-type": "audio/mp4" },
      frameId: 3,
    });
    bg.addVideo(tabId, videoUrl, {
      headers,
      responseHeaders: { "content-type": "video/mp4" },
      frameId: 3,
      language: "en",
      name: "1080p",
      isVideoOnly: true,
    });

    assert.equal(state.audioStreams.length, 1);
    assert.equal(state.videos.length, 1);
    assert.equal(state.videos[0].kind, "progressive");
    assert.equal(state.videos[0].audioUrl, audioUrl);

    const payload = await bg.buildPayload(
      { id: tabId, url: pageUrl, title: "Extensionless split" }, videoUrl, { action: "play" });
    assert.equal(payload.audioUrl, audioUrl);
    assert.equal(payload.candidates[0].language, "en");
    assert.equal(payload.candidates[0].name, "1080p");
    assert.equal(payload.candidates[0].isVideoOnly, true);

    const message = bg.buildLaunchPlanMessage(payload);
    assert.equal(message.intent.candidates[0].audioUrl, audioUrl);
    assert.equal(message.intent.candidates[0].language, "en");
    assert.equal(message.intent.candidates[0].name, "1080p");
    assert.equal(message.intent.candidates[0].isVideoOnly, true);
  });

  it("pairs late-arriving audio onto an extensionless Content-Type video without losing kind", () => {
    const pageUrl = "https://www.example.test/watch";
    const videoUrl = "https://cdn.example.test/media/stream-v";
    const audioUrl = "https://cdn.example.test/media/stream-a";
    const headers = { Referer: pageUrl, Origin: "https://www.example.test" };
    const { bg } = createHarness();
    const tabId = 134;
    bg.getState(tabId).page.url = pageUrl;

    bg.addVideo(tabId, videoUrl, {
      headers,
      response: { status: 200, headers: { "content-type": "video/mp4" } },
      responseHeaders: { "content-type": "video/mp4" },
      frameId: 3,
    });
    assert.equal(bg.getState(tabId).videos[0].kind, "progressive");
    assert.equal(bg.getState(tabId).videos[0].audioUrl, null);

    bg.addVideo(tabId, audioUrl, {
      headers,
      responseHeaders: { "content-type": "audio/mp4" },
      frameId: 3,
    });
    const pairedVideo = bg.getState(tabId).videos[0];
    assert.equal(pairedVideo.kind, "progressive");
    assert.equal(pairedVideo.audioUrl, audioUrl);
  });
});
