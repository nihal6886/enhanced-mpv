"use strict";

const { after, before, describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { start, stop } = require("../../scripts/fixtures/server");
const {
  PROBE_TIMEOUT_MS,
  parseHls,
  isInitSegmentUrl,
  mp4Boxes,
  initOnlyBody,
  probeCandidate,
  probeRace,
  buildPlan,
} = require("../stream-plan");

let fixture;

before(async () => { fixture = await start(); });
after(async () => { await stop(fixture); });

function hlsCandidate(url, score = 10) {
  return { url, kind: "hls", staticScore: score, headers: { Referer: fixture.appOrigin + "/" } };
}

describe("stream planning probes", () => {
  it("requires the captured Referer and makes a playable HLS plan with a ladder", async () => {
    const plan = await buildPlan({
      currentTime: 3,
      nowPlaying: { height: 180 },
      candidates: [hlsCandidate(fixture.urls.master, 10), { url: fixture.urls.mp4, kind: "mp4", staticScore: 30 }],
    }, { maxHeight: 180 });

    assert.equal(plan.primary.kind, "mp4");
    assert.equal(plan.primary.url, fixture.urls.mp4);
    assert.equal(plan.fallbacks.length, 1);
    assert.match(plan.fallbacks[0].url, /\/hls\/v\d+\/index\.m3u8$/);
    assert.equal(plan.fallbacks[0].headers.Referer, fixture.appOrigin + "/");
    assert.equal(plan.fallbacks[0].start, 3);

    const denied = await buildPlan({ candidates: [{ url: fixture.urls.master, kind: "hls" }] });
    assert.equal(denied.primary, null);

    const iframe = await buildPlan({
      candidates: [{ url: fixture.urls.master, kind: "hls", headers: { Referer: fixture.iframeOrigin + "/" } }],
    });
    assert.ok(iframe.primary);
    assert.equal(iframe.primary.headers.Referer, fixture.iframeOrigin + "/");
  });

  it("gates DRM, expired URLs, and a short preview", async () => {
    const drm = await buildPlan({ candidates: [{ url: fixture.urls.dash, kind: "dash" }] });
    assert.equal(drm.primary, null);
    assert.deepEqual(drm.reasons, ["DRM protected"]);

    const expired = await buildPlan({ candidates: [{ url: fixture.urls.expired, kind: "hls" }] });
    assert.equal(expired.primary, null);
    assert.deepEqual(expired.reasons, ["No playable stream"]);

    const preview = await buildPlan({
      duration: 100,
      candidates: [{ url: fixture.urls.preview, kind: "hls", staticScore: 20 }],
    });
    assert.equal(preview.primary, null);
    assert.deepEqual(preview.reasons, ["short preview"]);
  });

  it("parses HLS variants and preserves AES-128 while identifying live media", () => {
    const master = parseHls([
      "#EXTM3U",
      "#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"audio\",LANGUAGE=\"en\",URI=\"audio.m3u8\"",
      "#EXT-X-STREAM-INF:BANDWIDTH=500000,RESOLUTION=320x180,AUDIO=\"audio\"",
      "video.m3u8",
    ].join("\n"), "https://media.example.test/master.m3u8");
    assert.equal(master.kind, "hls-master");
    assert.equal(master.variants[0].height, 180);
    assert.equal(master.groups.audio[0].url, "https://media.example.test/audio.m3u8");

    const media = parseHls("#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI=\"key\"\n#EXTINF:4,\nsegment.ts\n#EXT-X-ENDLIST", "https://media.example.test/a.m3u8");
    assert.equal(media.drm, false);
    assert.equal(media.live, false);
    assert.equal(media.duration, 4);
  });

  it("keeps the first valid result unless a much higher score arrives in the grace window", async () => {
    const candidate = (url, staticScore, delay) => ({ url, staticScore, delay });
    const probe = async (item) => {
      await new Promise((resolve) => setTimeout(resolve, item.delay));
      return { candidate: item, ok: true, completedAt: Date.now() };
    };
    const winner = await probeRace([
      candidate("https://one.example.test/a.mp4", 10, 10),
      candidate("https://two.example.test/a.mp4", 30, 40),
    ], { probe, raceBudgetMs: 100 });
    assert.equal(winner.winner.candidate.url, "https://two.example.test/a.mp4");

    const first = await probeRace([
      candidate("https://one.example.test/a.mp4", 10, 10),
      candidate("https://two.example.test/a.mp4", 30, 320),
    ], { probe, raceBudgetMs: 350 });
    assert.equal(first.winner.candidate.url, "https://one.example.test/a.mp4");
  });

  it("aborts each probe at the 1500 ms ceiling", async () => {
    const startedAt = Date.now();
    const stalledFetch = (_url, options) => new Promise((_resolve, reject) => {
      options.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
    });
    const result = await probeCandidate({ url: fixture.urls.mp4 }, { fetch: stalledFetch });
    assert.equal(result.reason, "probe timeout");
    assert.ok(Date.now() - startedAt <= PROBE_TIMEOUT_MS + 250);
  });
});

describe("stream planning: fMP4 initialization segments", () => {
  function box(type, size) {
    const buffer = Buffer.alloc(size);
    buffer.writeUInt32BE(size, 0);
    buffer.write(type, 4, "ascii");
    return buffer;
  }
  function fakeHeaders(map) {
    return { get: (name) => map[String(name).toLowerCase()] ?? null };
  }
  function response(body, headers) {
    return async () => ({ status: 206, headers: fakeHeaders(headers), arrayBuffer: async () => body });
  }

  it("recognises init boxes before query params", () => {
    const initUrls = [
      "https://cdn.test/video_4k_hdr_init.mp4?KEY7=abc123",
      "https://cdn.test/video-4k-init.mp4",
      "https://cdn.test/init.mp4",
      "https://cdn.test/init.m4s?token=1",
      "https://cdn.test/init.cmfv",
      "https://cdn.test/init.cmfa",
    ];
    for (const url of initUrls) assert.equal(isInitSegmentUrl(url), true, url);
    assert.equal(isInitSegmentUrl("https://cdn.test/video.mp4"), false);
    assert.equal(isInitSegmentUrl("https://cdn.test/video-initless.mp4"), false);
    assert.equal(isInitSegmentUrl("https://cdn.test/master.m3u8"), false);
  });

  it("rejects an init URL before spending a network probe", async () => {
    let calls = 0;
    const result = await probeCandidate(
      { url: "https://cdn.test/video_4k_hdr_init.mp4?KEY7=abc123" },
      { fetch: async () => { calls += 1; throw new Error("should not fetch"); } });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "init segment");
    assert.equal(calls, 0);
  });

  it("rejects a 1 KB ftyp/moov probe that has no mdat", async () => {
    const body = Buffer.concat([box("ftyp", 24), box("moov", 1000)]);
    const result = await probeCandidate(
      { url: "https://cdn.test/video-init-box.mp4" },
      { fetch: response(body, { "content-type": "video/mp4", "content-range": "bytes 0-1023/1024" }) });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "init segment (no mdat)");
    assert.equal(result.kind, "mp4");
  });

  it("keeps a progressive mp4 (ftyp + mdat) playable", async () => {
    const body = Buffer.concat([box("ftyp", 24), box("mdat", 1000)]);
    assert.equal(initOnlyBody(body, fakeHeaders({ "content-range": "bytes 0-1023/1048576" })), false);
    const result = await probeCandidate(
      { url: "https://cdn.test/fixture.mp4" },
      { fetch: response(body, { "content-type": "video/mp4", "content-range": "bytes 0-1023/1048576" }) });
    assert.equal(result.ok, true);
    assert.equal(result.reason, "playable");
  });

  it("does not reject a truncated moov that may continue past the probe", () => {
    const truncated = Buffer.concat([box("ftyp", 24), box("moov", 5000)]).subarray(0, 1024);
    assert.equal(mp4Boxes(truncated).truncated, "moov");
    assert.equal(initOnlyBody(truncated, fakeHeaders({ "content-length": "1024" })), false);
  });

  it("drops init candidates before the top-three probe slots are chosen", async () => {
    const probed = [];
    const init = (name) => ({ url: `https://cdn.test/${name}_init.mp4?KEY7=abc123`, staticScore: 999 });
    const hls = hlsCandidate(fixture.urls.master, 10);
    const race = await probeRace([init("a"), init("b"), init("c"), hls], {
      probe: async (candidate) => {
        probed.push(candidate.url);
        return { candidate, ok: true, completedAt: Date.now() };
      },
      raceBudgetMs: 50,
      scoreGraceMs: 0,
    });
    assert.deepEqual(probed, [fixture.urls.master]);
    assert.equal(race.winner.candidate.url, fixture.urls.master);
    assert.equal(race.results.length, 1);
  });

  it("picks the sibling .m3u8 manifest over an init box", async () => {
    const plan = await buildPlan({
      currentTime: 3,
      nowPlaying: { height: 180 },
      candidates: [
        { url: "https://cdn.test/video_4k_hdr_init.mp4?KEY7=abc123", kind: "mp4", staticScore: 100 },
        hlsCandidate(fixture.urls.master, 10),
      ],
    }, { maxHeight: 180 });
    assert.ok(plan.primary);
    assert.match(plan.primary.url, /\.m3u8(\?|$)/);
    assert.equal(plan.probes.length, 1);
    assert.equal(plan.probes[0].candidate.url, fixture.urls.master);
  });

  it("never plans an init-only candidate as the primary stream", async () => {
    const body = Buffer.concat([box("ftyp", 24), box("moov", 1000)]);
    const plan = await buildPlan({
      candidates: [{ url: "https://cdn.test/init.mp4?KEY7=abc123", kind: "mp4" }],
    }, {}, { fetch: response(body, { "content-type": "video/mp4", "content-range": "bytes 0-1023/1024" }) });
    assert.equal(plan.primary, null);
    assert.deepEqual(plan.reasons, ["No playable stream"]);
  });
});
