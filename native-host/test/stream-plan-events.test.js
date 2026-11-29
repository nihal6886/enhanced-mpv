"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("events");
const { sanitizeEvent, validateLaunchPlan } = require("../protocol");
const { launchPlanned, planEntryOptions, planLaunchArgs } = require("../index");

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

  it("builds string-valued per-entry options and force-window immediate args", () => {
    const options = planEntryOptions(entry("https://cdn.example.test/a.mp4", { start: 2.5, headers: { Referer: "https://page.example.test/" } }));
    for (const value of Object.values(options)) assert.equal(typeof value, "string");
    assert.equal(options.start, "+2.5");
    assert.equal(options["http-header-fields"], "Referer: https://page.example.test/");
    assert.equal(planEntryOptions(entry("https://cdn.example.test/a.mp4")).start, "none");
    const args = planLaunchArgs("pipe-1");
    assert.equal(args.includes("--force-window=immediate"), true);
    assert.equal(args.includes("--idle=yes"), true);
    assert.equal(args.includes("--script-opts=stream-controller-ladder=1"), true);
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
});
