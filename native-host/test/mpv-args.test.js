"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const os = require("node:os");
const path = require("node:path");
const { buildLaunchArgs } = require("../resolve-cache");
const { isNativeMpv, resolveYtdlFormat, publicCommand, redactStderr, loadfilePlan, resumeStart } = require("../mpv-launcher");

function launch(overrides = {}) {
  return buildLaunchArgs({
    playUrl: "https://cdn.example.test/stream.m3u8",
    headersPayload: {},
    useYtdl: false,
    cacheDir: path.join(os.tmpdir(), "enhanced-mpv-test-isolated-cache"),
    ipcPipe: "\\\\.\\pipe\\enhanced-mpv-test",
    ...overrides,
  });
}

describe("native mpv detection", () => {
  it("accepts native mpv binaries only", () => {
    assert.equal(isNativeMpv("mpv.exe"), true);
    assert.equal(isNativeMpv("mpv.com"), true);
    assert.equal(isNativeMpv("C:\\Program Files\\mpv\\mpv.exe"), true);
    assert.equal(isNativeMpv("C:\\Program Files\\mpv\\mpv.com"), true);
    assert.equal(isNativeMpv("C:\\Program Files\\mpv.net\\mpvnet.exe"), false);
    assert.equal(isNativeMpv("C:\\Program Files\\mpv.net\\mpv.exe"), false);
  });
});

describe("canonical mpv launch arguments", () => {
  it("passes headers, sidecar subtitles, start time, and the URL as the final argument", () => {
    const subtitle = path.resolve("episode.en.srt");
    const url = "https://media.example.test/episode.m3u8";
    const args = launch({
      playUrl: url,
      title: "Episode 1",
      headersPayload: {
        headers: {
          "User-Agent": "Enhanced MPV",
          Referer: "https://provider.example.test/",
          Cookie: "session=secret; locale=en",
        },
      },
      startTime: 42.5,
      duration: 300,
      subtitleFiles: [subtitle],
    });

    assert.equal(args.at(-1), url);
    assert.ok(args.includes("--start=+42"), "resume start is floored to whole seconds");
    assert.ok(args.includes("--sub-file=" + subtitle));
    assert.ok(args.some((arg) => arg.startsWith("--http-header-fields=")));
    assert.ok(args.find((arg) => arg.startsWith("--http-header-fields=")).includes("Cookie: session=secret; locale=en"));
  });

  it("never duplicates headers into --demuxer-lavf-o (mpv forwards --http-header-fields to lavf)", () => {
    const args = launch({
      headersPayload: {
        headers: {
          "User-Agent": "Enhanced MPV/1.0",
          Referer: "https://provider.example.test/",
          Cookie: "session=abc123",
        },
      },
    });

    assert.equal(args.find((arg) => /^--demuxer-lavf-o(?:-append)?=headers=/.test(arg)), undefined);
    assert.equal(args.find((arg) => arg.startsWith("--demuxer-lavf-o=")), undefined,
      "the mpv.conf demuxer-lavf-o list must not be replaced");
    const hdr = args.find((arg) => arg.startsWith("--http-header-fields="));
    assert.ok(hdr.includes("User-Agent: Enhanced MPV/1.0"));
    assert.ok(hdr.includes("Cookie: session=abc123"));
  });

  it("keeps yt-dlp args for page URLs and never loses the subtitles client", () => {
    const args = launch({
      playUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      useYtdl: true,
      headersPayload: {
        headers: { "User-Agent": "Enhanced MPV/1.0", Referer: "https://www.youtube.com/", Cookie: "SESSION=secret" },
      },
    });

    const lavfArg = args.find((arg) => arg.startsWith("--demuxer-lavf-o=headers="));
    assert.equal(lavfArg, undefined, "--demuxer-lavf-o should be omitted for YouTube URLs");
    // --http-header-fields should still be present for yt-dlp
    const hdrArg = args.find((arg) => arg.startsWith("--http-header-fields="));
    assert.ok(hdrArg, "--http-header-fields should be present for YouTube URLs");
    // Verify android_vr is NOT in ytdl-raw-options and extractor-args is comma-escaped
    const ytdlRaw = args.find((arg) => arg.startsWith("--ytdl-raw-options="));
    assert.ok(ytdlRaw, "--ytdl-raw-options should be present");
    assert.ok(!ytdlRaw.includes("android_vr"), "android_vr should not be in ytdl-raw-options");
    assert.ok(
      /extractor-args=%\d+%youtube:player_client=default,web;skip=hls,dash/.test(ytdlRaw),
      "default/web extractor-args should be %len%-framed in ytdl-raw-options"
    );

    const disabled = launch({ playUrl: "https://www.youtube.com/watch?v=abc", useYtdl: true, ytdlExtractorArgs: "" });
    const disabledRaw = disabled.find((arg) => arg.startsWith("--ytdl-raw-options="));
    assert.ok(disabledRaw && !disabledRaw.includes("extractor-args"), "empty ytdlExtractorArgs should omit extractor-args");
  });

  it("omits demuxer-lavf-o headers for other yt-dlp supported page URLs", () => {
    const urls = [
      "https://youtu.be/dQw4w9WgXcQ",
      "https://vimeo.com/123456789",
      "https://twitch.tv/channel",
      "https://www.reddit.com/r/videos/comments/abc123/",
    ];
    for (const url of urls) {
      const args = launch({
        playUrl: url,
        useYtdl: true,
        headersPayload: { headers: { "User-Agent": "Enhanced MPV/1.0", Referer: "https://example.com/" } },
      });
      const lavfArg = args.find((arg) => arg.startsWith("--demuxer-lavf-o=headers="));
      assert.equal(lavfArg, undefined, `demuxer-lavf-o should be omitted for ${url}`);
      const ytdlRaw = args.find((arg) => arg.startsWith("--ytdl-raw-options="));
      assert.ok(ytdlRaw, `--ytdl-raw-options should be present for ${url}`);
      assert.ok(!ytdlRaw.includes("android_vr"), `android_vr should not be in ytdl-raw-options for ${url}`);
    }
  });

  it("resolves the ytdl format from the payload and configuration", () => {
    assert.equal(resolveYtdlFormat({ ytdlFormat: "bestvideo[height<=1440]+bestaudio" }, {}),
      "bestvideo[height<=1440]+bestaudio");
    // "best" is deliberately replaced by the split format (see resolveYtdlFormat).
    assert.match(resolveYtdlFormat({ ytdlFormat: "best" }, {}), /bestvideo/);
    assert.equal(resolveYtdlFormat({}, { ytdlFormat: "worst" }), "worst");
    assert.match(resolveYtdlFormat({}, {}), /bestvideo/);
  });
});

describe("command redaction for logging", () => {
  it("redacts --http-header-fields in publicCommand", () => {
    const cmd = publicCommand("mpv.exe", [
      "--http-header-fields=User-Agent: UA, Referer: https://example.com",
      "--referrer=https://example.com",
      "--user-agent=UA",
      "https://cdn.example.test/a.m3u8",
    ]);
    assert.equal(cmd[1], "--http-header-fields=<redacted>");
    assert.equal(cmd[2], "--referrer=<redacted>");
    assert.equal(cmd[3], "--user-agent=<redacted>");
    assert.equal(cmd[4], "https://cdn.example.test/a.m3u8");
  });

  it("redacts header values from mpv stderr", () => {
    const stderr = "[ffmpeg] Cookie: session=abc123\nReferer: https://example.com/x\n";
    const redacted = redactStderr(stderr);
    assert.ok(redacted.includes("Cookie: <redacted>"));
    assert.ok(redacted.includes("Referer: <redacted>"));
    assert.ok(!redacted.includes("session=abc123"));
    assert.ok(!redacted.includes("example.com"));
  });
});

describe("paired external audio for video-only streams", () => {
  it("passes --audio-file and appends allowed_extensions=ALL for a direct audio URL", () => {
    const args = launch({
      playUrl: "https://cdn.example.test/video/index.m3u8",
      audioUrl: "https://cdn.example.test/audio/index.m3u8",
      headersPayload: { headers: { "User-Agent": "Enhanced MPV/1.0" } },
    });

    assert.ok(args.includes("--audio-file=https://cdn.example.test/audio/index.m3u8"));
    assert.ok(!args.includes("--aid=1"), "mpv auto-selects the external audio track");
    assert.ok(args.includes("--demuxer-lavf-o-append=allowed_extensions=ALL"),
      "allowed_extensions=ALL should be appended when a separate audio file is paired");
  });

  it("omits --audio-file when no audio URL is paired", () => {
    const args = launch({ playUrl: "https://cdn.example.test/video/index.m3u8" });
    assert.equal(args.find((arg) => arg.startsWith("--audio-file=")), undefined);
  });
});

describe("resume bounds and per-file option mapping", () => {
  it("only resumes when start > 3, duration > 15, and start < duration - 10", () => {
    assert.equal(resumeStart(42.9, 300), 42);
    assert.equal(resumeStart(3, 300), 0);
    assert.equal(resumeStart(30, 15), 0);
    assert.equal(resumeStart(295, 300), 0);
    assert.equal(resumeStart(60, 0), 0);
    assert.equal(resumeStart(60, Infinity), 0);
    assert.equal(resumeStart(NaN, 300), 0);
  });

  it("omits --start for out-of-bounds resume points", () => {
    const args = launch({ startTime: 2, duration: 300 });
    assert.equal(args.find((a) => a.startsWith("--start=")), undefined);
  });

  it("accepts the branded enhanced-mpv binary", () => {
    assert.equal(isNativeMpv("C:\\Users\\me\\AppData\\Local\\Programs\\EnhancedMPV\\enhanced-mpv.exe"), true);
    assert.equal(isNativeMpv("/usr/bin/mpv"), true);
  });

  it("maps launch args to per-file loadfile options", () => {
    const args = launch({
      playUrl: "https://cdn.example.test/video/index.m3u8",
      audioUrl: "https://cdn.example.test/audio/index.m3u8",
      title: "Clip",
      headersPayload: { headers: { Referer: "https://site.example.test/" } },
    });
    const plan = loadfilePlan(args);
    assert.equal(plan.options["force-media-title"], "Clip");
    assert.equal(plan.options.ytdl, "no");
    assert.ok(plan.options["http-header-fields"].includes("Referer: https://site.example.test/"));
    assert.deepEqual(plan.audioFiles, ["https://cdn.example.test/audio/index.m3u8"]);
    assert.equal(plan.options["audio-files-append"], "https://cdn.example.test/audio/index.m3u8");
    assert.equal(plan.options["resume-playback"], "no");
    assert.equal(plan.lavfAppend, "allowed_extensions=ALL");
    assert.equal(plan.options["input-ipc-server"], undefined);
  });

  it("resets spawn-time options for a reused window (yt-dlp after a direct stream)", () => {
    const plan = loadfilePlan(launch({ playUrl: "https://www.youtube.com/watch?v=abc", useYtdl: true }));
    assert.equal(plan.options.ytdl, "yes");
    assert.equal(plan.options["http-header-fields"], "");
    assert.equal(plan.options["audio-files-append"], undefined);
    assert.equal(plan.options.sid, "auto");
  });
});

const { after } = require("node:test");
after(() => {
  setTimeout(() => process.exit(0), 50).unref();
});
