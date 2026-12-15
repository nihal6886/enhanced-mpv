"use strict";

// Click-path latency regression locks (Commit 4, F9-F12):
//  1. launch() must await sessionRestorePromise BEFORE any content-script
//     probe (the probe's getVideoState depends on the state the restore
//     installs; awaiting it later was a stale-state race).
//  2. buildPayload must serve repeat cookie lookups from the 5 s cookieTtlCache
//     instead of calling chrome.cookies.getAll (getDomainCookies) per build.
//
// Harness style mirrors extension-thin-host.test.js: background.js is executed
// in a vm sandbox with a minimal chrome stub. A Date subclass provides the
// fake clock so the cookie TTL can be expired deterministically.

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const os = require("node:os");
const { attachPlannedSubtitles, launchThin } = require("../index");

const COOKIE_TTL_MS = 5000; // mirrors COOKIE_CACHE_TTL_MS in background.js

function createBackgroundHarness({ deferSessionRestore = false } = {}) {
  const code = fs.readFileSync(
    path.join(__dirname, "..", "..", "browser-extension", "background.js"), "utf8");

  const clock = { now: Date.now() };
  class FakeDate extends Date {
    static now() { return clock.now; }
  }

  const tabMessages = [];
  const cookieGetAllCalls = [];
  const nativeCalls = [];

  const noop = () => {};
  const emptyListener = { addListener: noop };

  let resolveSessionGet = null;
  const sessionGetResult = deferSessionRestore
    ? new Promise((resolve) => { resolveSessionGet = resolve; })
    : Promise.resolve({});

  const chrome = {
    runtime: {
      id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      lastError: null,
      onMessage: emptyListener,
      onInstalled: emptyListener,
      onStartup: emptyListener,
      sendMessage: async () => ({ ok: true }),
      sendNativeMessage: (_host, payload, cb) => {
        nativeCalls.push(payload);
        const reply = { ok: true, error: null, code: "OK", pid: 4242 };
        if (typeof cb === "function") { cb(reply); return undefined; }
        return Promise.resolve(reply);
      },
      connectNative: () => {
        const listeners = [];
        return {
          onMessage: { addListener: (fn) => listeners.push(fn) },
          onDisconnect: { addListener: noop },
          postMessage: () => {
            setTimeout(() => {
              for (const fn of listeners) {
                fn({ event: "planned", primary: null, fallbackCount: 0, reasons: [] });
                fn({ event: "started", pid: 4242 });
              }
            }, 0);
          },
          disconnect: noop,
        };
      },
    },
    webRequest: {
      onBeforeRequest: emptyListener,
      onBeforeSendHeaders: emptyListener,
      onHeadersReceived: emptyListener,
    },
    contextMenus: { onClicked: emptyListener, removeAll: noop, create: noop },
    commands: { onCommand: emptyListener },
    tabs: {
      onRemoved: emptyListener,
      onUpdated: emptyListener,
      query: async () => [],
      get: async () => null,
      sendMessage: async (tabId, msg) => {
        tabMessages.push({ tabId, msg });
        if (msg && msg.type === "getVideoState") {
          return { videos: [{ url: "https://cdn.example.com/v.mp4", currentTime: 5, duration: 30 }] };
        }
        return null;
      },
    },
    action: {
      onClicked: emptyListener,
      setBadgeBackgroundColor: noop,
      setBadgeTextColor: noop,
      setBadgeText: noop,
    },
    storage: {
      session: {
        get: () => sessionGetResult,
        set: async () => {},
        remove: async () => {},
      },
      local: { get: async () => ({}), set: async () => {}, remove: async () => {} },
      sync: { get: async () => ({ extension: { videoQuality: "best" } }) },
    },
    cookies: {
      getAll: async ({ url }) => {
        cookieGetAllCalls.push(url);
        return [{ name: "sid", value: "abc123" }];
      },
    },
    notifications: { create: async () => {} },
    scripting: { executeScript: async () => [] },
  };

  const sandbox = {
    chrome,
    navigator: { userAgent: "test-agent" },
    URL,
    Date: FakeDate,
    AbortController,
    AbortSignal,
    fetch: async () => { throw new Error("Unexpected fetch in click-latency test"); },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    console: { log: noop, warn: noop, error: noop },
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(
    fs.readFileSync(path.join(__dirname, "..", "..", "browser-extension", "shared", "launch-status.js"), "utf8"),
    sandbox, { filename: "launch-status.js" });
  vm.runInContext(code, sandbox, { filename: "background.js" });

  return { bg: sandbox, clock, tabMessages, cookieGetAllCalls, nativeCalls, resolveSessionGet };
}

describe("click-path latency regression locks", () => {
  it("launch() awaits sessionRestorePromise before any content-script probe", async () => {
    const h = createBackgroundHarness({ deferSessionRestore: true });
    const tab = { id: 7, url: "https://example.com/watch", title: "Test" };

    const launched = h.bg.launch(tab, tab.url, "play", {});
    // While the session restore is pending, launch() must be parked at its
    // first statement: no TAKEOVER_PAUSE and no getVideoState probe may run.
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(h.tabMessages.length, 0,
      "launch() must not touch the tab before sessionRestorePromise resolves");

    h.resolveSessionGet({});
    const out = await launched;

    const types = h.tabMessages.map((entry) => entry.msg && entry.msg.type);
    assert.ok(!types.includes("TAKEOVER_PAUSE"), "an unverified launch must leave the browser playing");
    assert.ok(types.includes("getVideoState"), "content-script probe must run after restore resolves");
    assert.equal(out.result.ok, true, `launch should succeed, got ${out.result && out.result.error}`);
  });

  it("getDomainCookies is called <= 3 times per buildPayload with a warm TTL cache", async () => {
    const h = createBackgroundHarness();
    const tab = { id: 8, url: "https://example.com/watch?v=1", title: "Test" };

    // Cold cache: the page-URL lookup is the single getDomainCookies call.
    await h.bg.buildPayload(tab, tab.url, { action: "play" });
    assert.equal(h.cookieGetAllCalls.length, 1,
      "cold cache: exactly one cookie lookup for the page URL");

    // Warm TTL cache: repeat builds for the same page must not look up again.
    await h.bg.buildPayload(tab, tab.url, { action: "play" });
    await h.bg.buildPayload(tab, tab.url, { action: "play" });
    assert.ok(h.cookieGetAllCalls.length <= 3,
      `getDomainCookies ran ${h.cookieGetAllCalls.length} times across 3 builds, expected <= 3`);
    assert.equal(h.cookieGetAllCalls.length, 1,
      "warm cache must serve repeat builds without another chrome.cookies.getAll");

    // Advance the fake clock past the TTL: the next build re-fetches exactly once.
    h.clock.now += COOKIE_TTL_MS + 1;
    await h.bg.buildPayload(tab, tab.url, { action: "play" });
    assert.equal(h.cookieGetAllCalls.length, 2, "an expired TTL entry must re-fetch exactly once");
  });

  it("attaches six subtitles in two pool rounds instead of six serial round trips", async () => {
    let started = 0;
    let inFlight = 0;
    let peak = 0;
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    // Fake pipe: every sub-add blocks until release(), so the pool fills its
    // lanes deterministically instead of relying on 15 ms timer gaps.
    const ipc = async (cmd) => {
      if (cmd[0] !== "sub-add") return { data: "no" };
      inFlight += 1;
      started += 1;
      if (inFlight > peak) peak = inFlight;
      await gate;
      inFlight -= 1;
      return { error: "success", data: null };
    };
    const subs = Array.from({ length: 6 }, (_, i) => ({
      url: `https://cdn.example.test/subs/${i}.vtt`,
      language: "en",
      label: "Web subtitle",
    }));
    const materialize = async ({ subtitles }) => [
      `/tmp/${subtitles[0].url.split("/").pop()}.srt`,
    ];
    const pending = attachPlannedSubtitles({ headers: {} }, subs, { write() {} },
      { sendIpc: ipc, materializeSubtitles: materialize });

    // Give the pool a few turns to fill. A serial loop would only start one.
    for (let i = 0; i < 20 && started < 4; i += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal(peak, 4, "the pool must keep four sub-add calls in flight");
    assert.equal(started, 4, "four attachments must start before the first completes");

    release();
    const attached = await pending;
    assert.equal(attached.length, 6, "every materialized subtitle must attach");
    assert.equal(started, 6, "the remaining two attachments must run after a lane frees");
  });

  it("waits for file-loaded before sub-add when sidecars miss the 1500 ms budget", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "enhanced-mpv-late-sub-"));
    const sidecar = path.join(dir, "web-late.en.srt");
    fs.writeFileSync(sidecar, "1\n00:00:00,000 --> 00:00:01,000\nhello\n", "utf8");
    const startedAt = Date.now();
    let loaded = false;
    let loadedAt = 0;
    const commands = [];
    let spawnArgs = [];
    const loadTimer = setTimeout(() => {
      loaded = true;
      loadedAt = Date.now();
    }, 2400);
    const deps = {
      registryFile: path.join(dir, "players.json"),
      lockTimeoutMs: 500,
      retireTimeoutMs: 0,
      readConfig: () => ({ launchMode: "replace" }),
      resolveLaunchSource: async () => ({
        playUrl: "https://cdn.example.test/video.mp4",
        audioUrl: null,
        headersPayload: {},
        title: "Late subtitles",
        duration: 10,
        useYtdl: false,
        cacheHit: true,
        inFlightWaited: false,
      }),
      findMpv: () => "C:/mpv/mpv.exe",
      spawn: (_bin, args) => { spawnArgs = args; return { pid: 7002, unref() {} }; },
      isProcessAlive: () => false,
      processLooksLikeMpv: () => false,
      sendIpc: async (command) => {
        commands.push({ command, at: Date.now() });
        if (command[0] === "get_property" && command[1] === "idle-active") {
          return { error: "success", data: !loaded };
        }
        if (command[0] === "get_property" && command[1] === "playlist") {
          return { error: "success", data: [{ id: 1, filename: "https://cdn.example.test/video.mp4", playing: loaded }] };
        }
        if (command[0] === "get_property" && command[1] === "time-pos") {
          return { error: "success", data: loaded ? 0 : null };
        }
        return { error: "success", data: null };
      },
      // 2000 ms is past the 1500 ms budget, so the player spawns without
      // --sub-file and the sidecar has to travel over IPC after the file is open.
      materializeSubtitles: () => new Promise((resolve) => {
        setTimeout(() => resolve([sidecar]), 2000);
      }),
    };

    try {
      const res = await launchThin({
        action: "launch",
        url: "https://example.com/watch",
        subtitles: [{ url: "https://cdn.example.test/en.vtt", language: "en", label: "English" }],
      }, deps);
      assert.equal(res.ok, true);
      assert.ok(!spawnArgs.some((arg) => arg.startsWith("--sub-file=")),
        "a sidecar that misses the budget must not reach the command line");

      for (let i = 0; i < 150 && !commands.some((entry) => entry.command[0] === "sub-add"); i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      const subAdd = commands.find((entry) => entry.command[0] === "sub-add");
      assert.ok(subAdd, "the late sidecar must still attach");
      assert.equal(subAdd.command[3], "en", "the .en.srt filename must supply the language");
      assert.equal(subAdd.command[4], "en", "the filename language must also become the track title");
      assert.ok(loadedAt > startedAt, "the fake player must report file-loaded after launch");
      assert.ok(subAdd.at >= loadedAt,
        `sub-add fired at ${subAdd.at - startedAt} ms, before file-loaded at ${loadedAt - startedAt} ms`);
    } finally {
      clearTimeout(loadTimer);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("bounds the thin launch's subtitle wait and still spawns when a sidecar host is slow", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "enhanced-mpv-click-"));
    let cacheOptions = null;
    let spawns = 0;
    let materializeStarted = false;
    const subtitles = [{ url: "https://cdn.example.test/en.vtt", language: "en", label: "English" }];
    const deps = {
      registryFile: path.join(dir, "players.json"),
      lockTimeoutMs: 500,
      retireTimeoutMs: 0,
      readConfig: () => ({ launchMode: "replace" }),
      resolveLaunchSource: async (_msg, options) => {
        cacheOptions = options;
        return {
          playUrl: "https://cdn.example.test/video.mp4",
          audioUrl: null,
          headersPayload: {},
          title: "Test Video",
          duration: 10,
          useYtdl: false,
          cacheHit: true,
          inFlightWaited: false,
        };
      },
      findMpv: () => "C:/mpv/mpv.exe",
      spawn: () => { spawns += 1; return { pid: 7000, unref() {} }; },
      isProcessAlive: () => false,
      processLooksLikeMpv: () => false,
      sendIpc: async () => ({ error: "success", data: null }),
      // A slow sidecar host: 600 ms is still inside the budget, but the spawn
      // must never wait longer than the bounded race for it.
      materializeSubtitles: () => {
        materializeStarted = true;
        return new Promise((resolve) => setTimeout(() => resolve([]), 600));
      },
    };

    const startedAt = Date.now();
    const res = await launchThin({ action: "launch", url: "https://example.com/watch", subtitles }, deps);
    const elapsed = Date.now() - startedAt;

    assert.equal(res.ok, true);
    assert.equal(spawns, 1);
    assert.equal(materializeStarted, true, "subtitles are still fetched before the spawn");
    assert.equal(cacheOptions && cacheOptions.inFlightWaitMs, 1500,
      "a running prewarm worker must not add its full 20 s wait to a click");
    assert.ok(elapsed < 2000, `the spawn must stay bounded by the subtitle budget (took ${elapsed} ms)`);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("ranks the preferred language into the 3-track thin slice and passes --sub-file on spawn", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "enhanced-mpv-thin-subs-"));
    const seen = [];
    const files = {};
    let spawns = 0;
    let spawnArgs = null;
    const subtitles = [
      { url: "https://cdn.example.test/subs/fr.vtt", language: "fr", label: "French" },
      { url: "https://cdn.example.test/subs/es.vtt", language: "es", label: "Spanish" },
      { url: "https://cdn.example.test/subs/de.vtt", language: "de", label: "German" },
      { url: "https://cdn.example.test/subs/en.vtt", language: "en", label: "English" },
    ];
    const deps = {
      registryFile: path.join(dir, "players.json"),
      lockTimeoutMs: 500,
      retireTimeoutMs: 0,
      readConfig: () => ({ launchMode: "replace", subtitleLangs: "en,en-US,en-GB" }),
      resolveLaunchSource: async () => ({
        playUrl: "https://cdn.example.test/video.mp4",
        audioUrl: null,
        headersPayload: {},
        title: "Thin subtitles",
        duration: 10,
        useYtdl: false,
        cacheHit: true,
        inFlightWaited: false,
      }),
      findMpv: () => "C:/mpv/mpv.exe",
      spawn: (_bin, args) => {
        spawns += 1;
        spawnArgs = args;
        return { pid: 7003, unref() {} };
      },
      isProcessAlive: () => false,
      processLooksLikeMpv: () => false,
      sendIpc: async () => ({ error: "success", data: null }),
      materializeSubtitles: async ({ subtitles: requested }) => {
        for (const sub of requested) seen.push(sub.language);
        // 500 ms is inside the budget: the sidecars must reach the command line,
        // because a one-shot launch exits the host right after its reply.
        await new Promise((resolve) => setTimeout(resolve, 500));
        return requested.map((sub) => {
          const file = path.join(dir, "web-" + sub.language + ".srt");
          fs.writeFileSync(file, "1\n00:00:00,000 --> 00:00:01,000\nhello\n", "utf8");
          files[sub.language] = file;
          return file;
        });
      },
    };

    try {
      const startedAt = Date.now();
      const res = await launchThin({ action: "launch", url: "https://example.com/watch", subtitles }, deps);
      const elapsed = Date.now() - startedAt;

      assert.equal(res.ok, true);
      assert.equal(spawns, 1);
      assert.deepEqual(seen, ["en", "fr", "es"],
        "the preferred language must be first and the slice capped at three");
      const subFileArgs = spawnArgs.filter((arg) => arg.startsWith("--sub-file="));
      assert.equal(subFileArgs.length, 3, "every materialized sidecar must ride the command line");
      assert.ok(subFileArgs.includes("--sub-file=" + files.en),
        "English must be one of the attached sidecars");
      assert.ok(elapsed >= 450, `the launch must wait for the sidecars (took ${elapsed} ms)`);
      assert.ok(elapsed < 2000, `the launch must not sit out the full budget (took ${elapsed} ms)`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("falls back to ytdl_hook when every warm-cache caption download fails on non-YouTube pages", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "enhanced-mpv-warm-subs-fail-"));
    let spawnArgs = null;
    const page = "https://player.example.test/watch";
    const deps = {
      registryFile: path.join(dir, "players.json"),
      lockTimeoutMs: 500,
      retireTimeoutMs: 0,
      readConfig: () => ({ launchMode: "replace", subtitleLangs: "en,en-US,en-GB" }),
      resolveLaunchSource: async () => ({
        videoId: "jNQXAC9IVRw",
        playUrl: "https://cdn.example.test/video.mp4",
        audioUrl: null,
        headersPayload: {},
        title: "Warm hit",
        duration: 19,
        subtitles: [{ url: "https://cdn.example.test/subs/en.vtt", language: "en", name: "English" }],
        useYtdl: false,
        cacheHit: true,
        inFlightWaited: false,
      }),
      findMpv: () => "C:/mpv/mpv.exe",
      spawn: (_bin, args) => {
        spawnArgs = args;
        return { pid: 7010, unref() {} };
      },
      isProcessAlive: () => false,
      processLooksLikeMpv: () => false,
      sendIpc: async () => ({ error: "success", data: null }),
      materializeSubtitles: async () => [],
    };

    try {
      const res = await launchThin({ action: "launch", url: page }, deps);
      assert.equal(res.ok, true);
      assert.ok(spawnArgs.includes("--ytdl=yes"), "captions must come from ytdl_hook when sidecars failed");
      assert.equal(spawnArgs[spawnArgs.length - 1], page, "mpv must be handed the page URL, not the direct media URL");
      assert.ok(!spawnArgs.some((arg) => arg.startsWith("--sub-file=")));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
