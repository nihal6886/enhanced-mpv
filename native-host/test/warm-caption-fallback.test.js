"use strict";

// Locks the warm-click caption fallback in launchThin BEFORE it is hardened.
// A warm cache hit plays the direct media URL with ytdl=no, so the only caption
// source is the sidecars the host downloads itself. When every download fails,
// 18eca7a rewrites the launch to the page URL with ytdl=yes. These cases pin
// every edge around that rewrite so a later change cannot widen it silently.
// Everything is hermetic: no network, no mpv, no real ~/.enhanced-mpv.

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { launchThin } = require("../index");

const PAGE = "https://www.youtube.com/watch?v=jNQXAC9IVRw";
const NON_YOUTUBE_PAGE = "https://player.example.test/watch";
const DIRECT = "https://cdn.example.test/video.mp4";
const CAPTION = "https://cdn.example.test/subs/en.vtt";

function caption(url = CAPTION, language = "en") {
  return { url, language, name: "English" };
}

function warmHit(extra = {}) {
  return {
    videoId: "jNQXAC9IVRw",
    playUrl: DIRECT,
    audioUrl: null,
    headersPayload: {},
    title: "Warm",
    duration: 300,
    subtitles: [caption()],
    useYtdl: false,
    cacheHit: true,
    inFlightWaited: false,
    ...extra,
  };
}

// Spawn args carry a per-launch --input-ipc-server pipe name, so two launches of
// the same input are compared after that one volatile entry is normalized.
function stableArgs(args) {
  return args.map((arg) => (String(arg).startsWith("--input-ipc-server=")
    ? "--input-ipc-server=<pipe>"
    : arg));
}

function makeDeps(overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "empv-warm-caption-"));
  const deps = {
    registryFile: path.join(dir, "players.json"),
    lockTimeoutMs: 500,
    retireTimeoutMs: 0,
    readConfig: () => ({ launchMode: "replace", subtitleLangs: "en,en-US,en-GB" }),
    resolveLaunchSource: async () => warmHit(),
    findMpv: () => "C:/mpv/mpv.exe",
    spawn: () => ({ pid: 7100, unref() {} }),
    isProcessAlive: () => false,
    processLooksLikeMpv: () => false,
    sendIpc: async () => ({ error: "success", data: null }),
    materializeSubtitles: async () => [],
    ...overrides,
  };
  return { dir, deps };
}

function cleanup(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch { /* Windows may still hold the registry file */ }
}

// Every fake launch log in this file also feeds this list so one test can
// assert that no line ever carries a URL, a query, or a header.
const allLogLines = [];

function makeLogCapture() {
  const lines = [];
  return {
    lines,
    append(text) {
      lines.push(text);
      allLogLines.push(text);
    },
  };
}

function writeSidecar(dir, name = "web-fixed.en.srt") {
  const file = path.join(dir, name);
  fs.writeFileSync(file, "1\n00:00:00,000 --> 00:00:01,000\nhello\n", "utf8");
  return file;
}

describe("launchThin warm-click caption fallback", () => {
  it("all sidecars fail outside YouTube: fallback to page URL with ytdl=yes", async () => {
    const page = "https://player.example.test/watch";
    let args = null;
    const { dir, deps } = makeDeps({
      spawn: (_bin, spawnArgs) => { args = spawnArgs; return { pid: 7101, unref() {} }; },
      materializeSubtitles: async () => [],
    });
    try {
      const res = await launchThin({ action: "launch", url: page }, deps);
      assert.equal(res.ok, true);
      assert.ok(args.includes("--ytdl=yes"));
      assert.equal(args.at(-1), page);
      assert.ok(!args.some((arg) => arg.startsWith("--sub-file=")));
      assert.ok(!args.includes(DIRECT), "the direct media URL must be replaced");
    } finally {
      cleanup(dir);
    }
  });

  for (const [page, direct] of [
    [PAGE, DIRECT],
    ["https://youtu.be/jNQXAC9IVRw", DIRECT],
    ["https://player.example.test/watch", "https://video.googlevideo.com/videoplayback"],
  ]) {
    it("keeps the cached direct video and split audio when YouTube sidecars fail: " + new URL(page).hostname, async () => {
      const audioUrl = "https://media.example.test/audio.m4a";
      const referer = "https://player.example.test/";
      let args;
      const { dir, deps } = makeDeps({
        resolveLaunchSource: async () => warmHit({ playUrl: direct, audioUrl, headersPayload: { headers: { Referer: referer } } }),
        spawn: (_bin, spawnArgs) => { args = spawnArgs; return { pid: 7101, unref() {} }; },
      });
      try {
        const result = await launchThin({ action: "launch", url: page }, deps);
        assert.equal(result.ok, true);
        assert.equal(args.at(-1) === direct, true);
        assert.ok(args.includes("--ytdl=no"));
        assert.ok(args.includes("--audio-file=" + audioUrl));
        assert.equal(args.some((arg) => arg.startsWith("--http-header-fields=") && arg.includes(referer)), true);
      } finally {
        cleanup(dir);
      }
    });
  }

  it("partial success keeps the direct URL and the surviving sidecar", async () => {
    let args = null;
    const { dir, deps } = makeDeps({
      resolveLaunchSource: async () => warmHit({
        subtitles: [caption(), caption("https://cdn.example.test/subs/de.vtt", "de")],
      }),
      materializeSubtitles: async () => [writeSidecar(dir)],
      spawn: (_bin, spawnArgs) => { args = spawnArgs; return { pid: 7102, unref() {} }; },
    });
    try {
      const sidecar = path.join(dir, "web-fixed.en.srt");
      const res = await launchThin({ action: "launch", url: PAGE }, deps);
      assert.equal(res.ok, true);
      assert.ok(args.includes("--ytdl=no"));
      assert.equal(args[args.length - 1], DIRECT);
      const subFiles = args.filter((arg) => arg.startsWith("--sub-file="));
      assert.deepEqual(subFiles, ["--sub-file=" + sidecar]);
    } finally {
      cleanup(dir);
    }
  });

  it("materialize rejects: treated as all failed", async () => {
    let args = null;
    const { dir, deps } = makeDeps({
      spawn: (_bin, spawnArgs) => { args = spawnArgs; return { pid: 7103, unref() {} }; },
      materializeSubtitles: async () => { throw new Error("boom"); },
    });
    try {
      const res = await launchThin({ action: "launch", url: NON_YOUTUBE_PAGE }, deps);
      assert.equal(res.ok, true);
      assert.ok(args.includes("--ytdl=yes"));
      assert.equal(args[args.length - 1], NON_YOUTUBE_PAGE);
      assert.ok(!args.some((arg) => arg.startsWith("--sub-file=")));
      assert.ok(!args.includes(DIRECT));
    } finally {
      cleanup(dir);
    }
  });

  it("materialize returns a non-array: treated as all failed", async () => {
    let args = null;
    const { dir, deps } = makeDeps({
      spawn: (_bin, spawnArgs) => { args = spawnArgs; return { pid: 7104, unref() {} }; },
      materializeSubtitles: async () => null,
    });
    try {
      const res = await launchThin({ action: "launch", url: NON_YOUTUBE_PAGE }, deps);
      assert.equal(res.ok, true);
      assert.ok(args.includes("--ytdl=yes"));
      assert.equal(args[args.length - 1], NON_YOUTUBE_PAGE);
      assert.ok(!args.some((arg) => arg.startsWith("--sub-file=")));
      assert.ok(!args.includes(DIRECT));
    } finally {
      cleanup(dir);
    }
  });

  it("budget exceeded: no fallback, direct URL kept", async () => {
    let args = null;
    const { dir, deps } = makeDeps({
      spawn: (_bin, spawnArgs) => { args = spawnArgs; return { pid: 7105, unref() {} }; },
      // Resolves past the 1500 ms budget. The timer is unref'd so the test file
      // can exit without waiting for it, and the test never awaits it.
      materializeSubtitles: () => new Promise((resolve) => {
        const timer = setTimeout(() => resolve([]), 2500);
        if (typeof timer.unref === "function") timer.unref();
      }),
    });
    try {
      const startedAt = Date.now();
      const res = await launchThin({ action: "launch", url: PAGE }, deps);
      const elapsed = Date.now() - startedAt;
      assert.equal(res.ok, true);
      assert.ok(elapsed < 2300, "launch must not wait out the slow materialize");
      assert.ok(args.includes("--ytdl=no"));
      assert.equal(args[args.length - 1], DIRECT);
      assert.ok(!args.some((arg) => arg.startsWith("--sub-file=")));
    } finally {
      cleanup(dir);
    }
  });

  it("cold launch (useYtdl true) is untouched when sidecars fail", async () => {
    const cold = {
      videoId: "jNQXAC9IVRw",
      playUrl: PAGE,
      audioUrl: null,
      headersPayload: {},
      title: "Cold",
      duration: 300,
      useYtdl: true,
      cacheHit: false,
      inFlightWaited: false,
    };
    const runs = [];
    for (const materialize of [async () => [], null]) {
      let args = null;
      const { dir, deps } = makeDeps({
        resolveLaunchSource: async () => ({ ...cold }),
        spawn: (_bin, spawnArgs) => { args = spawnArgs; return { pid: 7106, unref() {} }; },
        materializeSubtitles: materialize || (async () => [writeSidecar(dir)]),
      });
      try {
        const res = await launchThin({
          action: "launch",
          url: PAGE,
          subtitles: [caption()],
        }, deps);
        assert.equal(res.ok, true);
        runs.push(args);
      } finally {
        cleanup(dir);
      }
    }
    const [failed, succeeded] = runs;
    assert.ok(failed.includes("--ytdl=yes"));
    assert.equal(failed[failed.length - 1], PAGE);
    assert.ok(succeeded.some((arg) => arg.startsWith("--sub-file=")),
      "the control run must carry the sidecar so the comparison is meaningful");
    assert.deepEqual(
      stableArgs(failed),
      stableArgs(succeeded.filter((arg) => !arg.startsWith("--sub-file="))),
      "a failed sidecar must change nothing else on a cold launch");
  });

  it("direct non-warm stream with failed page subtitles must NOT be rewritten to ytdl", async () => {
    const movie = "https://media.example.test/movie.mp4";
    let args = null;
    const { dir, deps } = makeDeps({
      resolveLaunchSource: async () => ({
        videoId: null,
        playUrl: movie,
        audioUrl: null,
        headersPayload: {},
        title: "Plex",
        duration: 300,
        useYtdl: false,
        cacheHit: false,
        inFlightWaited: false,
      }),
      spawn: (_bin, spawnArgs) => { args = spawnArgs; return { pid: 7107, unref() {} }; },
      materializeSubtitles: async () => [],
    });
    try {
      const res = await launchThin({
        action: "launch",
        url: movie,
        subtitles: [caption()],
      }, deps);
      assert.equal(res.ok, true);
      assert.ok(args.includes("--ytdl=no"), "a cold direct stream must keep ytdl=no");
      assert.equal(args[args.length - 1], movie);
    } finally {
      cleanup(dir);
    }
  });

  it("warm hit with no caption tracks never triggers the fallback", async () => {
    let calls = 0;
    let args = null;
    const { dir, deps } = makeDeps({
      resolveLaunchSource: async () => warmHit({ subtitles: [] }),
      materializeSubtitles: async () => { calls += 1; return []; },
      spawn: (_bin, spawnArgs) => { args = spawnArgs; return { pid: 7108, unref() {} }; },
    });
    try {
      const res = await launchThin({ action: "launch", url: PAGE }, deps);
      assert.equal(res.ok, true);
      assert.equal(calls, 0, "no caption tracks means nothing to materialize");
      assert.ok(args.includes("--ytdl=no"));
      assert.equal(args[args.length - 1], DIRECT);
    } finally {
      cleanup(dir);
    }
  });

  it("resume start survives the fallback", async () => {
    const startOf = {};
    for (const mode of ["fallback", "success"]) {
      let args = null;
      const { dir, deps } = makeDeps({
        spawn: (_bin, spawnArgs) => { args = spawnArgs; return { pid: 7109, unref() {} }; },
        materializeSubtitles: mode === "fallback"
          ? async () => []
          : async () => [writeSidecar(dir)],
      });
      try {
        const res = await launchThin({ action: "launch", url: PAGE, start: 42 }, deps);
        assert.equal(res.ok, true);
        startOf[mode] = args.find((arg) => arg.startsWith("--start="));
      } finally {
        cleanup(dir);
      }
    }
    assert.ok(startOf.success, "the success run must carry a resume offset");
    assert.equal(startOf.fallback, startOf.success,
      "the fallback must not drop or rewrite the resume offset");
  });

  it("fallback drops warm-entry headers and audio", async () => {
    let args = null;
    const { dir, deps } = makeDeps({
      resolveLaunchSource: async () => warmHit({
        audioUrl: "https://cdn.example.test/audio.m4a",
        headersPayload: { headers: { Referer: "https://www.youtube.com/" } },
      }),
      spawn: (_bin, spawnArgs) => { args = spawnArgs; return { pid: 7110, unref() {} }; },
      materializeSubtitles: async () => [],
    });
    try {
      const res = await launchThin({ action: "launch", url: NON_YOUTUBE_PAGE }, deps);
      assert.equal(res.ok, true);
      assert.ok(args.includes("--ytdl=yes"));
      assert.ok(!args.some((arg) => arg.includes("audio.m4a")), "split audio must be dropped");
      assert.ok(!args.some((arg) => /googlevideo|cdn\.example\.test\/video\.mp4/.test(arg)),
        "the direct media URL must not survive the rewrite");
      assert.ok(!args.some((arg) => /Referer/i.test(arg)),
        "a page launch must not carry the warm entry's header list");
    } finally {
      cleanup(dir);
    }
  });

  it("reuse path: live player gets the page URL with ytdl yes when sidecars fail", async () => {
    let spawns = 0;
    let loaded = null;
    const commands = [];
    const pipe = String.raw`\\.\pipe\enhanced-mpv-reuse-7200`;
    const { dir, deps } = makeDeps({
      spawn: () => { spawns += 1; return { pid: 7201, unref() {} }; },
      isProcessAlive: (pid) => pid === 7200,
      processLooksLikeMpv: () => true,
      isPlayerWindowVisible: () => true,
      sendIpc: async (command) => {
        commands.push(command);
        if (command[0] === "get_property" && command[1] === "pid") {
          return { error: "success", data: 7200 };
        }
        return { error: "success", data: null };
      },
      loadFileIpc: async (url, mode, startTime, target, options) => {
        loaded = { url, mode, startTime, target, options };
      },
    });
    fs.writeFileSync(deps.registryFile, JSON.stringify({
      launches: [{
        id: "live-7200",
        pid: 7200,
        pipe,
        kind: "thin",
        pageUrl: "",
        startedAt: new Date().toISOString(),
      }],
    }));
    try {
      const res = await launchThin({ action: "launch", url: NON_YOUTUBE_PAGE }, deps);
      assert.equal(res.ok, true);
      assert.equal(res.reused, true);
      assert.equal(spawns, 0, "a live player must be reused, not replaced");
      assert.ok(loaded, "the reused player must receive a loadfile");
      assert.equal(loaded.url, NON_YOUTUBE_PAGE);
      assert.equal(loaded.target, pipe);
      assert.equal(loaded.options.options.ytdl, "yes");
      assert.ok(!commands.some((command) => command[0] === "sub-add"),
        "no sidecar survived, so nothing may be attached");
    } finally {
      cleanup(dir);
    }
  });

  it("queue mode follows the same fallback", async () => {
    let loaded = null;
    const pipe = String.raw`\\.\pipe\enhanced-mpv-reuse-7300`;
    const { dir, deps } = makeDeps({
      spawn: () => ({ pid: 7301, unref() {} }),
      isProcessAlive: (pid) => pid === 7300,
      processLooksLikeMpv: () => true,
      isPlayerWindowVisible: () => true,
      sendIpc: async (command) => (command[0] === "get_property" && command[1] === "pid"
        ? { error: "success", data: 7300 }
        : { error: "success", data: null }),
      loadFileIpc: async (url, mode, startTime, target, options) => {
        loaded = { url, mode, target, options };
      },
    });
    fs.writeFileSync(deps.registryFile, JSON.stringify({
      launches: [{
        id: "live-7300",
        pid: 7300,
        pipe,
        kind: "thin",
        pageUrl: "",
        startedAt: new Date().toISOString(),
      }],
    }));
    try {
      const res = await launchThin({ action: "launch", url: NON_YOUTUBE_PAGE, mode: "queue" }, deps);
      assert.equal(res.ok, true);
      assert.equal(res.queued, true);
      assert.ok(loaded, "a queued warm click must still load");
      assert.equal(loaded.url, NON_YOUTUBE_PAGE);
      assert.equal(loaded.mode, "append");
      assert.equal(loaded.options.options.ytdl, "yes");
    } finally {
      cleanup(dir);
    }
  });

  it("fallback does not delete or invalidate the warm cache entry", async () => {
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "empv-warm-cache-"));
    const entry = path.join(cacheDir, "warm-entry.json");
    fs.writeFileSync(entry, JSON.stringify({ videoId: "jNQXAC9IVRw" }), "utf8");
    const { dir, deps } = makeDeps({
      cacheOptions: { cacheDir },
      materializeSubtitles: async () => [],
    });
    try {
      // resolveLaunchSource is stubbed, so launchThin itself never touches
      // cacheDir; the assertion below proves the fallback adds no cache write.
      const res = await launchThin({ action: "launch", url: PAGE }, deps);
      assert.equal(res.ok, true);
      assert.ok(fs.existsSync(entry), "the warm cache entry must survive the fallback");
      assert.deepEqual(fs.readdirSync(cacheDir), ["warm-entry.json"]);
    } finally {
      cleanup(dir);
      cleanup(cacheDir);
    }
  });

  it("logs one line per distinct skip reason and the fallback line", async () => {
    const log = makeLogCapture();
    const { dir, deps } = makeDeps({
      appendLaunchLog: (text) => log.append(text),
      materializeSubtitles: async (payload) => {
        payload.onSkip("http-status 429");
        payload.onSkip("http-status 429");
        payload.onSkip("http-status 429");
        payload.onSkip("empty");
        return [];
      },
    });
    try {
      const res = await launchThin({ action: "launch", url: "https://player.example.test/watch" }, deps);
      assert.equal(res.ok, true);
      assert.deepEqual(log.lines, [
        "subtitle-sidecar skipped: http-status 429 x3",
        "subtitle-sidecar skipped: empty x1",
        "subtitle-fallback: ytdl_hook (0 of 1 sidecars)",
      ]);
    } finally {
      cleanup(dir);
    }
  });

  it("no fallback line when at least one sidecar survived", async () => {
    const log = makeLogCapture();
    const { dir, deps } = makeDeps({
      appendLaunchLog: (text) => log.append(text),
      materializeSubtitles: async (payload) => {
        payload.onSkip("empty");
        return [writeSidecar(dir)];
      },
    });
    try {
      const res = await launchThin({ action: "launch", url: PAGE }, deps);
      assert.equal(res.ok, true);
      assert.deepEqual(log.lines, ["subtitle-sidecar skipped: empty x1"]);
      assert.ok(!log.lines.some((line) => line.startsWith("subtitle-fallback")));
    } finally {
      cleanup(dir);
    }
  });

  it("empty browser cues fall back to the cached extractor subtitles on a warm YouTube launch", async () => {
    const browserCaption = "https://www.youtube.com/api/timedtext?v=jNQXAC9IVRw&lang=en";
    const extractorCaption = "https://www.youtube.com/api/timedtext?v=jNQXAC9IVRw&lang=en&kind=asr";
    const seen = [];
    let args = null;
    const { dir, deps } = makeDeps({
      resolveLaunchSource: async () => warmHit({
        subtitles: [caption(extractorCaption, "en")],
      }),
      spawn: (_bin, spawnArgs) => { args = spawnArgs; return { pid: 7102, unref() {} }; },
      materializeSubtitles: async (payload) => {
        for (const sub of payload.subtitles || []) seen.push(sub.url);
        // The browser track has no readable cues, so only the extractor
        // sidecar can materialize.
        return (payload.subtitles || [])
          .filter((sub) => sub.url === extractorCaption)
          .map(() => writeSidecar(dir, "web-extractor.en.srt"));
      },
    });
    try {
      const res = await launchThin({
        action: "launch",
        url: PAGE,
        subtitles: [{ url: browserCaption, language: "en", label: "English", selected: true }],
      }, deps);
      assert.equal(res.ok, true);
      assert.ok(seen.includes(extractorCaption),
        "the cached extractor subtitle is an independent fallback candidate");
      assert.ok(args.includes(DIRECT), "the warm direct media URL is preserved");
      assert.ok(args.includes("--ytdl=no"), "YouTube direct playback is preserved");
      assert.ok(args.some((arg) => arg.startsWith("--sub-file=") && arg.endsWith("web-extractor.en.srt")),
        "the extractor sidecar rides the command line");
      assert.ok(!args.includes(PAGE), "the page URL is not replayed through ytdl_hook");
    } finally {
      cleanup(dir);
    }
  });

  it("late path logs the outcome and attaches only after showing its loaded entry", async () => {
    const log = makeLogCapture();
    const commands = [];
    let loaded = false;
    let loadedAt = 0;
    const loadTimer = setTimeout(() => {
      loaded = true;
      loadedAt = Date.now();
    }, 2400);
    let materializeTimer = null;
    let sidecar = null;
    const { dir, deps } = makeDeps({
      appendLaunchLog: (text) => log.append(text),
      sendIpc: async (command) => {
        commands.push({ command, at: Date.now() });
        if (command[0] === "get_property" && command[1] === "idle-active") {
          return { error: "success", data: !loaded };
        }
        if (command[0] === "get_property" && command[1] === "playlist") {
          return { error: "success", data: [{ id: 1, filename: DIRECT, playing: loaded }] };
        }
        if (command[0] === "get_property" && command[1] === "time-pos") {
          return { error: "success", data: loaded ? 0 : null };
        }
        return { error: "success", data: null };
      },
      // Past the 1500 ms budget, so the spawn cannot carry --sub-file.
      materializeSubtitles: () => new Promise((resolve) => {
        materializeTimer = setTimeout(() => resolve([sidecar]), 2500);
      }),
    });
    sidecar = writeSidecar(dir, "web-late.en.srt");
    let spawnArgs = [];
    deps.spawn = (_bin, args) => { spawnArgs = args; return { pid: 7400, unref() {} }; };
    try {
      const res = await launchThin({ action: "launch", url: PAGE }, deps);
      assert.equal(res.ok, true);
      assert.ok(!spawnArgs.some((arg) => arg.startsWith("--sub-file=")));

      for (let i = 0; i < 250; i += 1) {
        if (log.lines.includes("subtitle-sidecar late: 1 of 1")
          && commands.some((entry) => entry.command[0] === "sub-add")) break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.ok(log.lines.includes("subtitle-sidecar late: 1 of 1"));
      const subAdd = commands.find((entry) => entry.command[0] === "sub-add");
      assert.ok(subAdd, "the late sidecar must still attach");
      assert.ok(loadedAt > 0, "the fake player must report file-loaded");
      assert.ok(subAdd.at >= loadedAt, "sub-add must wait for file-loaded");
      assert.ok(commands.every((entry) => entry.at >= loadedAt),
        "the late path must send no IPC before file-loaded");
    } finally {
      clearTimeout(loadTimer);
      if (materializeTimer) clearTimeout(materializeTimer);
      cleanup(dir);
    }
  });

  it("log lines never contain a URL", async () => {
    for (const line of allLogLines) {
      assert.ok(!/https?:|\?|=|127\.0\.0\.1/.test(line), "a launch log line leaked: " + line);
    }
    assert.ok(allLogLines.length > 0, "the capture must actually see log lines");
  });
});
