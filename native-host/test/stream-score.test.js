"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
// Adjust the relative path if your layout differs.
const { scoreCandidate, scoreCandidates, isSegmentUrl, classifyKind } = require("../../browser-extension/shared/stream-score");

const NOW = 1764400000000; // ~Nov 2026
const opts = { nowMs: NOW };

test("proxy manifests win via MIME, magic, probe kind, and path hints", () => {
  const mime = scoreCandidate({ url: "https://c/proxy?token=t", contentType: "application/vnd.apple.mpegurl" }, {}, {}, {}, opts);
  assert.ok(mime.reasons.includes("+12 HLS media"));
  const magic = scoreCandidate({ url: "https://c/proxy", manifest: "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nv.m3u8" }, {}, {}, {}, opts);
  assert.ok(magic.reasons.includes("+20 HLS master"));
  const probed = scoreCandidate({ url: "https://c/proxy", probe: { kind: "dash" } }, {}, {}, {}, opts);
  assert.ok(probed.reasons.includes("+15 DASH"));
  const path = scoreCandidate({ url: "https://shegu.example/m3u8_proxy/video/abc?KEY7=k&Expires=1999999999&Signature=s" }, {}, {}, {}, opts);
  assert.ok(path.reasons.includes("+12 HLS media"));
  assert.equal(classifyKind({ url: "https://c/manifest.mpd" }), "dash"); // extension beats /manifest hint
  assert.equal(classifyKind({ url: "https://c/get?format=m3u8" }), "hls-media");
});

test("non-media scripts and assets are gated before they can score 830 as progressive", () => {
  const script = scoreCandidate({
    url: "https://www.gstatic.com/recaptcha/releases/abc/recaptcha__en.js",
    contentType: "text/javascript", headers: { Referer: "https://page.test/" },
  }, {}, {}, {}, opts);
  assert.equal(script.gated, true);
  assert.equal(script.score, -Infinity);
  assert.deepEqual(script.reasons, ["gate: non-media"]);

  const byExtension = scoreCandidate({ url: "https://cdn.test/player/app.mjs?v=3" }, {}, {}, {}, opts);
  assert.equal(byExtension.gated, true);
  assert.deepEqual(byExtension.reasons, ["gate: non-media"]);
  for (const url of [
    "https://cdn.test/site.css", "https://cdn.test/logo.svg", "https://cdn.test/poster.png",
    "https://cdn.test/thumb.jpg", "https://cdn.test/goga.woff2",
  ]) {
    assert.equal(scoreCandidate({ url }, {}, {}, {}, opts).gated, true, url);
  }
  assert.equal(scoreCandidate({ url: "https://cdn.test/movie.mp4" }, {}, {}, {}, opts).gated, false);
});

test("media segments are gated; playing evidence rescues progressive-looking names", () => {
  const chunk = scoreCandidate({ url: "https://c/chunk_00012.m4s", playing: true }, {}, {}, {}, opts);
  assert.equal(chunk.gated, true);
  assert.deepEqual(chunk.reasons, ["gate: media segment"]);
  assert.equal(scoreCandidate({ url: "https://c/part-2.mp4" }, {}, {}, {}, opts).gated, true);
  const real = scoreCandidate({ url: "https://c/part-2.mp4", playing: true }, {}, {}, {}, opts);
  assert.equal(real.gated, false);
  assert.equal(real.score, 70); // +60 playing +10 progressive
  assert.equal(isSegmentUrl("https://c/Movie-2023.mp4"), false);
  assert.equal(scoreCandidate({ url: "https://c/video_init.mp4" }, {}, {}, {}, opts).reasons[0], "gate: fMP4 initialization segment");
});

test("expiry: capital Expires, hdnts, SigV4; small numeric e= is NOT an expiry", () => {
  assert.equal(scoreCandidate({ url: "https://c/x.m3u8?KEY7=k&Expires=1699999999&Signature=s" }, {}, {}, {}, opts).reasons[0], "gate: expired signed URL");
  assert.equal(scoreCandidate({ url: "https://c/x.m3u8?Expires=1999999999" }, {}, {}, {}, opts).gated, false);
  assert.equal(scoreCandidate({ url: "https://c/x.m3u8?e=1" }, {}, {}, {}, opts).gated, false);
  assert.equal(scoreCandidate({ url: "https://c/x.m3u8?hdnts=exp=1699999999~acl=/*~hmac=ab" }, {}, {}, {}, opts).gated, true);
  assert.equal(scoreCandidate({ url: "https://c/x.m3u8?X-Amz-Date=20231114T120000Z&X-Amz-Expires=600" }, {}, {}, {}, opts).gated, true);
  assert.equal(scoreCandidate({ url: "https://c/x.m3u8?X-Amz-Date=20261129T120000Z&X-Amz-Expires=600" }, {}, {}, {}, opts).gated, false);
});

test("captured headers are matched case-insensitively (browser casing)", () => {
  const scored = scoreCandidate({ url: "https://c/x.mp4", headers: { Referer: "https://p/" } }, {}, {}, {}, opts);
  assert.ok(scored.reasons.includes("+10 captured headers"));
  const auth = scoreCandidate({ url: "https://c/x.mp4", requiresAuthHeaders: true, headers: { Cookie: "a=1" } }, {}, {}, {}, opts);
  assert.ok(!auth.reasons.includes("-30 missing auth headers"));
});

test("audio-only penalty only when a video exists", () => {
  const withVideo = scoreCandidate({ url: "https://c/x.m4a", kind: "audio" }, {}, {}, {}, opts);
  assert.ok(withVideo.reasons.includes("-40 audio-only with video"));
  const noVideo = scoreCandidate({ url: "https://c/x.m4a", kind: "audio" }, { hasVideo: false }, {}, {}, opts);
  assert.ok(noVideo.reasons.includes("+0 audio-only (no video on page)"));
});

test("preview/trailer paths and <=15s clips gate; playing evidence and short pages escape", () => {
  assert.equal(scoreCandidate({ url: "https://c/preview/clip.mp4" }, { duration: 600 }, {}, {}, opts).reasons[0], "gate: preview/trailer path");
  assert.equal(scoreCandidate({ url: "https://c/trailer/clip.mp4", playing: true }, { duration: 600 }, {}, {}, opts).gated, false);
  assert.equal(scoreCandidate({ url: "https://c/clip.mp4", duration: 10 }, {}, {}, {}, opts).reasons[0], "gate: short preview clip");
  assert.equal(scoreCandidate({ url: "https://c/clip.mp4", duration: 10 }, { duration: 10 }, {}, {}, opts).gated, false);
});

test("DRM gate honors the host probe verdict", () => {
  assert.equal(scoreCandidate({ url: "https://c/x.mpd", probe: { reason: "DRM protected" } }, {}, {}, {}, opts).reasons[0], "gate: DRM protected");
});

test("live-only penalty only on VOD pages", () => {
  assert.ok(scoreCandidate({ url: "https://c/live.m3u8", liveOnly: true }, { live: false }, {}, {}, opts).reasons.includes("-15 live-only on VOD"));
  assert.ok(!scoreCandidate({ url: "https://c/live.m3u8", liveOnly: true }, { live: true }, {}, {}, opts).reasons.includes("-15 live-only on VOD"));
});

test("deterministic tie-breaks: duration closeness, then byte-order id; gated rows never NaN-sort", () => {
  const nowPlaying = { duration: 600, videoWidth: 1920, videoHeight: 1080 };
  const ranked = scoreCandidates(
    [{ id: "a", url: "https://c/a.mp4", duration: 590 }, { id: "b", url: "https://c/b.mp4", duration: 600 }],
    nowPlaying, {}, {}, opts
  );
  assert.equal(ranked[0].score, ranked[1].score);
  assert.deepEqual(ranked.map((r) => r.id), ["b", "a"]); // closer duration wins despite id order
  const gated = scoreCandidates(
    [{ id: "z", url: "blob:z" }, { id: "a", url: "blob:a" }],
    nowPlaying, {}, {}, opts
  );
  assert.deepEqual(gated.map((r) => r.id), ["a", "z"]);
});

test("golden ordering: playing master > proxy media > progressive > gated segment", () => {
  const ranked = scoreCandidates(
    [
      { id: "mp4", url: "https://c/movie.mp4" },
      { id: "seg", url: "https://c/chunk_00012.m4s" },
      { id: "proxy", url: "https://c/proxy", contentType: "application/vnd.apple.mpegurl" },
      { id: "master", url: "https://c/master.m3u8", isMaster: true, playing: true },
    ],
    { duration: 600 }, {}, {}, opts
  );
  assert.deepEqual(ranked.map((r) => r.id), ["master", "proxy", "mp4", "seg"]);
  assert.equal(ranked[3].gated, true);
});