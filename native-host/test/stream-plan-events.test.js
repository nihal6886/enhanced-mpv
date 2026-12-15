"use strict";

const { describe, it, test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("events");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { sanitizeEvent, validateLaunchPlan } = require("../protocol");
const { launchPlanned, holdFallbackPlayer, handle, planEntryOptions, planLaunchArgs, planPrimaryArgs, seekPlannedHlsStart, waitForPlanFileLoaded, attachPlannedSubtitles } = require("../index");
const { sharedHeaderPromotion, promotedHeaderValues, globalHeaderArgs } = require("../sanitizer");
const { buildPlan, manifestResultFromBody, probeCandidate } = require("../stream-plan");
const players = require("../players");

const LOOPBACK = { allowLoopback: true };

function entry(url, overrides = {}) {
  return { url, kind: "mp4", headers: { Referer: "http://127.0.0.1:9000/" }, start: 0, ...overrides };
}

function playlistReply(urls, playing) {
  return { error: "success", data: urls.map((filename, index) => ({
    id: index + 1,
    filename,
    playing: index === playing,
  })) };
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
    // ended carries why the player is gone; an unknown cause is dropped.
    assert.deepEqual(sanitizeEvent({ event: "ended", code: 0, cause: "eof", cookie: "secret" }),
      { event: "ended", code: 0, cause: "eof" });
    assert.deepEqual(sanitizeEvent({ event: "ended", code: null, cause: "host-lost" }),
      { event: "ended", code: 0, cause: "host-lost" });
    assert.deepEqual(sanitizeEvent({ event: "ended", code: 0, cause: "clean" }), { event: "ended", code: 0, cause: "" });
    assert.deepEqual(
      sanitizeEvent({ event: "planned", primary: { url: "https://cdn.example.test/a.mp4", kind: "mp4" }, fallbackCount: 2, reasons: ["ok"], headers: { Cookie: "x" } }),
      { event: "planned", primary: { url: "https://cdn.example.test/a.mp4", kind: "mp4" }, fallbackCount: 2, reasons: ["ok"] },
    );
    assert.equal(sanitizeEvent({ event: "failover", from: 0, to: 1, reason: "http 403", position: 12.5, url: "https://x" }).url, undefined);
  });

  it("carries bounded per-rung status on failed, never a URL", () => {
    const event = sanitizeEvent({
      event: "failed", reason: "no frame", code: "PLAN_NO_FRAME",
      rungs: [
        { index: 0, kind: "hls-media", failed: true, httpStatus: 403, reason: "http 403", url: "https://cdn.test/secret" },
        { index: 1, kind: "hls-master", played: false, httpStatus: 0 },
      ],
    });
    assert.deepEqual(event.rungs, [
      { index: 0, kind: "hls-media", played: false, failed: true, httpStatus: 403, phase: "", reason: "http 403" },
      { index: 1, kind: "hls-master", played: false, failed: false, httpStatus: null, phase: "", reason: "" },
    ]);
    assert.equal(JSON.stringify(event).includes("secret"), false);
    assert.equal(sanitizeEvent({ event: "failed", reason: "x", code: "Y" }).rungs, undefined);
  });

  it("forwards a bounded launch id and drops a malformed one", () => {
    assert.equal(sanitizeEvent({ event: "started", pid: 5, launchId: "planned-42-1" }).launchId, "planned-42-1");
    assert.equal(sanitizeEvent({ event: "started", pid: 5, launchId: "bad id!" }).launchId, undefined);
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

  it("keeps the page title on the intent and every validated rung", () => {
    const result = validateLaunchPlan({
      allowLoopback: true,
      intent: {
        pageUrl: "http://127.0.0.1:9000/watch",
        title: "Episode\nFour: \"The End\"",
        candidates: [entry("http://127.0.0.1:9000/a.mp4")],
      },
    });
    assert.equal(result.ok, true);
    assert.equal(result.intent.title, "Episode Four: \"The End\"", "a newline must not survive into the title");
    const ladder = validateLaunchPlan({
      allowLoopback: true,
      ladder: [entry("http://127.0.0.1:9000/a.mp4", { title: "Rung Title" })],
    });
    assert.equal(ladder.ladder[0].title, "Rung Title", "a validated rung keeps its own title");
    assert.equal(validateLaunchPlan({
      allowLoopback: true,
      ladder: [entry("http://127.0.0.1:9000/a.mp4")],
    }).ladder[0].title, "", "an absent title normalizes to an empty string");
  });

  it("builds per-entry options with a string IPC header list and force-window immediate args", () => {
    const options = planEntryOptions(entry("https://cdn.example.test/a.mp4", {
      start: 2.5,
      headers: {
        Referer: "https://page.example.test/",
        "User-Agent": "Brave/158",
        Accept: "text/html,application/xhtml+xml",
      },
    }));
    // mpv answers a loadfile option map with a non-string value (including a
    // JSON array for a string-list option) with "invalid parameter" and then
    // sits idle, so every value must be a string.
    for (const [key, value] of Object.entries(options)) {
      assert.equal(typeof value, "string", key + " must stay a string");
    }
    assert.equal(options.start, "+2.5");
    // The list uses the CLI form: escaped commas keep header values such as
    // Accept/User-Agent in one field.
    assert.equal(options["http-header-fields"],
      "Referer: https://page.example.test/,User-Agent: Brave/158," +
      "Accept: text/html\\,application/xhtml+xml");
    assert.equal(options.ytdl, "no");
    assert.equal(planEntryOptions(entry("https://cdn.example.test/a.mp4")).start, "none");
    assert.equal("http-header-fields" in planEntryOptions({ url: "https://cdn.example.test/a.mp4", headers: {} }), false);
    const args = planLaunchArgs("pipe-1");
    assert.equal(args.includes("--force-window=immediate"), true);
    // A rejected rung must not end the playlist, and the host quits the
    // finished session itself, so idle stays on for planned launches.
    assert.equal(args.includes("--idle=yes"), true, "a planned player must survive a rejected rung");
    // The script-opts value also carries ytdl_hook-ytdl_path when a yt-dlp
    // build exists on this machine, so match the prefix rather than the whole arg.
    assert.equal(args.some((arg) => arg.startsWith("--script-opts=stream-controller-ladder=1")), true);
    assert.equal(args.includes("--msg-level=ffmpeg=error,demux=error,cplayer=warn"), true);
  });

  it("carries the page title into --force-media-title for a planned rung", () => {
    const titled = entry("http://127.0.0.1:9000/planned.mp4", { title: "Big Buck Bunny (2008)" });
    assert.equal(planEntryOptions(titled)["force-media-title"], "Big Buck Bunny (2008)");
    assert.equal(planPrimaryArgs(titled).includes("--force-media-title=Big Buck Bunny (2008)"), true,
      "the spawn-time per-file group must name the window after the page;");
    // Without a title the option is absent, so mpv keeps its own default.
    assert.equal("force-media-title" in planEntryOptions(entry("http://127.0.0.1:9000/a.mp4")), false);
    // A page title can carry newlines and control characters; mpv gets one line.
    const dirty = entry("http://127.0.0.1:9000/planned.mp4", { title: "  Line one\n\u0007line two  " });
    assert.equal(planEntryOptions(dirty)["force-media-title"], "Line one line two");
    const long = entry("http://127.0.0.1:9000/planned.mp4", { title: "x".repeat(500) });
    assert.equal(planEntryOptions(long)["force-media-title"].length, 200);
  });

  it("waitForPlanFileLoaded polls idle-active plus filename, not the file-loaded event", async () => {
    const commands = [];
    let loaded = false;
    const ipcSend = async (command) => {
      commands.push(command);
      if (command[1] === "idle-active") return { error: "success", data: !loaded };
      if (command[1] === "filename") return { error: "success", data: loaded ? "planned.mp4" : "" };
      return { error: "success", data: null };
    };
    const pending = waitForPlanFileLoaded("pipe-t", { sendIpc: ipcSend, fileLoadedPollMs: 10, fileLoadedWaitMs: 500 });
    await until(() => commands.some((command) => command[1] === "idle-active"));
    loaded = true;
    assert.equal(await pending, true, "a loaded file is idle-active=false with a filename");
    assert.equal(commands.some((command) => command[1] === "file-loaded"), false,
      "file-loaded is an event; polling it as a property answered \"property not found\"");
    const never = await waitForPlanFileLoaded("pipe-t", {
      sendIpc: async (command) => ({ error: "success", data: command[1] === "idle-active" ? true : "" }),
      fileLoadedPollMs: 10,
      fileLoadedWaitMs: 30,
    });
    assert.equal(never, false, "an idle player never looks loaded");
  });

  it("forwards Origin at CLI level and keeps external audio out of loadfile options", () => {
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

    // Shared rung headers are promoted once; the per-file list leaves them out.
    const promote = sharedHeaderPromotion([primary]);
    const options = planEntryOptions(primary, null, promote);
    // Origin stays in the per-file list: mpv replaces the global list with the
    // per-file one for that file, so dropping it here would strip Origin from
    // every request of the primary, nested HLS segments included.
    assert.equal(options["http-header-fields"].includes("Origin: https://page.example.test"), true);
    assert.equal(options["http-header-fields"].includes("Referer:"), false);
    assert.equal(options["http-header-fields"].includes("Cookie: must-stay-per-file-only"), true);
    // Split audio is attached with audio-add after file-loaded. Repeating it
    // here makes mpv open the external HLS audio playlist a second time.
    assert.equal("audio-files" in options, false);
    assert.equal(options.ytdl, "no");

    const args = planLaunchArgs("pipe-1", [], primary, null, { promote });
    assert.equal(args.includes("--http-header-fields=Origin: https://page.example.test"), true);
    assert.equal(args.includes("--referrer=https://page.example.test/"), true);
    assert.equal(args.includes("--user-agent=Brave/158"), true);
    // Secrets stay per-file; no Cookie/Authorization is promoted to a global flag.
    assert.equal(args.some((arg) => /cookie|authorization/i.test(arg)), false);
    // Lower-cased captured names must still be recognised.
    const lowerEntry = entry("https://cdn.example.test/a.m3u8", { headers: { origin: "https://page.test" } });
    const lower = planLaunchArgs("pipe-2", [], lowerEntry, null,
      { promote: sharedHeaderPromotion([lowerEntry]) });
    assert.equal(lower.includes("--http-header-fields=Origin: https://page.test"), true);
    // No duplicate Referer: the promoted name is absent from the per-file list.
    const perFile = planEntryOptions(primary, null, promote)["http-header-fields"];
    assert.equal(perFile.split(",").some((field) => /^Referer:/i.test(field)), false);
  });

  it("opens a synthesized local master with unsafe-playlist and protocol flags", () => {
    const localPath = path.join(os.tmpdir(), "enhanced-mpv-deadbeef.m3u8");
    const primary = entry(localPath, {
      kind: "hls-synthesized",
      localPath,
      sourceUrl: "https://cdn.example.test/video.m3u8?token=video",
      headers: {
        Referer: "https://page.example.test/watch",
        Origin: "https://page.example.test",
        "User-Agent": "Brave/158",
        Cookie: "must-stay-per-file-only",
      },
    });
    const promote = sharedHeaderPromotion([primary]);
    const values = promotedHeaderValues(primary, promote);
    const args = planLaunchArgs("pipe-1", planPrimaryArgs(primary, null, promote, values),
      primary, null, { promote, promoteValues: values });

    // The local master references remote child playlists and segments; mpv and
    // ffmpeg both need explicit permission for that shape.
    assert.equal(args.includes("--load-unsafe-playlists=yes"), true);
    assert.equal(args.includes("--cache-pause-initial=no"), true);
    assert.equal(args.includes("--demuxer-lavf-o-append=http_persistent=1"), true);
    assert.equal(args.includes(
      "--demuxer-lavf-o-append=protocol_whitelist=file,http,https,tcp,tls,crypto"), true);
    // The local path is the file in its own group, URL first.
    const start = args.indexOf("--{");
    const end = args.indexOf("--}", start);
    assert.ok(start >= 0 && end > start);
    assert.equal(args[start + 1], localPath);
    assert.equal(args.slice(start + 1, end).some((arg) => arg.startsWith("--load-unsafe")), false,
      "session options belong outside the per-file group");
    // Headers are promoted once and stay out of the per-file list, so nested
    // HTTPS requests inherit them without a duplicate on the wire.
    assert.equal(args.filter((arg) => arg.startsWith("--referrer=")).length, 1);
    assert.equal(args.filter((arg) => arg.startsWith("--user-agent=")).length, 1);
    // Secrets stay per-file: no Cookie/Authorization global flag.
    assert.equal(args.slice(0, start).some((arg) => /cookie|authorization/i.test(arg)), false);
    const perFile = planEntryOptions(primary, null, promote, values)["http-header-fields"] || "";
    assert.equal(perFile.split(",").some((field) => /^(?:referer|user-agent):/i.test(field)), false);

    // A raw rung keeps the old option set: no unsafe playlist opening.
    const raw = planLaunchArgs("pipe-2", [], entry("https://cdn.example.test/video.m3u8", {
      kind: "hls-media",
    }));
    assert.equal(raw.includes("--load-unsafe-playlists=yes"), false);
    assert.equal(raw.includes("--cache-pause-initial=no"), false);
  });

  it("promotes primary headers globally for audio-add sub-demuxers", () => {
    const primary = entry("https://cdn.example.test/video.m3u8", {
      headers: {
        Referer: "https://page.example.test/",
        Origin: "https://page.example.test",
        "User-Agent": "Brave/158",
        Cookie: "per-file-only",
      },
      audioFiles: [{ url: "https://cdn.example.test/audio/en.m3u8" }],
    });
    // A rung with no headers at all must not stop the promotion: the global
    // flags are the only headers an audio-add sub-demuxer can inherit.
    const bare = entry("https://cdn2.example.test/video.m3u8", { headers: {} });
    const promote = sharedHeaderPromotion([primary, bare]);
    assert.deepEqual(promote.sort(), ["origin", "referer", "user-agent"]);
    const values = promotedHeaderValues(primary, promote);
    const args = planLaunchArgs("pipe-1", [], primary, null, { promote, promoteValues: values });
    assert.equal(args.includes("--referrer=https://page.example.test/"), true);
    assert.equal(args.includes("--user-agent=Brave/158"), true);
    assert.equal(args.includes("--http-header-fields=Origin: https://page.example.test"), true);
    // Exactly one of each global flag, and no Cookie/Authorization promoted.
    assert.equal(args.filter((arg) => arg.startsWith("--referrer=")).length, 1);
    assert.equal(args.some((arg) => /cookie|authorization/i.test(arg)), false);
    // The primary group no longer repeats the promoted headers (no duplicates
    // on the wire) but keeps the non-promotable Cookie.
    const perFile = planEntryOptions(primary, null, promote, values)["http-header-fields"];
    assert.equal(perFile, "Origin: https://page.example.test,Cookie: per-file-only");
    // A rung with a different Referer keeps its own per-file copy, which
    // overrides the global flag for that file only.
    const other = entry("https://cdn3.example.test/video.m3u8", {
      headers: { Referer: "https://other.example.test/" },
    });
    const otherPromote = sharedHeaderPromotion([primary, other]);
    assert.equal(otherPromote.includes("referer"), false);
    const otherPerFile = planEntryOptions(other, null, otherPromote, promotedHeaderValues(primary, otherPromote));
    assert.equal(otherPerFile["http-header-fields"], "Referer: https://other.example.test/");
    assert.equal(otherPromote.includes("user-agent"), true);
    // A header only a fallback carries is still promoted, but the global flags
    // install the primary's values, so that rung keeps its own per-file copy
    // instead of losing the header entirely.
    const noRef = entry("https://cdn4.example.test/video.m3u8", {
      headers: { "User-Agent": "Brave/158" },
    });
    const withRef = entry("https://cdn5.example.test/video.m3u8", {
      headers: { Referer: "https://fallback.example.test/" },
    });
    const mixedPromote = sharedHeaderPromotion([noRef, withRef]);
    assert.deepEqual(mixedPromote.slice().sort(), ["referer", "user-agent"]);
    assert.equal(globalHeaderArgs(noRef, mixedPromote).some((arg) => arg.startsWith("--referrer=")), false);
    const mixedValues = promotedHeaderValues(noRef, mixedPromote);
    assert.equal(planEntryOptions(withRef, null, mixedPromote, mixedValues)["http-header-fields"],
      "Referer: https://fallback.example.test/");
  });

  it("passes the primary URL inside its per-file group and keeps Origin there", () => {
    const primary = entry("https://hls.shegu.net/m3u8_proxy/8700/video.m3u8", {
      kind: "hls-media",
      headers: {
        Referer: "https://page.example.test/",
        Origin: "https://page.example.test",
        "User-Agent": "Brave/158",
        Cookie: "sid=1",
      },
    });
    const promote = sharedHeaderPromotion([primary]);
    const values = promotedHeaderValues(primary, promote);
    const args = planPrimaryArgs(primary, null, promote, values);
    // mpv only applies a --{ ... --} group to files inside it; a URL after --}
    // silently disables every per-file option (ytdl, start, headers, title).
    assert.equal(args[0], "--{");
    assert.equal(args[1], primary.url);
    assert.equal(args.at(-1), "--}");
    assert.equal(args.indexOf(primary.url) < args.indexOf("--}"), true);
    assert.equal(args.filter((arg) => arg === primary.url).length, 1);
    // The per-file header list replaces the global one for this file, so the
    // promoted Origin must be repeated next to the rung's own fields; that list
    // then applies to the nested HLS segment requests as well.
    const fields = args.find((arg) => arg.startsWith("--http-header-fields="));
    assert.equal(fields, "--http-header-fields=Origin: https://page.example.test,Cookie: sid=1");
    // Only mpv-verified per-file options may sit in the spawn-time group; mpv
    // accepts other names there without scoping them, so the group stays lean
    // and everything process-wide is installed once by planLaunchArgs.
    const grouped = args.slice(2, -1).map((arg) => arg.slice(2, arg.indexOf("=")));
    for (const name of grouped) {
      assert.equal(["start", "ytdl", "force-media-title", "http-header-fields"].includes(name), true,
        name + " must not be in the primary per-file group");
    }
    assert.equal(args.some((arg) => arg.startsWith("--resume-playback")), false);
    // The process-wide flag stays for audio-add / sub-add sub-demuxers.
    const launch = planLaunchArgs("pipe-1", [], primary, null, { promote, promoteValues: values });
    assert.equal(launch.includes("--http-header-fields=Origin: https://page.example.test"), true);
    assert.equal(launch.includes("--referrer=https://page.example.test/"), true);
    // Resume and the readahead ramp are session-wide, never per-file.
    assert.equal(launch.includes("--resume-playback=no"), true);
  });

  it("keeps the readahead ramp and headers out of the primary per-file group", () => {
    const primary = entry("https://cdn.example.test/live/index.m3u8", {
      kind: "hls-media",
      headers: { Referer: "https://page.example.test/", Cookie: "sid=1" },
    });
    const cfg = { readaheadRamp: true, startReadaheadSecs: 1.5, playReadaheadSecs: 15 };
    const args = planPrimaryArgs(primary, cfg);
    assert.equal(args.includes("--demuxer-readahead-secs=1.5"), false);
    assert.equal(args.includes("--resume-playback=no"), false);
    const launch = planLaunchArgs("pipe-1", [], primary, cfg);
    assert.equal(launch.includes("--demuxer-readahead-secs=1.5"), true);
    assert.equal(launch.includes("--resume-playback=no"), true);
  });

  it("hands ytdl subtitle options to a page-URL launch", () => {
    const page = entry("https://www.youtube.com/watch?v=abc123", { kind: "page" });
    const cfg = { subtitleLangs: "en,en-US,en-GB" };
    const args = planLaunchArgs("pipe-1", [], page, cfg);
    assert.equal(args.includes("--sid=auto"), true);
    assert.equal(args.includes("--sub-auto=fuzzy"), true);
    assert.equal(args.includes("--slang=en,en-US,en-GB"), true);
    const raw = args.find((arg) => arg.startsWith("--ytdl-raw-options="));
    assert.ok(raw, "a page launch must pass ytdl-raw-options");
    // Values with commas use mpv's %<len>% framing, so match the keys.
    for (const part of ["write-subs=", "write-auto-subs=", "sub-langs=", "en.*", "skip=hls,dash"]) {
      assert.equal(raw.includes(part), true, part + " missing from " + raw);
    }
    // Direct stream rungs are not resolved by yt-dlp and must not get the option.
    const direct = planLaunchArgs("pipe-2", [], entry("https://cdn.example.test/a.mp4"), cfg);
    assert.equal(direct.some((arg) => arg.startsWith("--ytdl-raw-options=")), false);
    // Without a configured list, mpv.conf's edges are preserved: sid stays auto.
    assert.equal(planLaunchArgs("pipe-3", [], page, {}).includes("--sid=auto"), true);
  });

  it("defers an HLS start timestamp to the post-load seek", () => {
    const hls = entry("https://cdn.example.test/video.m3u8", {
      kind: "hls-media",
      start: 42,
      audioFiles: [{ url: "https://cdn.example.test/audio/en.m3u8" }],
    });
    const options = planEntryOptions(hls);
    // mpv has no manifest duration at loadfile time, so the seek is applied by
    // launchPlanned after file-loaded instead of (and not twice via) the rung.
    assert.equal(options.start, "none");
    assert.equal("audio-files" in options, false);
    // Non-HLS rungs keep the timestamp in the loadfile options.
    assert.equal(planEntryOptions(entry("https://cdn.example.test/a.mp4", { start: 42 })).start, "+42");
    assert.equal(planEntryOptions(entry("https://cdn.example.test/a.webm", { start: 2.5 })).start, "+2.5");
    // An HLS rung without a start needs no deferred seek.
    assert.equal(planEntryOptions(entry("https://cdn.example.test/b.m3u8", { kind: "hls-master" })).start, "none");
  });

  it("seeks an HLS start only after the manifest duration is known", async () => {
    const calls = [];
    let duration = 0;
    const ipc = async (command) => {
      calls.push(command);
      if (command[0] === "get_property" && command[1] === "duration") {
        return { error: "success", data: duration };
      }
      return { error: "success", data: null };
    };
    const pending = seekPlannedHlsStart(
      entry("https://cdn.example.test/video.m3u8", { kind: "hls-media", start: 42 }),
      "pipe-1",
      { sendIpc: ipc, hlsDurationPollMs: 10, hlsDurationWaitMs: 500 },
    );
    // Before file-loaded there is no duration: no seek may be issued yet.
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(calls.some((command) => command[0] === "seek"), false);
    duration = 3600;
    const result = await pending;
    assert.equal(result.sought, true);
    assert.deepEqual(calls.filter((command) => command[0] === "seek"),
      [["seek", 42, "absolute+exact"]]);
    // A start past the end of the manifest is not applied.
    const past = await seekPlannedHlsStart(
      entry("https://cdn.example.test/video.m3u8", { kind: "hls-media", start: 9999 }),
      "pipe-2",
      { sendIpc: async (command) => ({ error: "success", data: command[0] === "get_property" ? 100 : null }) },
    );
    assert.equal(past.sought, false);
  });

  it("bounds ffmpeg network reads with per-pair lavf appends", () => {
    const args = planLaunchArgs("pipe-1");
    // A plain --demuxer-lavf-o= replaces mpv.conf's http_persistent/fflags
    // list, and a comma-packed -append value is stored as one unparsed item.
    assert.equal(args.some((arg) => arg.startsWith("--demuxer-lavf-o=")), false);
    const appends = args.filter((arg) => arg.startsWith("--demuxer-lavf-o-append="));
    assert.deepEqual(appends, [
      "--demuxer-lavf-o-append=rw_timeout=4000000",
      "--demuxer-lavf-o-append=reconnect=1",
      "--demuxer-lavf-o-append=reconnect_streamed=1",
      "--demuxer-lavf-o-append=reconnect_delay_max=1",
      "--demuxer-lavf-o-append=probesize=2097152",
      "--demuxer-lavf-o-append=analyzeduration=2000000",
      "--demuxer-lavf-o-append=allowed_extensions=ALL",
    ]);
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

  it("keeps the page as the last rung behind a variant and its master", async () => {
    const master = "https://hls.example.test/m3u8_proxy/8700/master.m3u8";
    const variant = "https://hls.example.test/m3u8_proxy/8700/video_720.m3u8";
    const pageUrl = "https://youtu.be/abc123";
    const playlist = Buffer.from("#EXTM3U\n#EXT-X-VERSION:3\n#EXTINF:4,\nseg.ts\n");
    const masterBody = Buffer.from("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720\n" +
      "video_720.m3u8\n");
    const headers = { Referer: "https://page.example.test/watch" };
    const options = {
      probe: async (candidate) => ({
        ok: true,
        candidate,
        kind: "hls-master",
        effectiveUrl: master,
        headers,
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
    };
    const intent = {
      pageUrl,
      candidates: [{ url: master, kind: "hls-master", headers }],
      nowPlaying: { height: 720 },
    };
    const plan = await buildPlan(intent, { maxHeight: 1080 }, options);
    assert.deepEqual(plan.fallbacks.map((rung) => rung.kind), ["hls-master", "page"]);
    assert.equal(plan.fallbacks[1].url, pageUrl);
    // The page rung inherits the captured request headers for its own requests.
    assert.equal(plan.fallbacks[1].headers.Referer, headers.Referer);

    // pageRung=false restores a manifest-only ladder.
    const off = await buildPlan(intent, { maxHeight: 1080 }, { ...options, pageRung: false });
    assert.deepEqual(off.fallbacks.map((rung) => rung.kind), ["hls-master"]);
  });
});

describe("launchPlanned ladder", () => {
  it("never seeks or adds tracks when the file-loaded wait is false, even after first frame or exit", async () => {
    const child = new FakeChild();
    const writes = [];
    const emitted = [];
    const video = "https://media.example.test/video.m3u8";
    const reply = (cmd) => {
      writes.push(cmd);
      return { error: "success", data: cmd[1] === "duration" ? 120 : null };
    };
    const ipcSession = {
      send: async (cmd) => reply(cmd),
      batchSend: async (commands) => commands.map(reply),
      waitForFileLoadedEvent: async () => false,
      close() {},
    };
    const pending = launchPlanned({ intent: { candidates: [entry(video)] } }, (event) => emitted.push(event), {
      findMpv: () => "mpv",
      spawn: () => child,
      ipcSession,
      config: { keepWarm: false },
      buildPlan: async () => ({
        primary: entry(video, { kind: "hls-media", start: 30, audioFiles: [entry("https://media.example.test/audio.m3u8")] }),
        fallbacks: [],
        subs: [{ url: "https://media.example.test/en.vtt", language: "en" }],
        reasons: [],
      }),
      materializeSubtitles: async () => ["fake.en.srt"],
      isProcessAlive: () => false,
      noFrameTimeoutMs: 300,
    });
    await until(() => emitted.some((event) => event.event === "started"));
    child.stdout.emit("data", Buffer.from('ENHANCED_EVENT {"event":"first-frame","ms":50}\n'));
    await new Promise((resolve) => setImmediate(resolve));
    child.emit("exit", 0);
    await pending;
    assert.deepEqual(writes.filter(([operation, property]) =>
      ["seek", "sub-add", "audio-add"].includes(operation) || property === "duration"), []);
  });

  // Live YouTube prewarm: first-frame fired at 978 ms while the window stayed
  // minimized behind an already-paused tab until split audio attached at
  // 1713 ms. A page that answered the hold has no live position to align, so the
  // handoff must offer its first ready frame instead.
  it("marks a paused handoff so the reveal never waits on live alignment", async () => {
    const cases = [
      { overrides: { handoffPaused: true }, loopback: false, expected: "1", minimized: "yes" },
      { overrides: { handoffPaused: true, handoffLoader: true }, loopback: false, expected: "0", minimized: "no" },
      { overrides: { handoffPaused: true, handoffFeeder: true }, loopback: true, expected: "0", minimized: "yes" },
      { overrides: {}, loopback: false, expected: "0", minimized: "yes" },
    ];
    for (const { overrides, loopback, expected, minimized } of cases) {
      const label = JSON.stringify(overrides);
      const pageUrl = "https://youtu.be/abcdefghijk";
      const url = "https://video.googlevideo.com/videoplayback";
      const source = loopback ? "http://127.0.0.1:9000/relay/master.m3u8" : url;
      const child = new FakeChild();
      const events = [];
      let launch = null;
      const pending = launchPlanned({
        action: "launchHandoff", handoffSource: source, ...overrides,
        intent: { pageUrl, candidates: [{ url: source, kind: "youtube-extracted", frameId: 0 }] },
      }, (event) => events.push(event), {
        config: {}, findMpv: () => "mpv", sendIpc: async () => ({ error: "success" }),
        ...(loopback ? { allowLoopback: true } : {}),
        planOptions: { probe: () => assert.fail("already extracted") },
        buildPlan: async () => ({
          primary: entry(source, { kind: "youtube-extracted", headers: {} }), fallbacks: [], subs: [], reasons: [],
        }),
        spawn: (bin, args, options) => { launch = { args, options }; return child; },
      });
      try {
        await until(() => launch !== null);
        assert.equal(launch.options.env.ENHANCED_MPV_HANDOFF_PAUSED, expected, label);
        assert.ok(launch.args.includes("--window-minimized=" + minimized),
          "the window stays hidden until the handoff reveals the first frame: " + label);
        assert.ok(launch.args.includes("--mute=yes"), label);
      } finally {
        child.emit("exit", 0);
        await pending;
      }
    }
  });

  it("discards audio and subtitles prepared for a superseded failover rung", async () => {
    const child = new FakeChild();
    const writes = [];
    const events = [];
    const urls = ["primary", "first-backup", "second-backup"].map((rung) =>
      "https://media.example.test/" + rung + "/video.m3u8");
    const sidecars = ["first-backup", "second-backup"].map((rung) =>
      ({ url: "https://media.example.test/" + rung + "/en.vtt", language: "en" }));
    const audio = "https://media.example.test/first-backup/audio.m3u8";
    let releaseSubtitle;
    let releaseAudio;
    let preparingSubtitle = false;
    let preparingAudio = false;
    const subtitle = new Promise((resolve) => { releaseSubtitle = resolve; });
    const relay = new Promise((resolve) => { releaseAudio = resolve; });
    const ipcSession = {
      send: async (cmd) => { writes.push(cmd); return { error: "success", data: null }; },
      waitForFileLoadedEvent: async () => true,
      close() {},
    };
    const pending = launchPlanned({ intent: { candidates: [entry(urls[0])] } }, (event) => events.push(event), {
      findMpv: () => "mpv",
      spawn: () => child,
      ipcSession,
      config: { keepWarm: false },
      buildPlan: async () => ({
        primary: entry(urls[0]),
        fallbacks: [
          entry(urls[1], { audioFiles: [entry(audio, { headers: { Referer: "https://player.example.test/" } })], subs: [sidecars[0]] }),
          entry(urls[2], { subs: [sidecars[1]] }),
        ],
        reasons: [],
      }),
      materializeSubtitles: async (payload) => {
        if (payload.subtitles[0].url === sidecars[0].url) {
          preparingSubtitle = true;
          return subtitle;
        }
        return ["second.en.srt"];
      },
      startAudioRelay: async () => { preparingAudio = true; return relay; },
      isProcessAlive: () => false,
      noFrameTimeoutMs: 600,
    });
    const failover = (from, to) => child.stdout.emit("data", Buffer.from(
      "ENHANCED_EVENT " + JSON.stringify({ event: "failover", from, to }) + "\n"));
    await until(() => events.some((event) => event.event === "started"));
    failover(0, 1);
    await until(() => preparingAudio && preparingSubtitle);
    failover(1, 2);
    releaseSubtitle(["first.en.srt"]);
    releaseAudio({ relayUrl: "http://127.0.0.1:11000/abcd/audio.m3u8" });
    await until(() => writes.some((cmd) => cmd[0] === "sub-add" && cmd[1] === "second.en.srt"));
    await new Promise((resolve) => setImmediate(resolve));
    child.emit("exit", 0);
    await pending;
    assert.deepEqual(writes.filter(([cmd]) => cmd === "sub-add" || cmd === "audio-add"),
      [["sub-add", "second.en.srt", "auto", "EN (auto)", "en"]]);
  });

  for (const failure of ["missing binary", "spawn error", "early exit", "retire rejection", "register rejection"]) {
    it("cleans the owned launch once on " + failure, async (t) => {
      const child = new FakeChild();
      const withLock = players.withLock;
      let locks = 0;
      const stopped = [];
      const pid = child.pid;
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "empv-lifecycle-test-"));
      t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
      const registryFile = path.join(dir, "players.json");
      const video = "https://media.example.test/video.m3u8";
      const emitted = [];
      if (failure !== "missing binary") {
        t.mock.method(players, "withLock", async (...args) => {
          locks += 1;
          if (failure === "retire rejection" && locks === 1) throw new Error("retire lock failed");
          if (locks === 2) {
            await new Promise((resolve) => setImmediate(resolve));
            if (failure === "register rejection") throw new Error("registry lock failed");
          }
          return withLock(...args);
        });
      }
      const result = await launchPlanned({ intent: { candidates: [entry(video)] } }, (event) => emitted.push(event), {
        registryFile,
        config: { keepWarm: false },
        noFrameTimeoutMs: 50,
        retireTimeoutMs: 0,
        isProcessAlive: () => false,
        findMpv: () => failure === "missing binary" ? null : "mpv",
        buildPlan: async () => ({
          primary: entry(video, { kind: "hls-media", ssaiAds: true }),
          fallbacks: [],
          reasons: [],
        }),
        startRelay: async () => "http://127.0.0.1:11000/abcd/playlist",
        stopRelay: (token) => stopped.push(token),
        stopAudioRelay: (token) => stopped.push(token),
        spawn: () => {
          if (failure === "spawn error") {
            child.pid = undefined;
            queueMicrotask(() => child.emit("error", new Error("could not spawn")));
          }
          if (failure === "early exit") queueMicrotask(() => child.emit("exit", 1));
          return child;
        },
        sendIpc: async () => ({ error: "success", data: null }),
      });
      assert.equal(result.ok, false);
      assert.equal(emitted.filter(({ event }) => event === "failed" || event === "ended").length, 1);
      assert.equal(emitted.some(({ event }) => event === "started"), false);
      if (failure === "early exit") assert.equal(child.killed, false);
      assert.deepEqual(stopped, ["abcd"]);
      assert.equal(players.readRegistry(registryFile).launches.some((launch) => launch.pid === pid), false);
    });
  }

  it("opens the ladder, forwards markers and ends with the player", async () => {
    const child = new FakeChild();
    const calls = [];
    let spawnArgs = [];
    const ipc = async (command) => {
      calls.push(command);
      return { error: "success", data: command[0] === "get_property" ? 0 : null };
    };
    const emitted = [];
    const deps = {
      findMpv: () => "C:/mpv/mpv.exe",
      spawn: (bin, argv) => { spawnArgs = argv; return child; },
      sendIpc: ipc,
      allowLoopback: true,
      extraMpvArgs: ["--no-config"],
      launchThin: async () => ({ ok: false, error: "should not be used", code: "NOPE" }),
      ipcWaitMs: 50,
      hlsDurationWaitMs: 50,
      pollMs: 150,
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

    // Every rung is on the command line in its own per-file group: a primary
    // rejected at open (403) exits an idle=no player before the host can
    // append anything, so mpv must already own the next entry to advance.
    const groups = [];
    for (let i = 0; i < spawnArgs.length; i += 1) {
      if (spawnArgs[i] === "--{") groups.push(spawnArgs.slice(i + 1, spawnArgs.indexOf("--}", i)));
    }
    assert.equal(groups.length, 2, "one group per ladder rung");
    assert.equal(groups[0][0], "http://127.0.0.1:9000/first.mp4");
    assert.equal(groups[1][0], "http://127.0.0.1:9000/second.mp4");
    assert.equal(groups[1].includes("--start=+4"), true);
    // A rejected rung must not end the playlist, and the host must quit the
    // finished session itself so the failed rung's exit code is not reported.
    assert.equal(spawnArgs.includes("--idle=yes"), true);
    assert.equal(calls.filter((command) => command[0] === "loadfile").length, 0);
    assert.equal(result.ok, true);
    assert.equal(result.events.length, 5);
  });

  it("routes planned seeks and subtitle attaches through one IPC session", async () => {
    const child = new FakeChild(7731);
    const calls = [];
    const session = {
      calls,
      closed: false,
      send(command) {
        calls.push(command);
        if (command[0] === "get_property" && command[1] === "duration") {
          return Promise.resolve({ error: "success", data: 3600 });
        }
        if (command[0] === "get_property" && command[1] === "sid") {
          return Promise.resolve({ error: "success", data: "no" });
        }
        if (command[0] === "get_property" && command[1] === "track-list") {
          return Promise.resolve({ error: "success", data: [{ type: "sub", external: true, id: 3, lang: "en" }] });
        }
        return Promise.resolve({ error: "success", data: command[0] === "get_property" ? false : null });
      },
      async waitForFileLoadedEvent() { calls.push(["wait-file-loaded"]); return true; },
      close() { this.closed = true; },
    };
    const subUrl = "https://cdn.example.test/en.vtt";
    const pending = launchPlanned({
      allowLoopback: true,
      intent: {
        candidates: [{ url: "http://127.0.0.1:9000/live.m3u8", kind: "hls-media" }],
        subs: [{ url: subUrl, language: "en", label: "English", headers: {} }],
      },
    }, () => {}, {
      findMpv: () => "C:/mpv/mpv.exe",
      spawn: () => child,
      ipcSession: session,
      allowLoopback: true,
      ipcWaitMs: 50,
      hlsDurationWaitMs: 50,
      fileLoadedWaitMs: 50,
      pollMs: 150,
      noFrameTimeoutMs: 2000,
      retireTimeoutMs: 10,
      launchThin: async () => ({ ok: false, error: "unused", code: "NOPE" }),
      materializeSubtitles: async () => ["C:/tmp/web-en.srt"],
      buildPlan: async () => ({
        primary: entry("http://127.0.0.1:9000/live.m3u8", { kind: "hls-media", start: 42 }),
        fallbacks: [],
        subs: [{ url: subUrl, language: "en", label: "English", headers: {} }],
      }),
    });

    await until(() => calls.some((command) => command[0] === "sub-add"));
    child.emit("exit", 0);
    await pending;
    assert.equal(calls.filter((command) => command[0] === "seek").length, 1);
    assert.equal(calls.some((command) => command[0] === "wait-file-loaded"), true);
    assert.equal(session.closed, true, "the session is closed with the player");
  });

  it("waits for file-loaded before starting seekPlannedHlsStart when load exceeds 1200 ms", async () => {
    const child = new FakeChild(7732);
    const durationPollTimes = [];
    const seekCalls = [];
    let fileLoadedAt = null;
    const session = {
      closed: false,
      send(command) {
        if (command[0] === "get_property" && command[1] === "duration") {
          durationPollTimes.push(Date.now());
          return Promise.resolve({ error: "success", data: fileLoadedAt !== null ? 3600 : 0 });
        }
        if (command[0] === "seek") {
          seekCalls.push(command);
          return Promise.resolve({ error: "success", data: null });
        }
        return Promise.resolve({ error: "success", data: command[0] === "get_property" ? false : null });
      },
      waitForFileLoadedEvent() {
        return new Promise((resolve) => {
          setTimeout(() => {
            fileLoadedAt = Date.now();
            resolve(true);
          }, 1300);
        });
      },
      close() { this.closed = true; },
    };
    const pending = launchPlanned({
      allowLoopback: true,
      intent: { candidates: [{ url: "http://127.0.0.1:9000/slow.m3u8", kind: "hls-media" }] },
    }, () => {}, {
      findMpv: () => "C:/mpv/mpv.exe",
      spawn: () => child,
      ipcSession: session,
      allowLoopback: true,
      ipcWaitMs: 50,
      pollMs: 150,
      noFrameTimeoutMs: 5000,
      retireTimeoutMs: 10,
      launchThin: async () => ({ ok: false, error: "unused", code: "NOPE" }),
      buildPlan: async () => ({
        primary: entry("http://127.0.0.1:9000/slow.m3u8", { kind: "hls-media", start: 1733 }),
        fallbacks: [],
        reasons: [],
      }),
    });

    await until(() => seekCalls.length > 0, 4000);
    child.emit("exit", 0);
    await pending;
    assert.ok(fileLoadedAt !== null, "file-loaded must have resolved");
    assert.ok(durationPollTimes.length >= 1, "duration must be polled after file-loaded");
    assert.ok(durationPollTimes[0] >= fileLoadedAt,
      "seekPlannedHlsStart must wait for file-loaded before starting duration polls");
    assert.deepEqual(seekCalls, [["seek", 1733, "absolute+exact"]]);
  });

  it("emits started before any blocking HLS seek or IPC wait", async () => {    const child = new FakeChild(9182);
    const emitted = [];
    const ipcCalls = [];
    let ipcAtStarted = null;
    const pending = launchPlanned({
      allowLoopback: true,
      ladder: [entry("http://127.0.0.1:9000/live.m3u8", { kind: "hls-media", start: 30 })],
    }, (event) => {
      if (event.event === "started" && ipcAtStarted === null) ipcAtStarted = ipcCalls.length;
      emitted.push(event);
    }, {
      findMpv: () => "C:/mpv/mpv.exe",
      spawn: () => child,
      // Never answers: an mpv that is alive but not talking must not hold the
      // launch report, the HLS duration poll or the subtitle attach.
      sendIpc: (command) => { ipcCalls.push(command); return new Promise(() => {}); },
      allowLoopback: true,
      ipcWaitMs: 50,
      hlsDurationWaitMs: 50,
      pollMs: 150,
      noFrameTimeoutMs: 20,
      retireTimeoutMs: 10,
      launchThin: async () => ({ ok: false, error: "no page URL", code: "BAD_URL" }),
    });
    await until(() => emitted.some((event) => event.event === "started"));
    // A wall-clock budget flakes when the runner is loaded. At the moment
    // "started" is emitted, no IPC probe or HLS seek may have been made yet.
    assert.equal(ipcAtStarted, 0, "started must not wait on the seek or the IPC probe");
    assert.equal(emitted.find((event) => event.event === "started").pid, 9182);
    assert.equal(ipcCalls.some((command) => command[0] === "get_property" && command[1] === "duration"),
      false, "no seek may be attempted before started");
    child.emit("exit", 0);
    await pending;
  });

  it("fails honestly instead of relaunching a dead URL when no frame arrives", async () => {
    const child = new FakeChild();
    const emitted = [];
    const thinCalls = [];
    const killed = [];
    const ipc = async (command) => ({
      error: "success",
      data: command[0] === "get_property" ? (command[1] === "idle-active" ? true : null) : null,
    });
    const startedAt = Date.now();
    const result = await launchPlanned({
      allowLoopback: true,
      ladder: [entry("http://127.0.0.1:9000/first.mp4")],
    }, (event) => emitted.push(event), {
      findMpv: () => "C:/mpv/mpv.exe",
      spawn: () => child,
      sendIpc: ipc,
      isProcessAlive: (pid) => pid === child.pid,
      killPid: (pid) => killed.push(pid),
      allowLoopback: true,
      ipcWaitMs: 50,
      hlsDurationWaitMs: 50,
      pollMs: 150,
      noFrameTimeoutMs: 40,
      retireTimeoutMs: 20,
      launchThin: async (message) => {
        thinCalls.push(message);
        return { ok: true, pid: 9999, code: "OK" };
      },
    });
    assert.ok(Date.now() - startedAt < 5000, "the stall guard must not wait for the player to exit");
    assert.equal(child.killed, true);
    assert.deepEqual(killed, [child.pid], "the dark window is taken down by pid");
    assert.equal(thinCalls.length, 0, "a zero-frame launch must not spawn a second player");
    assert.equal(result.ok, false);
    assert.equal(result.code, "PLAN_NO_FRAME");
    assert.equal(result.firstFrameMs, 0);
    assert.equal(/no frame within 40 ms/.test(result.error), true);
    assert.deepEqual(emitted.map((event) => event.event), ["planned", "started", "failed"]);
  });

  it("forwards primary User-Agent and Referer as top-level mpv flags", async () => {
    const primary = entry("http://127.0.0.1:9000/first.mp4", {
      headers: {
        Referer: "http://127.0.0.1:9000/",
        "User-Agent": "Brave/158",
        Cookie: "not-a-real-secret",
      },
    });
    const args = planLaunchArgs("pipe-1", [], primary,
      null, { promote: sharedHeaderPromotion([primary]) });
    assert.equal(args.includes("--user-agent=Brave/158"), true);
    assert.equal(args.includes("--referrer=http://127.0.0.1:9000/"), true);
    assert.equal(args.some((a) => a.startsWith("--http-header-fields=") && /user-agent|referer/i.test(a)), false,
      "promoted headers must not also appear in the global http-header-fields list");
    // CRLF/NUL in a header must never reach a CLI argument.
    const dirtyEntry = entry("https://cdn.example.test/a.mp4", {
      headers: { "User-Agent": "Brave\r\nX: 1", Referer: "https://page.example.test/\0" },
    });
    const dirty = planLaunchArgs("pipe-1", [], dirtyEntry,
      null, { promote: sharedHeaderPromotion([dirtyEntry]) });
    assert.equal(dirty.some((a) => /[\r\n\0]/.test(a)), false);

    const child = new FakeChild();
    let spawnArgs = [];
    const deps = {
      findMpv: () => "C:/mpv/mpv.exe",
      spawn: (bin, spawnedArgs) => { spawnArgs = spawnedArgs; return child; },
      sendIpc: async () => ({ error: "success", data: null }),
      allowLoopback: true,
      launchThin: async () => ({ ok: false, error: "unused", code: "NOPE" }),
      ipcWaitMs: 50,
      hlsDurationWaitMs: 50,
      pollMs: 150,
    };
    const pending = launchPlanned({
      allowLoopback: true,
      ladder: [primary, entry("http://127.0.0.1:9000/second.mp4", {
        headers: { Referer: "http://127.0.0.1:9000/", "User-Agent": "Brave/158" },
      })],
    }, () => {}, deps);
    await until(() => spawnArgs.length > 0);
    assert.equal(spawnArgs.includes("--user-agent=Brave/158"), true);
    assert.equal(spawnArgs.includes("--referrer=http://127.0.0.1:9000/"), true);
    assert.equal(spawnArgs.includes("--idle=yes"), true);
    // The cookie must reach mpv (it is a per-file header), but never the log.
    assert.equal(spawnArgs.some((a) => a.includes("not-a-real-secret")), true);
    child.emit("exit", 0);
    const result = await pending;
    // No frame ever rendered: the launch is a failure, not a clean end.
    assert.equal(result.ok, false);
    assert.equal(result.code, "PLAN_NO_FRAME");
    assert.equal(result.command.includes("--user-agent=<redacted>"), true);
    assert.equal(result.command.includes("--referrer=<redacted>"), true);
    assert.equal(result.command.some((a) => a.includes("not-a-real-secret")), false);
  });

  it("keeps mpv terminal logging on so a failed launch can carry a diagnostic tail", () => {
    const args = planLaunchArgs("pipe-1", []);
    // --no-terminal silences every log line on Windows mpv.exe, which is why
    // Copy diagnostics reported stderrTail: [] for a failed FebBox launch.
    assert.equal(args.includes("--no-terminal"), false);
    assert.equal(args.includes("--terminal=yes"), true);
    assert.equal(args.includes("--no-msg-color"), true);
    assert.equal(args.includes("--term-status-msg="), true);
    assert.equal(args.includes("--msg-level=ffmpeg=error,demux=error,cplayer=warn"), true);
  });

  it("captures Windows mpv terminal errors written to stdout", async () => {
    const child = new FakeChild();
    const emitted = [];
    const deps = {
      findMpv: () => "C:/mpv/mpv.exe",
      spawn: () => child,
      sendIpc: async (command) => ({ error: "success", data: command[0] === "get_property" ? 0 : null }),
      allowLoopback: true,
      ipcWaitMs: 50,
      hlsDurationWaitMs: 50,
      pollMs: 150,
      retireTimeoutMs: 20,
      launchThin: async () => ({ ok: false, error: "unused", code: "NOPE" }),
      buildPlan: async () => ({ primary: entry("http://127.0.0.1:9000/first.mp4"), fallbacks: [], reasons: [] }),
    };
    const pending = launchPlanned({
      allowLoopback: true,
      intent: { candidates: [entry("http://127.0.0.1:9000/first.mp4")] },
    }, (event) => emitted.push(event), deps);
    await until(() => emitted.some((event) => event.event === "started"));
    // Windows mpv.exe writes --msg-level output to stdout, not stderr.
    child.stdout.emit("data", Buffer.from(
      "[curl] error: Could not connect to server\n" +
      "Failed to open https://cdn.example.test/a.m3u8?token=SECRETVALUE\n",
    ));
    child.emit("exit", 1);
    await pending;

    const failed = emitted.find((event) => event.event === "failed");
    assert.ok(failed, "a launch without a frame must report failed");
    assert.ok(failed.stderrTail.length >= 1, "stdout log lines must populate stderrTail");
    assert.equal(failed.stderrTail.join(" ").includes("SECRETVALUE"), false);
    assert.equal(/https?:\/\//.test(failed.stderrTail.join(" ")), false);
  });


  it("attaches plan.subs with sub-add after the ladder is loaded", async () => {
    const child = new FakeChild();
    const calls = [];
    const ipc = async (command) => {
      calls.push(command);
      if (command[0] === "get_property") {
        if (command[1] === "playlist") return playlistReply(["http://127.0.0.1:9000/first.mp4"], 0);
        if (command[1] === "idle-active") return { error: "success", data: false };
        if (command[1] === "filename") return { error: "success", data: "first.mp4" };
        return { error: "success", data: 0 };
      }
      return { error: "success", data: null };
    };
    const deps = {
      findMpv: () => "C:/mpv/mpv.exe",
      spawn: () => child,
      sendIpc: ipc,
      allowLoopback: true,
      ipcWaitMs: 50,
      hlsDurationWaitMs: 50,
      pollMs: 150,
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
      ["sub-add", "C:/tmp/web-en.srt", "auto", "English", "en"]);
    assert.deepEqual(calls.find((command) => command[0] === "script-message-to"),
      ["script-message-to", "smart_sub_manager", "set-sub-pref", "en"]);
    assert.equal(planLaunchArgs("pipe-1").includes("--sid=auto"), true);
  });

  it("detects und subtitle languages by content and caps attached tracks at 8", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "enhanced-mpv-lang-"));
    try {
      const write = (name, text) => {
        const file = path.join(dir, name);
        fs.writeFileSync(file, text, "utf8");
        return file;
      };
      const enFile = write("en.srt",
        "1\n00:00:01,000 --> 00:00:02,000\nThe quick brown fox and the dog are with this.\n");
      const esFile = write("es.srt",
        "1\n00:00:01,000 --> 00:00:02,000\nLos amigos que está con ella para esto.\n");
      const neutralFile = write("neutral.srt", "1\n00:00:01,000 --> 00:00:02,000\n...\n");
      const subs = [
        { url: "https://cdn.example.test/es.vtt", language: "und", label: "", headers: {} },
        { url: "https://cdn.example.test/en.vtt", language: "und", label: "", headers: {} },
        ...Array.from({ length: 8 }, (_, i) => ({
          url: "https://cdn.example.test/neutral-" + i + ".vtt",
          language: "und",
          label: "",
          headers: {},
        })),
      ];
      const materialize = async ({ subtitles }) => {
        const url = subtitles[0].url;
        if (url.endsWith("/en.vtt")) return [enFile];
        if (url.endsWith("/es.vtt")) return [esFile];
        return [neutralFile];
      };
      const calls = [];
      const ipc = async (command) => {
        calls.push(command);
        if (command[0] === "get_property" && command[1] === "sid") {
          return { error: "success", data: "no" };
        }
        if (command[0] === "get_property" && command[1] === "track-list") {
          const added = calls.filter((call) => call[0] === "sub-add");
          return {
            error: "success",
            data: added.map((call, i) => ({ type: "sub", external: true, id: 100 + i, lang: call[4] })),
          };
        }
        return { error: "success", data: null };
      };

      const attached = await attachPlannedSubtitles(
        { headers: {}, prefs: { subtitleLangs: "en,en-US,en-GB" } },
        subs,
        "pipe-1",
        { sendIpc: ipc, materializeSubtitles: materialize },
      );
      const adds = calls.filter((call) => call[0] === "sub-add");
      assert.equal(attached.length, 8, "only 8 tracks may attach");
      assert.equal(adds.length, 8, "the cap must bound sub-add, not just the return value");
      assert.equal(adds[0][1], enFile, "English must be attached before Spanish");
      assert.equal(adds[0][4], "en", "English must be detected from its cues");
      assert.equal(adds[0][3], "EN (auto)");
      assert.equal(adds[1][1], esFile, "Spanish is next but still below English");
      assert.equal(adds[1][4], "es", "Spanish must be detected from its cues");
      assert.equal(adds[1][3], "ES (auto)");
      assert.deepEqual(adds.slice(2).map((call) => call[4]), Array(6).fill("und"),
        "the remaining slots keep unlabeled tracks");
      const selection = calls.find((call) => call[0] === "set_property" && call[1] === "sid");
      assert.deepEqual(selection, ["set_property", "sid", 100],
        "the preferred English track must be selected");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps the owning frame eligible for an automatic extractor fallback", async () => {
    const pageUrl = "https://youtu.be/abcdefghijk";
    const url = "https://video.googlevideo.com/videoplayback";
    const child = new FakeChild();
    const events = [];
    const pending = launchPlanned({
      action: "launchHandoff", handoffSource: url,
      intent: { pageUrl, candidates: [{ url, kind: "youtube-extracted", frameId: 0 }] },
    }, (event) => events.push(event), {
      config: {}, findMpv: () => "mpv", spawn: () => child, sendIpc: async () => ({ error: "success" }),
      planOptions: { probe: () => assert.fail("already extracted") },
    });
    try {
      await until(() => events.some((event) => event.event === "started"));
      child.stdout.emit("data", Buffer.from("ENHANCED_EVENT " +
        JSON.stringify({ event: "failover", from: 0, to: 1 }) + "\n"));
      const event = events.find((item) => item.event === "failover");
      assert.equal(event.handoffEligible, true);
      assert.equal(event.pageFallback, true);
    } finally {
      child.emit("exit", 0);
      await pending;
    }
  });

  // A browser AudioTrack carries no default flag and reports "und", so the
  // page's only track must not be mistaken for an explicit language pick: that
  // silently disabled the prewarm on every YouTube click (measured 9.4 s cold).
  // Live Brave reported {"id":"140"} with no language at all; the itag used to
  // read as a dubbed language and dropped the warm entry (8923 ms cold start).
  for (const selectedAudioTrack of [
    { id: "und", language: "und", isDefault: false },
    { id: "140", language: "en", isDefault: true },
    { id: "140" },
    { id: "251-1" },
    { id: "140", language: "" },
    { id: "140", language: "English" },
    undefined,
  ]) {
    it("consumes the prewarm for a default audio selection (" +
        String(selectedAudioTrack && selectedAudioTrack.id) + ")", async () => {
      const pageUrl = "https://www.youtube.com/watch?v=abcdefghijk";
      const media = "https://video.googlevideo.com/videoplayback";
      const page = { kind: "page", url: pageUrl, frameId: 0 };
      const child = new FakeChild();
      const events = [];
      const pending = launchPlanned({
        action: "launchHandoff", handoffSource: pageUrl, usePrewarm: true,
        ...(selectedAudioTrack ? { selectedAudioTrack } : {}),
        intent: { pageUrl, candidates: [page] }, ladder: [page],
      }, (event) => events.push(event), {
        config: {}, findMpv: () => "mpv", spawn: () => child,
        sendIpc: async () => ({ error: "success" }),
        readPrewarm: () => ({ videoUrl: media }),
      });
      await until(() => events.some((event) => event.event === "started"));
      const planned = events.find((event) => event.event === "planned");
      assert.equal(planned.primary.url, media, "the cached stream must open first");
      assert.equal(planned.primary.kind, "youtube-extracted");
      child.emit("exit", 0);
      await pending;
    });
  }

  it("skips the prewarm for an explicit non-default audio language", async () => {
    const pageUrl = "https://www.youtube.com/watch?v=abcdefghijk";
    const page = { kind: "page", url: pageUrl, frameId: 0 };
    const child = new FakeChild();
    const events = [];
    const logged = [];
    const pending = launchPlanned({
      action: "launchHandoff", handoffSource: pageUrl, usePrewarm: true,
      selectedAudioTrack: { id: "140", language: "hi", isDefault: false },
      intent: { pageUrl, candidates: [page] }, ladder: [page],
    }, (event) => events.push(event), {
      config: {}, findMpv: () => "mpv", spawn: () => child,
      sendIpc: async () => ({ error: "success" }),
      appendLaunchLog: (line) => logged.push(line),
      readPrewarm: () => assert.fail("a dubbed language needs a fresh extraction"),
    });
    await until(() => events.some((event) => event.event === "started"));
    const planned = events.find((event) => event.event === "planned");
    assert.equal(planned.primary.kind, "page");
    assert.ok(logged.some((line) => line.includes("prewarm miss reason=explicit-audio")),
      "a cold click names the gate that dropped the entry");
    child.emit("exit", 0);
    await pending;
  });

  it("logs why a click found no prewarm entry", async () => {
    const pageUrl = "https://www.youtube.com/watch?v=abcdefghijk";
    const page = { kind: "page", url: pageUrl, frameId: 0 };
    const child = new FakeChild();
    const events = [];
    const logged = [];
    const pending = launchPlanned({
      action: "launchHandoff", handoffSource: pageUrl, usePrewarm: true,
      intent: { pageUrl, candidates: [page] }, ladder: [page],
    }, (event) => events.push(event), {
      config: {}, findMpv: () => "mpv", spawn: () => child,
      sendIpc: async () => ({ error: "success" }),
      appendLaunchLog: (line) => logged.push(line),
      readPrewarm: () => null,
    });
    await until(() => events.some((event) => event.event === "started"));
    assert.ok(logged.some((line) => line.includes("prewarm miss reason=cold")));
    child.emit("exit", 0);
    await pending;
  });

  it("fails EXTRACT_BUSY without a fallback spawn when the cancelled join has not exited", async () => {
    const pageUrl = "https://www.youtube.com/watch?v=abcdefghijk";
    const page = { kind: "page", url: pageUrl, frameId: 0 };
    const child = new FakeChild();
    const events = [];
    let spawned = 0;
    const pending = launchPlanned({
      action: "launchHandoff", handoffSource: pageUrl, usePrewarm: true,
      intent: { pageUrl, candidates: [page] }, ladder: [page],
    }, (event) => events.push(event), {
      config: {}, findMpv: () => "mpv",
      spawn: () => { spawned++; return child; },
      sendIpc: async () => ({ error: "success" }),
      appendLaunchLog: () => {},
      bridge: { takeWarm: async () => ({ state: "failed", code: "EXTRACT_BUSY", entry: null }) },
      readPrewarm: () => assert.fail("EXTRACT_BUSY must not fall back to the sealed cache"),
    });
    const result = await pending;
    assert.equal(result.ok, false);
    assert.equal(result.code, "EXTRACT_BUSY");
    assert.equal(events.find((event) => event.event === "failed")?.code, "EXTRACT_BUSY");
    assert.equal(spawned, 0, "no independent fallback player/extraction may start");
  });

  it("uses a completed prewarm for its page only and keeps the extractor as fallback", async () => {
    const pageUrl = "https://youtu.be/abcdefghijk";
    const media = "https://video.googlevideo.com/videoplayback";
    const page = { kind: "page", url: pageUrl, frameId: 0 };
    const child = new FakeChild();
    const events = [];
    const pending = launchPlanned({
      action: "launchHandoff", handoffSource: pageUrl, usePrewarm: true,
      intent: { pageUrl, candidates: [page] }, ladder: [page],
    }, (event) => events.push(event), {
      config: {}, findMpv: () => "mpv", spawn: () => child, sendIpc: async () => ({ error: "success" }),
      readPrewarm: (id) => {
        assert.equal(id, "abcdefghijk");
        return { videoUrl: media };
      },
    });
    await until(() => events.some((event) => event.event === "started"));
    child.emit("exit", 0);
    await pending;
    const planned = events.find((event) => event.event === "planned");
    assert.equal(planned.primary.url, media);
    assert.equal(planned.primary.kind, "youtube-extracted");
    assert.equal(planned.fallbackCount, 1);
  });

  it("joins a running prewarm for a generic extractor page instead of extracting again", async () => {
    const resolveCache = require("../resolve-cache");
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "empv-prewarm-join-"));
    const pageUrl = "https://vimeo.com/123456";
    const media = "https://cdn.test/vimeo-123456.mp4";
    const page = { url: pageUrl, kind: "page", frameId: 0 };
    const child = new FakeChild();
    const events = [];
    let waited = 0;
    const pending = launchPlanned({
      action: "launchHandoff", handoffSource: pageUrl, usePrewarm: true,
      intent: { pageUrl, candidates: [page] }, ladder: [page],
    }, (event) => events.push(event), {
      config: {}, findMpv: () => "mpv", spawn: () => child, sendIpc: async () => ({ error: "success" }),
      cacheOptions: { cacheDir },
      waitPrewarm: async (url, options) => {
        waited += 1;
        assert.equal(url, pageUrl);
        assert.equal(options.inFlightWaitMs, 2000, "a click never waits out a slow extractor");
        return { videoUrl: media, headers: {} };
      },
    });
    await until(() => events.some((event) => event.event === "started"));
    child.emit("exit", 0);
    await pending;
    assert.equal(waited, 1, "the in-flight worker was joined, not restarted");
    const planned = events.find((event) => event.event === "planned");
    assert.equal(planned.primary.url, media);
    assert.equal(planned.primary.kind, "extracted");
    assert.equal(resolveCache.readEntry(resolveCache.prewarmKey(pageUrl), { cacheDir }), null,
      "joining never invents a cache entry");
  });

  it("joins a five-second YouTube extraction within the 8500 ms budget", { timeout: 15000 }, async () => {
    const pageUrl = "https://www.youtube.com/watch?v=abcdefghijk";
    const media = "https://video.googlevideo.com/videoplayback";
    const page = { url: pageUrl, kind: "page", frameId: 0 };
    const child = new FakeChild();
    const events = [];
    let starts = 0;
    const pending = launchPlanned({
      action: "launchHandoff", handoffSource: pageUrl, usePrewarm: true,
      intent: { pageUrl, candidates: [page] }, ladder: [page],
    }, (event) => events.push(event), {
      config: {}, findMpv: () => "mpv", spawn: () => child, sendIpc: async () => ({ error: "success" }),
      appendLaunchLog: () => {},
      readPrewarm: () => null,
      startPrewarm: async () => { starts += 1; return { started: true }; },
      // Faithful join semantics: the extraction lands at 5 s, so only a
      // budget that covers 5 s can deliver it to the click.
      waitPrewarm: async (_url, options) => {
        assert.equal(options.inFlightWaitMs, 8500, "eligible YouTube launches join for 8500 ms");
        await new Promise((resolve) => setTimeout(resolve, Math.min(5000, options.inFlightWaitMs)));
        return options.inFlightWaitMs >= 5000 ? { videoUrl: media, headers: {} } : null;
      },
    });
    await until(() => events.some((event) => event.event === "started"), 10000);
    const planned = events.find((event) => event.event === "planned");
    assert.equal(planned.primary.url, media, "the joined extraction opens first");
    assert.equal(planned.primary.kind, "youtube-extracted");
    assert.equal(starts, 0, "an in-flight worker is joined, not restarted");
    child.emit("exit", 0);
    await pending;
  });

  it("starts one deduplicated extraction on a genuine YouTube cold miss", async () => {
    const resolveCache = require("../resolve-cache");
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "empv-prewarm-cold-"));
    const pageUrl = "https://www.youtube.com/watch?v=abcdefghijk";
    const media = "https://video.googlevideo.com/videoplayback";
    const page = { url: pageUrl, kind: "page", frameId: 0 };
    const child = new FakeChild();
    const events = [];
    let starts = 0;
    let entry = null;
    const budgets = [];
    try {
      const pending = launchPlanned({
        action: "launchHandoff", handoffSource: pageUrl, usePrewarm: true,
        intent: { pageUrl, candidates: [page] }, ladder: [page],
      }, (event) => events.push(event), {
        config: {}, findMpv: () => "mpv", spawn: () => child, sendIpc: async () => ({ error: "success" }),
        appendLaunchLog: () => {},
        cacheOptions: { cacheDir },
        readPrewarm: () => entry,
        waitPrewarm: async (_url, options) => { budgets.push(options.inFlightWaitMs); return entry; },
        startPrewarm: async () => {
          starts += 1;
          entry = { videoUrl: media, headers: {} };
          return { started: true };
        },
      });
      await until(() => events.some((event) => event.event === "started"));
      const planned = events.find((event) => event.event === "planned");
      assert.equal(planned.primary.url, media, "the cold-started extraction is joined");
      assert.equal(planned.primary.kind, "youtube-extracted");
      assert.equal(starts, 1, "a genuine cold miss starts exactly one worker");
      assert.equal(budgets[0], 8500, "the cold join uses the YouTube budget");
      assert.equal(
        resolveCache.hasActiveLock(resolveCache.prewarmKey(pageUrl), { cacheDir }), false,
        "no real worker lock was created by the injected starter");
      child.emit("exit", 0);
      await pending;
    } finally {
      fs.rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  it("stays bounded after the YouTube join deadline without starting a duplicate extraction", async () => {
    const resolveCache = require("../resolve-cache");
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "empv-prewarm-expired-"));
    const pageUrl = "https://www.youtube.com/watch?v=abcdefghijk";
    const page = { url: pageUrl, kind: "page", frameId: 0 };
    const child = new FakeChild();
    const events = [];
    const logged = [];
    let starts = 0;
    const key = resolveCache.prewarmKey(pageUrl);
    resolveCache.acquireLock(key, { state: "running", pid: process.pid, startedAt: Date.now() }, { cacheDir });
    try {
      const pending = launchPlanned({
        action: "launchHandoff", handoffSource: pageUrl, usePrewarm: true,
        intent: { pageUrl, candidates: [page] }, ladder: [page],
      }, (event) => events.push(event), {
        config: {}, findMpv: () => "mpv", spawn: () => child, sendIpc: async () => ({ error: "success" }),
        appendLaunchLog: (line) => logged.push(line),
        cacheOptions: { cacheDir },
        readPrewarm: () => null,
        // The deadline expired with the worker still running: bounded miss.
        waitPrewarm: async (_url, options) => {
          assert.equal(options.inFlightWaitMs, 8500);
          return null;
        },
        startPrewarm: async () => { starts += 1; return { started: true }; },
      });
      await until(() => events.some((event) => event.event === "started"));
      const planned = events.find((event) => event.event === "planned");
      assert.equal(planned.primary.kind, "page", "an expired join falls back to the page rung");
      assert.equal(starts, 0, "a still-running worker is never duplicated");
      assert.ok(logged.some((line) => line.includes("prewarm miss reason=cold")));
      child.emit("exit", 0);
      await pending;
    } finally {
      resolveCache.releaseLock(key, { cacheDir });
      fs.rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  // A paused tab never background-prewarmed, so the explicit launch is a
  // cold click. The production bridge port always exposes takeWarm, but with
  // no lease run started it answers an instant miss; that must not shrink
  // the sealed-cache join to the generic budget or skip the cold extraction.
  it("joins a sealed YouTube extraction after an instant lease miss on a paused explicit launch", { timeout: 15000 }, async () => {
    const pageUrl = "https://www.youtube.com/watch?v=abcdefghijk";
    const media = "https://video.googlevideo.com/videoplayback";
    const page = { url: pageUrl, kind: "page", frameId: 0 };
    const child = new FakeChild();
    const events = [];
    const budgets = [];
    let starts = 0;
    const pending = launchPlanned({
      action: "launchHandoff", handoffSource: pageUrl, usePrewarm: true,
      intent: { pageUrl, candidates: [page], nowPlaying: { paused: true, currentTime: 7 } },
      ladder: [page],
    }, (event) => events.push(event), {
      config: {}, findMpv: () => "mpv", spawn: () => child, sendIpc: async () => ({ error: "success" }),
      appendLaunchLog: () => {},
      bridge: { takeWarm: async () => ({ state: "miss", entry: null }) },
      readPrewarm: () => null,
      startPrewarm: async () => { starts += 1; return { started: true }; },
      waitPrewarm: async (_url, options) => {
        budgets.push(options.inFlightWaitMs);
        await new Promise((resolve) => setTimeout(resolve, Math.min(5000, options.inFlightWaitMs)));
        return options.inFlightWaitMs >= 5000 ? { videoUrl: media, headers: {} } : null;
      },
    });
    await until(() => events.some((event) => event.event === "started"), 10000);
    const planned = events.find((event) => event.event === "planned");
    assert.equal(planned.primary.kind, "youtube-extracted",
      "a paused explicit launch joins the sealed extraction instead of the page rung");
    assert.equal(planned.primary.url, media);
    assert.ok(budgets[0] > 8000, "the sealed join keeps the 8500 ms budget after an instant lease miss, got " + budgets[0]);
    assert.equal(starts, 0, "an in-flight sealed worker is joined, not restarted");
    child.emit("exit", 0);
    await pending;
  });

  it("starts one deduplicated extraction after an instant lease miss on a paused explicit launch", async () => {
    const pageUrl = "https://www.youtube.com/watch?v=abcdefghijk";
    const media = "https://video.googlevideo.com/videoplayback";
    const page = { url: pageUrl, kind: "page", frameId: 0 };
    const child = new FakeChild();
    const events = [];
    let starts = 0;
    let entry = null;
    const budgets = [];
    const pending = launchPlanned({
      action: "launchHandoff", handoffSource: pageUrl, usePrewarm: true,
      intent: { pageUrl, candidates: [page], nowPlaying: { paused: true, currentTime: 7 } },
      ladder: [page],
    }, (event) => events.push(event), {
      config: {}, findMpv: () => "mpv", spawn: () => child, sendIpc: async () => ({ error: "success" }),
      appendLaunchLog: () => {},
      bridge: { takeWarm: async () => ({ state: "miss", entry: null }) },
      readPrewarm: () => entry,
      waitPrewarm: async (_url, options) => { budgets.push(options.inFlightWaitMs); return entry; },
      startPrewarm: async () => {
        starts += 1;
        entry = { videoUrl: media, headers: {} };
        return { started: true };
      },
    });
    await until(() => events.some((event) => event.event === "started"));
    const planned = events.find((event) => event.event === "planned");
    assert.equal(planned.primary.kind, "youtube-extracted",
      "a paused explicit cold launch starts and joins one extraction");
    assert.equal(planned.primary.url, media);
    assert.equal(starts, 1, "the cold miss starts exactly one deduplicated extraction");
    assert.ok(budgets[0] > 8000, "the cold join keeps the 8500 ms budget, got " + budgets[0]);
    child.emit("exit", 0);
    await pending;
  });

  it("bounds the combined lease and sealed join to the 8500 ms budget", async () => {
    const pageUrl = "https://www.youtube.com/watch?v=abcdefghijk";
    const media = "https://video.googlevideo.com/videoplayback";
    const page = { url: pageUrl, kind: "page", frameId: 0 };
    const child = new FakeChild();
    const events = [];
    const budgets = [];
    const pending = launchPlanned({
      action: "launchHandoff", handoffSource: pageUrl, usePrewarm: true,
      intent: { pageUrl, candidates: [page], nowPlaying: { paused: true, currentTime: 7 } },
      ladder: [page],
    }, (event) => events.push(event), {
      config: {}, findMpv: () => "mpv", spawn: () => child, sendIpc: async () => ({ error: "success" }),
      appendLaunchLog: () => {},
      bridge: {
        takeWarm: async () => {
          await new Promise((resolve) => setTimeout(resolve, 1200));
          return { state: "miss", entry: null };
        },
      },
      readPrewarm: () => null,
      waitPrewarm: async (_url, options) => { budgets.push(options.inFlightWaitMs); return { videoUrl: media, headers: {} }; },
    });
    await until(() => events.some((event) => event.event === "started"), 5000);
    const planned = events.find((event) => event.event === "planned");
    assert.equal(planned.primary.kind, "youtube-extracted");
    assert.ok(budgets[0] > 7000 && budgets[0] <= 8500,
      "the sealed join gets only the remaining budget after the lease wait, got " + budgets[0]);
    child.emit("exit", 0);
    await pending;
  });

  it("routes a cancelPrewarm action to the resolver without trusting its options", async () => {
    const out = await handle({ action: "cancelPrewarm", url: "https://vimeo.com/555000",
      killPid: () => assert.fail("the message must not supply a kill helper"),
      cacheDir: "C:/must-not-be-used" });
    assert.equal(out.ok, true);
    assert.equal(out.code, "OK");
    assert.equal(out.cancelled, false, "no worker was running");
  });

  it("drops a 403 prewarm entry so the next click extracts again", async () => {
    const resolveCache = require("../resolve-cache");
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "empv-prewarm-403-"));
    const pageUrl = "https://vimeo.com/403403";
    const media = "https://cdn.test/vimeo-403403.mp4";
    const key = resolveCache.prewarmKey(pageUrl);
    resolveCache.writeEntry(key, { pageUrl, videoUrl: media }, { cacheDir });
    assert.ok(resolveCache.readEntry(key, { cacheDir }), "the prewarm must exist before the click");
    const page = { url: pageUrl, kind: "page", frameId: 0 };
    const children = [];
    const events = [];
    const commands = [];
    const pending = launchPlanned({
      action: "launchHandoff", handoffSource: pageUrl, usePrewarm: true,
      intent: { pageUrl, currentTime: 12, candidates: [page] }, ladder: [page],
    }, (event) => events.push(event), {
      config: {}, findMpv: () => "mpv",
      spawn: (_bin, args) => {
        commands.push(args);
        const child = new FakeChild(7000 + children.length);
        children.push(child);
        return child;
      },
      sendIpc: async () => ({ error: "success" }),
      cacheOptions: { cacheDir },
      readPrewarm: (id) => resolveCache.readEntry(id, { cacheDir }),
      waitPrewarm: async () => {
        assert.fail("a completed entry needs no wait");
      },
    });
    await until(() => events.some((event) => event.event === "started"));
    assert.ok(commands[0].includes(media), "the prewarmed stream is opened first");
    children[0].stderr.emit("data", Buffer.from("[curl] HTTP error 403\n"));
    children[0].emit("exit", 2);
    await until(() => events.filter((event) => event.event === "started").length === 2);
    assert.equal(resolveCache.readEntry(key, { cacheDir }), null,
      "a signed 403 URL must never be replayed from the cache");
    children[1].stdout.emit("data", Buffer.from('ENHANCED_EVENT {"event":"first-frame","ms":11}\n'));
    children[1].emit("exit", 0);
    assert.equal((await pending).ok, true);
  });

  for (const warm of [false, true]) {
    it("recovers a pre-frame 403 through a supervised page extractor (" + (warm ? "YouTube prewarm" : "generic site") + ")", async () => {
      const pageUrl = warm ? "https://youtu.be/abcdefghijk" : "https://player.test/watch";
      const url = warm ? "https://video.googlevideo.com/videoplayback" : "https://media.test/movie.mp4";
      const page = { url: pageUrl, kind: "page", frameId: 0 };
      const primary = warm ? page : { url, kind: "progressive", frameId: 0 };
      const children = [];
      const events = [];
      const commands = [];
      const pending = launchPlanned({
        action: "launchHandoff", handoffSource: primary.url, usePrewarm: warm,
        intent: { pageUrl, currentTime: 19, candidates: [primary] }, ladder: [primary],
      }, (event) => events.push(event), {
        config: {}, findMpv: () => "mpv",
        spawn: (_bin, args) => {
          assert.ok(children.length < 2, "only one recovery player is allowed");
          commands.push(args);
          const child = new FakeChild();
          children.push(child);
          return child;
        },
        sendIpc: async () => ({ error: "success" }),
        readPrewarm: () => ({ videoUrl: url }),
      });
      await until(() => events.some((event) => event.event === "started"));
      assert.ok(commands[0].includes(url));
      children[0].stderr.emit("data", Buffer.from("[curl] HTTP error 403\n[demux] Failed to recognize file format.\n"));
      children[0].emit("exit", 2);
      await until(() => events.filter((event) => event.event === "started").length === 2);
      assert.deepEqual(commands[1].filter((arg) => arg.startsWith("https:")), [pageUrl]);
      assert.ok(commands[1].includes("--ytdl=yes"));
      assert.equal(events.find((event) => event.event === "failover").pageFallback, true);
      assert.equal(events.find((event) => event.event === "failover").handoffEligible, true);
      children[1].stdout.emit("data", Buffer.from('ENHANCED_EVENT {"event":"first-frame","ms":15}\n'));
      children[1].emit("exit", 0);
      assert.equal((await pending).ok, true);
      assert.equal(new Set(events.map((event) => event.launchId)).size, 1);
      assert.deepEqual(events.map((event) => event.event), ["planned", "started", "failover", "started", "first-frame", "ended"]);
    });
  }

  it("checks the loaded page or extracted stream before reporting missing browser captions", async () => {
    for (const kind of ["page", "youtube-extracted"]) {
      const child = new FakeChild();
      const events = [];
      const calls = [];
      const pageUrl = "https://youtu.be/abcdefghijk";
      const url = kind === "page" ? pageUrl : "https://video.googlevideo.com/videoplayback";
      const track = { selected: true, url: "https://media.test/live.vtt", language: "en", label: "Live" };
      let loaded = false;
      let subAdded = false;
      const pending = launchPlanned({
        intent: { pageUrl, candidates: [{ url, kind }], tracks: [track], requestSelectedCues: true },
        ladder: [{ url, kind }],
      }, (event) => {
        events.push(event.event);
        if (event.event === "caption-request") {
          void require("../index").handle({ action: "browserCaptionReply", launchId: event.launchId,
            inlineVtt: kind === "page" ? "" : "WEBVTT\n\n00:00.000 --> 00:02.000\nHello\n" });
        }
      }, {
        config: {}, findMpv: () => "mpv", spawn: () => child,
        fileLoadedWaitMs: 1000, fileLoadedPollMs: 10, ipcWaitMs: 50,
        materializeSubtitles: async ({ subtitles }) => subtitles[0].inlineVtt ? ["live.srt"] : [],
        sendIpc: async (command) => {
          calls.push(command);
          if (command[0] === "sub-add") subAdded = true;
          if (command[1] === "playlist") return playlistReply([url], loaded ? 0 : -1);
          if (command[1] === "idle-active") return { error: "success", data: !loaded };
          if (command[1] === "track-list") return { error: "success", data: [subAdded
            ? { type: "sub", external: true, selected: true, lang: "en", id: 3 }
            : { type: "sub", lang: "en", id: 3 }] };
          return { error: "success", data: 0 };
        },
      });
      try {
        await until(() => calls.some((cmd) => cmd[1] === "idle-active"));
        assert.ok(!events.includes("caption-unavailable"));
        assert.ok(!events.includes("caption-request"));
        loaded = true;
        await until(() => calls.some((cmd) => kind === "page" ? cmd[0] === "set_property" && cmd[1] === "sid" :
          cmd[0] === "sub-add" && cmd[1] === "live.srt"));
        assert.equal(events.filter((event) => event === "caption-request").length, 1);
        assert.ok(!events.includes("caption-unavailable"));
      } finally {
        child.emit("exit", 0);
        await pending;
      }
    }
  });

  it("empty browser cues fall back to cached extractor subtitles on a prewarmed YouTube launch", async () => {
    const child = new FakeChild();
    const events = [];
    const calls = [];
    const spawnArgs = [];
    const pageUrl = "https://youtu.be/abcdefghijk";
    const directUrl = "https://video.googlevideo.com/videoplayback";
    const browserUrl = "https://www.youtube.com/api/timedtext?lang=en";
    const extractorUrl = "https://www.youtube.com/api/timedtext?lang=en&kind=asr";
    const track = { selected: true, url: browserUrl, language: "en", label: "English" };
    let loaded = false;
    let subAdded = false;
    let selectedSid = null;
    const pending = launchPlanned({
      usePrewarm: true,
      intent: { pageUrl, candidates: [{ url: pageUrl, kind: "page", frameId: 0 }], tracks: [track], requestSelectedCues: true },
      ladder: [{ url: pageUrl, kind: "page" }],
    }, (event) => {
      events.push(event.event);
      if (event.event === "caption-request") {
        // The owning frame still has no readable cues on the retry read.
        void require("../index").handle({ action: "browserCaptionReply", launchId: event.launchId, inlineVtt: "" });
      }
    }, {
      config: {}, findMpv: () => "mpv",
      spawn: (_bin, args) => { spawnArgs.push(...args); return child; },
      fileLoadedWaitMs: 1000, fileLoadedPollMs: 10, ipcWaitMs: 50,
      readPrewarm: () => ({
        videoUrl: directUrl,
        subtitles: [{ url: extractorUrl, language: "en", name: "English" }],
      }),
      materializeSubtitles: async ({ subtitles }) => {
        const [sub] = subtitles;
        return sub && sub.url === extractorUrl ? ["extractor.en.srt"] : [];
      },
      sendIpc: async (command) => {
        calls.push(command);
        if (command[0] === "sub-add") subAdded = true;
        if (command[0] === "set_property" && command[1] === "sid") selectedSid = command[2];
        if (command[1] === "playlist") return playlistReply([directUrl], loaded ? 0 : -1);
        if (command[1] === "idle-active") return { error: "success", data: !loaded };
        if (command[1] === "sid") return { error: "success", data: selectedSid == null ? "no" : selectedSid };
        if (command[1] === "track-list") return { error: "success", data: subAdded
          ? [{ type: "sub", external: true, selected: selectedSid === 7, lang: "en", id: 7, "external-filename": "extractor.en.srt" }]
          : [] };
        return { error: "success", data: 0 };
      },
    });
    try {
      await until(() => calls.some((cmd) => cmd[1] === "idle-active"));
      assert.ok(!calls.some((cmd) => cmd[0] === "sub-add"), "no sub-add before file-loaded");
      assert.ok(spawnArgs.includes(directUrl), "the prewarmed direct URL plays");
      assert.ok(spawnArgs.includes("--ytdl=no"), "YouTube direct playback is preserved");
      loaded = true;
      await until(() => calls.some((cmd) => cmd[0] === "sub-add" && cmd[1] === "extractor.en.srt"));
      await until(() => calls.some((cmd) => cmd[0] === "set_property" && cmd[1] === "sid"));
      assert.equal(events.filter((event) => event === "caption-request").length, 1,
        "the selected track is retried through the owning frame once");
      assert.ok(!events.includes("caption-unavailable"),
        "the extractor fallback attaches instead of reporting unavailable");
    } finally {
      child.emit("exit", 0);
      await pending;
    }
  });

  it("waits for file-loaded before sub-add so the track can be selected", async () => {
    const child = new FakeChild();
    const calls = [];
    let loaded = false;
    const ipc = async (command) => {
      calls.push(command);
      if (command[0] === "get_property") {
        if (command[1] === "idle-active") return { error: "success", data: !loaded };
        if (command[1] === "playlist") return playlistReply(["http://127.0.0.1:9000/first.mp4"], loaded ? 0 : -1);
        return { error: "success", data: 0 };
      }
      return { error: "success", data: null };
    };
    const deps = {
      findMpv: () => "C:/mpv/mpv.exe",
      spawn: () => child,
      sendIpc: ipc,
      allowLoopback: true,
      ipcWaitMs: 50,
      hlsDurationWaitMs: 50,
      pollMs: 150,
      fileLoadedPollMs: 20,
      fileLoadedWaitMs: 500,
      launchThin: async () => ({ ok: false, error: "unused", code: "NOPE" }),
      buildPlan: async () => ({
        primary: entry("http://127.0.0.1:9000/first.mp4"),
        fallbacks: [],
        reasons: [],
        subs: [{ url: "https://cdn.example.test/en.vtt", language: "en", label: "English", headers: {} }],
      }),
      materializeSubtitles: async () => ["C:/tmp/web-en.srt"],
    };
    const pending = launchPlanned({
      allowLoopback: true,
      intent: { candidates: [entry("http://127.0.0.1:9000/first.mp4")] },
    }, () => {}, deps);
    await until(() => calls.some((command) => command[0] === "get_property" && command[1] === "idle-active"));
    // While mpv is still opening the file there is no track list to add to.
    assert.equal(calls.some((command) => command[0] === "sub-add"), false);
    loaded = true;
    await until(() => calls.some((command) => command[0] === "sub-add"));
    child.emit("exit", 0);
    await pending;
    const loadedAt = calls.findIndex((command) => command[0] === "get_property" && command[1] === "idle-active");
    assert.ok(calls.findIndex((command) => command[0] === "sub-add") > loadedAt);
  });

  it("lets only a page-URL rung use ytdl_hook", () => {
    assert.equal(planEntryOptions({ url: "https://page.example.test/watch", kind: "page" }).ytdl, "yes");
    assert.equal(planEntryOptions(entry("https://cdn.example.test/a.mp4")).ytdl, "no");
  });

  it("attaches paired split HLS audio with audio-add over IPC after loadfile", async () => {
    const child = new FakeChild();
    const calls = [];
    const ipc = async (command) => {
      calls.push(command);
      if (command[1] === "playlist") return playlistReply(["http://127.0.0.1:9000/video.m3u8"], 0);
      return { error: "success", data: command[0] === "get_property" ? 0 : null };
    };
    const audioUrl = "https://hls.shegu.net/m3u8_proxy/8700/audio_128.m3u8";
    const deps = {
      findMpv: () => "C:/mpv/mpv.exe",
      spawn: () => { calls.push(["spawn"]); return child; },
      sendIpc: ipc,
      allowLoopback: true,
      ipcWaitMs: 50,
      hlsDurationWaitMs: 50,
      pollMs: 150,
      launchThin: async () => ({ ok: false, error: "unused", code: "NOPE" }),
      buildPlan: async () => ({
        primary: entry("http://127.0.0.1:9000/video.m3u8", {
          kind: "hls-media",
          headers: { Referer: "https://page.example.test/" },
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
    await until(() => calls.some((command) => command[0] === "spawn"));
    // The attach waits for the video frame: it must not run before it.
    assert.equal(calls.some((command) => command[0] === "audio-add"), false);
    child.stdout.emit("data", Buffer.from('ENHANCED_EVENT {"event":"first-frame","ms":700}\n'));
    await until(() => calls.some((command) => command[0] === "audio-add"));
    child.emit("exit", 0);
    await pending;

    const audioCalls = calls.filter((command) => command[0] === "audio-add");
    assert.deepEqual(audioCalls, [["audio-add", audioUrl, "select"]]);
    assert.ok(calls.findIndex((command) => command[0] === "audio-add") >
      calls.findIndex((command) => command[0] === "spawn"),
    "audio must be attached after the video itself started loading");
  });

  it("re-attaches split audio over IPC when a synthesized master did not embed it", async () => {
    const child = new FakeChild();
    const calls = [];
    const ipc = async (command) => { calls.push(command);
      if (command[1] === "playlist") return playlistReply(["http://127.0.0.1:9000/video.m3u8"], 0); return { error: "success", data: command[0] === "get_property" ? 0 : null }; };
    const audioUrl = "https://hls.shegu.net/m3u8_proxy/8700/audio_128.m3u8";
    const deps = {
      findMpv: () => "C:/mpv/mpv.exe",
      spawn: () => { calls.push(["spawn"]); return child; },
      sendIpc: ipc,
      allowLoopback: true,
      ipcWaitMs: 50,
      hlsDurationWaitMs: 50,
      pollMs: 150,
      launchThin: async () => ({ ok: false, error: "unused", code: "NOPE" }),
      buildPlan: async () => ({
        primary: entry("http://127.0.0.1:9000/video.m3u8", {
          kind: "hls-synthesized",
          localPath: "http://127.0.0.1:9000/video.m3u8",
          sourceUrl: "https://cdn.example.test/video.m3u8",
          embeddedAudioUrls: [],
          audioFiles: [{ url: audioUrl }],
        }),
        fallbacks: [],
        reasons: [],
      }),
    };
    const pending = launchPlanned({
      action: "launchPlan",
      intent: { candidates: [{ url: "http://127.0.0.1:9000/video.m3u8", kind: "hls-video-only" }] },
    }, () => {}, deps);
    await until(() => calls.some((command) => command[0] === "spawn"));
    child.stdout.emit("data", Buffer.from('ENHANCED_EVENT {"event":"first-frame","ms":700}\n'));
    await until(() => calls.some((command) => command[0] === "audio-add"));
    child.emit("exit", 0);
    await pending;

    assert.deepEqual(calls.find((command) => command[0] === "audio-add"), ["audio-add", audioUrl, "select"],
      "a synthesized master without embedded audio must get the IPC audio-add repair");
  });

  it("skips the audio-add repair for a synthesized master that embedded audio", async () => {
    const child = new FakeChild();
    const calls = [];
    const ipc = async (command) => { calls.push(command); return { error: "success", data: command[0] === "get_property" ? 0 : null }; };
    const audioUrl = "https://hls.shegu.net/m3u8_proxy/8700/audio_128.m3u8";
    const deps = {
      findMpv: () => "C:/mpv/mpv.exe",
      spawn: () => { calls.push(["spawn"]); return child; },
      sendIpc: ipc,
      allowLoopback: true,
      ipcWaitMs: 50,
      hlsDurationWaitMs: 50,
      pollMs: 150,
      launchThin: async () => ({ ok: false, error: "unused", code: "NOPE" }),
      buildPlan: async () => ({
        primary: entry("http://127.0.0.1:9000/video.m3u8", {
          kind: "hls-synthesized",
          localPath: "http://127.0.0.1:9000/video.m3u8",
          sourceUrl: "https://cdn.example.test/video.m3u8",
          embeddedAudioUrls: [audioUrl],
          audioFiles: [],
        }),
        fallbacks: [],
        reasons: [],
      }),
    };
    const pending = launchPlanned({
      action: "launchPlan",
      intent: { candidates: [{ url: "http://127.0.0.1:9000/video.m3u8", kind: "hls-video-only" }] },
    }, () => {}, deps);
    await until(() => calls.some((command) => command[0] === "spawn"));
    child.stdout.emit("data", Buffer.from('ENHANCED_EVENT {"event":"first-frame","ms":700}\n'));
    await new Promise((resolve) => setTimeout(resolve, 150));
    child.emit("exit", 0);
    await pending;

    assert.equal(calls.some((command) => command[0] === "audio-add"), false,
      "a synthesized master that embedded audio must not be re-attached over IPC");
  });

  it("keeps the audio-add attach budget per file count and surfaces failures", async () => {
    const child = new FakeChild();
    const calls = [];
    const audioAdds = [];
    const ipc = async (command, _target, _timeoutMs) => {
      calls.push(command);
      if (command[1] === "playlist") return playlistReply(["http://127.0.0.1:9000/video.m3u8"], 0);
      if (command[0] === "audio-add") {
        // Each audio-add costs a full IPC round trip; the old double race gave
        // up after the first-frame wait, discarding later attachments.
        await new Promise((resolve) => setTimeout(resolve, 1200));
        audioAdds.push(command);
      }
      return { error: "success", data: command[0] === "get_property" ? 0 : null };
    };
    const audioUrl = "https://hls.shegu.net/m3u8_proxy/8700/audio_128.m3u8";
    const audioUrl2 = "https://hls.shegu.net/m3u8_proxy/8700/audio_256.m3u8";
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "enhanced-mpv-ipc-audio-"));
    const prevConfigDir = process.env.ENHANCED_MPV_CONFIG_DIR;
    process.env.ENHANCED_MPV_CONFIG_DIR = dir;
    // A thrown assertion or a timeout must still restore the process env, or
    // every later test in this run writes into this deleted temp dir.
    try {
      const deps = {
        findMpv: () => "C:/mpv/mpv.exe",
        spawn: () => { calls.push(["spawn"]); return child; },
        sendIpc: ipc,
        allowLoopback: true,
        ipcWaitMs: 50,
        hlsDurationWaitMs: 50,
        pollMs: 150,
        audioWaitMs: 500,
        launchThin: async () => ({ ok: false, error: "unused", code: "NOPE" }),
        buildPlan: async () => ({
          primary: entry("http://127.0.0.1:9000/video.m3u8", {
            kind: "hls-media",
            audioFiles: [{ url: audioUrl }, { url: audioUrl2 }],
          }),
          fallbacks: [],
          reasons: [],
        }),
      };
      const pending = launchPlanned({
        action: "launchPlan",
        intent: { candidates: [{ url: "http://127.0.0.1:9000/video.m3u8", kind: "hls-video-only" }] },
      }, () => {}, deps);
      // No first-frame marker: the attach budget itself must carry the wait, so
      // the test exercises the race against the per-file-count deadline.
      await until(() => {
        try { return fs.readFileSync(path.join(dir, "last-launch.log"), "utf8").includes("planned split audio attached=2"); }
        catch { return false; }
      }, 8000);
      child.emit("exit", 0);
      await pending;
    } finally {
      if (prevConfigDir === undefined) delete process.env.ENHANCED_MPV_CONFIG_DIR;
      else process.env.ENHANCED_MPV_CONFIG_DIR = prevConfigDir;
    }

    const log = (() => { try { return fs.readFileSync(path.join(dir, "last-launch.log"), "utf8"); } catch { return ""; } })();
    assert.ok(log.includes("planned split audio attached=2"),
      "the per-file-count attach budget must let both audio files attach and report it");
  });

  it("loads an HLS rung without start/audio options, then attaches audio and seeks", async () => {
    const child = new FakeChild();
    const calls = [];
    const audioUrl = "https://hls.shegu.net/m3u8_proxy/8700/audio_128.m3u8";
    const ipc = async (command) => {
      calls.push(command);
      if (command[1] === "playlist") return playlistReply(["http://127.0.0.1:9000/video.m3u8"], 0);
      if (command[0] === "get_property" && command[1] === "idle-active") {
        return { error: "success", data: false };
      }
      if (command[0] === "get_property" && command[1] === "filename") {
        return { error: "success", data: "video.m3u8" };
      }
      if (command[0] === "get_property" && command[1] === "duration") {
        return { error: "success", data: 3600 };
      }
      return { error: "success", data: command[0] === "get_property" ? 0 : null };
    };
    let spawnArgs = [];
    const deps = {
      findMpv: () => "C:/mpv/mpv.exe",
      spawn: (bin, argv) => { calls.push(["spawn"]); spawnArgs = argv; return child; },
      sendIpc: ipc,
      allowLoopback: true,
      ipcWaitMs: 50,
      hlsDurationWaitMs: 50,
      pollMs: 150,
      launchThin: async () => ({ ok: false, error: "unused", code: "NOPE" }),
      buildPlan: async () => ({
        primary: entry("http://127.0.0.1:9000/video.m3u8", {
          kind: "hls-media",
          start: 42,
          audioFiles: [{ url: audioUrl, headers: {} }],
        }),
        fallbacks: [],
        reasons: [],
      }),
    };
    const pending = launchPlanned({
      action: "launchPlan",
      intent: { candidates: [{ url: "http://127.0.0.1:9000/video.m3u8", kind: "hls-video-only" }] },
    }, () => {}, deps);
    await until(() => calls.some((command) => command[0] === "seek"));
    child.stdout.emit("data", Buffer.from('ENHANCED_EVENT {"event":"first-frame","ms":700}\n'));
    await until(() => calls.some((command) => command[0] === "audio-add"));
    child.emit("exit", 0);
    await pending;

    // HLS rungs carry start=none in the spawn-time per-file group (the seek is
    // applied once the manifest duration is known) and never a second audio list.
    assert.ok(spawnArgs.includes("--start=none"), "HLS start must wait for file-loaded");
    assert.equal(spawnArgs.some((a) => a.startsWith("--audio-files")), false,
      "split audio must not be attached twice");
    const loadIndex = calls.findIndex((command) => command[0] === "spawn");
    const seekIndex = calls.findIndex((command) => command[0] === "seek");
    const audioIndex = calls.findIndex((command) => command[0] === "audio-add");
    assert.ok(loadIndex >= 0 && seekIndex > loadIndex && audioIndex >= 0);
    // Audio is attached in the background after the frame, never before the
    // video load/seek path, so a slow audio playlist cannot delay playback.
    assert.ok(audioIndex > seekIndex, "audio attach must not block the video seek");
    assert.deepEqual(calls.find((command) => command[0] === "audio-add"), ["audio-add", audioUrl, "select"]);
  });

  it("reports bounded, redacted mpv stderr when a launch never renders a frame", async () => {
    const child = new FakeChild();
    const emitted = [];
    const ipc = async (command) => ({ error: "success", data: command[0] === "get_property" ? 0 : null });
    const deps = {
      findMpv: () => "C:/mpv/mpv.exe",
      spawn: () => child,
      sendIpc: ipc,
      allowLoopback: true,
      ipcWaitMs: 50,
      hlsDurationWaitMs: 50,
      pollMs: 150,
      launchThin: async () => ({ ok: false, error: "unused", code: "NOPE" }),
      buildPlan: async () => ({ primary: entry("http://127.0.0.1:9000/first.mp4"), fallbacks: [], reasons: [] }),
    };
    const pending = launchPlanned({
      allowLoopback: true,
      intent: { candidates: [entry("http://127.0.0.1:9000/first.mp4")] },
    }, (event) => emitted.push(event), deps);
    await until(() => emitted.some((event) => event.event === "started"));
    child.stderr.emit("data", Buffer.from(
      "[ffmpeg] http error 403 https://cdn.example.test/a.m3u8?token=SECRETVALUE\n" +
      "[cplayer] Failed to open https://cdn.example.test/v.mp4\n",
    ));
    child.emit("exit", 1);
    await pending;

    const failed = emitted.find((event) => event.event === "failed");
    assert.ok(failed, "a launch without a frame must report failed");
    assert.ok(failed.stderrTail.length >= 1, "failed must carry the mpv stderr tail");
    for (const line of failed.stderrTail) {
      assert.equal(line.includes("SECRETVALUE"), false, "query values stay out of stderr tail");
      assert.equal(/https?:\/\//.test(line), false, "URLs stay out of stderr tail");
    }
    assert.ok(failed.stderrTail.join(" ").includes("[url]"));
  });

  it("does not let a stalled split-audio attach hold the launch", async () => {
    const child = new FakeChild();
    const calls = [];
    const audioUrl = "https://hls.shegu.net/m3u8_proxy/8700/audio_128.m3u8";
    const ipc = async (command) => {
      calls.push(command);
      if (command[1] === "playlist") return playlistReply(["http://127.0.0.1:9000/video.m3u8"], 0);
      if (command[0] === "audio-add") return new Promise(() => {}); // never answers
      return { error: "success", data: command[0] === "get_property" ? 0 : null };
    };
    const deps = {
      findMpv: () => "C:/mpv/mpv.exe",
      spawn: () => { calls.push(["spawn"]); return child; },
      sendIpc: ipc,
      allowLoopback: true,
      ipcWaitMs: 50,
      hlsDurationWaitMs: 50,
      pollMs: 150,
      launchThin: async () => ({ ok: false, error: "unused", code: "NOPE" }),
      buildPlan: async () => ({
        primary: entry("http://127.0.0.1:9000/video.m3u8", {
          kind: "hls-media",
          audioFiles: [{ url: audioUrl, headers: {} }],
        }),
        fallbacks: [],
        reasons: [],
      }),
    };
    const pending = launchPlanned({
      allowLoopback: true,
      intent: { candidates: [{ url: "http://127.0.0.1:9000/video.m3u8", kind: "hls-video-only" }] },
    }, () => {}, deps);
    await until(() => calls.some((command) => command[0] === "spawn"));
    child.stdout.emit("data", Buffer.from('ENHANCED_EVENT {"event":"first-frame","ms":500}\n'));
    await until(() => calls.some((command) => command[0] === "audio-add"));
    child.emit("exit", 0);
    const result = await pending;

    assert.equal(result.ok, true);
    assert.ok(result.firstFrameMs > 0);
  });

  it("falls back to the direct launch path when the plan is rejected", async () => {
    const emitted = [];
    let fallbackMessage = null;
    const deps = {
      launchThin: async (message) => { fallbackMessage = message; return { ok: true, pid: 555 }; },
      spawn: () => { throw new Error("must not spawn"); },
      isProcessAlive: () => false,
    };
    const result = await launchPlanned({
      url: "https://page.example.test/watch",
      ladder: [entry("http://127.0.0.1:9000/first.mp4")],
    }, (event) => emitted.push(event), deps);
    assert.equal(result.ok, true);
    assert.deepEqual(emitted.map((event) => event.event), ["started", "ended"]);
    assert.equal(emitted[0].pid, 555);
    // A host retry is labelled so diagnostics do not read it as the planned
    // player, and its end says so too.
    assert.equal(emitted[0].thin, true);
    assert.equal(emitted[1].thin, true);
    // A fallback owns a fresh player instead of attaching to player.json.
    assert.equal(fallbackMessage.noReuse, true);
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
      isProcessAlive: () => false,
    };
    const result = await launchPlanned({
      action: "launchPlan",
      intent: {
        pageUrl: "https://page.example.test/watch",
        candidates: [{ url: "https://cdn.example.test/a/master.m3u8", kind: "hls-master", headers: {} }],
      },
    }, (event) => emitted.push(event), deps);

    assert.deepEqual(emitted.map((event) => event.event), ["planned", "started", "ended"]);
    assert.equal(emitted[0].primary, null);
    assert.deepEqual(emitted[0].reasons, ["DRM protected"]);
    assert.equal(emitted[1].pid, 777);
    assert.equal(fallbackMessage.noReuse, true);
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
      isProcessAlive: () => false,
    };
    const result = await launchPlanned({
      action: "launchPlan",
      intent: { candidates: [
        { url: "https://cdn.test/a.m3u8", kind: "hls-media", staticScore: 3000 },
        { url: "https://cdn.test/b.mp4", kind: "progressive", staticScore: 800 },
      ] },
    }, (event) => emitted.push(event), deps);

    assert.equal(spawned, false);
    assert.deepEqual(emitted.map((event) => event.event), ["planned", "started", "ended"]);
    assert.deepEqual(emitted[0].reasons, ["No playable stream"]);
    assert.equal(emitted[0].primary, null);
    assert.equal(fallbackMessage && fallbackMessage.url, "https://cdn.test/a.m3u8");
    assert.equal(result.ok, true);
    assert.equal(result.planned, false);
  });

  it("keeps the page title and the paired audio on a thin fallback launch", async () => {
    const emitted = [];
    let fallbackMessage = null;
    const audioUrl = "https://hls.shegu.net/m3u8_proxy/8700/audio_128.m3u8";
    const deps = {
      findMpv: () => "C:/mpv/mpv.exe",
      spawn: () => { throw new Error("must not spawn an empty playlist"); },
      buildPlan: async () => ({
        // A primary survived planning but carries no playable URL.
        primary: {
          kind: "hls-media",
          title: "Plan title",
          audioFiles: [{ url: audioUrl, headers: { Referer: "https://page.example.test/" } }],
        },
        fallbacks: [],
        reasons: ["No playable stream"],
      }),
      launchThin: async (message) => { fallbackMessage = message; return { ok: true, pid: 432 }; },
      isProcessAlive: () => false,
    };
    await launchPlanned({
      action: "launchPlan",
      intent: {
        pageUrl: "https://page.example.test/watch",
        title: "My Show",
        candidates: [{ url: "https://cdn.example.test/a/master.m3u8", kind: "hls-master", staticScore: 900 }],
      },
    }, (event) => emitted.push(event), deps);

    assert.equal(fallbackMessage.url, "https://page.example.test/watch");
    assert.equal(fallbackMessage.title, "My Show",
      "the retry must not show the raw URL in the titlebar");
    assert.equal(fallbackMessage.audioUrl, audioUrl, "the paired split audio travels with the retry");
    assert.deepEqual(fallbackMessage.audioHeaders, { Referer: "https://page.example.test/" });
  });

  it("reports a player that exits right after spawn without waiting out the no-frame ceiling", async () => {
    const emitted = [];
    const child = new FakeChild();
    const deps = {
      findMpv: () => "C:/mpv/mpv.exe",
      spawn: () => child,
      sendIpc: async () => ({ error: "success", data: null }),
      allowLoopback: true,
      ipcWaitMs: 20,
      hlsDurationWaitMs: 20,
      pollMs: 200,
      retireTimeoutMs: 10,
      // Deliberately far above the wall-clock budget: the exit listener wins.
      noFrameTimeoutMs: 5000,
      isProcessAlive: () => false,
      launchThin: async () => ({ ok: false, error: "unused", code: "NOPE" }),
    };
    const startedAt = Date.now();
    const pending = launchPlanned({
      allowLoopback: true,
      ladder: [entry("http://127.0.0.1:9000/first.mp4")],
    }, (event) => emitted.push(event), deps);
    await until(() => child.listenerCount("exit") > 0);
    child.emit("exit", 0);
    const result = await pending;

    assert.ok(Date.now() - startedAt < 4000,
      "an early exit must not wait out the 12 s no-frame ceiling");
    assert.equal(result.ok, false);
    assert.equal(result.code, "PLAN_NO_FRAME");
    assert.equal(emitted.some((event) => event.event === "failed" &&
      /exited before playback/.test(event.reason)), true);
  });

  it("binds the new rung's split audio after a failover", async () => {
    const child = new FakeChild();
    const calls = [];
    const playing = 1;
    const ipc = async (command) => {
      calls.push(command);
      if (command[0] !== "get_property") return { error: "success", data: null };
      if (command[1] === "idle-active") return { error: "success", data: false };
      if (command[1] === "playlist") return playlistReply(["http://127.0.0.1:9000/video.m3u8", "http://127.0.0.1:9000/raw.m3u8"], playing);
      return { error: "success", data: 0 };
    };
    const firstAudio = "https://hls.shegu.net/m3u8_proxy/8700/audio_a.m3u8";
    const secondAudio = "https://hls.shegu.net/m3u8_proxy/8700/audio_b.m3u8";
    const deps = {
      findMpv: () => "C:/mpv/mpv.exe",
      spawn: () => { calls.push(["spawn"]); return child; },
      sendIpc: ipc,
      allowLoopback: true,
      ipcWaitMs: 20,
      hlsDurationWaitMs: 20,
      fileLoadedWaitMs: 200,
      fileLoadedPollMs: 10,
      pollMs: 200,
      retireTimeoutMs: 10,
      isProcessAlive: () => false,
      launchThin: async () => ({ ok: false, error: "unused", code: "NOPE" }),
      buildPlan: async () => ({
        primary: entry("http://127.0.0.1:9000/video.m3u8", {
          kind: "hls-media",
          audioFiles: [{ url: firstAudio }],
        }),
        fallbacks: [entry("http://127.0.0.1:9000/raw.m3u8", {
          kind: "hls-video-only",
          audioFiles: [{ url: secondAudio }],
        })],
        reasons: [],
      }),
    };
    const pending = launchPlanned({
      action: "launchPlan",
      intent: { candidates: [{ url: "http://127.0.0.1:9000/video.m3u8", kind: "hls-video-only" }] },
    }, () => {}, deps);
    await until(() => calls.some((command) => command[0] === "spawn"));
    child.stdout.emit("data", Buffer.from(
      'ENHANCED_EVENT {"event":"failover","from":0,"to":1,"reason":"http 403"}\n'));
    await until(() => calls.some((command) => command[0] === "audio-add" && command[1] === secondAudio));
    child.emit("exit", 0);
    await pending;

    const added = calls.filter((command) => command[0] === "audio-add").map((command) => command[1]);
    assert.ok(added.includes(secondAudio), "rung 1 must announce and add its own split audio");
  });

  it("re-attaches plan.subs to the rung mpv fails over to", async () => {
    const child = new FakeChild();
    const calls = [];
    let playing = 0;
    const ipc = async (command) => {
      calls.push(command);
      if (command[0] !== "get_property") return { error: "success", data: null };
      if (command[1] === "idle-active") return { error: "success", data: false };
      if (command[1] === "playlist") return playlistReply(["http://127.0.0.1:9000/video.m3u8", "http://127.0.0.1:9000/raw.m3u8"], playing);
      return { error: "success", data: 0 };
    };
    const deps = {
      findMpv: () => "C:/mpv/mpv.exe",
      spawn: () => child,
      sendIpc: ipc,
      allowLoopback: true,
      ipcWaitMs: 20,
      hlsDurationWaitMs: 20,
      fileLoadedWaitMs: 200,
      fileLoadedPollMs: 10,
      pollMs: 200,
      retireTimeoutMs: 10,
      isProcessAlive: () => false,
      launchThin: async () => ({ ok: false, error: "unused", code: "NOPE" }),
      buildPlan: async () => ({
        primary: entry("http://127.0.0.1:9000/video.m3u8", { kind: "hls-media" }),
        fallbacks: [entry("http://127.0.0.1:9000/raw.m3u8", { kind: "hls-video-only" })],
        reasons: [],
        subs: [{ url: "https://cdn.example.test/en.vtt", language: "en", label: "English", headers: {} }],
      }),
      materializeSubtitles: async () => ["C:/tmp/web-en.srt"],
    };
    const pending = launchPlanned({
      action: "launchPlan",
      intent: { candidates: [{ url: "http://127.0.0.1:9000/video.m3u8", kind: "hls-video-only" }] },
    }, () => {}, deps);
    await until(() => calls.some((command) => command[0] === "sub-add"));
    const before = calls.filter((command) => command[0] === "sub-add").length;
    playing = 1;
    child.stdout.emit("data", Buffer.from(
      'ENHANCED_EVENT {"event":"failover","from":0,"to":1,"reason":"http 403"}\n'));
    await until(() => calls.filter((command) => command[0] === "sub-add").length > before);
    child.emit("exit", 0);
    await pending;
    assert.ok(
      calls.filter((command) => command[0] === "sub-add").length > before,
      "the failover rung must re-add plan.subs to its own playlist entry"
    );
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

  it("reports redacted mpv stderr and the failing rung when no frame arrives", async () => {
    const master = "https://hls.example.test/m3u8_proxy/8700/master.m3u8";
    const emitted = [];
    let thinCalls = 0;
    const child = new FakeChild();
    const deps = {
      config: { pageRung: false },
      findMpv: () => "C:/mpv/mpv.exe",
      spawn: () => child,
      sendIpc: async (command) => ({ error: "success", data: command[0] === "get_property" ? 0 : null }),
      allowLoopback: true,
      ipcWaitMs: 50,
      hlsDurationWaitMs: 50,
      pollMs: 150,
      retireTimeoutMs: 20,
      launchThin: async () => { thinCalls += 1; return { ok: false, error: "BAD_URL", code: "BAD_URL" }; },
      buildPlan: async () => ({ primary: entry(master, { kind: "hls-master" }), fallbacks: [], reasons: [] }),
    };
    const pending = launchPlanned({
      action: "launchPlan",
      intent: { pageUrl: "https://page.example.test/watch", candidates: [{ url: master, kind: "hls-master" }] },
    }, (event) => emitted.push(event), deps);
    await until(() => emitted.some((event) => event.event === "started"));
    child.stderr.emit("data", Buffer.from('[curl] HTTP error 403\n'));
    child.stderr.emit("data", Buffer.from('[ffmpeg] Failed to open URL: ' + master + '?KEY7=secret\n'));
    child.stderr.emit("data", Buffer.from('[demux] hls.example.test/seg.ts?KEY7=secret forbidden\n'));
    child.emit("exit", 1);
    await pending;
    const failed = emitted.find((event) => event.event === "failed");
    assert.ok(failed);
    assert.equal(failed.code, "PLAN_NO_FRAME");
    assert.match(failed.reason, /Failed to open URL/);
    assert.doesNotMatch(failed.reason, /KEY7=secret/);
    // The rung carries the status that stopped it, never the signed URL.
    assert.equal(failed.rungs[0].httpStatus, 403);
    assert.equal(failed.rungs[0].failed, true);
    assert.doesNotMatch(JSON.stringify(failed.rungs), /KEY7|m3u8_proxy/);
    assert.equal(thinCalls, 0);
    assert.deepEqual(emitted.map((event) => event.event), ["planned", "started", "failed"]);
  });

  it("keeps option-reset noise out of stderrTail and records the failing phase", async () => {
    const child = new FakeChild();
    const emitted = [];
    const pending = launchPlanned({
      allowLoopback: true,
      ladder: [entry("http://127.0.0.1:9000/first.mp4")],
    }, (event) => emitted.push(event), {
      findMpv: () => "C:/mpv/mpv.exe",
      spawn: () => child,
      sendIpc: async (command) => ({ error: "success", data: command[0] === "get_property" ? 0 : null }),
      allowLoopback: true,
      ipcWaitMs: 50,
      hlsDurationWaitMs: 50,
      pollMs: 150,
      retireTimeoutMs: 20,
      isProcessAlive: () => false,
      launchThin: async () => ({ ok: false, error: "unused", code: "NOPE" }),
    });
    await until(() => emitted.some((event) => event.event === "started"));
    child.stdout.emit("data", Buffer.from(
      "[modernz] keeponpause value 'yes' is invalid. Resetting to 'no'.\n"));
    child.stdout.emit("data", Buffer.from("[ffmpeg] https: HTTP error 403\n"));
    child.stdout.emit("data", Buffer.from("[ffmpeg] Failed to open segment 3 of playlist 0\n"));
    child.emit("exit", 1);
    await pending;
    const failed = emitted.find((event) => event.event === "failed");
    assert.ok(failed);
    assert.equal(failed.stderrTail.some((line) => /keeponpause/.test(line)), false,
      "an option reset is not a launch error");
    assert.equal(failed.stderrTail.some((line) => /HTTP error 403/.test(line)), true);
    assert.equal(failed.rungs[0].httpStatus, 403);
    assert.equal(failed.rungs[0].phase, "segment");
  });

  it("kills the tree and emits one failed event when every rung is dead", async () => {
    const primary = entry("http://127.0.0.1:9000/first.mp4", {
      headers: {
        Referer: "http://127.0.0.1:9000/page",
        Origin: "http://127.0.0.1:9000",
        "User-Agent": "Brave/158",
        Cookie: "sid=1",
      },
    });
    const child = new FakeChild(5150);
    const emitted = [];
    const killed = [];
    let thinCalls = 0;
    const deps = {
      findMpv: () => "C:/mpv/mpv.exe",
      spawn: () => child,
      sendIpc: async (command) => ({ error: "success", data: command[0] === "get_property" ? 0 : null }),
      allowLoopback: true,
      ipcWaitMs: 50,
      hlsDurationWaitMs: 50,
      pollMs: 150,
      retireTimeoutMs: 20,
      noFrameTimeoutMs: 80,
      isProcessAlive: (pid) => pid === child.pid,
      killPid: (pid) => killed.push(pid),
      launchThin: async () => { thinCalls += 1; return { ok: true, pid: 606 }; },
    };
    const pending = launchPlanned({
      allowLoopback: true,
      referer: "http://127.0.0.1:9000/page",
      userAgent: "PageUA/1",
      ladder: [primary, entry("http://127.0.0.1:9000/second.mp4")],
    }, (event) => emitted.push(event), deps);
    await until(() => emitted.some((event) => event.event === "started"));
    child.stderr.emit("data", Buffer.from("[curl] HTTP error 403\n"));
    child.stdout.emit("data", Buffer.from('ENHANCED_EVENT {"event":"failover","from":0,"to":1,"reason":"http 403"}\n'));
    const result = await pending;

    assert.equal(result.ok, false);
    assert.equal(result.code, "PLAN_NO_FRAME");
    assert.equal(result.firstFrameMs, 0);
    assert.equal(thinCalls, 0, "the dead URL must not be relaunched through launchThin");
    assert.equal(child.killed, true);
    assert.deepEqual(killed, [child.pid], "taskkill by pid takes the whole tree");
    const failed = emitted.filter((event) => event.event === "failed");
    assert.equal(failed.length, 1, "exactly one failed event");
    assert.deepEqual(failed[0].rungs.map((rung) => [rung.index, rung.failed, rung.httpStatus]),
      [[0, true, 403], [1, true, null]]);
    assert.equal(emitted.some((event) => event.event === "ended"), false,
      "a failed launch must not also report a clean end");
    assert.deepEqual(emitted.map((event) => event.event), ["planned", "started", "failover", "failed"]);
  });

  it("keeps an idle page fallback alive past the generic grace until it renders", async () => {
    const child = new FakeChild();
    const quits = [];
    const events = [];
    const pageUrl = "https://www.youtube.com/watch?v=abcdefghijk";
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
      noFrameTimeoutMs: 5000,
      pageFallbackTimeoutMs: 5000,
      appendLaunchLog: () => {},
      launchThin: async () => ({ ok: false, error: "unused", code: "NOPE" }),
    };
    const pending = launchPlanned({
      allowLoopback: true,
      intent: { pageUrl, candidates: [{ url: pageUrl, kind: "page" }] },
      ladder: [
        entry("http://127.0.0.1:9000/first.mp4"),
        entry("http://127.0.0.1:9000/page", { kind: "page", url: pageUrl }),
      ],
    }, (event) => events.push(event), deps);
    await until(() => events.some((event) => event.event === "started"));
    // A pre-load stall advances the ladder to the page rung, whose own
    // extractor keeps mpv idle well past the generic 50 ms grace.
    child.stdout.emit("data", Buffer.from(
      'ENHANCED_EVENT {"event":"failover","from":0,"to":1,"reason":"pre-load-stall"}\n'));
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.equal(events.find((event) => event.event === "failover")?.pageFallback, true);
    assert.equal(quits.length, 0, "generic idle cleanup must not quit a loading page fallback");
    child.stdout.emit("data", Buffer.from('ENHANCED_EVENT {"event":"first-frame","ms":400}\n'));
    child.stdout.emit("data", Buffer.from('ENHANCED_EVENT {"event":"first-frame","ms":410}\n'));
    child.emit("exit", 0);
    const result = await pending;
    assert.equal(result.ok, true);
    assert.equal(events.filter((event) => event.event === "first-frame").length, 1,
      "the rendered page fallback reports exactly one first frame");
    assert.equal(quits.length, 0);
    const ended = events.find((event) => event.event === "ended");
    assert.equal(ended.termination?.initiator, "mpv");
    assert.equal(ended.termination?.exitCode, 0);
  });

  it("retires a page fallback that never renders after its own startup deadline", async () => {
    const child = new FakeChild();
    const quits = [];
    const events = [];
    const pageUrl = "https://www.youtube.com/watch?v=abcdefghijk";
    const deps = {
      findMpv: () => "C:/mpv/mpv.exe",
      spawn: () => child,
      sendIpc: async (command) => {
        if (command[0] === "quit") {
          quits.push(command);
          queueMicrotask(() => child.emit("exit", 0));
        }
        return {
          error: "success",
          data: command[0] === "get_property" && command[1] === "idle-active" ? true : 0,
        };
      },
      allowLoopback: true,
      pollMs: 20,
      idleQuitGraceMs: 50,
      noFrameTimeoutMs: 5000,
      pageFallbackTimeoutMs: 300,
      appendLaunchLog: () => {},
      launchThin: async () => ({ ok: false, error: "unused", code: "NOPE" }),
    };
    const pending = launchPlanned({
      allowLoopback: true,
      intent: { pageUrl, candidates: [{ url: pageUrl, kind: "page" }] },
      ladder: [
        entry("http://127.0.0.1:9000/first.mp4"),
        entry("http://127.0.0.1:9000/page", { kind: "page", url: pageUrl }),
      ],
    }, (event) => events.push(event), deps);
    await until(() => events.some((event) => event.event === "started"));
    child.stdout.emit("data", Buffer.from(
      'ENHANCED_EVENT {"event":"failover","from":0,"to":1,"reason":"pre-load-stall"}\n'));
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(quits.length, 0, "the page fallback owns its startup window");
    await until(() => quits.length > 0, 3000);
    const result = await pending;
    assert.equal(result.ok, false);
    assert.equal(result.code, "PLAN_NO_FRAME");
    assert.equal(events.filter((event) => event.event === "first-frame").length, 0);
    assert.equal(events.some((event) => event.event === "ended"), false,
      "a permanently failed page fallback reports failed, not a clean end");
    const failed = events.find((event) => event.event === "failed");
    assert.equal(failed?.code, "PLAN_NO_FRAME");
    assert.deepEqual(failed.rungs.map((rung) => [rung.index, rung.failed]), [[0, true], [1, true]]);
    assert.equal(failed.termination?.initiator, "host-idle-quit");
    assert.equal(failed.termination?.rungReason, "pre-load-stall");
    assert.equal(result.termination?.initiator, "host-idle-quit");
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

  async function runStrategyLaunch(markers, { attachReply = "error", waitForAudio = false } = {}) {
    const child = new FakeChild();
    const recorded = [];
    const writes = [];
    const started = [];
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "empv-rung-outcome-"));
    const telemetryPath = path.join(dir, "telemetry.jsonl");
    let spawned = false;
    const deps = {
      telemetryPath,
      registryFile: path.join(dir, "players.json"),
      isProcessAlive: () => false,
      retireTimeoutMs: 10,
      findMpv: () => "C:/mpv/mpv.exe",
      spawn: () => { spawned = true; return child; },
      ipcSession: {
        waitForFileLoadedEvent: async () => true,
        send: async (command) => {
          writes.push(command);
          return { error: command[0] === "audio-add" ? attachReply : "success", data: null };
        },
        close() {},
      },
      allowLoopback: true,
      pollMs: 50,
      launchThin: async () => ({ ok: false, error: "unused", code: "NOPE" }),
      buildPlan: async () => ({
        primary: { ...entry("http://127.0.0.1:9000/video.mp4"), kind: "hls-master" },
        fallbacks: [
          { ...entry("http://127.0.0.1:9000/split.m3u8"), kind: "hls-media",
            audioFiles: [entry("http://127.0.0.1:9000/audio.m3u8")] },
          { ...entry("http://127.0.0.1:9000/page"), kind: "page" },
        ],
        reasons: [],
      }),
      originStrategy: { recordLaunchOutcomes: (...args) => recorded.push(args) },
    };
    try {
      const pending = launchPlanned({
        allowLoopback: true,
        intent: { candidates: [{ url: "http://127.0.0.1:9000/video.mp4", kind: "hls-master" }] },
      }, (event) => started.push(event), deps);
      await until(() => spawned && started.some((event) => event.event === "started"));
      for (const marker of markers) {
        child.stdout.emit("data", Buffer.from("ENHANCED_EVENT " + JSON.stringify(marker) + "\n"));
      }
      if (waitForAudio) await until(() => writes.some(([command]) => command === "audio-add"));
      child.emit("exit", 0);
      const result = await pending;
      const telemetry = fs.readFileSync(telemetryPath, "utf8").trim().split("\n").map(JSON.parse);
      assert.equal(telemetry.length, 1);
      const [[host, attempts]] = recorded;
      assert.equal(recorded.length, 1);
      assert.equal(host, "127.0.0.1");
      return { result, attempts, row: telemetry[0] };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  it("records the leading arm and first-frame outcome once per launch", async () => {
    const { result, attempts } = await runStrategyLaunch([{ event: "first-frame", ms: 450 }]);
    assert.equal(result.ok, true);
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0].arm, "direct-primary");
    assert.equal(attempts[0].firstFrame, true);
    assert.equal(attempts[0].firstFrameMs, 450);
    assert.equal(attempts[0].audioOk, false, "absence of external audio proves nothing about playback audio");
  });

  it("credits the fallback that rendered the first frame even after a later switch", async () => {
    const { result, attempts, row } = await runStrategyLaunch([
      { event: "failover", from: 0, to: 1 },
      { event: "first-frame", ms: 750 },
      { event: "telemetry", aid: "no", samplerate: 0, height: 720 },
      { event: "failover", from: 1, to: 2 },
      { event: "first-frame", ms: 850 },
      { event: "telemetry", aid: "1", samplerate: 48000, height: 1080 },
    ]);
    assert.equal(result.ok, true);
    assert.deepEqual(attempts.map((outcome) =>
      [outcome.arm, outcome.firstFrame, outcome.firstFrameMs, outcome.audioOk, outcome.actualHeight, outcome.failoverCount]), [
      ["direct-primary", false, 0, true, 0, 1],
      ["ipc-audio-add", true, 750, false, 720, 0],
      ["ytdl-page-rung", true, 850, true, 1080, 0],
    ]);
    assert.equal(row.actualHeight, 720);
    assert.equal(row.audioOk, false);
  });

  for (const attachReply of ["error", "success"]) {
    it("uses the fallback's own audio attach result without telemetry: " + attachReply, async () => {
      const { attempts, row } = await runStrategyLaunch([
        { event: "failover", from: 0, to: 1 },
        { event: "first-frame", ms: 750 },
      ], { attachReply, waitForAudio: true });
      assert.equal(attempts[1].audioOk, attachReply === "success");
      assert.equal(row.audioOk, attachReply === "success");
    });
  }

  it("records the actual misses for each attempted rung when none renders", async () => {
    const { result, attempts } = await runStrategyLaunch([{ event: "failover", from: 0, to: 1 }]);
    assert.equal(result.ok, false);
    assert.deepEqual(attempts.map((attempt) => [attempt.arm, attempt.firstFrame]),
      [["direct-primary", false], ["ipc-audio-add", false]]);
  });

  it("attaches split audio at file-loaded without waiting for the first frame", async () => {
    const child = new FakeChild();
    const calls = [];
    let loaded = false;
    const ipc = async (command) => {
      calls.push(command);
      if (command[0] === "get_property") {
        if (command[1] === "idle-active") return { error: "success", data: !loaded };
        if (command[1] === "playlist") return playlistReply(["http://127.0.0.1:9000/video.m3u8"], loaded ? 0 : -1);
        // time-pos (and duration) stay 0 forever: no frame is ever presented.
        return { error: "success", data: 0 };
      }
      return { error: "success", data: null };
    };
    const audioUrl = "https://hls.shegu.net/m3u8_proxy/8700/audio_128.m3u8";
    const deps = {
      findMpv: () => "C:/mpv/mpv.exe",
      spawn: () => { calls.push(["spawn"]); return child; },
      sendIpc: ipc,
      allowLoopback: true,
      ipcWaitMs: 50,
      hlsDurationWaitMs: 50,
      pollMs: 150,
      fileLoadedPollMs: 20,
      launchThin: async () => ({ ok: false, error: "unused", code: "NOPE" }),
      buildPlan: async () => ({
        primary: entry("http://127.0.0.1:9000/video.m3u8", {
          kind: "hls-media",
          headers: { Referer: "https://page.example.test/" },
          audioFiles: [{ url: audioUrl, headers: { Referer: "https://page.example.test/" } }],
        }),
        fallbacks: [],
        reasons: [],
        audioFiles: [{ url: audioUrl }],
      }),
    };
    const pending = launchPlanned({
      action: "launchPlan",
      allowLoopback: true,
      intent: { candidates: [{ url: "http://127.0.0.1:9000/video.m3u8", kind: "hls-video-only" }] },
    }, () => {}, deps);
    await until(() => calls.some((command) => command[0] === "spawn"));
    // The file loads but the demuxer never presents a frame: the old
    // firstFrameSeen gate would hold the audio until the 5 s deadline.
    loaded = true;
    await until(() => calls.some((command) => command[0] === "audio-add"));
    child.emit("exit", 0);
    await pending;
    const hintIndex = calls.findIndex((command) =>
      command[0] === "script-message-to" && command[2] === "planned-audio");
    const audioIndex = calls.findIndex((command) => command[0] === "audio-add");
    assert.ok(hintIndex >= 0, "the planned-audio hint must still be sent");
    assert.ok(audioIndex > hintIndex, "the hint precedes the audio-add");
  });

  it("split audio never attaches before the player answers IPC", async () => {
    // A pipe that does not exist yet reports "not loaded" at once, so the
    // file-loaded gate alone would let audio-add land in a spawning player and
    // the launch would end as silent video. Every attach attempt is recorded
    // with the pipe/file state it was issued in.
    const child = new FakeChild();
    const attempts = [];
    const audioUrl = "https://hls.shegu.net/m3u8_proxy/8700/audio_128.m3u8";
    let ipcReady = false;
    let loaded = false;
    const ipc = async (command) => {
      attempts.push({ name: command[0], ready: ipcReady, loaded });
      if (!ipcReady) throw new Error("ENOENT: no such pipe");
      if (command[0] === "get_property") {
        if (command[1] === "idle-active") return { error: "success", data: !loaded };
        if (command[1] === "playlist") return playlistReply(["http://127.0.0.1:9000/video.m3u8"], loaded ? 0 : -1);
        return { error: "success", data: 0 };
      }
      return { error: "success", data: null };
    };
    const pending = launchPlanned({
      action: "launchPlan",
      allowLoopback: true,
      intent: { candidates: [{ url: "http://127.0.0.1:9000/video.m3u8", kind: "hls-video-only" }] },
    }, () => {}, {
      findMpv: () => "C:/mpv/mpv.exe",
      spawn: () => child,
      sendIpc: ipc,
      allowLoopback: true,
      ipcWaitMs: 800,
      hlsDurationWaitMs: 50,
      fileLoadedPollMs: 20,
      audioWaitMs: 3000,
      pollMs: 20,
      noFrameTimeoutMs: 3000,
      retireTimeoutMs: 10,
      launchThin: async () => ({ ok: false, error: "unused", code: "NOPE" }),
      buildPlan: async () => ({
        primary: entry("http://127.0.0.1:9000/video.m3u8", {
          kind: "hls-media",
          headers: { Referer: "https://page.example.test/" },
          audioFiles: [{ url: audioUrl, headers: { Referer: "https://page.example.test/" } }],
        }),
        fallbacks: [],
        reasons: [],
        audioFiles: [{ url: audioUrl }],
      }),
    });
    // The player is still spawning: the first plumbing attempts must fail.
    await until(() => attempts.length > 0);
    assert.equal(attempts.some((attempt) => attempt.name === "audio-add"), false,
      "no audio-add while the IPC pipe does not exist yet");
    ipcReady = true;
    await until(() => attempts.some((attempt) => attempt.name === "get_property" && attempt.ready));
    loaded = true;
    await until(() => attempts.some((attempt) => attempt.name === "audio-add"));
    child.emit("exit", 0);
    await pending;
    const adds = attempts.filter((attempt) => attempt.name === "audio-add");
    assert.ok(adds.length > 0, "the split audio is still attached once the player is ready");
    assert.ok(adds.every((attempt) => attempt.ready),
      "every audio-add is issued on a live IPC pipe");
    assert.ok(adds.every((attempt) => attempt.loaded),
      "every audio-add is issued after file-loaded, never into a spawning player");
  });

  it("batches the planned-audio hint and every audio-add in one session write", async () => {
    const child = new FakeChild();
    const sends = [];
    const batches = [];
    const session = {
      closed: false,
      send(command) { sends.push(command); return Promise.resolve({ error: "success", data: null }); },
      batchSend(commands) {
        batches.push(commands);
        return Promise.resolve(commands.map(() => ({ error: "success", data: null })));
      },
      async waitForFileLoadedEvent() { sends.push(["wait-file-loaded"]); return true; },
      close() { this.closed = true; },
    };
    const audioUrl = "https://hls.shegu.net/m3u8_proxy/8700/audio_128.m3u8";
    const audioUrl2 = "https://hls.shegu.net/m3u8_proxy/8700/audio_256.m3u8";
    const pending = launchPlanned({
      action: "launchPlan",
      allowLoopback: true,
      intent: { candidates: [{ url: "http://127.0.0.1:9000/video.m3u8", kind: "hls-video-only" }] },
    }, () => {}, {
      findMpv: () => "C:/mpv/mpv.exe",
      spawn: () => child,
      ipcSession: session,
      allowLoopback: true,
      ipcWaitMs: 50,
      hlsDurationWaitMs: 50,
      fileLoadedWaitMs: 50,
      pollMs: 150,
      noFrameTimeoutMs: 2000,
      retireTimeoutMs: 10,
      launchThin: async () => ({ ok: false, error: "unused", code: "NOPE" }),
      buildPlan: async () => ({
        primary: entry("http://127.0.0.1:9000/video.m3u8", {
          kind: "hls-media",
          headers: { Referer: "https://page.example.test/" },
          audioFiles: [
            { url: audioUrl, headers: { Referer: "https://page.example.test/" } },
            { url: audioUrl2, headers: { Referer: "https://page.example.test/" } },
          ],
        }),
        fallbacks: [],
        reasons: [],
        audioFiles: [{ url: audioUrl }],
      }),
    });
    await until(() => batches.length > 0);
    child.emit("exit", 0);
    await pending;
    assert.deepEqual(batches, [[
      ["script-message-to", "stream_controller", "planned-audio", audioUrl],
      ["audio-add", audioUrl, "select"],
      ["audio-add", audioUrl2, "select"],
    ]], "hint and both audio-adds must ride in a single batchSend write");
    assert.equal(sends.some((command) => command[0] === "audio-add"), false,
      "no serial audio-add round-trip may run when a session is active");
    assert.equal(sends.filter((command) => command[0] === "wait-file-loaded").length, 1,
      "one shared file-loaded wait, not one per attach path");
    assert.equal(session.closed, true, "the session is closed with the player");
  });

  it("relays audioFiles carrying Cookie or mismatched headers and stops the relay on exit", async () => {
    const child = new FakeChild();
    const batches = [];
    const relayCalls = [];
    const stoppedTokens = [];
    let relayReadyAtLoad = false;
    const session = {
      closed: false,
      send() { return Promise.resolve({ error: "success", data: null }); },
      batchSend(commands) {
        batches.push(commands);
        return Promise.resolve(commands.map(() => ({ error: "success", data: null })));
      },
      async waitForFileLoadedEvent() { relayReadyAtLoad = relayCalls.length > 0; return true; },
      close() { this.closed = true; },
    };
    const audioUrl = "https://cdn.example.test/split/audio.m4a";
    const relayedUrl = "http://127.0.0.1:45678/tok1/index.m3u8";
    const pending = launchPlanned({
      action: "launchPlan",
      allowLoopback: true,
      intent: { candidates: [{ url: "http://127.0.0.1:9000/video.mp4", kind: "progressive" }] },
    }, () => {}, {
      findMpv: () => "C:/mpv/mpv.exe",
      spawn: () => child,
      ipcSession: session,
      allowLoopback: true,
      ipcWaitMs: 50,
      hlsDurationWaitMs: 50,
      fileLoadedWaitMs: 50,
      pollMs: 150,
      noFrameTimeoutMs: 2000,
      retireTimeoutMs: 10,
      launchThin: async () => ({ ok: false, error: "unused", code: "NOPE" }),
      startAudioRelay: async (url, headers) => {
        relayCalls.push({ url, headers });
        return { relayUrl: relayedUrl, token: "tok1" };
      },
      stopAudioRelay: (token) => stoppedTokens.push(token),
      buildPlan: async () => ({
        primary: entry("http://127.0.0.1:9000/video.mp4", {
          kind: "mp4",
          headers: { Referer: "https://page.example.test/" },
          audioFiles: [{
            url: audioUrl,
            headers: { Cookie: "auth=secret", Referer: "https://other.example.test/" },
          }],
        }),
        fallbacks: [],
        reasons: [],
        audioFiles: [{ url: audioUrl }],
      }),
    });
    await until(() => batches.length > 0);
    assert.equal(relayCalls.length, 1);
    assert.equal(relayCalls[0].url, audioUrl);
    assert.deepEqual(batches, [[
      ["script-message-to", "stream_controller", "planned-audio", relayedUrl],
      ["audio-add", relayedUrl, "select"],
    ]]);
    assert.deepEqual(stoppedTokens, []);
    child.emit("exit", 0);
    await pending;
    assert.deepEqual(stoppedTokens, ["tok1"]);
    assert.ok(relayReadyAtLoad, "start relay preparation before the file-loaded gate");
  });

  it("skips the audio relay when audioFiles headers match promoted global flags", async () => {
    const child = new FakeChild();
    const batches = [];
    let relayCalls = 0;
    const session = {
      closed: false,
      send() { return Promise.resolve({ error: "success", data: null }); },
      batchSend(commands) {
        batches.push(commands);
        return Promise.resolve(commands.map(() => ({ error: "success", data: null })));
      },
      async waitForFileLoadedEvent() { return true; },
      close() { this.closed = true; },
    };
    const audioUrl = "https://cdn.example.test/split/audio.m4a";
    const pending = launchPlanned({
      action: "launchPlan",
      allowLoopback: true,
      intent: { candidates: [{ url: "http://127.0.0.1:9000/video.mp4", kind: "progressive" }] },
    }, () => {}, {
      findMpv: () => "C:/mpv/mpv.exe",
      spawn: () => child,
      ipcSession: session,
      allowLoopback: true,
      ipcWaitMs: 50,
      hlsDurationWaitMs: 50,
      fileLoadedWaitMs: 50,
      pollMs: 150,
      noFrameTimeoutMs: 2000,
      retireTimeoutMs: 10,
      launchThin: async () => ({ ok: false, error: "unused", code: "NOPE" }),
      startAudioRelay: async () => { relayCalls += 1; return { relayUrl: "http://127.0.0.1:1/x", token: "x" }; },
      buildPlan: async () => ({
        primary: entry("http://127.0.0.1:9000/video.mp4", {
          kind: "mp4",
          headers: { Referer: "https://page.example.test/", Origin: "https://page.example.test" },
          audioFiles: [{
            url: audioUrl,
            headers: { Referer: "https://page.example.test/", Origin: "https://page.example.test" },
          }],
        }),
        fallbacks: [],
        reasons: [],
        audioFiles: [{ url: audioUrl }],
      }),
    });
    await until(() => batches.length > 0);
    child.emit("exit", 0);
    await pending;
    assert.equal(relayCalls, 0);
    assert.deepEqual(batches, [[
      ["script-message-to", "stream_controller", "planned-audio", audioUrl],
      ["audio-add", audioUrl, "select"],
    ]]);
  });
});

test("probeCandidate rejects a redirect to loopback when not allowed", async () => {
  let cancelled = false;
  const result = await probeCandidate(
    { url: "https://cdn.example.test/video.mp4", kind: "mp4", headers: {} },
    {
      fetch: async () => ({
        status: 200,
        url: "http://127.0.0.1/secret.mp4",
        headers: { get: () => "video/mp4" },
        body: { cancel: async () => { cancelled = true; } },
        arrayBuffer: async () => Buffer.from("not read"),
      }),
    },
  );
  assert.equal(result.ok, false);
  assert.equal(result.reason, "unsafe redirect");
  assert.equal(cancelled, true, "the redirected body must be cancelled, never read");
});

test("manifestResultFromBody flags SSAI ad markers from the browser capture", () => {
  const result = manifestResultFromBody({
    url: "https://cdn.example.test/master.m3u8",
    kind: "hls-master",
    headers: {},
    manifestBody: "#EXTM3U\n#EXT-X-CUE-OUT:30\n#EXTINF:6,\nseg1.ts\n",
  });
  assert.equal(result.ok, true);
  assert.equal(result.ssaiAds, true);
});

// The launch polls below are awaited work. They must wait on the ref'd sleep():
// an unref'd timer lets the event loop drain while the caller still awaits the
// poll, which surfaced on Node 20 CI as "Promise resolution is still pending"
// and cancelled every remaining test in this file.
test("awaited launch polls use the ref'd sleep, not sleepUnref", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "index.js"), "utf8");
  const body = (name) => {
    const start = source.indexOf("function " + name);
    assert.ok(start > 0, name + " must exist in index.js");
    const ends = [source.indexOf("\nasync function ", start + 1), source.indexOf("\nfunction ", start + 1)]
      .filter((index) => index > start);
    return source.slice(start, ends.length ? Math.min(...ends) : start + 2000);
  };
  for (const name of ["holdFallbackPlayer", "closeHiddenPlayer", "seekPlannedHlsStart", "waitForPlanIpc",
    "waitForPlanFileLoaded", "retirePlannedChild"]) {
    const fn = body(name);
    assert.match(fn, /\bsleep\(/, name + " must wait on the ref'd sleep()");
    assert.ok(!/sleepUnref\(/.test(fn),
      name + " must not use sleepUnref: the loop could drain while a caller awaits it");
  }
});

test("holdFallbackPlayer keeps its poll injected and uses a ref'd wait", async () => {
  let alive = 2;
  const waits = [];
  await holdFallbackPlayer({ ok: true, pid: 123 }, {
    isProcessAlive: () => alive-- > 0,
    sleep: async (ms) => { waits.push(ms); },
    fallbackPollMs: 25,
  });
  assert.deepEqual(waits, [25, 25], "one wait per live poll, then the loop exits");
});

test("the no-frame stall deadline keeps the loop alive (not unref'd)", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "index.js"), "utf8");
  assert.match(source, /stallTimer = setTimeout\(armStallTimer, waitMs\);/);
  assert.match(source, /resolve\(STALL\)/);
  assert.ok(!/stallTimer\.unref/.test(source),
    "the awaited stall deadline must not be unref'd");
});

test("the explicitly picked subtitle wins over the configured language after sub-add", async () => {
  const subs = ["en", "es"].map((language) => ({
    url: "https://subs.test/" + language + ".srt", language, selected: language === "es",
  }));
  const calls = [];
  await attachPlannedSubtitles({}, subs, "test", {
    materializeSubtitles: async ({ subtitles }) => ["web-" + subtitles[0].language + ".srt"],
    sendIpc: async (command) => {
      calls.push(command);
      const listing = subs.map((sub, i) => ({ type: "sub", id: i + 1, external: true, lang: sub.language,
        "external-filename": "web-" + sub.language + ".srt" }));
      return { error: "success", data: command[1] === "track-list" ? listing : 1 };
    },
  });
  assert.ok(calls.some(([op, key, id]) => op === "set_property" && key === "sid" && id === 2));
});

// Live Brave lost every YouTube caption of a launch on 429s. The same signed
// /api/timedtext URL answered 429 then 200 then 429 within 1.5 s, so a burst of
// three tracks made its own throttling worse.
test("fetches YouTube timedtext tracks one at a time", async () => {
  const subs = ["en", "en-US", "en-GB"].map((language) => ({
    url: "https://www.youtube.com/api/timedtext?lang=" + language + "&v=abcdefghijk&fmt=vtt",
    language,
  }));
  let inFlight = 0;
  let peak = 0;
  const order = [];
  const attached = await attachPlannedSubtitles({}, subs, "test", {
    materializeSubtitles: async ({ subtitles }) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      order.push(subtitles[0].language);
      await new Promise((resolve) => setTimeout(resolve, 15));
      inFlight -= 1;
      return ["web-" + subtitles[0].language + ".srt"];
    },
    sendIpc: async () => ({ error: "success", data: [] }),
  });
  assert.equal(peak, 1, "YouTube captions are fetched sequentially");
  assert.equal(order.length, 3);
  assert.equal(attached.length, 3);
});

test("fetches independent sidecars concurrently", async () => {
  const subs = ["en", "en-US", "en-GB"].map((language) => ({
    url: "https://subs.test/" + language + ".srt", language,
  }));
  let inFlight = 0;
  let peak = 0;
  await attachPlannedSubtitles({}, subs, "test", {
    materializeSubtitles: async ({ subtitles }) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 15));
      inFlight -= 1;
      return ["web-" + subtitles[0].language + ".srt"];
    },
    sendIpc: async () => ({ error: "success", data: [] }),
  });
  assert.ok(peak > 1, "plain sidecars keep the pooled fetch");
});

test("a failed planned subtitle download reports its bounded reason and uses the track headers", async () => {
  const log = [];
  let names;
  await attachPlannedSubtitles({ headers: { Authorization: require("node:crypto").randomUUID() } },
    [{ url: "https://subs.test/a.vtt", headers: { Referer: "https://player.test/" } }], "test", {
      appendLaunchLog: (line) => log.push(line),
      materializeSubtitles: async ({ headers, onSkip }) => {
        names = Object.keys(headers);
        onSkip("http-status 403");
        return [];
      },
    });
  assert.deepEqual(names, ["Referer"]);
  assert.ok(log.some((line) => line.includes("http-status 403")));
});

test("a rejected sub-add records a fixed reason", async () => {
  const logs = [];
  await attachPlannedSubtitles({}, [{ url: "https://subs.test/a.srt", language: "en" }], "test", {
    materializeSubtitles: async () => ["fake.en.srt"],
    sendIpc: async () => ({ error: "failure" }),
    appendLaunchLog: (line) => logs.push(line),
  });
  assert.ok(logs.includes("planned subtitle skipped=ipc-rejected"));
});

test("an explicit ladder materializes its primary subtitle before starting IPC", async () => {
  const child = new FakeChild();
  const prepared = [];
  const url = "https://media.test/v.mp4";
  const caption = "https://subs.test/en.srt";
  const pending = launchPlanned({ ladder: [entry(url, { subs: [{ url: caption }] })] }, () => {}, {
    findMpv: () => "mpv", spawn: () => child, config: { keepWarm: false },
    materializeSubtitles: async (payload) => { prepared.push(payload.subtitles[0].url); return []; },
    sendIpc: async () => ({ error: "success" }), ipcWaitMs: 30, noFrameTimeoutMs: 100,
  });
  await until(() => child.listenerCount("exit") > 0);
  child.emit("exit", 0);
  await pending;
  assert.deepEqual(prepared, [caption]);
});

// WP-14 amendment: a real openIpcSession over an injected fake socket, with
// mpv already playing entry 1 in generation 0 and no start-file observed.
function makeLateHarness(url, { selectedReadback }) {
  const { openIpcSession } = require("../ipc-batch");
  const socket = new EventEmitter();
  const frames = [];
  let subAdds = 0;
  socket.write = (chunk) => {
    for (const line of String(chunk).trim().split("\n")) {
      if (!line) continue;
      const { command, request_id } = JSON.parse(line);
      frames.push(command);
      let data = null;
      if (command[0] === "sub-add") subAdds++;
      else if (command[1] === "playlist") data = [{ id: 1, filename: url, playing: true }];
      else if (command[1] === "time-pos") data = 4.25;
      else if (command[1] === "track-list") {
        data = selectedReadback && subAdds > 0
          ? [{ id: 5, type: "sub", external: true, selected: true, lang: "en", title: "Live captions" }]
          : [];
      }
      queueMicrotask(() => socket.emit("data",
        Buffer.from(JSON.stringify({ request_id, error: "success", data }) + "\n", "utf8")));
    }
    return true;
  };
  socket.end = () => {};
  socket.destroy = () => socket.emit("close");
  const session = openIpcSession("\\\\.\\pipe\\late-test", { connect: () => socket });
  return { socket, session, frames, subAddCount: () => subAdds };
}

test("a planned caption attaches once after a late IPC connection", async () => {
  const variants = [
    { label: "ID-less file-loaded", idLess: true, bridge: null },
    { label: "no load event", idLess: false, bridge: { version: 2, attemptId: "att-late-1" } },
  ];
  for (const variant of variants) {
    const url = "https://media.example.test/video.mp4";
    const child = new FakeChild();
    const events = [];
    const { socket, session, frames } = makeLateHarness(url, { selectedReadback: true });
    if (variant.idLess) {
      socket.emit("data", Buffer.from(JSON.stringify({ event: "file-loaded" }) + "\n", "utf8"));
    }
    const sub = { url: "https://media.example.test/en.vtt", language: "en", label: "Live captions", selected: true };
    const pending = launchPlanned({
      action: "launchPlan",
      ...(variant.bridge ? { bridge: variant.bridge } : {}),
      intent: { pageUrl: "https://player.example.test/watch", candidates: [{ url, kind: "mp4", frameId: 0 }] },
    }, (event) => events.push(event), {
      findMpv: () => "mpv", spawn: () => child, ipcSession: session, config: { keepWarm: false },
      buildPlan: async () => ({ primary: entry(url, { subs: [sub] }), fallbacks: [], subs: [sub], reasons: [] }),
      materializeSubtitles: async () => ["late.en.srt"],
      fileLoadedWaitMs: 1500,
    });
    let result;
    try {
      await until(() => frames.some((command) => command[0] === "sub-add"));
      const subAddAt = frames.findIndex((command) => command[0] === "sub-add");
      const confirmingReads = frames.slice(0, subAddAt)
        .filter((command) => command[1] === "playlist").length;
      assert.ok(confirmingReads >= 2,
        variant.label + ": zero adds before the poll confirms identity twice");
      child.stdout.emit("data", Buffer.from('ENHANCED_EVENT {"event":"first-frame","ms":40}\n'));
      await until(() => events.some((event) => event.event === "first-frame"));
    } finally {
      child.emit("exit", 0);
      result = await pending;
      session.close();
    }
    assert.equal(result.ok, true, variant.label);
    assert.equal(frames.filter((command) => command[0] === "sub-add").length, 1,
      variant.label + ": exactly one add after confirmation");
    assert.ok(frames.some((command, index) => index > frames.findIndex((c) => c[0] === "sub-add") &&
      command[1] === "track-list"), variant.label + ": selected readback after the add");
    assert.ok(!events.some((event) => event.event === "caption-unavailable"),
      variant.label + ": no unavailable when the readback lands");
    if (variant.bridge) {
      assert.equal(events.filter((event) => event.event === "bridge-stage" &&
        event.stage === "captionReady").length, 1,
      variant.label + ": one captionReady only after readback");
    }
  }
});

test("a persistently empty selected readback reports unavailable once", async () => {
  const url = "https://media.example.test/video.mp4";
  const child = new FakeChild();
  const events = [];
  const { session, frames } = makeLateHarness(url, { selectedReadback: false });
  const sub = { url: "https://media.example.test/en.vtt", language: "en", label: "Live captions", selected: true };
  const pending = launchPlanned({
    action: "launchPlan",
    bridge: { version: 2, attemptId: "att-empty-1" },
    intent: { pageUrl: "https://player.example.test/watch", candidates: [{ url, kind: "mp4", frameId: 0 }] },
  }, (event) => events.push(event), {
    findMpv: () => "mpv", spawn: () => child, ipcSession: session, config: { keepWarm: false },
    buildPlan: async () => ({ primary: entry(url, { subs: [sub] }), fallbacks: [], subs: [sub], reasons: [] }),
    materializeSubtitles: async () => ["late.en.srt"],
    fileLoadedWaitMs: 1500,
  });
  let result;
  try {
    await until(() => events.some((event) => event.event === "caption-unavailable"));
    child.stdout.emit("data", Buffer.from('ENHANCED_EVENT {"event":"first-frame","ms":40}\n'));
    await until(() => events.some((event) => event.event === "first-frame"));
  } finally {
    child.emit("exit", 0);
    result = await pending;
    session.close();
  }
  assert.equal(result.ok, true, "video continues uninterrupted");
  assert.equal(frames.filter((command) => command[0] === "sub-add").length, 2,
    "the first add plus exactly one readback retry");
  assert.equal(events.filter((event) => event.event === "caption-unavailable").length, 1,
    "exactly one caption-unavailable");
  assert.equal(events.filter((event) => event.event === "bridge-stage" &&
    event.stage === "captionReady").length, 0, "never captionReady without readback");
});

test("the state mirror runs only on a negotiated bridge session", async () => {
  const variants = [
    { label: "V1 legacy launch", bridge: null, mirrored: false },
    { label: "V2 negotiated launch", bridge: { version: 2, attemptId: "att-mirror-1" }, mirrored: true },
  ];
  for (const variant of variants) {
    const url = "https://media.example.test/video.mp4";
    const child = new FakeChild();
    const events = [];
    const { socket, session, frames } = makeLateHarness(url, { selectedReadback: true });
    socket.emit("data", Buffer.from(JSON.stringify({ event: "file-loaded" }) + "\n", "utf8"));
    const sub = { url: "https://media.example.test/en.vtt", language: "en", label: "Live captions", selected: true };
    const pending = launchPlanned({
      action: "launchPlan",
      ...(variant.bridge ? { bridge: variant.bridge } : {}),
      intent: { pageUrl: "https://player.example.test/watch", candidates: [{ url, kind: "mp4", frameId: 0 }] },
    }, (event) => events.push(event), {
      findMpv: () => "mpv", spawn: () => child, ipcSession: session, config: { keepWarm: false },
      buildPlan: async () => ({ primary: entry(url, { subs: [sub] }), fallbacks: [], subs: [sub], reasons: [] }),
      materializeSubtitles: async () => ["late.en.srt"],
      fileLoadedWaitMs: 1500,
    });
    try {
      await until(() => frames.some((command) => command[0] === "sub-add"));
      child.stdout.emit("data", Buffer.from('ENHANCED_EVENT {"event":"first-frame","ms":40}\n'));
      await until(() => events.some((event) => event.event === "first-frame"));
      // Give a started mirror its sample + initial emit window.
      await until(() => variant.mirrored
        ? events.some((event) => event.event === "bridge-state")
        : frames.some((command) => command[0] === "observe_property"), 300)
        .catch(() => {});
    } finally {
      child.emit("exit", 0);
      await pending;
      session.close();
    }
    const observed = frames.filter((command) => command[0] === "observe_property").length;
    const states = events.filter((event) => event.event === "bridge-state").length;
    assert.equal(observed > 0, variant.mirrored,
      variant.label + ": observe_property subscriptions " + (variant.mirrored ? "run" : "never run"));
    assert.equal(states > 0, variant.mirrored,
      variant.label + ": bridge-state frames " + (variant.mirrored ? "flow" : "never emit"));
  }
});
