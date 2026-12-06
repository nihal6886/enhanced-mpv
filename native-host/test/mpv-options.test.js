"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {
  FAST_START_OPTIONS,
  DEFAULT_YTDL_EXTRACTOR_ARGS,
  escapeMpvListValue,
  buildYtdlRawOptions,
  buildPerFileOptions,
  LAVF_IO_OPTION_LIST,
} = require("../mpv-options");
const { prepareCandidateStreams } = require("../stream-prep");

test("shared per-file options preserve fast-start defaults and allow explicit overrides", () => {
  const options = buildPerFileOptions({ start: "+12", "http-header-fields": "Referer: https://site.test/" });
  assert.equal(options.start, "+12");
  assert.equal(options["demuxer-lavf-probesize"], FAST_START_OPTIONS["demuxer-lavf-probesize"]);
  assert.equal(Object.hasOwn(options, "initial-audio-sync"), false);
  assert.equal(options["http-header-fields"], "Referer: https://site.test/");
});

test("escapes commas for mpv ytdl-raw-options and omits extractor-args when disabled", () => {
  const escaped = escapeMpvListValue(DEFAULT_YTDL_EXTRACTOR_ARGS);
  assert.equal(escaped, `%${Buffer.byteLength(DEFAULT_YTDL_EXTRACTOR_ARGS, "utf8")}%${DEFAULT_YTDL_EXTRACTOR_ARGS}`);
  assert.equal(escapeMpvListValue("youtube:player_client=ios"), "youtube:player_client=ios");

  const withDefault = buildYtdlRawOptions();
  assert.ok(withDefault.includes("no-playlist="));
  assert.ok(withDefault.includes(`extractor-args=${escaped}`));

  const withoutArgs = buildYtdlRawOptions({ extractorArgs: "" });
  assert.equal(withoutArgs, "no-playlist=,no-check-certificates=,write-subs=,write-auto-subs=,sub-langs=en.*");
  assert.ok(!withoutArgs.includes("extractor-args"));

  const withLangs = buildYtdlRawOptions({ extractorArgs: "", subtitleLangs: "en,fr" });
  assert.ok(withLangs.includes("write-subs="));
  assert.ok(withLangs.includes("write-auto-subs="));
  assert.ok(withLangs.includes("sub-langs="), withLangs);
  assert.ok(withLangs.includes("en.*"), withLangs);
  assert.ok(withLangs.includes("en,fr"), withLangs);
});

test("migrates the legacy visionos extractor client and keeps en.* captions", () => {
  const raw = buildYtdlRawOptions({ extractorArgs: "youtube:player_client=visionos,tv;skip=hls,dash" });
  assert.ok(raw.includes("player_client=default,web"));
  assert.ok(!raw.includes("visionos"));
  assert.ok(raw.includes("write-subs="));
  assert.ok(raw.includes("write-auto-subs="));
  assert.ok(raw.includes("sub-langs=en.*"));
});

test("daemon stream preparation rejects unsafe video and audio URLs", async () => {
  await assert.rejects(prepareCandidateStreams({ url: "file:///secret" }, {}), /unsafe video URL/);
  await assert.rejects(prepareCandidateStreams({ url: "https://video.test/v.m3u8", audioUrl: "javascript:alert(1)" }, {}), /unsafe audio URL/);
});

test("unprotected split HLS is passed as separate audio without relay", async () => {
  const result = await prepareCandidateStreams({
    url: "https://video.test/v.m3u8",
    audioUrl: "https://audio.test/a.m3u8",
  }, {});
  assert.equal(result.playUrl, "https://video.test/v.m3u8");
  assert.equal(result.playAudioUrl, "https://audio.test/a.m3u8");
  assert.equal(result.isMasterRelay, false);
});

test("authenticated split HLS becomes a master relay with both header sets", async () => {
  let received;
  const result = await prepareCandidateStreams({
    url: "https://video.test/v.m3u8",
    audioUrl: "https://audio.test/a.m3u8",
    videoHeaders: { Referer: "https://site.test/" },
    audioHeaders: { Cookie: "sid=abc" },
  }, {
    master: async (...args) => { received = args; return "http://127.0.0.1:8000/master.m3u8"; },
  });
  assert.equal(result.playUrl, "http://127.0.0.1:8000/master.m3u8");
  assert.equal(result.isMasterRelay, true);
  assert.deepEqual(received[1], { Referer: "https://site.test/" });
  assert.deepEqual(received[3], { Cookie: "sid=abc" });
});

test("authenticated audio HLS is relayed separately", async () => {
  let received;
  const result = await prepareCandidateStreams({
    url: "https://video.test/v.mp4", audioUrl: "https://audio.test/a.m3u8",
    audioHeaders: { Referer: "https://site.test/" },
  }, { single: async (...args) => { received = args; return "http://127.0.0.1:8001/audio.m3u8"; } });
  assert.equal(result.playAudioUrl, "http://127.0.0.1:8001/audio.m3u8");
  assert.deepEqual(received[1], { Referer: "https://site.test/" });
});

test("shared video/audio headers let mpv fetch split HLS directly", async () => {
  const shared = { Referer: "https://site.test/", Cookie: "session=1" };
  const result = await prepareCandidateStreams({
    url: "https://video.test/v.m3u8",
    audioUrl: "https://audio.test/a.m3u8",
    videoHeaders: shared,
    audioHeaders: { referer: shared.Referer, cookie: shared.Cookie },
  }, { master: async () => { throw new Error("relay should not be used"); } });
  assert.equal(result.isMasterRelay, false);
  assert.equal(result.playAudioUrl, "https://audio.test/a.m3u8");
});
test("lavf options bound probesize and analyzeduration and mpv.conf enables icc-cache", () => {
  assert.ok(LAVF_IO_OPTION_LIST.includes("probesize=2097152"));
  assert.ok(LAVF_IO_OPTION_LIST.includes("analyzeduration=2000000"));
  assert.ok(LAVF_IO_OPTION_LIST.includes("allowed_extensions=ALL"));
  const conf = fs.readFileSync(path.join(__dirname, "..", "..", "mpv-config", "mpv.conf"), "utf8");
  assert.match(conf, /^icc-cache=yes$/m);
  assert.match(conf, /^icc-cache-dir=~~\/cache\/icc$/m);
});
