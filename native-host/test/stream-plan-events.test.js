"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("events");
const path = require("path");
const { sanitizeEvent, validateLaunchPlan } = require("../protocol");
const { launchPlanned, planEntryOptions, planLaunchArgs } = require("../index");
const { buildPlan } = require("../stream-plan");

const LOOPBACK = { allowLoopback: true };

function entry(url, overrides = {}) {
  return { url, kind: "mp4", headers: { Referer: "http://127.0.0.1:9000/" }, start: 0, ...overrides };
}

class FakeChild extends EventEmitter {
  constructor(pid = 4321) {
    super();
    this.pid = pid;
    this.stdout = new EventEmitter();
    this.stderr = new EventEmitter();
    this.killed = false;
  }
  kill() { this.killed = true; }
}

async function until(predicate, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("condition not met in time");
}

describe("launch port validation", () => {
  it("sanitizes known events and drops unknown events and fields", () => {
    assert.equal(sanitizeEvent({ event: "mystery" }), null);
    assert.deepEqual(sanitizeEvent({ event: "ended", code: 0, cookie: "secret" }), { event: "ended", code: 0 });
    assert.deepEqual(
      sanitizeEvent({ event: "planned", primary: { url: "https://cdn.example.test/a.mp4", kind: "mp4" }, fallbackCount: 2, reasons: ["ok"], headers: { Cookie: "x" } }),
      { event: "planned", primary: { url: "https://cdn.example.test/a.mp4", kind: "mp4" }, fallbackCount: 2, reasons: ["ok"] },
    );
    assert.equal(sanitizeEvent({ event: "failover", from: 0, to: 1, reason: "http 403", position: 12.5, url: "https://x" }).url, undefined);
  });

  it("allows loopback plan URLs only with an explicit flag", () => {
    const remote = { event: "planned", primary: { url: "https://cdn.example.test/a.mp4", kind: "mp4" }, fallbackCount: 0, reasons: [] };
    assert.equal(sanitizeEvent(remote).primary.url, "https://cdn.example.test/a.mp4");
    const local = { event: "planned", primary: { url: "http://127.0.0.1:9000/a.mp4", kind: "mp4" }, fallbackCount: 0, reasons: [] };
    assert.equal(sanitizeEvent(local).primary, null);
    assert.equal(sanitizeEvent(local, LOOPBACK).primary.url, "http://127.0.0.1:9000/a.mp4");
  });

  it("validates the launch message, caps the ladder and strips unsafe headers", () => {
    const good = validateLaunchPlan({
      allowLoopback: true,
      ladder: [
        entry("http://127.0.0.1:9000/first.mp4", { headers: { Referer: "http://127.0.0.1:9000/", Host: "evil", Cookie: "a=b\r\nX: y" } }),
        entry("file:///etc/passwd"),
        entry("http://127.0.0.1:9000/second.mp4", { start: 12.5 }),
        entry("http://127.0.0.1:9000/third.mp4"),
        entry("http://127.0.0.1:9000/fourth.mp4"),
      ],
    });
    assert.equal(good.ok, true);
    assert.equal(good.ladder.length, 3);
    assert.deepEqual(good.ladder[0].headers, { Referer: "http://127.0.0.1:9000/", Cookie: "a=bX: y" });
    assert.equal(good.ladder[1].start, 12.5);

    const denied = validateLaunchPlan({ ladder: [entry("http://127.0.0.1:9000/only.mp4")] });
    assert.equal(denied.ok, false);
  });

  it("preserves safe subtitles from page tracks and HLS renditions and rejects unsafe URLs", () => {
    const result = validateLaunchPlan({
      allowLoopback: true,
      ladder: [entry("http://127.0.0.1:9000/first.mp4")],
      intent: {
        subs: [
          { url: "https://cdn.example.test/en.vtt", language: "en", label: "English", kind: "subtitles", headers: { Referer: "https://page.example.test/" } },
          { url: "https://cdn.example.test/captions.m3u8", srclang: "es", name: "Spanish", kind: "captions", headers: { Cookie: "a=b" } },
          { url: "file:///etc/passwd", language: "en" },
          { url: "javascript:alert(1)" },
        ],
        nowPlaying: { subLang: "en" },
      },
    });
    assert.equal(result.ok, true);
    assert.equal(result.intent.subs.length, 2);
    assert.equal(result.intent.subs[0].url, "https://cdn.example.test/en.vtt");
    assert.equal(result.intent.subs[0].label, "English");
    assert.deepEqual(result.intent.subs[0].headers, { Referer: "https://page.example.test/" });
    assert.equal(result.intent.subs[1].kind, "captions");
    assert.deepEqual(result.intent.subs[1].headers, { Cookie: "a=b" });
    assert.equal(result.intent.nowPlaying.subLang, "en");
  });

  it("builds per-entry options with an array of IPC header fields and force-window immediate args", () => {
    const options = planEntryOptions(entry("https://cdn.example.test/a.mp4", {
      start: 2.5,
      headers: {
        Referer: "https://page.example.test/",
        "User-Agent": "Brave/158",
        Accept: "text/html,application/xhtml+xml",
      },
    }));
    for (const [key, value] of Object.entries(options)) {
      if (key === "http-header-fields") continue;
      assert.equal(typeof value, "string", key + " must stay a string");
    }
    assert.equal(options.start, "+2.5");
    // JSON IPC string-list options are arrays. A comma-joined string is only
    // valid on the CLI and would split values that contain commas (Accept,
    // User-Agent, ...) into malformed fragments.
    assert.deepEqual(options["http-header-fields"], [
      "Referer: https://page.example.test/",
      "User-Agent: Brave/158",
      "Accept: text/html,application/xhtml+xml",
    ]);
    assert.equal(options.ytdl, "no");
    assert.equal(planEntryOptions(entry("https://cdn.example.test/a.mp4")).start, "none");
    assert.deepEqual(planEntryOptions({ url: "https://cdn.example.test/a.mp4", headers: {} })["http-header-fields"], []);
    const args = planLaunchArgs("pipe-1");
    assert.equal(args.includes("--force-window=immediate"), true);
    assert.equal(args.includes("--idle=yes"), true);
    assert.equal(args.includes("--script-opts=stream-controller-ladder=1"), true);
    assert.equal(args.includes("--msg-level=ffmpeg=error,demux=error,cplayer=warn"), true);
  });

  it("forwards Origin at CLI level and joins external audio with the platform path delimiter", () => {
    const audioUrls = [
      "https://cdn.example.test/audio/en.m3u8",
      "https://cdn.example.test/audio/es.m3u8",
    ];
    const primary = entry("https://hls.shegu.net/m3u8_proxy/8700/video.m3u8", {
      headers: {
        Referer: "https://page.example.test/",
        Origin: "https://page.example.test",
        "User-Agent": "Brave/158",
        Cookie: "must-stay-per-file-only",
      },
      audioFiles: audioUrls.map((url) => ({ url, headers: {} })),
    });

    const options = planEntryOptions(primary);
    assert.equal(options["http-header-fields"].includes("Origin: https://page.example.test"), true);
    assert.equal(options["audio-files"], audioUrls.join(path.delimiter));
    if (process.platform === "win32") {
      assert.equal(path.delimiter, ";");
      assert.equal(options["audio-files"].includes(","), false,
        "mpv parses audio-files as a path list; ',' only applies to http-header-fields");
    }
    assert.equal(options.ytdl, "no");

    const args = planLaunchArgs("pipe-1", [], primary);
    assert.equal(args.includes("--http-header-fields=Origin: https://page.example.test"), true);
    assert.equal(args.includes("--referrer=https://page.example.test/"), true);
    assert.equal(args.includes("--user-agent=Brave/158"), true);
    // Secrets stay per-file; no Cookie/Authorization is promoted to a global flag.
    assert.equal(args.some((arg) => /cookie|authorization/i.test(arg)), false);
    // Lower-cased captured names must still be recognised.
    const lower = planLaunchArgs("pipe-2", [], entry("https://cdn.example.test/a.m3u8", {
      headers: { origin: "https://page.test" },
    }));
    assert.equal(lower.includes("--http-header-fields=Origin: https://page.test"), true);
  });

  it("bounds ffmpeg network reads with lavf I/O timeout and reconnects", () => {
    const args = planLaunchArgs("pipe-1");
    const lavf = args.find((arg) => arg.startsWith("--demuxer-lavf-o="));
    assert.ok(lavf, "planned launch must configure demuxer-lavf-o");
    for (const option of [
      "rw_timeout=8000000", "reconnect=1", "reconnect_streamed=1", "reconnect_delay_max=2",
      "allowed_extensions=ALL",
    ]) {
      assert.ok(lavf.includes(option), option);
    }
  });

  it("keeps the raw HLS master as a fallback rung when a variant is picked", async () => {
    const master = "https://hls.shegu.net/m3u8_proxy/8700/master.m3u8";
    const variant = "https://hls.shegu.net/m3u8_proxy/8700/video_720.m3u8";
    const playlist = Buffer.from("#EXTM3U\n#EXT-X-VERSION:3\n#EXTINF:4,\nseg.ts\n");
    const masterBody = Buffer.from("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720\n" +
      "video_720.m3u8\n");
    const plan = await buildPlan(
      {
        pageUrl: "https://page.example.test/watch",
        candidates: [{ url: master, kind: "hls-master", headers: { Referer: "https://page.example.test/" } }],
        nowPlaying: { height: 720 },
      },
      { maxHeight: 1080 },
      {
        probe: async (candidate) => ({
          ok: true,
          candidate,
          kind: "hls-master",
          effectiveUrl: master,
          headers: { Referer: "https://page.example.test/" },
          parsed: {
            kind: "hls-master",
            variants: [{ url: variant, height: 720, bandwidth: 2000000 }],
            groups: {},
          },
          completedAt: Date.now(),
          elapsedMs: 1,
        }),
        fetch: async (url) => ({
          status: 200,
          url,
          headers: { get: () => "application/vnd.apple.mpegurl" },
          arrayBuffer: async () => (url === master ? masterBody : playlist),
        }),
      }
    );
    assert.equal(plan.primary.url, variant);
    assert.equal(plan.primary.kind, "hls-media");
    assert.equal(plan.fallbacks.length >= 1, true);
    assert.equal(plan.fallbacks[0].url, master);
    assert.equal(plan.fallbacks[0].kind, "hls-master");
  });
});

describe("launchPlanned ladder", () => {
  it("opens the ladder, forwards markers and ends with the player", async () => {
    const child = new FakeChild();
    const calls = [];
    const ipc = async (command) => {
      calls.push(command);
      return { error: "success", data: command[0] === "get_property" ? 0 : null };
    };
    const emitted = [];
    const deps = {
      findMpv: () => "C:/mpv/mpv.exe",
      spawn: () => child,
      sendIpc: ipc,
      allowLoopback: true,
      extraMpvArgs: ["--no-config"],
      launchThin: async () => ({ ok: false, error: "should not be used", code: "NOPE" }),
      pollMs: 1000,
    };
    const pending = launchPlanned({
      allowLoopback: true,
      ladder: [entry("http://127.0.0.1:9000/first.mp4"), entry("http://127.0.0.1:9000/second.mp4", { start: 4 })],
    }, (event) => emitted.push(event), deps);

    await until(() => emitted.some((event) => event.event === "started"));
    child.stdout.emit("data", Buffer.from('ENHANCED_EVENT {"event":"failover","from":0,"to":1,"reason":"http 403","position":0}\n'));
    child.stdout.emit("data", Buffer.from('ENHANCED_EVENT {"event":"first-frame","ms":850}\n'));
    child.emit("exit", 0);
    const result = await pending;

    assert.deepEqual(emitted.map((event) => event.event), ["planned", "started", "failover", "first-frame", "ended"]);
    assert.equal(emitted[0].fallbackCount, 1);
    assert.equal(emitted[2].to, 1);
    assert.equal(emitted[3].ms, 850);
    assert.equal(emitted[4].code, 0);

    const loads = calls.filter((command) => command[0] === "loadfile");
    assert.equal(loads.length, 2);
    assert.equal(loads[0][2], "replace");
    assert.equal(loads[0][1], "http://127.0.0.1:9000/first.mp4");
    assert.equal(loads[1][2], "append");
    assert.equal(loads[1][4].start, "+4");
    assert.equal(calls.some((command) => command[0] === "set_property" && command[1] === "idle"), false);
    assert.equal(result.ok, true);
    assert.equal(result.events.length, 5);
  });

  it("forwards primary User-Agent and Referer as top-level mpv flags", async () => {
    const primary = entry("http://127.0.0.1:9000/first.mp4", {
      headers: {
        Referer: "http://127.0.0.1:9000/",
        "User-Agent": "Brave/158",
        Cookie: "not-a-real-secret",
      },
    });
    const args = planLaunchArgs("pipe-1", [], primary);
    assert.equal(args.includes("--user-agent=Brave/158"), true);
    assert.equal(args.includes("--referrer=http://127.0.0.1:9000/"), true);
    // CRLF/NUL in a header must never reach a CLI argument.
    const dirty = planLaunchArgs("pipe-1", [], entry("https://cdn.example.test/a.mp4", {
      headers: { "User-Agent": "Brave\r\nX: 1", Referer: "https://page.example.test/\0" },
    }));
    assert.equal(dirty.some((a) => /[\r\n\0]/.test(a)), false);

    const child = new FakeChild();
    let spawnArgs = [];
    const deps = {
      findMpv: () => "C:/mpv/mpv.exe",
      spawn: (bin, spawnedArgs) => { spawnArgs = spawnedArgs; return child; },
      sendIpc: async () => ({ error: "success", data: null }),
      allowLoopback: true,
      launchThin: async () => ({ ok: false, error: "unused", code: "NOPE" }),
      pollMs: 1000,
    };
    const pending = launchPlanned({
      allowLoopback: true,
      ladder: [primary, entry("http://127.0.0.1:9000/second.mp4")],
    }, () => {}, deps);
    await until(() => spawnArgs.length > 0);
    assert.equal(spawnArgs.includes("--user-agent=Brave/158"), true);
    assert.equal(spawnArgs.includes("--referrer=http://127.0.0.1:9000/"), true);
    assert.equal(spawnArgs.includes("--idle=yes"), true);
    assert.equal(spawnArgs.some((a) => a.includes("not-a-real-secret")), false);
    child.emit("exit", 0);
    const result = await pending;
    assert.equal(result.ok, true);
    assert.equal(result.command.includes("--user-agent=<redacted>"), true);
    assert.equal(result.command.includes("--referrer=<redacted>"), true);
  });

  it("attaches plan.subs with sub-add after the ladder is loaded", async () => {
    const child = new FakeChild();
    const calls = [];
    const ipc = async (command) => {
      calls.push(command);
      return { error: "success", data: command[0] === "get_property" ? 0 : null };
    };
    const deps = {
      findMpv: () => "C:/mpv/mpv.exe",
      spawn: () => child,
      sendIpc: ipc,
      allowLoopback: true,
      pollMs: 1000,
      launchThin: async () => ({ ok: false, error: "unused", code: "NOPE" }),
      buildPlan: async () => ({
        primary: entry("http://127.0.0.1:9000/first.mp4"),
        fallbacks: [],
        reasons: [],
        subs: [{ url: "https://cdn.example.test/en.vtt", language: "en", label: "English", headers: {} }],
      }),
      materializeSubtitles: async (payload) => {
        assert.equal(payload.subtitles.length, 1);
        assert.equal(payload.subtitles[0].language, "en");
        return ["C:/tmp/web-en.srt"];
      },
    };
    const pending = launchPlanned({
      allowLoopback: true,
      referer: "https://page.example.test/",
      intent: { candidates: [entry("http://127.0.0.1:9000/first.mp4")] },
    }, () => {}, deps);
    await until(() => calls.some((command) => command[0] === "sub-add"));
    child.emit("exit", 0);
    await pending;
    assert.deepEqual(calls.find((command) => command[0] === "sub-add"),
      ["sub-add", "C:/tmp/web-en.srt", "auto", "en", "English"]);
    assert.deepEqual(calls.find((command) => command[0] === "script-message-to"),
      ["script-message-to", "smart_sub_manager", "set-sub-pref", "en"]);
    assert.equal(planLaunchArgs("pipe-1").includes("--sid=auto"), true);
  });

  it("attaches paired split HLS audio with audio-add over IPC after loadfile", async () => {
    const child = new FakeChild();
    const calls = [];
    const ipc = async (command) => {
      calls.push(command);
      return { error: "success", data: command[0] === "get_property" ? 0 : null };
    };
    const audioUrl = "https://hls.shegu.net/m3u8_proxy/8700/audio_128.m3u8";
    const deps = {
      findMpv: () => "C:/mpv/mpv.exe",
      spawn: () => child,
      sendIpc: ipc,
      allowLoopback: true,
      pollMs: 1000,
      launchThin: async () => ({ ok: false, error: "unused", code: "NOPE" }),
      buildPlan: async () => ({
        primary: entry("http://127.0.0.1:9000/video.m3u8", {
          kind: "hls-media",
          audioFiles: [{ url: audioUrl, headers: { Referer: "https://page.example.test/" } }],
        }),
        fallbacks: [],
        reasons: [],
        audioFiles: [{ url: audioUrl }],
      }),
    };
    const pending = launchPlanned({
      action: "launchPlan",
      intent: { candidates: [{ url: "http://127.0.0.1:9000/video.m3u8", kind: "hls-video-only" }] },
    }, () => {}, deps);
    await until(() => calls.some((command) => command[0] === "audio-add"));
    child.emit("exit", 0);
    await pending;

    const audioCalls = calls.filter((command) => command[0] === "audio-add");
    assert.deepEqual(audioCalls, [["audio-add", audioUrl, "select"]]);
    assert.ok(calls.findIndex((command) => command[0] === "audio-add") >
      calls.findIndex((command) => command[0] === "loadfile"),
    "audio must be attached after the video loadfile");
  });

  it("falls back to the direct launch path when the plan is rejected", async () => {
    const emitted = [];
    const deps = {
      launchThin: async () => ({ ok: true, pid: 555 }),
      spawn: () => { throw new Error("must not spawn"); },
    };
    const result = await launchPlanned({
      url: "https://page.example.test/watch",
      ladder: [entry("http://127.0.0.1:9000/first.mp4")],
    }, (event) => emitted.push(event), deps);
    assert.equal(result.ok, true);
    assert.deepEqual(emitted.map((event) => event.event), ["started"]);
    assert.equal(emitted[0].pid, 555);
  });

  it("falls back to the intent page URL when the plan has no primary", async () => {
    const emitted = [];
    let fallbackMessage = null;
    const deps = {
      findMpv: () => "C:/mpv/mpv.exe",
      spawn: () => { throw new Error("must not spawn"); },
      buildPlan: async () => ({ primary: null, fallbacks: [], reasons: ["DRM protected"] }),
      launchThin: async (message) => {
        fallbackMessage = message;
        return { ok: true, pid: 777 };
      },
    };
    const result = await launchPlanned({
      action: "launchPlan",
      intent: {
        pageUrl: "https://page.example.test/watch",
        candidates: [{ url: "https://cdn.example.test/a/master.m3u8", kind: "hls-master", headers: {} }],
      },
    }, (event) => emitted.push(event), deps);

    assert.deepEqual(emitted.map((event) => event.event), ["planned", "started"]);
    assert.equal(emitted[0].primary, null);
    assert.deepEqual(emitted[0].reasons, ["DRM protected"]);
    assert.equal(emitted[1].pid, 777);
    assert.equal(result.ok, true);
    assert.equal(result.planned, false);
    // The plan message carries no top-level url; the thin fallback must still
    // get the click's page URL, or launchThin rejects it with BAD_URL.
    assert.equal(fallbackMessage && fallbackMessage.url, "https://page.example.test/watch");
    assert.equal(fallbackMessage && fallbackMessage.action, "launch");
  });

  it("never spawns mpv on 'No playable stream': uses the top captured stream URL", async () => {
    const emitted = [];
    let spawned = false;
    let fallbackMessage = null;
    const deps = {
      findMpv: () => "C:/mpv/mpv.exe",
      spawn: () => { spawned = true; throw new Error("must not spawn an empty playlist"); },
      buildPlan: async () => ({ primary: null, fallbacks: [], reasons: ["No playable stream"] }),
      launchThin: async (message) => {
        fallbackMessage = message;
        return { ok: true, pid: 909 };
      },
    };
    const result = await launchPlanned({
      action: "launchPlan",
      intent: { candidates: [
        { url: "https://cdn.test/a.m3u8", kind: "hls-media", staticScore: 3000 },
        { url: "https://cdn.test/b.mp4", kind: "progressive", staticScore: 800 },
      ] },
    }, (event) => emitted.push(event), deps);

    assert.equal(spawned, false);
    assert.deepEqual(emitted.map((event) => event.event), ["planned", "started"]);
    assert.deepEqual(emitted[0].reasons, ["No playable stream"]);
    assert.equal(emitted[0].primary, null);
    assert.equal(fallbackMessage && fallbackMessage.url, "https://cdn.test/a.m3u8");
    assert.equal(result.ok, true);
    assert.equal(result.planned, false);
  });

  it("keeps working when the click payload url is not usable", async () => {
    const emitted = [];
    const deps = {
      launchThin: async () => { throw new Error("must not fall back without a page URL"); },
      spawn: () => { throw new Error("must not spawn"); },
    };
    const result = await launchPlanned({
      action: "launchPlan",
      intent: { candidates: [] },
    }, (event) => emitted.push(event), deps);
    assert.equal(result.ok, false);
    assert.equal(emitted.some((event) => event.event === "failed"), true);
  });

  it("reports mpv stderr and retries the raw manifest when no frame arrives", async () => {
    const master = "https://hls.shegu.net/m3u8_proxy/8700/master.m3u8";
    const emitted = [];
    let fallbackUrl = null;
    const child = new FakeChild();
    const deps = {
      findMpv: () => "C:/mpv/mpv.exe",
      spawn: () => child,
      sendIpc: async (command) => ({ error: "success", data: command[0] === "get_property" ? 0 : null }),
      allowLoopback: true,
      pollMs: 1000,
      launchThin: async (message) => { fallbackUrl = message.url; return { ok: false, error: "BAD_URL", code: "BAD_URL" }; },
      buildPlan: async () => ({ primary: entry(master, { kind: "hls-master" }), fallbacks: [], reasons: [] }),
    };
    const pending = launchPlanned({
      action: "launchPlan",
      intent: { pageUrl: "https://page.example.test/watch", candidates: [{ url: master, kind: "hls-master" }] },
    }, (event) => emitted.push(event), deps);
    await until(() => emitted.some((event) => event.event === "started"));
    child.stderr.emit("data", Buffer.from('[ffmpeg] Failed to open URL: ' + master + '?KEY7=secret\n'));
    child.stderr.emit("data", Buffer.from('[demux] hls.shegu.net/seg.ts?KEY7=secret forbidden\n'));
    child.emit("exit", 1);
    await pending;
    const failed = emitted.find((event) => event.event === "failed");
    assert.ok(failed);
    assert.match(failed.reason, /Failed to open URL/);
    assert.doesNotMatch(failed.reason, /KEY7=secret/);
    assert.equal(fallbackUrl, master);
  });

  it("retries the primary manifest through launchThin when zero frames end with code 0", async () => {
    const primary = entry("http://127.0.0.1:9000/first.mp4", {
      headers: {
        Referer: "http://127.0.0.1:9000/page",
        Origin: "http://127.0.0.1:9000",
        "User-Agent": "Brave/158",
        Cookie: "sid=1",
      },
    });
    const child = new FakeChild();
    const emitted = [];
    let fallbackMessage = null;
    const deps = {
      findMpv: () => "C:/mpv/mpv.exe",
      spawn: () => child,
      sendIpc: async (command) => ({ error: "success", data: command[0] === "get_property" ? 0 : null }),
      allowLoopback: true,
      pollMs: 1000,
      launchThin: async (message) => {
        fallbackMessage = message;
        return { ok: true, pid: 606 };
      },
    };
    const pending = launchPlanned({
      allowLoopback: true,
      referer: "http://127.0.0.1:9000/page",
      userAgent: "PageUA/1",
      ladder: [primary],
    }, (event) => emitted.push(event), deps);
    await until(() => emitted.some((event) => event.event === "started"));
    // A clean idle exit (code 0) with no rendered frame must still retry.
    child.emit("exit", 0);
    const result = await pending;

    assert.equal(result.ok, true);
    assert.equal(result.firstFrameMs, 0);
    assert.ok(fallbackMessage);
    assert.equal(fallbackMessage.url, primary.url);
    assert.equal(fallbackMessage.action, "launch");
    assert.equal(fallbackMessage.headers.Referer, "http://127.0.0.1:9000/page");
    assert.equal(fallbackMessage.headers.Origin, "http://127.0.0.1:9000");
    assert.equal(fallbackMessage.headers["User-Agent"], "Brave/158");
    assert.equal(fallbackMessage.headers.Cookie, "sid=1");
    assert.equal(fallbackMessage.referer, undefined);
    assert.equal(fallbackMessage.userAgent, undefined);
    assert.deepEqual(emitted.map((event) => event.event), ["planned", "started", "started"]);
    assert.equal(emitted[2].pid, 606);
  });

  it("waits through a failover before quitting an idle mpv", async () => {
    const child = new FakeChild();
    const quits = [];
    const deps = {
      findMpv: () => "C:/mpv/mpv.exe",
      spawn: () => child,
      sendIpc: async (command) => {
        if (command[0] === "quit") quits.push(command);
        return {
          error: "success",
          data: command[0] === "get_property" && command[1] === "idle-active" ? true : 0,
        };
      },
      allowLoopback: true,
      pollMs: 20,
      idleQuitGraceMs: 50,
      launchThin: async () => ({ ok: false, error: "unused", code: "NOPE" }),
    };
    const pending = launchPlanned({
      ladder: [entry("http://127.0.0.1:9000/first.mp4"), entry("http://127.0.0.1:9000/second.mp4")],
    }, () => {}, deps);
    await until(() => quits.length === 0 && child.listenerCount("exit") > 0);
    child.stdout.emit("data", Buffer.from('ENHANCED_EVENT {"event":"failover","from":0,"to":1,"reason":"http 403"}\n'));
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(quits.length, 0);
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(quits.length > 0, true);
    child.emit("exit", 0);
    await pending;
  });
});
