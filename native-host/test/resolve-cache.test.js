"use strict";

const { describe, it, beforeEach, afterEach, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  EXPIRY_MARGIN_MS,
  DEFAULT_TTL_MS,
  defaultCacheDir,
  sanitizeVideoId,
  extractVideoId,
  extractUrlExpiryMs,
  computeExpiresAt,
  isEntryValid,
  shouldInvalidateStatus,
  parseYtDlpOutput,
  uniqueIpcPipe,
  computeStartSeconds,
  buildLaunchArgs,
  readEntry,
  writeEntry,
  deleteEntry,
  acquireLock,
  releaseLock,
  hasActiveLock,
  prewarm,
  resolveLaunchSource,
} = require("../resolve-cache");
const { handle, launchThin } = require("../index");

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
      startTime: 10,
      ipcPipe: "\\\\.\\pipe\\enhanced-mpv-1000",
    });
    assert.ok(missArgs.includes("--ytdl=yes"));
    assert.ok(missArgs.includes("--start=+10"));
    assert.ok(!missArgs.some((a) => a.startsWith("--audio-file=")));
    assert.equal(missArgs[missArgs.length - 1], "https://www.youtube.com/watch?v=jNQXAC9IVRw");

    assert.equal(computeStartSeconds(195, 200), 0);
    assert.equal(shouldInvalidateStatus(403), true);
    assert.equal(shouldInvalidateStatus(200), false);
    assert.equal(isEntryValid(null), false);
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
      assert.equal(resolved.useYtdl, false);
      assert.equal(resolved.playUrl, `https://v.googlevideo.com/v?expire=${expireSec}`);
      assert.equal(resolved.audioUrl, `https://a.googlevideo.com/a?expire=${expireSec}`);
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
    const { resolveWithYtDlp } = require("../resolve-cache");
    await assert.rejects(
      () => resolveWithYtDlp("https://www.youtube.com/watch?v=jNQXAC9IVRw", {
        ytDlpPath: slowScript,
        timeoutMs: 120,
      }),
      /timed out/
    );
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
    };

    const hitRes = await launchThin({
      action: "launch",
      url: "https://www.youtube.com/watch?v=jNQXAC9IVRw",
      startTime: 25,
    }, deps);
    assert.equal(hitRes.ok, true);
    assert.equal(hitRes.cacheHit, true);
    assert.equal(hitRes.ytdl, false);
    assert.ok(calls[0].args.includes("--ytdl=no"));
    assert.ok(calls[0].args.includes(`--audio-file=https://a.googlevideo.com/hit?expire=${expireSec}`));
    assert.ok(calls[0].args.includes("--start=+25"));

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

  after(() => {
    setTimeout(() => process.exit(0), 50).unref();
  });
});
