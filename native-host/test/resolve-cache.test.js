"use strict";

const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  EXPIRY_MARGIN_MS,
  DEFAULT_TTL_MS,
  EXTRACTOR_FAILURE_TTL_MS,
  EXTRACTOR_FAILURES_FILE,
  IN_FLIGHT_WAIT_MS,
  PREWARM_GENERIC_JOIN_MS,
  PREWARM_YOUTUBE_JOIN_MS,
  prewarmJoinMs,
  DEFAULT_YTDL_EXTRACTOR_ARGS,
  defaultCacheDir,
  sanitizeVideoId,
  extractVideoId,
  normalizePrewarmUrl,
  prewarmKey,
  waitForPrewarmEntry,
  cancelPrewarm,
  extractUrlExpiryMs,
  computeExpiresAt,
  isEntryValid,
  shouldInvalidateStatus,
  readExtractorFailures,
  isExtractorFailed,
  clearExtractorFailures,
  buildExtractorFallbackOrder,
  buildYtDlpArgs,
  parseYtDlpOutput,
  uniqueIpcPipe,
  computeStartSeconds,
  buildLaunchArgs,
  pruneCache,
  readEntry,
  writeEntry,
  deleteEntry,
  acquireLock,
  updateLock,
  releaseLock,
  hasActiveLock,
  prewarm,
  resolveWithYtDlp,
  resolveLaunchSource,
} = require("../resolve-cache");
const { handle, launchThin } = require("../index");
const { parseYtDlpVersionDate, checkYtDlpAge, collectReport } = require("../doctor");

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "enhanced-mpv-rcache-"));
}

describe("resolve-cache pure helpers", () => {
  it("computes OS-specific cache dirs and respects env override", () => {
    assert.equal(defaultCacheDir({ ENHANCED_MPV_CACHE_DIR: "C:\\custom\\cache" }, "win32"), "C:\\custom\\cache");
    assert.equal(
      defaultCacheDir({ LOCALAPPDATA: "C:\\Users\\A\\AppData\\Local" }, "win32", "C:\\Users\\A", "C:\\Temp"),
      path.join("C:\\Users\\A\\AppData\\Local", "enhanced-mpv", "resolve-cache")
    );
    assert.equal(
      defaultCacheDir({}, "darwin", "/Users/a", "/tmp"),
      path.join("/Users/a", "Library", "Caches", "enhanced-mpv", "resolve-cache")
    );
    assert.equal(
      defaultCacheDir({ XDG_CACHE_HOME: "/xdg" }, "linux", "/home/a", "/tmp"),
      path.join("/xdg", "enhanced-mpv", "resolve-cache")
    );
  });

  it("extracts and sanitizes YouTube video ids", () => {
    assert.equal(extractVideoId("https://www.youtube.com/watch?v=jNQXAC9IVRw"), "jNQXAC9IVRw");
    assert.equal(extractVideoId("https://youtu.be/O8yWDJDyu70?t=12"), "O8yWDJDyu70");
    assert.equal(extractVideoId("https://www.youtube.com/shorts/abcDEF_12-3"), "abcDEF_12-3");
    assert.equal(extractVideoId("https://example.com/video.m3u8"), null);
    assert.equal(sanitizeVideoId("../evil"), null);
    assert.equal(sanitizeVideoId("ok_id-123"), "ok_id-123");
  });

  it("extracts expire parameter from video and audio URLs with safety margin", () => {
    const now = 1_700_000_000_000;
    const vExpSec = Math.floor((now + 2 * 3600 * 1000) / 1000);
    const aExpSec = Math.floor((now + 1 * 3600 * 1000) / 1000);
    const vUrl = `https://rr1.googlevideo.com/videoplayback?expire=${vExpSec}&itag=248`;
    const aUrl = `https://rr2.googlevideo.com/videoplayback?expire=${aExpSec}&itag=251`;

    assert.equal(extractUrlExpiryMs(vUrl), vExpSec * 1000);
    assert.equal(
      computeExpiresAt([vUrl, aUrl], { now, ttlMs: DEFAULT_TTL_MS }),
      aExpSec * 1000 - EXPIRY_MARGIN_MS
    );

    const noExpire = computeExpiresAt(["https://example.com/a.mp4"], { now, fallbackTtlMs: 60000, ttlMs: DEFAULT_TTL_MS });
    assert.equal(noExpire, now + 60000);
  });

  it("parses yt-dlp -J split requested_formats and -g line output", () => {
    const jsonOut = JSON.stringify({
      id: "jNQXAC9IVRw",
      title: "Me at the zoo\n",
      duration: 19,
      http_headers: { "User-Agent": "UA/1.0", Accept: "*/*" },
      requested_formats: [
        { format_id: "242", vcodec: "vp9", acodec: "none", url: "https://v.googlevideo.com/v?expire=2000000000" },
        { format_id: "251", vcodec: "none", acodec: "opus", url: "https://a.googlevideo.com/a?expire=2000000000" },
      ],
    });
    const parsed = parseYtDlpOutput(jsonOut, "https://www.youtube.com/watch?v=jNQXAC9IVRw");
    assert.equal(parsed.videoId, "jNQXAC9IVRw");
    assert.equal(parsed.videoUrl, "https://v.googlevideo.com/v?expire=2000000000");
    assert.equal(parsed.audioUrl, "https://a.googlevideo.com/a?expire=2000000000");
    assert.equal(parsed.headers["User-Agent"], "UA/1.0");
    assert.equal(parsed.title, "Me at the zoo");

    const linesOut = parseYtDlpOutput(
      "https://v.googlevideo.com/v\nhttps://a.googlevideo.com/a\n",
      "https://www.youtube.com/watch?v=jNQXAC9IVRw"
    );
    assert.equal(linesOut.videoUrl, "https://v.googlevideo.com/v");
    assert.equal(linesOut.audioUrl, "https://a.googlevideo.com/a");
  });

  it("generates unique IPC pipe names per launch and never the fixed socket name", () => {
    const win1 = uniqueIpcPipe(4242, 0, "win32");
    const win2 = uniqueIpcPipe(4242, 1, "win32");
    assert.equal(win1, "\\\\.\\pipe\\enhanced-mpv-4242");
    assert.equal(win2, "\\\\.\\pipe\\enhanced-mpv-4242-1");
    assert.notEqual(win1, win2);
    assert.ok(!win1.includes("enhanced-mpv-socket"));

    const nix = uniqueIpcPipe(4242, 0, "linux", "/tmp");
    assert.equal(nix, path.join("/tmp", "enhanced-mpv-4242.sock"));
  });

  it("builds launch args with mpv-options, audio, headers, start time, and ytdl mode", () => {
    const hitArgs = buildLaunchArgs({
      playUrl: "https://v.googlevideo.com/video",
      audioUrl: "https://a.googlevideo.com/audio",
      headersPayload: { headers: { "User-Agent": "TestUA", Referer: "https://youtube.com/" } },
      title: "Sample",
      startTime: 42.9,
      duration: 200,
      useYtdl: false,
      ipcPipe: "\\\\.\\pipe\\enhanced-mpv-999",
    });
    assert.ok(hitArgs.includes("--input-ipc-server=\\\\.\\pipe\\enhanced-mpv-999"));
    assert.ok(hitArgs.includes("--ytdl=no"));
    assert.ok(hitArgs.includes("--audio-file=https://a.googlevideo.com/audio"));
    assert.ok(hitArgs.includes("--demuxer-lavf-o-append=allowed_extensions=ALL"));
    assert.ok(hitArgs.includes("--start=+42"));
    assert.ok(hitArgs.includes("--cache=yes"));
    assert.ok(hitArgs.some((a) => a.startsWith("--http-header-fields=") && a.includes("User-Agent: TestUA")));
    assert.equal(hitArgs[hitArgs.length - 1], "https://v.googlevideo.com/video");

    const missArgs = buildLaunchArgs({
      playUrl: "https://www.youtube.com/watch?v=jNQXAC9IVRw",
      useYtdl: true,
      ytdlExtractorArgs: DEFAULT_YTDL_EXTRACTOR_ARGS,
      cacheDir: path.join(os.tmpdir(), "enhanced-mpv-test-isolated-cache"),
      startTime: 10,
      ipcPipe: "\\\\.\\pipe\\enhanced-mpv-1000",
    });
    assert.ok(missArgs.includes("--ytdl=yes"));
    assert.ok(missArgs.includes("--start=+10"));
    assert.ok(missArgs.includes("--sub-auto=fuzzy"));
    assert.ok(missArgs.includes("--sid=auto"));
    assert.ok(missArgs.some((a) => a.startsWith("--slang=en")));
    const ytdlRaw = missArgs.find((a) => a.startsWith("--ytdl-raw-options="));
    assert.ok(ytdlRaw.includes("write-subs="));
    assert.ok(ytdlRaw.includes("write-auto-subs="));
    assert.ok(ytdlRaw.includes("sub-langs="));
    assert.ok(ytdlRaw.includes("player_client=default,web"));
    assert.ok(!missArgs.some((a) => a.startsWith("--audio-file=")));
    assert.equal(missArgs[missArgs.length - 1], "https://www.youtube.com/watch?v=jNQXAC9IVRw");

    assert.equal(computeStartSeconds(195, 200), 0);
    assert.equal(shouldInvalidateStatus(403), true);
    assert.equal(shouldInvalidateStatus(200), false);
    assert.equal(isEntryValid(null), false);
  });
});

describe("YouTube warm cache keeps the fast direct URL and its captions", () => {
  it("captures English caption tracks from the prewarm JSON dump", () => {
    const dump = JSON.stringify({
      id: "jNQXAC9IVRw",
      title: "T",
      duration: 10,
      requested_formats: [
        { url: "https://a.googlevideo.com/v?expire=2000000000", vcodec: "avc1", acodec: "none" },
        { url: "https://a.googlevideo.com/a?expire=2000000000", vcodec: "none", acodec: "mp4a" },
      ],
      automatic_captions: {
        en: [{ ext: "vtt", url: "https://www.youtube.com/api/timedtext?lang=en" }],
        de: [{ ext: "vtt", url: "https://www.youtube.com/api/timedtext?lang=de" }],
      },
    });
    const parsed = parseYtDlpOutput(dump, "https://www.youtube.com/watch?v=jNQXAC9IVRw");
    assert.equal(parsed.subtitles.length, 1);
    assert.equal(parsed.subtitles[0].language, "en");
    assert.equal(parsed.subtitles[0].url, "https://www.youtube.com/api/timedtext?lang=en");
  });

  it("replays the cached media URL and its captions instead of re-extracting the page", async () => {
    const cacheDir = makeTempDir();
    writeEntry("jNQXAC9IVRw", {
      videoUrl: "https://a.googlevideo.com/v?expire=2000000000",
      subtitles: [{ url: "https://www.youtube.com/api/timedtext?lang=en", language: "en" }],
    }, { cacheDir });

    const hit = await resolveLaunchSource({ url: "https://www.youtube.com/watch?v=jNQXAC9IVRw" }, { cacheDir });
    assert.equal(hit.cacheHit, true);
    assert.equal(hit.useYtdl, false);
    assert.equal(hit.playUrl, "https://a.googlevideo.com/v?expire=2000000000");
    assert.equal(hit.subtitles.length, 1);
  });
});

describe("resolve-cache disk persistence, locking, and launch resolution", () => {
  let cacheDir;

  beforeEach(() => {
    cacheDir = makeTempDir();
  });

  afterEach(() => {
    fs.rmSync(cacheDir, { recursive: true, force: true });
  });

  it("writes entries atomically, deletes expired entries, and enforces maxEntries", () => {
    const now = Date.now();
    const validExp = Math.floor((now + 3600 * 1000) / 1000);
    writeEntry("vid1", {
      videoUrl: `https://v.googlevideo.com/1?expire=${validExp}`,
      audioUrl: `https://a.googlevideo.com/1?expire=${validExp}`,
      headers: { "User-Agent": "UA" },
    }, { cacheDir, now: now - 3000, maxEntries: 2 });

    writeEntry("vid2", {
      videoUrl: `https://v.googlevideo.com/2?expire=${validExp}`,
    }, { cacheDir, now: now - 2000, maxEntries: 2 });

    writeEntry("vid3", {
      videoUrl: `https://v.googlevideo.com/3?expire=${validExp}`,
    }, { cacheDir, now: now - 1000, maxEntries: 2 });

    const files = fs.readdirSync(cacheDir);
    assert.ok(!files.some((f) => f.includes(".tmp.")));
    assert.equal(readEntry("vid1", { cacheDir, now }), null);
    assert.ok(readEntry("vid2", { cacheDir, now }));
    assert.ok(readEntry("vid3", { cacheDir, now }));

    const pastExp = Math.floor((now - 10000) / 1000);
    writeEntry("expiredVid", {
      videoUrl: `https://v.googlevideo.com/exp?expire=${pastExp}`,
    }, { cacheDir, now });
    assert.equal(readEntry("expiredVid", { cacheDir, now }), null);
    assert.equal(fs.existsSync(path.join(cacheDir, "expiredVid.json")), false);

    assert.equal(deleteEntry("vid2", { cacheDir }), true);
    assert.equal(readEntry("vid2", { cacheDir, now }), null);
  });

  it("keys extractor pages without colliding and rejects direct media", () => {
    assert.equal(prewarmKey("https://www.youtube.com/watch?v=jNQXAC9IVRw"), "jNQXAC9IVRw");
    const key = prewarmKey("https://vimeo.com/123456?utm_source=feed#t=4");
    assert.match(key, /^u_[a-f0-9]{40}$/);
    assert.equal(key, prewarmKey("https://www.vimeo.com/123456"));
    assert.notEqual(key, prewarmKey("https://vimeo.com/654321"));
    assert.equal(prewarmKey("https://media.test/movie.m3u8"), null);
    assert.equal(prewarmKey("https://example.com/watch"), null);
    assert.equal(prewarmKey("https://youtu.be/jNQXAC9IVRw"), "jNQXAC9IVRw");
    // A hashed key must stay a valid cache file name for sanitizeVideoId.
    assert.equal(sanitizeVideoId(key), key);
    assert.equal(normalizePrewarmUrl("https://www.Vimeo.com/123456?b=2&utm_x=1&a=1#top"),
      "https://vimeo.com/123456?a=1&b=2");
  });

  it("joins an in-flight generic prewarm instead of extracting twice", async () => {
    const pageUrl = "https://vimeo.com/123456";
    const key = prewarmKey(pageUrl);
    acquireLock(key, { state: "running", pid: process.pid, startedAt: Date.now() }, { cacheDir });
    let spawnCalls = 0;
    const second = await prewarm(pageUrl, {
      cacheDir,
      spawn: () => { spawnCalls += 1; return { pid: 1, unref() {} }; },
    });
    assert.equal(second.deduped, true);
    assert.equal(spawnCalls, 0);
    const joined = waitForPrewarmEntry(pageUrl, { cacheDir, inFlightWaitMs: 2000 });
    writeEntry(key, { videoUrl: "https://cdn.test/vimeo-123.mp4" }, { cacheDir });
    releaseLock(key, { cacheDir });
    const entry = await joined;
    assert.equal(entry.videoUrl, "https://cdn.test/vimeo-123.mp4");
  });

  it("cancels a prewarm worker and its yt-dlp child, releasing the lock", () => {
    const pageUrl = "https://vimeo.com/777";
    const key = prewarmKey(pageUrl);
    // The worker reports its own pid first and its yt-dlp child from onChild.
    const startedAt = Date.now();
    acquireLock(key, { state: "running", pid: 111, startedAt }, { cacheDir });
    updateLock(key, { state: "running", pid: 111, ytdlpPid: 222, startedAt }, { cacheDir });
    writeEntry(key, { videoUrl: "https://cdn.test/vimeo-777.mp4" }, { cacheDir });
    const killed = [];
    const out = cancelPrewarm(pageUrl, {
      cacheDir,
      invalidate: true,
      pidAliveFn: () => true,
      killPid: (pid) => { killed.push(pid); return true; },
    });
    assert.equal(out.cancelled, true);
    assert.equal(out.invalidated, true);
    assert.deepEqual(killed, [222, 111]);
    assert.equal(hasActiveLock(key, { cacheDir }), false);
    assert.equal(readEntry(key, { cacheDir }), null);
  });

  it("keeps a completed entry when a tab close only cancels the worker", () => {
    const pageUrl = "https://vimeo.com/888";
    const key = prewarmKey(pageUrl);
    writeEntry(key, { videoUrl: "https://cdn.test/vimeo-888.mp4" }, { cacheDir });
    const out = cancelPrewarm(pageUrl, { cacheDir, pidAliveFn: () => true, killPid: () => true });
    assert.equal(out.cancelled, false);
    assert.equal(out.invalidated, false);
    assert.ok(readEntry(key, { cacheDir }), "another tab may still use this entry");
  });

  it("cancels a stale worker lock without killing a reused pid", () => {
    const pageUrl = "https://vimeo.com/999";
    const key = prewarmKey(pageUrl);
    acquireLock(key, { state: "running", pid: 111, startedAt: Date.now() }, { cacheDir });
    const killed = [];
    const out = cancelPrewarm(pageUrl, {
      cacheDir,
      pidAliveFn: () => false,
      killPid: (pid) => { killed.push(pid); return true; },
    });
    assert.equal(out.cancelled, false);
    assert.deepEqual(killed, []);
    assert.equal(hasActiveLock(key, { cacheDir }), false);
  });

  it("dedupes concurrent prewarm with a lock file and reclaims stale locks", async () => {
    const lock = acquireLock("jNQXAC9IVRw", { state: "running", pid: process.pid }, { cacheDir });
    assert.equal(lock.acquired, true);
    assert.equal(hasActiveLock("jNQXAC9IVRw", { cacheDir }), true);

    let spawnCalls = 0;
    const deduped = await prewarm("https://www.youtube.com/watch?v=jNQXAC9IVRw", {
      cacheDir,
      spawn: () => { spawnCalls += 1; return { pid: 1, unref() {} }; },
    });
    assert.equal(deduped.ok, true);
    assert.equal(deduped.deduped, true);
    assert.equal(spawnCalls, 0);

    releaseLock("jNQXAC9IVRw", { cacheDir });
    assert.equal(hasActiveLock("jNQXAC9IVRw", { cacheDir }), false);

    const staleTime = Date.now() - 60_000;
    acquireLock("staleVid", { state: "running", pid: process.pid }, { cacheDir, now: staleTime });
    assert.equal(hasActiveLock("staleVid", { cacheDir, now: Date.now() }), false);
  });

  it("runs detached prewarm worker end-to-end with mock yt-dlp and waits in-flight", async () => {
    const mockScript = path.join(cacheDir, "mock-ytdlp.js");
    const expireSec = Math.floor((Date.now() + 3600 * 1000) / 1000);
    fs.writeFileSync(mockScript, [
      "setTimeout(() => {",
      "  process.stdout.write(JSON.stringify({",
      "    id: 'O8yWDJDyu70',",
      "    title: 'Mock Video',",
      "    duration: 120,",
      "    http_headers: { 'User-Agent': 'MockYT/1.0' },",
      "    requested_formats: [",
      `      { format_id: '248', vcodec: 'vp9', acodec: 'none', url: 'https://v.googlevideo.com/v?expire=${expireSec}' },`,
      `      { format_id: '251', vcodec: 'none', acodec: 'opus', url: 'https://a.googlevideo.com/a?expire=${expireSec}' }`,
      "    ]",
      "  }));",
      "}, 150);",
    ].join("\n"), "utf8");

    const prevEnv = { cache: process.env.ENHANCED_MPV_CACHE_DIR, ytdlp: process.env.YT_DLP_PATH };
    process.env.ENHANCED_MPV_CACHE_DIR = cacheDir;
    process.env.YT_DLP_PATH = mockScript;
    try {
      const pre = await handle({ action: "prewarm", url: "https://www.youtube.com/watch?v=O8yWDJDyu70" });
      assert.equal(pre.ok, true);
      assert.equal(pre.started, true);

      const secondPre = await handle({ action: "prewarm", url: "https://www.youtube.com/watch?v=O8yWDJDyu70" });
      assert.equal(secondPre.ok, true);
      assert.equal(secondPre.deduped || secondPre.alreadyWarm, true);

      const resolved = await resolveLaunchSource(
        { url: "https://www.youtube.com/watch?v=O8yWDJDyu70", startTime: 33 },
        { cacheDir, inFlightWaitMs: 5000 }
      );
      assert.equal(resolved.cacheHit, true);
      assert.equal(resolved.useYtdl, true);
      assert.equal(resolved.playUrl, "https://www.youtube.com/watch?v=O8yWDJDyu70");
      assert.equal(resolved.audioUrl, null);
    } finally {
      if (prevEnv.cache === undefined) delete process.env.ENHANCED_MPV_CACHE_DIR;
      else process.env.ENHANCED_MPV_CACHE_DIR = prevEnv.cache;
      if (prevEnv.ytdlp === undefined) delete process.env.YT_DLP_PATH;
      else process.env.YT_DLP_PATH = prevEnv.ytdlp;
    }
  });

  it("kills stalled yt-dlp after prewarm timeout", async () => {
    const slowScript = path.join(cacheDir, "slow-ytdlp.js");
    fs.writeFileSync(slowScript, "setTimeout(() => {}, 10000);", "utf8");
    await assert.rejects(
      () => resolveWithYtDlp("https://www.youtube.com/watch?v=jNQXAC9IVRw", {
        cacheDir,
        ytDlpPath: slowScript,
        timeoutMs: 120,
      }),
      /timed out/
    );
  });

  it("passes both deno and node to yt-dlp and caps the in-flight prewarm wait", () => {
    // An end user without Deno, or with a Deno too old for the challenge
    // solver, must still extract: yt-dlp falls back to the listed runtime.
    const args = buildYtDlpArgs("https://www.youtube.com/watch?v=jNQXAC9IVRw", {
      ytdlExtractorArgs: "",
    });
    const idx = args.indexOf("--js-runtimes");
    assert.ok(idx >= 0, "--js-runtimes must be passed");
    assert.equal(args[idx + 1], "deno,node");
    // A click during an active background prewarm may only wait briefly before
    // falling back to a fresh resolve instead of stalling for many seconds.
    assert.equal(IN_FLIGHT_WAIT_MS, 1500);
  });

  it("gives YouTube prewarm joins 8500 ms and generic joins 2000 ms", () => {
    assert.equal(PREWARM_YOUTUBE_JOIN_MS, 8500);
    assert.equal(PREWARM_GENERIC_JOIN_MS, 2000);
    assert.equal(prewarmJoinMs("https://www.youtube.com/watch?v=jNQXAC9IVRw"), 8500);
    assert.equal(prewarmJoinMs("https://youtu.be/jNQXAC9IVRw"), 8500);
    assert.equal(prewarmJoinMs("https://vimeo.com/123456"), 2000);
  });

  it("joins a five-second YouTube extraction within the 8500 ms budget", { timeout: 15000 }, async () => {
    const pageUrl = "https://www.youtube.com/watch?v=jNQXAC9IVRw";
    const key = prewarmKey(pageUrl);
    acquireLock(key, { state: "running", pid: process.pid, startedAt: Date.now() }, { cacheDir });
    const startedAt = Date.now();
    const joined = waitForPrewarmEntry(pageUrl, { cacheDir, inFlightWaitMs: PREWARM_YOUTUBE_JOIN_MS });
    const writer = setTimeout(() => {
      writeEntry(key, { videoUrl: "https://cdn.test/youtube-five-second.mp4" }, { cacheDir });
      releaseLock(key, { cacheDir });
    }, 5000);
    try {
      const entry = await joined;
      assert.equal(entry && entry.videoUrl, "https://cdn.test/youtube-five-second.mp4");
      const elapsed = Date.now() - startedAt;
      assert.ok(elapsed >= 4900 && elapsed < 8500, "joined at " + elapsed + " ms");
    } finally {
      clearTimeout(writer);
      releaseLock(key, { cacheDir });
    }
  });

  it("starts exactly one worker for concurrent cold prewarm calls", async () => {
    const pageUrl = "https://www.youtube.com/watch?v=coldMiss1ID";
    let spawnCalls = 0;
    const spawn = () => { spawnCalls += 1; return { pid: 9100 + spawnCalls, unref() {} }; };
    const results = await Promise.all([
      prewarm(pageUrl, { cacheDir, spawn }),
      prewarm(pageUrl, { cacheDir, spawn }),
      prewarm(pageUrl, { cacheDir, spawn }),
    ]);
    assert.equal(spawnCalls, 1, "concurrent cold clicks share one extraction worker");
    assert.equal(results.filter((result) => result.started).length, 1);
    assert.equal(results.filter((result) => result.deduped).length, 2);
  });

  it("stays bounded when an extraction outlives the join budget", async () => {
    const pageUrl = "https://www.youtube.com/watch?v=slowExtract";
    const key = prewarmKey(pageUrl);
    acquireLock(key, { state: "running", pid: process.pid, startedAt: Date.now() }, { cacheDir });
    try {
      const startedAt = Date.now();
      const entry = await waitForPrewarmEntry(pageUrl, { cacheDir, inFlightWaitMs: 600 });
      const elapsed = Date.now() - startedAt;
      assert.equal(entry, null);
      assert.ok(elapsed >= 600 && elapsed < 2000, "returned after the bounded budget at " + elapsed + " ms");
      assert.equal(hasActiveLock(key, { cacheDir }), true, "the slow worker keeps its lock");
    } finally {
      releaseLock(key, { cacheDir });
    }
  });

  it("returns promptly from a prewarm join when the launch is cancelled", async () => {
    const pageUrl = "https://www.youtube.com/watch?v=cancelJoin1";
    const key = prewarmKey(pageUrl);
    acquireLock(key, { state: "running", pid: process.pid, startedAt: Date.now() }, { cacheDir });
    const controller = new AbortController();
    const writer = setTimeout(() => {
      writeEntry(key, { videoUrl: "https://cdn.test/too-late.mp4" }, { cacheDir });
      releaseLock(key, { cacheDir });
    }, 2000);
    try {
      const startedAt = Date.now();
      const joined = waitForPrewarmEntry(pageUrl, {
        cacheDir, inFlightWaitMs: PREWARM_YOUTUBE_JOIN_MS, signal: controller.signal,
      });
      setTimeout(() => controller.abort(), 100);
      const entry = await joined;
      const elapsed = Date.now() - startedAt;
      assert.equal(entry, null, "a cancelled join must not deliver the late entry");
      assert.ok(elapsed < 1000, "cancelled join returned at " + elapsed + " ms");
    } finally {
      clearTimeout(writer);
      releaseLock(key, { cacheDir });
    }
  });

  it("builds extractor fallback order, skips failed entries for 1 hour, and retries on failure", async () => {
    assert.deepEqual(
      buildExtractorFallbackOrder(DEFAULT_YTDL_EXTRACTOR_ARGS),
      [DEFAULT_YTDL_EXTRACTOR_ARGS, null]
    );
    assert.deepEqual(buildExtractorFallbackOrder(""), [null]);

    const withArgs = buildYtDlpArgs("https://www.youtube.com/watch?v=jNQXAC9IVRw", {
      cacheDir,
      ytdlExtractorArgs: "youtube:player_client=visionos",
    });
    assert.ok(withArgs.includes("--extractor-args"));
    assert.ok(withArgs.includes("youtube:player_client=visionos"));

    const withoutArgs = buildYtDlpArgs("https://www.youtube.com/watch?v=jNQXAC9IVRw", {
      cacheDir,
      ytdlExtractorArgs: "",
    });
    assert.ok(!withoutArgs.includes("--extractor-args"));

    const logFile = path.join(cacheDir, "invocations.log");
    const fakeScript = path.join(cacheDir, "fallback-ytdlp.js");
    const expireSec = Math.floor((Date.now() + 3600 * 1000) / 1000);
    fs.writeFileSync(fakeScript, [
      "const fs = require('fs');",
      `const logFile = ${JSON.stringify(logFile)};`,
      "const args = process.argv.slice(2);",
      "fs.appendFileSync(logFile, JSON.stringify(args) + '\\n', 'utf8');",
      "if (args.includes('--extractor-args')) {",
      "  process.stderr.write('simulated extractor failure\\n');",
      "  process.exit(1);",
      "}",
      "process.stdout.write(JSON.stringify({",
      "  id: 'jNQXAC9IVRw',",
      "  title: 'Fallback Video',",
      "  duration: 19,",
      "  requested_formats: [",
      `    { format_id: '242', vcodec: 'vp9', acodec: 'none', url: 'https://v.googlevideo.com/fallback?expire=${expireSec}' },`,
      `    { format_id: '251', vcodec: 'none', acodec: 'opus', url: 'https://a.googlevideo.com/fallback?expire=${expireSec}' }`,
      "  ]",
      "}));",
    ].join("\n"), "utf8");

    const now = Date.now();
    const first = await resolveWithYtDlp("https://www.youtube.com/watch?v=jNQXAC9IVRw", {
      cacheDir,
      ytDlpPath: fakeScript,
      ytdlExtractorArgs: DEFAULT_YTDL_EXTRACTOR_ARGS,
      now,
    });
    assert.equal(first.videoUrl, `https://v.googlevideo.com/fallback?expire=${expireSec}`);
    assert.equal(first.audioUrl, `https://a.googlevideo.com/fallback?expire=${expireSec}`);

    assert.equal(isExtractorFailed(DEFAULT_YTDL_EXTRACTOR_ARGS, { cacheDir, now }), true);
    const failures = readExtractorFailures({ cacheDir, now });
    assert.equal(failures[DEFAULT_YTDL_EXTRACTOR_ARGS], now);

    // pruneCache must preserve extractor-failures.json
    pruneCache(cacheDir, { now });
    assert.equal(fs.existsSync(path.join(cacheDir, EXTRACTOR_FAILURES_FILE)), true);

    // Next call within 1 hour skips the failed entry without invoking it again
    const second = await resolveWithYtDlp("https://www.youtube.com/watch?v=jNQXAC9IVRw", {
      cacheDir,
      ytDlpPath: fakeScript,
      ytdlExtractorArgs: DEFAULT_YTDL_EXTRACTOR_ARGS,
      now: now + 1000,
    });
    assert.equal(second.videoUrl, `https://v.googlevideo.com/fallback?expire=${expireSec}`);

    const invocations = fs.readFileSync(logFile, "utf8").trim().split(/\r?\n/).map((line) => JSON.parse(line));
    assert.equal(invocations.length, 3);
    assert.ok(invocations[0].includes("--extractor-args"));
    assert.ok(!invocations[1].includes("--extractor-args"));
    assert.ok(!invocations[2].includes("--extractor-args"));

    // After 1 hour TTL expires, the failure is forgotten
    assert.equal(
      isExtractorFailed(DEFAULT_YTDL_EXTRACTOR_ARGS, { cacheDir, now: now + EXTRACTOR_FAILURE_TTL_MS + 1000 }),
      false
    );
    clearExtractorFailures({ cacheDir });
    assert.equal(isExtractorFailed(DEFAULT_YTDL_EXTRACTOR_ARGS, { cacheDir, now }), false);
  });

  it("falls back to default entry without poisoning config when requested audio language is lost", async () => {
    const fakeScript = path.join(cacheDir, "lang-ytdlp.js");
    const expireSec = Math.floor((Date.now() + 3600 * 1000) / 1000);
    fs.writeFileSync(fakeScript, [
      "const args = process.argv.slice(2);",
      "if (args.includes('--extractor-args')) {",
      "  process.stdout.write(JSON.stringify({",
      "    id: 'O8yWDJDyu70',",
      "    title: 'Multi Lang',",
      "    duration: 60,",
      "    formats: [",
      `      { format_id: '248', vcodec: 'vp9', acodec: 'none', height: 1080, url: 'https://v.googlevideo.com/v?expire=${expireSec}' },`,
      `      { format_id: '251-0', vcodec: 'none', acodec: 'opus', language: 'en', url: 'https://a.googlevideo.com/en?expire=${expireSec}' }`,
      "    ],",
      "    requested_formats: [",
      `      { format_id: '248', vcodec: 'vp9', acodec: 'none', url: 'https://v.googlevideo.com/v?expire=${expireSec}' },`,
      `      { format_id: '251-0', vcodec: 'none', acodec: 'opus', url: 'https://a.googlevideo.com/en?expire=${expireSec}' }`,
      "    ]",
      "  }));",
      "} else {",
      "  process.stdout.write(JSON.stringify({",
      "    id: 'O8yWDJDyu70',",
      "    title: 'Multi Lang',",
      "    duration: 60,",
      "    formats: [",
      `      { format_id: '248', vcodec: 'vp9', acodec: 'none', height: 1080, url: 'https://v.googlevideo.com/v?expire=${expireSec}' },`,
      `      { format_id: '251-0', vcodec: 'none', acodec: 'opus', language: 'en', url: 'https://a.googlevideo.com/en?expire=${expireSec}' },`,
      `      { format_id: '251-1', vcodec: 'none', acodec: 'opus', language: 'es', url: 'https://a.googlevideo.com/es?expire=${expireSec}' }`,
      "    ]",
      "  }));",
      "}",
    ].join("\n"), "utf8");

    const res = await resolveWithYtDlp("https://www.youtube.com/watch?v=O8yWDJDyu70", {
      cacheDir,
      ytDlpPath: fakeScript,
      ytdlExtractorArgs: DEFAULT_YTDL_EXTRACTOR_ARGS,
      selectedAudioTrack: { language: "es" },
    });
    assert.equal(res.audioUrl, `https://a.googlevideo.com/es?expire=${expireSec}`);
    assert.equal(isExtractorFailed(DEFAULT_YTDL_EXTRACTOR_ARGS, { cacheDir }), false);
  });

  it("warns in doctor.js when yt-dlp is older than 30 days", () => {
    assert.equal(parseYtDlpVersionDate("not-a-date"), null);
    const parsed = parseYtDlpVersionDate("2026.09.01");
    assert.ok(parsed && parsed.version === "2026.09.01");

    const nowMs = Date.UTC(2026, 10, 15);
    const fresh = checkYtDlpAge("yt-dlp", nowMs, () => ({ status: 0, stdout: "2026.10.26\n" }));
    assert.equal(fresh.stale, false);
    assert.equal(fresh.warning, null);

    const stale = checkYtDlpAge("yt-dlp", nowMs, () => ({ status: 0, stdout: "2026.09.01\n" }));
    assert.equal(stale.stale, true);
    assert.match(stale.warning, /yt-dlp 2026\.09\.01 is 75 days old/);

    const report = collectReport({
      which: (bin) => (bin === "yt-dlp" ? "C:\\bin\\yt-dlp.exe" : null),
      findMpv: () => null,
      spawnSync: () => ({ status: 0, stdout: "2026.09.01\n" }),
      nowMs,
    });
    assert.equal(report.ytDlpStale, true);
    assert.equal(report.ytDlpAgeDays, 75);
    assert.ok(report.warnings.some((w) => w.includes("2026.09.01")));
  });

  it("keeps a warm YouTube launch on the yt-dlp page so automatic captions survive", async () => {
    const expireSec = Math.floor((Date.now() + 3600 * 1000) / 1000);
    writeEntry("dQw4w9WgXcQ", {
      videoUrl: `https://v.googlevideo.com/warm?expire=${expireSec}`,
      audioUrl: `https://a.googlevideo.com/warm?expire=${expireSec}`,
      headers: { "User-Agent": "CachedUA" },
      title: "Warm Video",
      duration: 213,
    }, { cacheDir });

    const resolved = await resolveLaunchSource(
      { url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ", startTime: 40 },
      { cacheDir },
    );
    // The cache is still reported (telemetry), but the launch must not use its
    // direct media URL: that URL has no captionTracks.
    assert.equal(resolved.cacheHit, true);
    assert.equal(resolved.useYtdl, true);
    assert.equal(resolved.playUrl, "https://www.youtube.com/watch?v=dQw4w9WgXcQ");
    assert.equal(resolved.audioUrl, null);

    const args = buildLaunchArgs({
      playUrl: resolved.playUrl,
      audioUrl: resolved.audioUrl,
      headersPayload: resolved.headersPayload,
      title: resolved.title,
      startTime: 40,
      duration: resolved.duration,
      useYtdl: resolved.useYtdl,
      ytdlFormat: "bestvideo*+bestaudio/best",
      ytdlExtractorArgs: "youtube:player_client=default,web;skip=hls,dash",
      subtitleLangs: "en,en-US,en-GB",
      ipcPipe: "\\\\.\\pipe\\captions-test",
    });
    assert.ok(args.includes("--ytdl=yes"));
    assert.equal(args.some((arg) => arg === "--ytdl=no"), false);
    const rawOptions = args.find((arg) => arg.startsWith("--ytdl-raw-options=")) || "";
    assert.match(rawOptions, /write-subs=/);
    assert.match(rawOptions, /write-auto-subs=/);
    assert.match(rawOptions, /sub-langs=/);
    assert.ok(args.includes("--sid=auto"));
    assert.ok(args.includes("--sub-auto=fuzzy"));
    assert.ok(args.includes("--slang=en,en-US,en-GB"));
    assert.equal(args[args.length - 1], "https://www.youtube.com/watch?v=dQw4w9WgXcQ");
  });

  it("handles cache hit, miss, 403 invalidation, non-YouTube URLs, and distinct pipes in launchThin", async () => {
    const expireSec = Math.floor((Date.now() + 3600 * 1000) / 1000);
    writeEntry("jNQXAC9IVRw", {
      videoUrl: `https://v.googlevideo.com/hit?expire=${expireSec}`,
      audioUrl: `https://a.googlevideo.com/hit?expire=${expireSec}`,
      headers: { "User-Agent": "CachedUA" },
      title: "Cached Title",
      duration: 100,
    }, { cacheDir });

    const calls = [];
    const fakeSpawn = (bin, args) => {
      calls.push({ bin, args });
      return { pid: 5000 + calls.length, unref() {} };
    };
    const deps = {
      findMpv: () => "C:\\mpv\\mpv.exe",
      spawn: fakeSpawn,
      readConfig: () => ({ videoQuality: "1080" }),
      cacheOptions: { cacheDir },
      playerFile: path.join(cacheDir, "player.json"),
      isProcessAlive: () => false,
      processLooksLikeMpv: () => false,
      sendIpc: async () => { throw new Error("no live player in this test"); },
    };

    const hitRes = await launchThin({
      action: "launch",
      url: "https://www.youtube.com/watch?v=jNQXAC9IVRw",
      startTime: 25,
    }, deps);
    assert.equal(hitRes.ok, true);
    assert.equal(hitRes.cacheHit, true);
    assert.equal(hitRes.ytdl, true);
    assert.ok(calls[0].args.includes("--ytdl=yes"));
    assert.ok(!calls[0].args.some((a) => a.startsWith("--audio-file=")));
    assert.ok(calls[0].args.includes("--start=+25"));
    assert.equal(calls[0].args[calls[0].args.length - 1], "https://www.youtube.com/watch?v=jNQXAC9IVRw");

    const forbiddenRes = await launchThin({
      action: "launch",
      url: "https://www.youtube.com/watch?v=jNQXAC9IVRw",
      failedStatus: 403,
      startTime: 25,
    }, deps);
    assert.equal(forbiddenRes.ok, true);
    assert.equal(forbiddenRes.cacheHit, false);
    assert.equal(forbiddenRes.ytdl, true);
    assert.equal(readEntry("jNQXAC9IVRw", { cacheDir }), null);
    assert.ok(calls[1].args.includes("--ytdl=yes"));
    assert.equal(calls[1].args[calls[1].args.length - 1], "https://www.youtube.com/watch?v=jNQXAC9IVRw");

    assert.notEqual(hitRes.ipcPipe, forbiddenRes.ipcPipe);
    assert.ok(!hitRes.ipcPipe.includes("enhanced-mpv-socket"));

    const hlsRes = await launchThin({
      action: "launch",
      url: "https://cdn.example.com/live/master.m3u8",
      audioUrl: "https://cdn.example.com/live/audio.m4a",
      headers: { Referer: "https://player.example/" },
      startTime: 12,
    }, deps);
    assert.equal(hlsRes.ok, true);
    assert.equal(hlsRes.ytdl, false);
    assert.ok(calls[2].args.includes("--ytdl=no"));
    assert.ok(calls[2].args.includes("--audio-file=https://cdn.example.com/live/audio.m4a"));
    assert.ok(calls[2].args.some((a) => a.startsWith("--http-header-fields=") && a.includes("Referer: https://player.example/")));
  });
});

it("prefers matching resolved metadata for generic titles and current media evidence for authoritative titles", async (t) => {
  const cacheDir = makeTempDir();
  t.after(() => fs.rmSync(cacheDir, { recursive: true, force: true }));
  const url = "https://www.youtube.com/embed/dQw4w9WgXcQ";
  const generic = { url, title: "Channel headline" };
  const current = {
    ...generic,
    candidates: [{ url: "https://media.example.test/episode.mp4", title: "Current episode" }],
    candidateId: "current",
  };
  current.candidates[0].id = current.candidateId;
  assert.equal((await resolveLaunchSource(current, { cacheDir })).title, "Current episode");
  writeEntry("dQw4w9WgXcQ", {
    videoUrl: "https://media.example.test/cached.mp4", title: "Cached episode",
  }, { cacheDir });
  assert.equal((await resolveLaunchSource(generic, { cacheDir })).title, "Cached episode");
  assert.equal((await resolveLaunchSource(current, { cacheDir })).title, "Current episode");
  const direct = await resolveLaunchSource({ url: "https://media.example.test/episode.mp4" }, { cacheDir });
  assert.equal(direct.title, "");
});

it("protects resolved credentials and signed URLs across host processes", (t) => {
  const cacheDir = makeTempDir();
  t.after(() => fs.rmSync(cacheDir, { recursive: true, force: true }));
  const marker = require("node:crypto").randomUUID();
  const videoUrl = "https://media.example.test/video" + String.fromCharCode(63) + new URLSearchParams({ access: marker });
  writeEntry("privateclip", { videoUrl, headers: { Authorization: marker } }, { cacheDir });
  assert.equal(fs.readFileSync(path.join(cacheDir, "privateclip.json"), "utf8").includes(marker), false);
  const child = require("node:child_process").spawnSync(process.execPath, ["-e",
    "const e=require('./native-host/resolve-cache').readEntry('privateclip',{cacheDir:process.argv[1]});process.exit(e?.headers.Authorization && e.videoUrl.endsWith(e.headers.Authorization) ? 0 : 1)", cacheDir]);
  assert.equal(child.status, 0);
});
