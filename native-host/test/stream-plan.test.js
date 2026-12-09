"use strict";
// Assumes ./sanitizer allows public https:// URLs and passes normal header values.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const {
  parseAttributeList, parseHls, mp4Boxes, initOnlyBody, classifyBody,
  probeCandidate, probeRace, pickVariant, previewGate, buildPlan,
  isInitSegmentUrl, isManifestUrl, isSignedManifestUrl, isSegmentUrl, headersForUrl, headerMap, drmInHls, drmInDash,
  isSignedManifestCandidate,
} = require("../stream-plan");

// ---------- fixtures ----------
function box(type, payload) {
  const out = Buffer.alloc(8 + payload.length);
  out.writeUInt32BE(8 + payload.length, 0);
  out.write(type, 4, "ascii");
  payload.copy(out, 8);
  return out;
}
const FTYP = box("ftyp", Buffer.from("isom\x00\x00\x02\x00isomiso2", "ascii"));
const MOOV = box("moov", Buffer.alloc(40));
const MDAT = box("mdat", Buffer.alloc(64));
const MOOF = box("moof", Buffer.alloc(24));
const STYP = box("styp", Buffer.from("msdh\x00\x00\x00\x00msdh", "ascii"));
const MDAT64 = (() => { const b = Buffer.alloc(16); b.writeUInt32BE(1, 0); b.write("mdat", 4, "ascii"); b.writeBigUInt64BE(10n ** 9n, 8); return b; })();

const MASTER = [
  "#EXTM3U",
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aac",NAME="English",LANGUAGE="en",DEFAULT=YES,URI="audio/en.m3u8"',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aac",NAME="Spanish",LANGUAGE="es",DEFAULT=NO,URI="audio/es.m3u8"',
  '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English",LANGUAGE="en",URI="subs/en.m3u8"',
  '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,CODECS="avc1.42c01e,mp4a.40.2",AUDIO="aac",SUBTITLES="subs"',
  "v360.m3u8",
  '#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2",AUDIO="aac"',
  "v1080.m3u8",
  '#EXT-X-STREAM-INF:BANDWIDTH=12000000,RESOLUTION=3840x2160,CODECS="dvhe.05.06,ec-3",AUDIO="aac"',
  "v4k-dv.m3u8",
  "",
].join("\n");
const MEDIA_VOD = "#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6.0,\nseg-0.ts\n#EXT-X-ENDLIST\n";
const MEDIA_LIVE = "#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6.0,\nseg-9.ts\n";
const MEDIA_DRM = '#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES-CTR,URI="data:x",KEYFORMAT="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"\n#EXTINF:6.0,\nseg-0.ts\n#EXT-X-ENDLIST\n';
const HLS_TYPE = { "content-type": "application/vnd.apple.mpegurl" };

function fakeResponse({ body = "", status = 200, headers = {}, url = "" } = {}) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
  return {
    status, url, headers: new Headers(headers), body: null,
    arrayBuffer: async () => Uint8Array.from(buf).buffer,
  };
}

// ---------- URL classification ----------
test("init and segment URL filters", () => {
  for (const u of ["https://c/x/video_init.mp4", "https://c/x/init.m4s", "https://c/x/INIT.MP4?t=1", "https://c/x/init-123.m4s"]) {
    assert.equal(isInitSegmentUrl(u), true, u);
  }
  assert.equal(isInitSegmentUrl("https://c/x/initial.mp4"), false);
  for (const u of ["https://c/seg-12.ts", "https://c/chunk_00012.m4s", "https://c/frag-3.mp4", "https://c/x.cmfv"]) {
    assert.equal(isSegmentUrl(u), true, u);
  }
  for (const u of ["https://c/Movie-2023.mp4", "https://c/index.m3u8", "https://c/manifest.mpd"]) {
    assert.equal(isSegmentUrl(u), false, u);
  }
});

test("parseAttributeList keeps commas inside quoted values", () => {
  const attrs = parseAttributeList('BANDWIDTH=1280000,CODECS="avc1.640028,mp4a.40.2",RESOLUTION=1920x1080,AUDIO="aac"');
  assert.equal(attrs.CODECS, "avc1.640028,mp4a.40.2");
  assert.equal(attrs.RESOLUTION, "1920x1080");
  assert.equal(attrs.AUDIO, "aac");
});

// ---------- HLS parsing ----------
test("master: variants, groups, live is UNKNOWN (null), not live", () => {
  const parsed = parseHls(MASTER, "https://cdn.example/hls/master.m3u8");
  assert.equal(parsed.kind, "hls-master");
  assert.equal(parsed.live, null);
  assert.equal(parsed.variants.length, 3);
  assert.equal(parsed.variants[1].url, "https://cdn.example/hls/v1080.m3u8");
  assert.equal(parsed.groups.audio.length, 2);
  assert.equal(parsed.groups.audio[0].url, "https://cdn.example/hls/audio/en.m3u8");
  assert.equal(parsed.groups.subtitles[0].url, "https://cdn.example/hls/subs/en.m3u8");
});

test("STREAM-INF without a URI never steals a later variant's URI", () => {
  const text = "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\n#EXT-X-STREAM-INF:BANDWIDTH=2\nv.m3u8\n";
  const parsed = parseHls(text, "https://c/x/");
  assert.equal(parsed.variants.length, 1);
  assert.equal(parsed.variants[0].url, "https://c/x/v.m3u8");
});

test("media: VOD/live/truncated detection and discontinuity counting", () => {
  const vod = parseHls("#EXTM3U\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXT-X-DISCONTINUITY-SEQUENCE:2\n#EXTINF:6.0,\ns0.ts\n#EXT-X-DISCONTINUITY\n#EXTINF:6.0,\ns1.ts\n#EXT-X-ENDLIST\n", "https://c/");
  assert.equal(vod.live, false);
  assert.equal(vod.duration, 12);
  assert.equal(vod.discontinuities, 1); // -SEQUENCE must not count
  assert.equal(parseHls("#EXTM3U\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXTINF:6.0,\ns0.ts\n", "https://c/").live, false);
  assert.equal(parseHls(MEDIA_LIVE, "https://c/").live, true);
  const cut = parseHls(MEDIA_LIVE, "https://c/", { truncated: true });
  assert.equal(cut.live, null);
  assert.equal(cut.truncated, true);
  assert.equal(cut.complete, false);
});

test("previewGate never fires on a probe-truncated playlist", () => {
  assert.equal(previewGate({ parsed: { duration: 100, truncated: true, complete: false } }, { duration: 3600 }), "");
  assert.equal(previewGate({ parsed: { duration: 10, complete: true } }, { duration: 600 }), "short preview");
  assert.equal(previewGate({ parsed: { duration: 590, complete: true } }, { duration: 600 }), "");
});

// ---------- MP4 box walk ----------
test("64-bit mdat and size-0 mdat are not init segments; truncated moov is inconclusive", () => {
  assert.equal(initOnlyBody(Buffer.concat([FTYP, MOOV]), null), true);
  assert.equal(initOnlyBody(Buffer.concat([FTYP, MOOV, MDAT64]), null), false);
  const zeroMdat = Buffer.alloc(8); zeroMdat.write("mdat", 4, "ascii");
  assert.equal(initOnlyBody(Buffer.concat([FTYP, MOOV, zeroMdat]), null), false);
  const truncMoov = Buffer.alloc(108); truncMoov.writeUInt32BE(5000, 0); truncMoov.write("moov", 4, "ascii");
  assert.equal(initOnlyBody(Buffer.concat([FTYP, truncMoov]), null), false);
  const big = new Headers({ "content-range": "bytes 0-1023/52428800" });
  assert.equal(initOnlyBody(Buffer.concat([FTYP, MOOV]), big), false);
  assert.equal(mp4Boxes(Buffer.concat([STYP, MOOF, MDAT])).moof, true);
});

test("fMP4 media segment (styp/moof) is rejected by the probe", async () => {
  const result = await probeCandidate(
    { url: "https://c/seg-1.m4s" },
    { fetch: async () => fakeResponse({ body: Buffer.concat([STYP, MOOF, MDAT]), headers: { "content-type": "video/mp4" } }) }
  );
  // URL filter catches it first; force the body path with a neutral name:
  const body = await probeCandidate(
    { url: "https://c/stream" },
    { fetch: async () => fakeResponse({ body: Buffer.concat([STYP, MOOF, MDAT]), headers: { "content-type": "video/mp4" } }) }
  );
  assert.equal(result.ok, false);
  assert.equal(body.ok, false);
  assert.equal(body.reason, "media segment (moof)");
});

// ---------- classifyBody ----------
test("magic beats MIME; HTML is never DASH; webm supported", () => {
  assert.equal(classifyBody(Buffer.from("#EXTM3U\n"), "application/octet-stream"), "hls");
  assert.equal(classifyBody(Buffer.from('<?xml version="1.0"?><MPD xmlns="urn:mpeg:dash:schema:mpd:2011"></MPD>'), "application/octet-stream"), "dash");
  assert.equal(classifyBody(Buffer.from('<html><script>var s="<MPD>";</script></html>'), "text/html"), null);
  assert.equal(classifyBody(Buffer.concat([FTYP, MOOV]), "video/mp4"), "mp4");
  assert.equal(classifyBody(Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0]), "video/webm"), "webm");
  assert.equal(classifyBody(Buffer.from("x"), "application/vnd.apple.mpegurl"), "hls");
});

// ---------- DRM ----------
test("HLS session keys, SAMPLE-AES-CTR and DASH URNs are DRM; AES-128 is fine", () => {
  assert.equal(drmInHls('#EXTM3U\n#EXT-X-SESSION-KEY:METHOD=SAMPLE-AES,URI="skd://x",KEYFORMAT="com.apple.streamingkeydelivery"'), true);
  assert.equal(drmInHls(MEDIA_DRM), true);
  assert.equal(drmInHls('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="https://k/key",KEYFORMAT="identity"'), false);
  assert.equal(drmInDash('<MPD><ContentProtection schemeIdUri="urn:uuid:9a04f079-9840-4286-ab92-e65be0885f95"/></MPD>'), true);
  assert.equal(drmInDash('<MPD><AdaptationSet mimeType="video/mp4"/></MPD>'), false);
});

// ---------- probing ----------
test("extensionless proxy manifest probes playable with captured headers + Range", async () => {
  const calls = [];
  const url = "https://shegu.example/m3u8_proxy/video/abc?KEY7=k&Expires=1999999999&Signature=s";
  const result = await probeCandidate(
    { url, headers: { Referer: "https://page.example/" } },
    { fetch: async (u, init) => { calls.push(init); return fakeResponse({ body: MASTER, headers: HLS_TYPE, url: u }); } }
  );
  assert.equal(result.ok, true);
  assert.equal(result.kind, "hls-master");
  assert.equal(calls[0].headers.Range, "bytes=0-1023");
  assert.equal(calls[0].headers.Referer, "https://page.example/");
  assert.ok(result.ttfbMs >= 0);
});

test(".m3u8/.mpd playlist probes are plain GETs with captured headers, no Range", async () => {
  assert.equal(isManifestUrl("https://hls.shegu.net/m3u8_proxy/8700/master.m3u8?KEY=1"), true);
  assert.equal(isManifestUrl("https://cdn.test/manifest.mpd"), true);
  assert.equal(isManifestUrl("https://cdn.test/movie.mp4"), false);

  for (const url of [
    "https://hls.shegu.net/m3u8_proxy/8700/master.m3u8?KEY=1",
    "https://cdn.test/manifest.mpd",
  ]) {
    const calls = [];
    const result = await probeCandidate(
      { url, headers: { Referer: "https://page.test/", Origin: "https://page.test", "User-Agent": "Brave/158" } },
      { fetch: async (u, init) => {
          calls.push(init);
          return fakeResponse({ body: MASTER, headers: HLS_TYPE, url: u });
        } }
    );
    assert.equal(result.ok, true, url);
    assert.equal(result.kind, "hls-master");
    assert.equal(calls.length, 1, "a ranged retry must not be needed for a manifest");
    assert.equal(calls[0].headers.Range, undefined, url);
    assert.equal(calls[0].headers.Referer, "https://page.test/");
    assert.equal(calls[0].headers.Origin, "https://page.test");
    assert.equal(calls[0].headers["User-Agent"], "Brave/158");
  }
});

test("403/405/416 on Range degrades to a plain GET within the same ceiling", async () => {
  for (const status of [403, 405, 416]) {
    const calls = [];
    const result = await probeCandidate(
      { url: "https://c/proxy/abc" },
      { fetch: async (u, init) => {
          calls.push(init);
          if (calls.length === 1) return fakeResponse({ status, body: "blocked", headers: { "content-type": "text/html" }, url: u });
          return fakeResponse({ body: MASTER, headers: HLS_TYPE, url: u });
        } }
    );
    assert.equal(result.ok, true, `status ${status}`);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].headers.Range, "bytes=0-1023");
    assert.equal(calls[1].headers.Range, undefined);
    assert.ok(result.elapsedMs <= 1500);
  }
});

test("both attempts blocked -> not playable, status preserved for the scorer gate", async () => {
  let calls = 0;
  const result = await probeCandidate(
    { url: "https://c/proxy/abc" },
    { fetch: async () => { calls += 1; return fakeResponse({ status: 403, body: "no", headers: { "content-type": "text/html" } }); } }
  );
  assert.equal(result.ok, false);
  assert.equal(result.status, 403);
  assert.equal(calls, 2);
});

test("server ignoring Range: only the first 4 KB are read, then the stream is cancelled", async () => {
  const first = Buffer.concat([FTYP, MOOV, MDAT64, Buffer.alloc(8192 - FTYP.length - MOOV.length - 16)]);
  let pulls = 0;
  let cancelled = false;
  const stream = new ReadableStream({
    pull(controller) { pulls += 1; controller.enqueue(Uint8Array.from(first)); },
    cancel() { cancelled = true; },
  });
  const result = await probeCandidate(
    { url: "https://c/movie" },
    { fetch: async () => ({ status: 200, url: "https://c/movie", headers: new Headers({ "content-type": "video/mp4" }), body: stream }) }
  );
  assert.equal(result.ok, true);
  // A ReadableStream pre-pulls one chunk after reader.read(), so a capped read
  // yields two pulls; the important contract is that the body is cancelled.
  assert.ok(pulls <= 2, "probe must not keep pulling after the 4 KB cap");
  assert.equal(cancelled, true);
});

test("relative URIs resolve against the redirect URL; cross-origin secrets are stripped", async () => {
  const result = await probeCandidate(
    { url: "https://proxy.example/get?id=1", headers: { Cookie: "sid=1", Authorization: "Bearer x", Referer: "https://page.example/" } },
    { fetch: async () => fakeResponse({ body: MASTER, headers: HLS_TYPE, url: "https://mirror9.example/proxy/abc/index.m3u8" }) }
  );
  assert.equal(result.ok, true);
  assert.equal(result.parsed.variants[1].url, "https://mirror9.example/proxy/abc/v1080.m3u8");
  assert.equal(result.headers.Cookie, undefined);
  assert.equal(result.headers.Authorization, undefined);
  assert.equal(result.headers.Referer, "https://page.example/");
});

test("probe timeout returns a reason, not a throw", async () => {
  const result = await probeCandidate(
    { url: "https://c/x.m3u8" },
    { timeoutMs: 60, fetch: (u, init) => new Promise((resolve, reject) => {
        init.signal.addEventListener("abort", () => { const e = new Error("aborted"); e.name = "AbortError"; reject(e); });
      }) }
  );
  assert.equal(result.ok, false);
  assert.equal(result.reason, "probe timeout");
});

test("headerMap drops blank names and values like the launch sanitizer", () => {
  const map = headerMap([
    { name: "Cookie", value: "" },
    { name: "", value: "orphan" },
    { name: "Referer", value: "https://page.example/" },
    { name: "Accept-Language", value: "en" },
  ]);
  assert.equal(map.Cookie, undefined, "empty Cookie must not be sent");
  assert.equal(map.orphan, undefined, "a blank name must be dropped");
  assert.equal(map.Referer, "https://page.example/");
  assert.equal(map["Accept-Language"], "en");
});

test("headersForUrl strips secrets only across origins", () => {
  const h = { Referer: "https://p/", Cookie: "a=1", Authorization: "Bearer x" };
  assert.deepEqual(headersForUrl(h, "https://a/x", "https://a/y"), h);
  const out = headersForUrl(h, "https://a/x", "https://b/y");
  assert.equal(out.Cookie, undefined);
  assert.equal(out.Authorization, undefined);
  assert.equal(out.Referer, "https://p/");
});

// ---------- race ----------
test("a rejecting probe never rejects the race; segments never take probe slots", async () => {
  const race = await probeRace(
    [{ url: "https://a.example/x.m3u8", staticScore: 10 }, { url: "https://b.example/y.m3u8", staticScore: 20 }],
    { raceBudgetMs: 100, probe: async (c) => {
        if (c.url.includes("a.example")) throw new Error("boom");
        return { candidate: c, ok: true, kind: "hls-media", completedAt: Date.now() };
      } }
  );
  assert.equal(race.winner.candidate.url, "https://b.example/y.m3u8");
  assert.equal(race.results.length, 2);

  const slots = await probeRace(
    [{ url: "https://c/init.mp4" }, { url: "https://c/chunk_00012.m4s" }, { url: "https://c/master.m3u8", staticScore: 5 }],
    { raceBudgetMs: 100, probe: async (c) => ({ candidate: c, ok: true, kind: "hls-master", completedAt: Date.now() }) }
  );
  assert.equal(slots.results.length, 1);
  assert.equal(slots.winner.candidate.url, "https://c/master.m3u8");
});

test("grace window: 0 disables it, default lets a >15-higher score win", async () => {
  const candidates = [
    { url: "https://c/fast.m3u8", staticScore: 10 },
    { url: "https://c/slow.m3u8", staticScore: 100 },
  ];
  const probe = async (c) => ({ candidate: c, ok: true, kind: "hls-media", completedAt: c.url.includes("slow") ? 1005 : 1000 });
  const zero = await probeRace(candidates, { probe, raceBudgetMs: 50, scoreGraceMs: 0 });
  assert.equal(zero.winner.candidate.url, "https://c/fast.m3u8");
  const grace = await probeRace(candidates, { probe, raceBudgetMs: 50 });
  assert.equal(grace.winner.candidate.url, "https://c/slow.m3u8");
});

// ---------- variant selection ----------
test("pickVariant: DV profile-5 skipped when a compatible rung exists, cap honored, fail-forward", () => {
  const variants = [
    { url: "u360", height: 360, bandwidth: 800000, codecs: "avc1" },
    { url: "u1080", height: 1080, bandwidth: 5000000, codecs: "avc1.640028,mp4a.40.2" },
    { url: "u4k", height: 2160, bandwidth: 12000000, codecs: "dvhe.05.06,ec-3" },
    { url: "u4kav1", height: 2160, bandwidth: 11000000, codecs: "av01.0.09M.08" },
  ];
  assert.equal(pickVariant(variants, 2160).url, "u4kav1");
  assert.equal(pickVariant(variants, 2160, 1080).url, "u1080");
  assert.equal(pickVariant(variants.slice(0, 3), 2160).url, "u1080");
  assert.equal(pickVariant([variants[2]], 2160).url, "u4k"); // only DV5 available -> keep it
  assert.equal(pickVariant(variants, 0), null);
});

// ---------- plan / ladder ----------
const okProbe = (kind) => async (c) => ({
  candidate: c, ok: true, kind, parsed: null, headers: {}, effectiveUrl: c.url, completedAt: Date.now(),
});

test("ladder rungs are distinct: fragment-duplicate URLs deduped, mirrors kept", async () => {
  const plan = await buildPlan(
    { candidates: [
      { url: "https://a.example/master.m3u8", staticScore: 100 },
      { url: "https://a.example/master.m3u8#frag", staticScore: 95 },
      { url: "https://b.example/master.m3u8", staticScore: 80 },
    ] },
    {},
    { probe: okProbe("hls-master"), raceBudgetMs: 100 }
  );
  assert.equal(plan.primary.url, "https://a.example/master.m3u8");
  assert.equal(plan.fallbacks.length, 1);
  assert.equal(plan.fallbacks[0].url, "https://b.example/master.m3u8");
});

test("ladder: manifest first, alternate CDN second, progressive MP4 third", async () => {
  const plan = await buildPlan(
    { candidates: [
      { url: "https://a.example/master.m3u8", staticScore: 100 },
      { url: "https://b.example/master.m3u8", staticScore: 80 },
      { url: "https://a.example/movie.mp4", staticScore: 70 },
    ] },
    {},
    { probe: async (c) => ({ candidate: c, ok: true, kind: c.url.endsWith(".mp4") ? "mp4" : "hls-master", parsed: null, headers: {}, effectiveUrl: c.url, completedAt: Date.now() }), raceBudgetMs: 100 }
  );
  assert.equal(plan.primary.kind, "hls-master");
  assert.deepEqual(plan.fallbacks.map((f) => f.url), ["https://b.example/master.m3u8", "https://a.example/movie.mp4"]);
});

function routingFetch(mediaBody) {
  return async (url) => {
    if (url.endsWith("master.m3u8")) return fakeResponse({ body: MASTER, headers: HLS_TYPE, url });
    if (url.endsWith("v1080.m3u8") || url.endsWith("v360.m3u8")) return fakeResponse({ body: mediaBody, headers: HLS_TYPE, url });
    return fakeResponse({ status: 404, body: "no", url });
  };
}

test("split-track HLS: best variant + language-preferred external audio + subs + VOD start", async () => {
  const plan = await buildPlan(
    { candidates: [{ url: "https://cdn.example/hls/master.m3u8", staticScore: 100 }], currentHeight: 1080, currentTime: 42 },
    { audioLang: "es" },
    { fetch: routingFetch(MEDIA_VOD), raceBudgetMs: 200 }
  );
  assert.equal(plan.primary.url, "https://cdn.example/hls/v1080.m3u8");
  assert.equal(plan.primary.kind, "hls-media");
  assert.equal(plan.primary.start, 42);
  assert.equal(plan.mpvOptions.start, 42);
  assert.equal(plan.audioFiles.length, 1);
  assert.equal(plan.audioFiles[0].url, "https://cdn.example/hls/audio/es.m3u8");
  assert.equal(plan.audioFiles[0].language, "es");
  assert.equal(plan.subs.length, 1);
  assert.equal(plan.subs[0].url, "https://cdn.example/hls/subs/en.m3u8");
});

test("live media playlist -> no start offset", async () => {
  const plan = await buildPlan(
    { candidates: [{ url: "https://cdn.example/hls/master.m3u8", staticScore: 100 }], currentHeight: 1080, currentTime: 42 },
    {},
    { fetch: routingFetch(MEDIA_LIVE), raceBudgetMs: 200 }
  );
  assert.equal(plan.primary.start, null);
});

test("variant resolving to a preview is gated with reason; DRM variant reports DRM", async () => {
  const preview = await buildPlan(
    { candidates: [{ url: "https://cdn.example/hls/master.m3u8", staticScore: 100 }], currentHeight: 1080, duration: 600 },
    {},
    { fetch: routingFetch(MEDIA_VOD), raceBudgetMs: 200 }
  );
  assert.equal(preview.primary, null);
  assert.deepEqual(preview.reasons, ["short preview"]);

  const drm = await buildPlan(
    { candidates: [{ url: "https://cdn.example/hls/master.m3u8", staticScore: 100 }], currentHeight: 1080 },
    {},
    { fetch: routingFetch(MEDIA_DRM), raceBudgetMs: 200 }
  );
  assert.equal(drm.primary, null);
  assert.deepEqual(drm.reasons, ["DRM protected"]);
});

test("split hls-video-only + hls-audio-only: probed audio URL is paired onto the primary entry", async () => {
  const videoUrl = "https://hls.shegu.net/m3u8_proxy/8700/video_720.m3u8";
  const audioUrl = "https://hls.shegu.net/m3u8_proxy/8700/audio_128.m3u8";
  const plan = await buildPlan(
    { candidates: [
      { url: videoUrl, kind: "hls-video-only", staticScore: 3000, headers: { Referer: "https://page.test/" } },
      { url: audioUrl, kind: "hls-audio-only", staticScore: 100, headers: { Referer: "https://page.test/" } },
    ] },
    {},
    { probe: async (candidate) => ({
        candidate,
        ok: true,
        kind: candidate.kind === "hls-audio-only" ? "hls-audio-only" : "hls-media",
        parsed: null,
        headers: headerMap(candidate.headers),
        effectiveUrl: candidate.url,
        completedAt: Date.now(),
      }), raceBudgetMs: 100 }
  );
  assert.equal(plan.primary.kind, "hls-synthesized");
  assert.equal(plan.primary.url, plan.primary.localPath);
  assert.equal(plan.primary.audioFiles.length, 1, "the raw fallback keeps its paired audio");
  assert.equal(plan.primary.audioFiles[0].url, audioUrl);
  assert.equal(plan.fallbacks[0].audioFiles.length, 1);
  try {
    const master = fs.readFileSync(plan.primary.localPath, "utf8");
    assert.match(master, /#EXT-X-MEDIA:TYPE=AUDIO/);
    assert.ok(master.includes(audioUrl));
    assert.ok(master.includes(videoUrl));
  } finally {
    try { fs.unlinkSync(plan.primary.localPath); } catch { /* already gone */ }
  }
  // The verified raw video media playlist is the first retry rung, and the
  // split audio playlist is bound by the master rather than played as video.
  assert.equal(plan.fallbacks[0].url, videoUrl);
  assert.equal(plan.fallbacks.some((rung) => rung.url === audioUrl), false);
});

test("split hls-video-only keeps the page URL as a ytdl fallback rung", async () => {
  const videoUrl = "https://hls.shegu.net/m3u8_proxy/8700/video_720.m3u8";
  const pageUrl = "https://youtu.be/abc123";
  const plan = await buildPlan(
    {
      pageUrl,
      candidates: [{ url: videoUrl, kind: "hls-video-only", staticScore: 3000, headers: { Referer: "https://youtu.be/" } }],
    },
    {},
    { probe: async (candidate) => ({
        candidate,
        ok: true,
        kind: "hls-media",
        parsed: null,
        headers: headerMap(candidate.headers),
        effectiveUrl: candidate.url,
        completedAt: Date.now(),
      }), raceBudgetMs: 100 },
  );
  assert.equal(plan.primary.url, videoUrl);
  // The raw manifest is the primary already; repeating it as a fallback made
  // rung 1 a byte-identical copy of rung 0 (log: rungs=0:403,1:-).
  assert.equal(plan.fallbacks.some((rung) => rung.url === videoUrl), false);
  assert.equal(plan.fallbacks.some((rung) => rung.url === pageUrl && rung.kind === "page"), true);
});

test("hls-video-only on a non-ytdl page never duplicates the raw manifest rung", async () => {
  const videoUrl = "https://hls.shegu.net/m3u8_proxy/8700/video_720.m3u8";
  const pageUrl = "https://www.febbox.com/file/abc123";
  const plan = await buildPlan(
    {
      pageUrl,
      candidates: [{ url: videoUrl, kind: "hls-video-only", staticScore: 3000, headers: { Referer: pageUrl } }],
    },
    {},
    { probe: async (candidate) => ({
        candidate,
        ok: true,
        kind: "hls-media",
        parsed: null,
        headers: headerMap(candidate.headers),
        effectiveUrl: candidate.url,
        completedAt: Date.now(),
      }), raceBudgetMs: 100 },
  );
  assert.equal(plan.primary.url, videoUrl);
  assert.equal(plan.fallbacks.some((rung) => rung.url === videoUrl), false);
  // yt-dlp cannot extract a FebBox HTML page, so it must never become a rung.
  assert.equal(plan.fallbacks.some((rung) => rung.url === pageUrl), false);
  assert.equal(plan.fallbacks.some((rung) => rung.kind === "page"), false);
});


test("no verified probe winner: top captured hls manifest survives with its headers", async () => {
  const manifest = "https://hls.shegu.net/m3u8_proxy/8700/master.m3u8?KEY=7";
  const plan = await buildPlan(
    { pageUrl: "https://page.test/watch", currentTime: 12, candidates: [
      { url: manifest, kind: "hls-master", staticScore: 3000, headers: { Referer: "https://page.test/", Origin: "https://page.test" } },
    ] },
    {},
    { probe: async () => ({ ok: false, reason: "probe timeout", completedAt: Date.now() }), raceBudgetMs: 30 }
  );
  assert.notEqual(plan.primary, null);
  assert.equal(plan.primary.url, manifest);
  assert.equal(plan.primary.kind, "hls-master");
  assert.equal(plan.primary.headers.Referer, "https://page.test/");
  assert.equal(plan.primary.headers.Origin, "https://page.test");
  assert.equal(plan.primary.start, 12);
});

test("hls-video-only with the paired audio on the candidate attaches it without an audio candidate", async () => {
  const videoUrl = "https://hls.shegu.net/m3u8_proxy/8700/video_720.m3u8";
  const audioUrl = "https://hls.shegu.net/m3u8_proxy/8700/audio_128.m3u8";
  const plan = await buildPlan(
    { pageUrl: "https://www.febbox.com/share/abc", candidates: [{
      url: videoUrl,
      kind: "hls-video-only",
      staticScore: 3000,
      headers: { Referer: "https://www.febbox.com/share/abc" },
      audioUrl,
      audioHeaders: { Referer: "https://www.febbox.com/share/abc", Origin: "https://www.febbox.com" },
    }] },
    {},
    { probe: async (candidate) => ({
        candidate,
        ok: true,
        kind: "hls-media",
        parsed: null,
        headers: headerMap(candidate.headers),
        effectiveUrl: candidate.url,
        completedAt: Date.now(),
      }), raceBudgetMs: 100 }
  );
  assert.equal(plan.primary.kind, "hls-synthesized");
  try {
    const master = fs.readFileSync(plan.primary.localPath, "utf8");
    assert.ok(master.includes(audioUrl));
    assert.ok(master.includes(videoUrl));
  } finally {
    try { fs.unlinkSync(plan.primary.localPath); } catch { /* already gone */ }
  }
  assert.equal(plan.fallbacks[0].url, videoUrl);
  assert.equal(plan.primary.audioFiles.length, 1);
  assert.equal(plan.fallbacks[0].audioFiles.length, 1);
});

test("a split audio playlist never becomes a video rung", async () => {
  const videoUrl = "https://hls.shegu.net/m3u8_proxy/8700/video_720.m3u8";
  const audioUrl = "https://hls.shegu.net/m3u8_proxy/8700/audio_128.m3u8";
  const plan = await buildPlan(
    { pageUrl: "https://www.febbox.com/share/abc", candidates: [
      { url: videoUrl, kind: "hls-video-only", staticScore: 3000, headers: { Referer: "https://www.febbox.com/share/abc" } },
      { url: audioUrl, kind: "hls-audio-only", staticScore: 100, headers: { Referer: "https://www.febbox.com/share/abc" } },
    ] },
    {},
    { probe: async (candidate) => ({
        candidate,
        ok: true,
        kind: candidate.kind === "hls-audio-only" ? "hls-audio-only" : "hls-media",
        parsed: null,
        headers: headerMap(candidate.headers),
        effectiveUrl: candidate.url,
        completedAt: Date.now(),
      }), raceBudgetMs: 100 }
  );
  assert.equal(plan.primary.kind, "hls-synthesized");
  try {
    const master = fs.readFileSync(plan.primary.localPath, "utf8");
    assert.ok(master.includes(audioUrl));
  } finally {
    try { fs.unlinkSync(plan.primary.localPath); } catch { /* already gone */ }
  }
  assert.equal(plan.fallbacks[0].url, videoUrl);
  assert.equal(plan.fallbacks.some((rung) => rung.url === audioUrl), false);
});
test("a signed manifest with captured browser headers is segment-verified and keeps its audio", async () => {
  const videoUrl = "https://hls.shegu.net/m3u8_proxy/video/1/video_4k.h265.m3u8?KEY2=1796111259&KEY0=2&KEY7=web_player&KEY8=1127680&sign=abc";
  const audioUrl = "https://hls.shegu.net/m3u8_proxy/video/1/audio_128.m3u8?KEY2=1796111259&sign=def";
  const browserHeaders = {
    accept: "*/*",
    Referer: "https://www.febbox.com/share/abc",
    Origin: "https://www.febbox.com",
    "User-Agent": "Mozilla/5.0 Brave/158",
  };
  const calls = [];
  const plan = await buildPlan(
    {
      pageUrl: "https://www.febbox.com/share/abc",
      currentTime: 2589,
      candidates: [
        { url: videoUrl, kind: "hls-video-only", staticScore: 313732, headers: browserHeaders },
        { url: audioUrl, kind: "hls-audio-only", staticScore: 80, headers: browserHeaders },
      ],
    },
    {},
    {
      fetch: async (url, init) => {
        calls.push({ url, headers: init.headers });
        if (url === videoUrl || url === audioUrl) {
          return fakeResponse({ body: MEDIA_VOD, headers: HLS_TYPE, url });
        }
        return fakeResponse({ status: 206, body: Buffer.from([0x47]), headers: { "content-type": "video/mp2t" }, url });
      },
    },
  );
  // The playlist token was spent once; the segment check is ranged and the
  // already-fetched body feeds synthesis, so the manifest is never re-requested.
  assert.equal(calls.filter((call) => call.url === videoUrl).length, 1);
  const manifestCalls = calls.filter((call) => call.url === videoUrl || call.url === audioUrl);
  for (const call of manifestCalls) assert.equal(call.headers.Range, undefined);
  const segmentCalls = calls.filter((call) => call.url.endsWith(".ts"));
  assert.ok(segmentCalls.length >= 1);
  for (const call of segmentCalls) assert.equal(call.headers.Range, "bytes=0-2047");
  assert.equal(plan.primary.kind, "hls-synthesized");
  assert.equal(plan.primary.start, 2589);
  assert.equal(plan.primary.headers.Origin, "https://www.febbox.com");
  try {
    const master = fs.readFileSync(plan.primary.localPath, "utf8");
    assert.ok(master.includes(audioUrl));
    assert.ok(master.includes(videoUrl));
  } finally {
    try { fs.unlinkSync(plan.primary.localPath); } catch { /* already gone */ }
  }
  assert.equal(plan.primary.audioFiles.length, 1);
  assert.equal(plan.fallbacks[0].url, videoUrl);
  assert.equal(plan.fallbacks[0].audioFiles.length, 1);
});

test("a signed manifest without captured browser headers is still probed", async () => {
  const videoUrl = "https://hls.shegu.net/m3u8_proxy/video/1/video.m3u8?sign=abc";
  let probeCalls = 0;
  const plan = await buildPlan(
    { pageUrl: "https://page.test/watch", candidates: [{ url: videoUrl, kind: "hls-media", staticScore: 3000 }] },
    {},
    { probe: async (candidate) => {
        probeCalls += 1;
        return {
          candidate,
          ok: true,
          kind: "hls-media",
          parsed: null,
          headers: headerMap(candidate.headers),
          effectiveUrl: candidate.url,
          completedAt: Date.now(),
        };
      }, raceBudgetMs: 100 },
  );
  assert.equal(probeCalls, 1);
  assert.equal(plan.primary.url, videoUrl);
});

test("signed manifest detection needs an m3u8 path and a token parameter", () => {
  assert.equal(isSignedManifestUrl("https://hls.shegu.net/m3u8_proxy/1/video.m3u8?KEY0=2&sign=abc"), true);
  assert.equal(isSignedManifestUrl("https://cdn.test/video.m3u8?token=abc"), true);
  assert.equal(isSignedManifestUrl("https://cdn.test/video.m3u8?quality=720"), false);
  assert.equal(isSignedManifestUrl("https://cdn.test/video.mp4?sign=abc"), false);
});

test("a backfilled signed manifest is not promoted blind over a real capture", () => {
  const url = "https://hls.shegu.net/m3u8_proxy/1/video.m3u8?KEY2=1796219594&sign=abc";
  // backfillStreamHeaders synthesizes exactly these three when a scan had none.
  const backfilled = { origin: "https://www.febbox.com", referer: "https://www.febbox.com/", "user-agent": "UA" };
  assert.equal(isSignedManifestCandidate({ url, headers: backfilled }), false);
  assert.equal(isSignedManifestCandidate({ url, headers: { ...backfilled, accept: "*/*" } }), true);
  assert.equal(isSignedManifestCandidate({ url: "https://cdn.test/video.m3u8?sign=abc", headers: backfilled }), false);
});

// ---------- linkedAbort unref fixtures ----------
// The linkedAbort timer is live in-flight work and must stay ref'd so a pending
// probe remains real work until release() clears it. Unref'ing it let probes
// time out only after the test runner had already declared the event loop
// empty ("Promise resolution is still pending", cancelled tests). Lock both
// the source shape (scoped to the function body; sleepUnref legitimately
// unrefs elsewhere in this file) and the observable settle behavior.
test("linkedAbort keeps its abort timer ref'd (never unref'd)", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "stream-plan.js"), "utf8");
  const start = source.indexOf("function linkedAbort");
  assert.ok(start > 0, "linkedAbort must exist in stream-plan.js");
  const nextFn = source.indexOf("\nfunction ", start + 1);
  const body = source.slice(start, nextFn > start ? nextFn : start + 1600);
  assert.match(body, /setTimeout\(/, "linkedAbort must arm an abort timer");
  assert.ok(!/\bunref\b/.test(body), "linkedAbort's abort timer must NOT be unref'd");
});

test("a hanging probe settles as 'probe timeout' instead of a pending handle", async () => {
  const hangingFetch = (_url, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
  });
  const result = await probeCandidate(
    { url: "https://cdn.test/hanging-video" },
    { fetch: hangingFetch, timeoutMs: 25 }
  );
  assert.equal(result.ok, false);
  assert.equal(result.reason, "probe timeout");
});

// Cold/warm parity for the height cap: with no picked variant the master is
// launched as-is, so the cap has to travel as mpv's --hls-bitrate.
test("cold master with an unknown page height still applies prefs.maxHeight as hlsBitrate", async () => {
  const intent = { candidates: [{ url: "https://cdn.example/hls/master.m3u8", staticScore: 100 }] };
  const capped = await buildPlan(intent, { maxHeight: 1080 }, { fetch: routingFetch(MEDIA_VOD), raceBudgetMs: 200 });
  assert.equal(capped.primary.kind, "hls-master");
  assert.equal(capped.mpvOptions.hlsBitrate, 5000000);
  const uncapped = await buildPlan(intent, {}, { fetch: routingFetch(MEDIA_VOD), raceBudgetMs: 200 });
  assert.equal(uncapped.primary.kind, "hls-master");
  assert.equal(uncapped.mpvOptions.hlsBitrate, 0);
  const picked = await buildPlan({ ...intent, currentHeight: 1080 }, { maxHeight: 1080 },
    { fetch: routingFetch(MEDIA_VOD), raceBudgetMs: 200 });
  assert.equal(picked.primary.kind, "hls-media");
  assert.equal(picked.mpvOptions.hlsBitrate, 0);
});

test("media titles follow their own cold candidate and the winning page fallback", async () => {
  const url = "https://media.example.test/episode.m3u8";
  const mirror = "https://media.example.test/mirror.m3u8";
  const plan = await buildPlan({
    pageUrl: "https://www.youtube.com/embed/dQw4w9WgXcQ",
    title: "Series page",
    candidates: [
      { url, staticScore: 1100, title: "Episode 2: A-B" },
      { url: mirror, staticScore: 500, title: "Mirror episode" },
    ],
  }, {}, { probe: okProbe("hls-media"), raceBudgetMs: 100 });
  assert.equal(plan.primary.title, "Episode 2: A-B");
  assert.deepEqual(plan.fallbacks.map((rung) => rung.title), ["Mirror episode", "Episode 2: A-B"]);
});

test("the planner manually follows safe redirects only", async () => {
  const visited = [];
  const url = "https://media.example.test/start";
  await probeCandidate({ url }, { fetch: async (target, init) => {
    visited.push([target, init.redirect]);
    return fakeResponse({ url: target, status: 302, headers: { location: "http://localhost/media" } });
  } });
  assert.ok(visited.length);
  assert.ok(visited.every(([target, mode]) => target === url && mode === "manual"));
});

test("a proxy sidecar keeps its validated track kind, label and own request headers", async () => {
  const url = "https://video.example.test/playlist.m3u8";
  const sub = { url: "https://captions.example.test/proxy/opaque", kind: "ass", label: "English", language: "en",
    headers: { Referer: "https://player.example.test/" } };
  const plan = await buildPlan({ candidates: [{ url, kind: "hls-media" }], subs: [sub] }, {}, {
    probe: async (candidate) => ({ ok: true, candidate, effectiveUrl: url, kind: "hls-media" }),
  });
  assert.equal(plan.subs[0]?.url, sub.url);
  assert.equal(plan.subs[0].label, sub.label);
  assert.equal(plan.subs[0].headers.Referer, sub.headers.Referer);
});

test("relative and cross-origin redirects retain only the destination's safe headers", async () => {
  const calls = [];
  const result = await probeCandidate({ url: "https://origin.example.test/start.m3u8",
    headers: { Authorization: require("node:crypto").randomUUID() } }, { fetch: async (url, init) => {
    calls.push({ url, names: Object.keys(init.headers).map((name) => name.toLowerCase()) });
    if (calls.length === 1) return fakeResponse({ status: 307, headers: { location: "/next" } });
    if (calls.length === 2) return fakeResponse({ status: 302, headers: { location: "https://cdn.example.test/media" } });
    return fakeResponse({ body: MEDIA_VOD, headers: HLS_TYPE, url });
  } });
  assert.ok(result.ok);
  assert.equal(calls[1].url, "https://origin.example.test/next");
  assert.ok(calls[1].names.includes("authorization"));
  assert.ok(!calls[2].names.includes("authorization"));
  assert.ok(!Object.keys(result.headers).some((name) => name.toLowerCase() === "authorization"));
});

test("browser-cached HLS mirrors survive the zero-probe fast path", async () => {
  const candidates = ["first", "mirror"].map((name) => ({
    url: "https://media.test/" + name + ".m3u8", kind: "hls-video-only", manifestBody: MEDIA_VOD,
  }));
  const plan = await buildPlan({ candidates }, {}, { fetch: () => assert.fail("unexpected network read") });
  assert.equal(plan.primary.url, candidates[0].url);
  assert.deepEqual(plan.fallbacks.map((entry) => entry.url), [candidates[1].url]);
});

test("a fast HLS winner allows a pending split-video mirror to verify before cancellation", async () => {
  const candidates = ["first", "backup"].map((name) => ({
    url: "https://cdn.test/" + name + ".m3u8", kind: "hls-video-only", staticScore: 1100,
  }));
  const plan = await buildPlan({ candidates }, {}, { fetch: async (url, init) => {
    if (url.includes("backup")) await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, 5);
      init.signal.addEventListener("abort", () => { clearTimeout(timer); reject(new Error("aborted")); });
    });
    return fakeResponse({ url, body: MEDIA_VOD, headers: HLS_TYPE });
  } });
  assert.equal(plan.primary.url, candidates[0].url);
  assert.equal(plan.fallbacks[0]?.url, candidates[1].url);
});

test("a cached split playlist verifies its uncached mirror without probing paired audio", async () => {
  const video = { url: "https://media.test/video.m3u8", kind: "hls-video-only", manifestBody: MEDIA_VOD };
  const mirror = { url: "https://media.test/backup.m3u8", kind: "hls-video-only" };
  const audio = { url: "https://media.test/audio.m3u8", kind: "hls-audio-only" };
  const requests = [];
  const plan = await buildPlan({ candidates: [video, audio, mirror] }, {}, { verifiedPrimary: false, fetch: async (url) => {
    requests.push(url);
    return fakeResponse({ url, body: MEDIA_VOD, headers: HLS_TYPE });
  } });
  assert.deepEqual(requests, [mirror.url]);
  assert.equal(plan.fallbacks[0]?.url, mirror.url);
});

test("a split-video winner respects the page rung opt-out", async () => {
  const plan = await buildPlan({ pageUrl: "https://youtu.be/example", candidates: [
    { url: "https://media.test/video.m3u8", kind: "hls-video-only" },
  ] }, {}, { pageRung: false, probe: okProbe("hls-media") });
  assert.deepEqual(plan.fallbacks, []);
});
