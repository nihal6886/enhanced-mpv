"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const resolver = require("../youtube-resolver");

test("extracts common YouTube watch URL forms", () => {
  assert.equal(resolver.videoIdFromUrl("https://www.youtube.com/watch?v=abc123"), "abc123");
  assert.equal(resolver.videoIdFromUrl("https://youtu.be/xyz789?t=4"), "xyz789");
  assert.equal(resolver.videoIdFromUrl("https://youtube.com/shorts/short1"), "short1");
  assert.equal(resolver.videoIdFromUrl("https://example.com/watch?v=no"), null);
});

test("selects split video/audio then muxed alternatives", () => {
  const formats = resolver.chooseFormats({ id: "v1", formats: [
    { url: "https://media/v", vcodec: "avc1", acodec: "none", height: 1080 },
    { url: "https://media/a", vcodec: "none", acodec: "opus", abr: 128 },
    { url: "https://media/m", vcodec: "avc1", acodec: "aac", height: 720 },
  ] }, 1080);
  assert.equal(formats.length, 2);
  assert.equal(formats[0].url, "https://media/v");
  assert.equal(formats[0].audioUrl, "https://media/a");
  assert.equal(formats[1].url, "https://media/m");
});

test("uses the selected audio language even when another language has higher bitrate", () => {
  const formats = resolver.chooseFormats({ formats: [
    { url: "https://media/video", vcodec: "avc1", acodec: "none", height: 1080 },
    { url: "https://media/audio-es", vcodec: "none", acodec: "opus", language: "es", abr: 256 },
    { url: "https://media/audio-en", vcodec: "none", acodec: "opus", audioTrack: { id: "a.en-US.1" }, abr: 128 },
  ] }, 1080, { selectedAudioTrack: { id: "a.en-US.1", displayName: "English" } });
  assert.equal(formats[0].url, "https://media/video");
  assert.equal(formats[0].audioUrl, "https://media/audio-en");
});

test("does not use a muxed video carrying a different language when split audio is selected", () => {
  const formats = resolver.chooseFormats({ formats: [
    { url: "https://media/muxed-es", vcodec: "avc1", acodec: "aac", language: "es", height: 1080 },
    { url: "https://media/video-only", vcodec: "avc1", acodec: "none", height: 1080 },
    { url: "https://media/audio-en", vcodec: "none", acodec: "opus", language: "en", abr: 128 },
  ] }, 1080, { selectedAudioTrack: { language: "en" } });
  assert.equal(formats.length, 1);
  assert.equal(formats[0].url, "https://media/video-only");
  assert.equal(formats[0].audioUrl, "https://media/audio-en");
});

test("does not silently substitute a mismatched language when the requested track is unavailable", () => {
  const formats = resolver.chooseFormats({ formats: [
    { url: "https://media/video", vcodec: "avc1", acodec: "none", height: 1080 },
    { url: "https://media/audio-es", vcodec: "none", acodec: "opus", language: "es", abr: 256 },
  ] }, 1080, { selectedAudioTrack: { language: "en" } });
  assert.deepEqual(formats, []);
});

test("does not guess between alternate dubs when the active YouTube track is unknown", () => {
  const formats = resolver.chooseFormats({ formats: [
    { url: "https://media/video", vcodec: "avc1", acodec: "none", height: 1080 },
    { url: "https://media/audio-en", vcodec: "none", acodec: "opus", language: "en", audioTrack: { audioIsDefault: true }, abr: 128 },
    { url: "https://media/audio-es", vcodec: "none", acodec: "opus", language: "es", abr: 256 },
  ] }, 1080);
  assert.deepEqual(formats, []);
});

test("uses the earliest direct URL expiry with a 60 second margin", () => {
  const now = Math.floor(Date.now() / 1000);
  const info = { formats: [
    { url: "https://media/a?expire=" + (now + 120) },
    { url: "https://media/b?expire=" + (now + 90) },
  ] };
  assert.ok(Math.abs(resolver.expiresAt(info) - ((now + 30) * 1000)) < 1000);
  assert.equal(resolver.expiresAt({ formats: [{ url: "https://media/no-expiry" }] }), 0);
});

test("single-flights a video resolution and caches it for other tabs", async () => {
  resolver.clearForTests();
  let calls = 0;
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  const resolve = async () => { calls += 1; return pending; };
  const a = resolver.resolveSession("https://youtube.com/watch?v=cache1", 4, { resolve });
  const b = resolver.resolveSession("https://youtube.com/watch?v=cache1", 4, { resolve });
  release({ id: "cache1", formats: [{ url: "https://media/m?expire=" + (Math.floor(Date.now() / 1000) + 600), vcodec: "avc1", acodec: "aac", height: 720 }] });
  const [first, second] = await Promise.all([a, b]);
  assert.equal(calls, 1);
  assert.deepEqual(first.formats, second.formats);
  const cached = await resolver.resolveSession("https://youtube.com/watch?v=cache1", 5, { resolve: async () => { calls += 1; } });
  assert.deepEqual(cached.formats, first.formats);
  assert.equal(calls, 1);
  resolver.clearForTests();
});

test("a cached YouTube response is reselected for each requested audio track", async () => {
  resolver.clearForTests();
  let calls = 0;
  const resolve = async () => {
    calls += 1;
    const expiry = Math.floor(Date.now() / 1000) + 600;
    return { id: "langs", formats: [
      { url: "https://media/video?expire=" + expiry, vcodec: "avc1", acodec: "none", height: 1080 },
      { url: "https://media/audio-en?expire=" + expiry, vcodec: "none", acodec: "opus", language: "en", abr: 128 },
      { url: "https://media/audio-es?expire=" + expiry, vcodec: "none", acodec: "opus", language: "es", abr: 256 },
    ] };
  };
  const english = await resolver.resolveSession("https://youtube.com/watch?v=langs", 4, {
    resolve, selectedAudioTrack: { language: "en" },
  });
  const spanish = await resolver.resolveSession("https://youtube.com/watch?v=langs", 5, {
    resolve, selectedAudioTrack: { language: "es" },
  });
  assert.match(english.formats[0].audioUrl, /^https:\/\/media\/audio-en\?/);
  assert.match(spanish.formats[0].audioUrl, /^https:\/\/media\/audio-es\?/);
  assert.equal(calls, 1);
  resolver.clearForTests();
});

test("retries resolveSession on subsequent attempts after an error (no permanent lockout)", async () => {
  resolver.clearForTests();
  let calls = 0;
  const expiry = Math.floor(Date.now() / 1000) + 600;
  const resolve = async () => {
    calls += 1;
    if (calls === 1) throw new Error("expected failure");
    return { id: "budget1", formats: [{ url: "https://media/m?expire=" + expiry, vcodec: "avc1", acodec: "aac", height: 720 }] };
  };
  await assert.rejects(resolver.resolveSession("https://youtube.com/watch?v=budget1", 9, { resolve }));
  const retry = await resolver.resolveSession("https://youtube.com/watch?v=budget1", 9, { resolve });
  assert.equal(calls, 2);
  assert.equal(retry.formats[0].url, "https://media/m?expire=" + expiry);
  resolver.clearForTests();
});

test("range-probes both streams and requires measured throughput above each bitrate", async () => {
  const ranges = [];
  const fetch = async (url, options) => {
    ranges.push([url, options.headers.Range]);
    return { status: 206, arrayBuffer: async () => new ArrayBuffer(65536) };
  };
  const candidate = {
    url: "https://media/video", audioUrl: "https://media/audio",
    bandwidth: 1000, audioBandwidth: 1000,
  };
  assert.equal(await resolver.probePair(candidate, { fetch, timeoutMs: 400 }), true);
  assert.deepEqual(ranges, [
    [candidate.url, "bytes=0-65535"],
    [candidate.audioUrl, "bytes=0-65535"],
  ]);
  assert.equal(await resolver.probePair({ ...candidate, audioBandwidth: 0 }, { fetch }), false);
  assert.equal(await resolver.probePair(candidate, { fetch: async () => ({ status: 403 }), timeoutMs: 400 }), false);
});

