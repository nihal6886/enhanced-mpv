"use strict";

// Universal player/CDN taxonomy and multi-layer ad immunity: one classifier
// for the extension, the scorer and the native host, plus ad-pod gating that
// never mistakes a mid-roll pod inside a real feature for the feature itself.

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const taxonomy = require("../../browser-extension/shared/player-taxonomy.js");
const streamScore = require("../../browser-extension/shared/stream-score.js");
const { parseHls, previewGate } = require("../stream-plan");

const NOW = 1_764_400_000_000;
const OPTS = { nowMs: NOW };

describe("CDN / packaging archetypes", () => {
  const cases = [
    ["Mux", "https://stream.mux.com/abcd1234.m3u8?playback_id=abcd1234", {}, "mux", "hls-media"],
    ["Cloudflare Stream", "https://customer-abc.cloudflarestream.com/token/manifest/video.m3u8", {}, "cloudflare-stream", "hls-media"],
    ["BunnyCDN", "https://vz-abc-123.b-cdn.net/9f8e/playlist.m3u8", {}, "bunny-cdn", "hls-media"],
    ["Vimeo", "https://vod-ak-aoc.tv.vimeocdn.com/master.m3u8", {}, "vimeo", "hls-media"],
    ["Akamai hdnts", "https://edge.example/video.m3u8?hdnts=exp=1999999999~acl=/*~hmac=abc", {}, "akamai-hdnts", "hls-media"],
    ["CloudFront signed", "https://d111.cloudfront.net/v.m3u8?Policy=p&Signature=s&Key-Pair-Id=k", {}, "cloudfront-signed", "hls-media"],
    ["split proxy HLS", "https://hls.shegu.net/m3u8_proxy/video/8700/index.m3u8?KEY2=1700000000", {}, "split-proxy-hls", "hls-media"],
    ["generic DASH", "https://cdn.example/manifest.mpd", {}, "generic-dash", "dash"],
    ["generic progressive", "https://cdn.example/movie.mp4", {}, "generic-progressive", "progressive"],
  ];

  for (const [name, url, headers, cdn, packaging] of cases) {
    it(`classifies ${name}`, () => {
      const result = taxonomy.classifyCdnArchetype(url, headers);
      assert.equal(result.cdn, cdn);
      assert.equal(result.packaging, packaging);
      assert.ok(["none", "single-use-proxy", "time-bounded-hmac", "header-bound"].includes(result.signing));
      assert.ok(["split-proxy", "demuxed-master", "muxed", "unknown"].includes(result.splitAudioTopology));
    });
  }

  it("reads a demuxed master and a header-bound origin", () => {
    const master = "#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"aud\",NAME=\"en\",URI=\"audio/en.m3u8\"\n"
      + "#EXT-X-STREAM-INF:BANDWIDTH=5000000,AUDIO=\"aud\"\nvideo/1080.m3u8\n";
    const result = taxonomy.classifyCdnArchetype("https://cdn.example/master.m3u8", {}, master);
    assert.equal(result.packaging, "hls-master");
    assert.equal(result.splitAudioTopology, "demuxed-master");

    const bound = taxonomy.classifyCdnArchetype("https://cdn.example/master.m3u8", { Referer: "https://page.test/" }, "");
    assert.equal(bound.signing, "header-bound");
  });

  it("classifies in under a millisecond per candidate", () => {
    const url = "https://stream.mux.com/abcd1234.m3u8?playback_id=abcd1234&exp=1999999999";
    const iterations = 500;
    const started = process.hrtime.bigint();
    for (let i = 0; i < iterations; i += 1) taxonomy.classifyCdnArchetype(url, { referer: "https://p/" }, "");
    const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
    assert.ok(elapsedMs / iterations < 1, `classification took ${(elapsedMs / iterations).toFixed(3)} ms`);
  });
});

describe("ad immunity", () => {
  it("gates VAST/VMAP/IMA tags and tracking beacons", () => {
    for (const url of [
      "https://example.com/vast.xml?zone=1",
      "https://example.com/vmap.xml",
      "https://imasdk.googleapis.com/js/ima3.js",
      "https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js",
      "https://tracker.example/beacon.gif",
    ]) {
      const signals = taxonomy.detectAdSignals({ url }, {}, "");
      assert.equal(signals.isAd, true, url);
      assert.ok(signals.reason.startsWith("gate: "), url);
    }
  });

  it("gates a 30s pre-roll on a 1200s VOD page but passes the feature", () => {
    const page = { duration: 1200 };
    const preRoll = streamScore.scoreCandidate(
      { url: "https://cdn.example/ad-server/preroll.mp4", duration: 30 }, page, {}, {}, OPTS);
    assert.equal(preRoll.gated, true);
    assert.deepEqual(preRoll.reasons, ["gate: ad pod or bumper"]);

    const feature = streamScore.scoreCandidate(
      { url: "https://cdn.example/feature-1200.mp4", duration: 1200 }, page, {}, {}, OPTS);
    assert.equal(feature.gated, false);

    const vasTag = streamScore.scoreCandidate(
      { url: "https://ads.example.com/vast.xml" }, page, {}, {}, OPTS);
    assert.equal(vasTag.gated, true);
  });

  it("tags mid-roll SSAI pods without gating the feature stream", () => {
    const feature = [
      "#EXTM3U",
      "#EXT-X-TARGETDURATION:10",
      ...Array.from({ length: 6 }, (_, i) => `#EXTINF:10,\nseg${i}.ts`),
      "#EXT-X-CUE-OUT:30",
      "#EXTINF:10,\nad0.ts",
      "#EXTINF:10,\nad1.ts",
      "#EXTINF:10,\nad2.ts",
      "#EXT-X-CUE-IN",
      ...Array.from({ length: 54 }, (_, i) => `#EXTINF:10,\nseg${i + 6}.ts`),
      "#EXT-X-ENDLIST",
    ].join("\n");
    const signals = taxonomy.detectAdSignals(
      { url: "https://cdn.example/feature/index.m3u8", duration: 600 },
      { duration: 600 },
      feature,
    );
    assert.equal(signals.isAd, false);
    assert.equal(signals.hasAdPods, true);
    assert.equal(signals.adDurationSec, 30);
    assert.equal(streamScore.scoreCandidate(
      { url: "https://cdn.example/feature/index.m3u8", duration: 600 }, { duration: 600 }, {}, {}, OPTS).gated, false);
  });
});

describe("HLS ad-pod gating in the planner", () => {
  it("tracks cue-out time and gates a playlist that is entirely an ad pod", () => {
    const adPod = [
      "#EXTM3U",
      "#EXT-X-VERSION:3",
      "#EXT-X-TARGETDURATION:10",
      "#EXT-X-CUE-OUT:30",
      "#EXTINF:10,\na0.ts",
      "#EXTINF:10,\na1.ts",
      "#EXTINF:10,\na2.ts",
      "#EXT-X-CUE-IN",
      "#EXT-X-ENDLIST",
    ].join("\n");
    const parsed = parseHls(adPod, "https://cdn.example/ad/index.m3u8");
    assert.equal(parsed.hasCueOut, true);
    assert.equal(parsed.cueOutDuration, 30);
    assert.equal(parsed.duration, 30);
    assert.equal(previewGate({ parsed }, { duration: 1200 }), "ad pod");
  });

  it("does not gate a feature with one short pod", () => {
    const clean = [
      "#EXTM3U",
      "#EXT-X-TARGETDURATION:10",
      ...Array.from({ length: 60 }, (_, i) => `#EXTINF:10,\ns${i}.ts`),
      "#EXT-X-ENDLIST",
    ].join("\n");
    const parsed = parseHls(clean, "https://cdn.example/feature/index.m3u8");
    assert.equal(parsed.hasCueOut, false);
    assert.equal(parsed.cueOutDuration, 0);
    assert.equal(previewGate({ parsed }, { duration: 600 }), "");
  });
});
