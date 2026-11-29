"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");

function createBackgroundHarness({ videoState = null } = {}) {
  const file = path.join(__dirname, "..", "..", "browser-extension", "background.js");
  const code = fs.readFileSync(file, "utf8");

  const nativeCalls = [];
  const fetchCalls = [];
  const tabMessages = [];
  const onUpdatedListeners = [];
  const onMessageListeners = [];
  const sessionStore = {};
  const localStore = {};

  const noop = () => {};
  const emptyListener = { addListener: noop };

  const chrome = {
    runtime: {
      id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      lastError: null,
      onMessage: { addListener: (fn) => onMessageListeners.push(fn) },
      onInstalled: emptyListener,
      onStartup: emptyListener,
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
      onRemoved: emptyListener,
      onUpdated: { addListener: (fn) => onUpdatedListeners.push(fn) },
      query: async () => [],
      get: async () => null,
      sendMessage: async (tabId, msg) => {
        tabMessages.push({ tabId, msg });
        if (msg && msg.type === "getVideoState") {
          return videoState;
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
    URL,
    fetch: async (url, init) => {
      fetchCalls.push({ url, init });
      throw new Error("Unexpected HTTP fetch in thin-host mode: " + url);
    },
    AbortController,
    AbortSignal,
    setTimeout,
    clearTimeout,
    console: { log: noop, warn: noop, error: noop },
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: "background.js" });

  return {
    bg: sandbox,
    nativeCalls,
    fetchCalls,
    tabMessages,
    onUpdatedListeners,
    onMessageListeners,
  };
}

function createPopupHarness({
  launchResponse = { result: { ok: true } },
  startTime = 77.6,
  getStateResponse = { videos: [{ url: "https://www.youtube.com/watch?v=O8yWDJDyu70" }], subs: [] },
  tabScanResponse = null,
} = {}) {
  const file = path.join(__dirname, "..", "..", "browser-extension", "popup.js");
  const code = fs.readFileSync(file, "utf8");

  const runtimeMessages = [];
  const fetchCalls = [];
  const docListeners = {};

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
    return {
      id,
      hidden: false,
      disabled: false,
      checked: true,
      textContent: "",
      innerHTML: "",
      style: {},
      classList: makeClassList(),
      addEventListener: () => {},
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
  ]);
  elements.get("errorBox").hidden = true;

  const document = {
    visibilityState: "visible",
    getElementById: (id) => elements.get(id) || null,
    querySelector: (sel) => (sel === ".primary-actions" ? primaryActions : null),
    addEventListener: (ev, fn) => {
      docListeners[ev] = docListeners[ev] || [];
      docListeners[ev].push(fn);
    },
  };

  const chrome = {
    runtime: {
      id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      openOptionsPage: () => {},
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
        get: async () => ({}),
      },
    },
  };

  const sandbox = {
    chrome,
    document,
    window: { addEventListener: () => {}, matchMedia: () => ({ matches: true }) },
    navigator: { clipboard: { writeText: async () => {} } },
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
    fetchCalls,
    docListeners,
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

    const diagnostics = h.bg.buildDiagnostics(71);
    const text = JSON.stringify(diagnostics);
    const candidate = diagnostics.candidates[0];

    assert.equal(candidate.host, "media.example.test");
    assert.equal(candidate.pathShape, "/*/*.m3u8");
    assert.equal(JSON.stringify(candidate.queryParameterNames), JSON.stringify(["expire", "sig", "token"]));
    assert.equal(JSON.stringify(candidate.expiryTimestamps), JSON.stringify([1800000000000]));
    assert.equal(JSON.stringify(candidate.headerNames), JSON.stringify(["authorization", "content-type", "cookie", "referer", "set-cookie", "x-trace"]));
    assert.equal(candidate.status, 206);
    assert.equal(candidate.contentType, "application/vnd.apple.mpegurl");
    assert.ok(text.length < 50 * 1024);
    for (const secret of ["secret-token", "secret-signature", "session-secret", "Bearer secret", "trace-secret", "response-secret", "frame-secret"]) {
      assert.equal(text.includes(secret), false, `diagnostics leaked ${secret}`);
    }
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

  it("launches via sendNativeMessage without HTTP calls", { timeout: 60000 }, async () => {
    const h = createBackgroundHarness();
    const tab = { id: 12, url: "https://www.youtube.com/watch?v=O8yWDJDyu70", title: "Dubbed Video" };

    const out = await h.bg.launch(tab, tab.url, "play", { startTime: 42.9, duration: 300, startTimeSource: "executeScript" });
    assert.equal(out.result.ok, true);
    assert.equal(h.fetchCalls.length, 0);

    const launchCall = h.nativeCalls.find((c) => c.action === "launch");
    assert.ok(launchCall, "expected action: launch via sendNativeMessage");
    assert.equal(launchCall.url, tab.url);
    assert.equal(launchCall.start, 42);
    assert.equal(launchCall.mode, "play");

    const qOut = await h.bg.launch(tab, tab.url, "queue", { startTime: 0, duration: 300, startTimeSource: "executeScript" });
    assert.equal(qOut.result.ok, true);
    const queueLaunch = h.nativeCalls.filter((c) => c.action === "launch")[1];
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
    const nativePlayLaunch = h.nativeCalls.filter((c) => c.action === "launch")[2];
    assert.equal(nativePlayLaunch.start, 19);
  });

  it("reads tab currentTime via getVideoState when launch is called without startTime", { timeout: 60000 }, async () => {
    const h = createBackgroundHarness({
      videoState: { videos: [{ currentTime: 95.8, duration: 600, ended: false }] },
    });
    const tab = { id: 15, url: "https://www.youtube.com/watch?v=O8yWDJDyu70", title: "Shortcut" };

    const out = await h.bg.launch(tab, tab.url, "play");
    assert.equal(out.result.ok, true);
    const launchCall = h.nativeCalls.find((c) => c.action === "launch");
    assert.equal(launchCall.start, 95);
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
    assert.ok(events.indexOf("audioTrack") < events.indexOf("pauseFrame"), "audioTrack probe should start before pauseFrame finishes");
    assert.ok(events.indexOf("getState") < events.indexOf("pauseFrame"), "getState should start before pauseFrame finishes");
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
    assert.equal(p.elements.get("pageTitle").textContent, "Test");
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
