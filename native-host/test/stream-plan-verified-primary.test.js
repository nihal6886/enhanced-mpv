"use strict";

// Verified-Primary Contract: concurrent early-abort verification, signed
// manifest segment-only checks (playlist token fetched once), local master
// synthesis, and the protocol's os.tmpdir() enforcement for that local file.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { VERIFY_TIMEOUT_MS, verifyCandidate, verifyCandidates, buildPlan, synthesizeMaster } = require("../stream-plan");
const { validateLaunchPlan } = require("../protocol");

const HLS_TYPE = { "content-type": "application/vnd.apple.mpegurl" };
const MEDIA = Buffer.from("#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6.0,\nseg-0.ts\n#EXT-X-ENDLIST\n");
const MASTER = Buffer.from("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720\nvideo_720.m3u8\n");

function fakeResponse({ body = "", status = 200, headers = {}, url = "" } = {}) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
  return {
    status,
    url,
    headers: new Headers(headers),
    body: null,
    arrayBuffer: async () => Uint8Array.from(buf).buffer,
  };
}

function signedVideo(overrides = {}) {
  return {
    url: "https://cdn.test/video.m3u8?KEY2=1796111259&sign=video",
    kind: "hls-video-only",
    staticScore: 3000,
    headers: {
      accept: "*/*",
      Referer: "https://page.test/watch",
      Origin: "https://page.test",
      "User-Agent": "Mozilla/5.0 Brave/158",
    },
    ...overrides,
  };
}

function signedAudio(overrides = {}) {
  return {
    url: "https://cdn.test/audio.m3u8?token=audio",
    kind: "hls-audio-only",
    staticScore: 100,
    headers: {
      accept: "*/*",
      Referer: "https://page.test/watch",
      Origin: "https://page.test",
      "User-Agent": "Mozilla/5.0 Brave/158",
    },
    ...overrides,
  };
}

test("verifyCandidates probes the top 3 distinct candidates at once and aborts slower losers", async () => {
  const calls = [];
  const started = [];
  const aborted = [];
  const fetchMock = async (url, init) => {
    calls.push({ url, headers: init.headers });
    started.push({ url, at: Date.now() });
    if (url.includes("fast")) {
      return fakeResponse({ body: MEDIA, headers: HLS_TYPE, url });
    }
    return new Promise((resolve, reject) => {
      init.signal.addEventListener("abort", () => {
        aborted.push(url);
        const error = new Error("aborted");
        error.name = "AbortError";
        reject(error);
      });
    });
  };
  const candidates = [
    {
      url: "https://a.test/fast.m3u8",
      staticScore: 10,
      headers: {
        Referer: "https://page.test/first",
        referer: "https://page.test/last",
        Cookie: "sid=1",
        Range: "bytes=9-9",
      },
    },
    // Same normalized stream as the fast candidate: it must never take a slot.
    { url: "https://a.test/fast.m3u8#frag", staticScore: 5 },
    { url: "https://b.test/slow.m3u8", staticScore: 20 },
    { url: "https://c.test/slow.m3u8", staticScore: 30 },
  ];
  const race = await verifyCandidates(candidates, { fetch: fetchMock, scoreGraceMs: 0 });

  assert.equal(race.winner.candidate.url, "https://a.test/fast.m3u8");
  assert.equal(race.results.length, 3);
  assert.equal(started.length, 3, "only the top three distinct candidates start");
  assert.equal(Math.max(...started.map((item) => item.at)) - Math.min(...started.map((item) => item.at)) < 50, true,
    "candidates must start together, not sequentially");
  assert.deepEqual(aborted.sort(), ["https://b.test/slow.m3u8", "https://c.test/slow.m3u8"]);
  assert.equal(race.elapsedMs < 1000, true, "early abort must finish well before the 1200 ms cap");

  // Exactly the deduplicated launchHeaders(candidate) map: Range is denied,
  // Cookie survives, and two casing variants of Referer collapse to the last.
  assert.equal(calls[0].headers.Referer, "https://page.test/last");
  assert.equal(calls[0].headers.referer, undefined);
  assert.equal(calls[0].headers.Range, undefined);
  assert.equal(calls[0].headers.Cookie, "sid=1");
});

test("signed manifest: one playlist fetch, first segment verified with a 2 KB range", async () => {
  const calls = [];
  const fetchMock = async (url, init) => {
    calls.push({ url, headers: init.headers });
    if (/\.m3u8/.test(url)) {
      return fakeResponse({ body: MEDIA, headers: HLS_TYPE, url });
    }
    return fakeResponse({ status: 206, body: Buffer.from([0x47]), headers: { "content-type": "video/mp2t" }, url });
  };
  const result = await verifyCandidate(signedVideo(), { fetch: fetchMock });

  assert.equal(result.ok, true);
  assert.equal(result.signed, true);
  assert.equal(result.segmentVerified, true);
  assert.equal(result.manifestText, MEDIA.toString("utf8"));
  assert.equal(calls.length, 2, "manifest + segment only");
  assert.equal(calls[0].url, "https://cdn.test/video.m3u8?KEY2=1796111259&sign=video");
  assert.equal(calls[0].headers.Range, undefined, "a signed playlist must never get a Range request");
  assert.equal(calls[1].url, "https://cdn.test/seg-0.ts");
  assert.equal(calls[1].headers.Range, "bytes=0-2047");
});

test("a 2 KB signed-segment probe still detects a disguised PNG+TS header", async () => {
  // The fake-image strip needs at least 12 bytes, and the TS sync scan needs a
  // full 188-byte packet. A one-byte range hid both, so a signed segment that
  // starts with a PNG header looked clean.
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ts = Buffer.alloc(376);
  ts[0] = 0x47;
  ts[188] = 0x47;
  const segmentBody = Buffer.concat([png, Buffer.alloc(8), ts]);
  const calls = [];
  const result = await verifyCandidate(signedVideo(), {
    fetch: async (url, init) => {
      calls.push({ url, headers: init.headers });
      if (/\.m3u8/.test(url)) return fakeResponse({ body: MEDIA, headers: HLS_TYPE, url });
      return fakeResponse({ status: 206, body: segmentBody, headers: { "content-type": "image/png" }, url });
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.disguisedSegment, true);
  assert.equal(calls[1].headers.Range, "bytes=0-2047");
});

test("an extensionless signed HLS proxy takes the segment-only path too", async () => {
  const calls = [];
  const url = "https://cdn.test/m3u8_proxy/8700/video?KEY7=web_player&expires=1999999999";
  const result = await verifyCandidate(
    signedVideo({ url, kind: "hls-video-only" }),
    {
      fetch: async (requestUrl, init) => {
        calls.push({ url: requestUrl, headers: init.headers });
        if (requestUrl === url) return fakeResponse({ body: MEDIA, headers: HLS_TYPE, url });
        return fakeResponse({ status: 206, body: Buffer.from([0x47]), headers: { "content-type": "video/mp2t" }, url });
      },
    }
  );
  assert.equal(result.ok, true);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].headers.Range, undefined);
  assert.equal(calls[1].headers.Range, "bytes=0-2047");
});

test("synthesizeMaster writes a master with absolute audio/subtitle URIs and never re-fetches", async () => {
  const calls = [];
  const fetchMock = async (url, init) => {
    calls.push({ url, headers: init.headers });
    if (url.includes("video.m3u8")) return fakeResponse({ body: MEDIA, headers: HLS_TYPE, url });
    if (url.includes("audio.m3u8")) return fakeResponse({ body: MEDIA, headers: HLS_TYPE, url });
    return fakeResponse({ status: 206, body: Buffer.from([0x47]), headers: { "content-type": "video/mp2t" }, url });
  };
  const intent = {
    pageUrl: "https://page.test/watch",
    currentTime: 12,
    tracks: [{ url: "subs/en.vtt", kind: "subtitles", language: "en", label: "English" }],
    candidates: [signedVideo(), signedAudio()],
  };
  const plan = await buildPlan(intent, {}, { fetch: fetchMock });
  const localPath = plan.primary.localPath;
  try {
    assert.equal(plan.primary.kind, "hls-synthesized");
    assert.equal(plan.primary.url, localPath);
    assert.equal(path.basename(localPath).startsWith("enhanced-mpv-"), true);
    assert.equal(path.dirname(path.resolve(localPath)), path.resolve(os.tmpdir()));
    assert.equal(fs.existsSync(localPath), true);

    // video manifest + video segment + audio manifest + audio segment. Synthesis
    // must reuse the video manifest text instead of fetching it a second time.
    assert.equal(calls.length, 4);
    assert.equal(calls.filter((call) => call.url.includes("video.m3u8")).length, 1);
    assert.equal(calls.filter((call) => call.url.includes("audio.m3u8")).length, 1);

    const master = fs.readFileSync(localPath, "utf8");
    assert.match(master, /^#EXTM3U/m);
    assert.match(master, /#EXT-X-STREAM-INF:BANDWIDTH=\d+,AUDIO="aud"/);
    assert.match(master, /#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud"/);
    assert.equal(master.includes("#EXT-X-MEDIA:TYPE=SUBTITLES"), false,
      "a raw .vtt must never be embedded as an HLS subtitle rendition");
    assert.equal(master.includes("subs/en.vtt"), false);
    assert.match(master, /URI="https:\/\/cdn\.test\/audio\.m3u8\?token=audio"/);
    assert.match(master, /https:\/\/cdn\.test\/video\.m3u8\?KEY2=1796111259&sign=video/);
    // The verified raw media playlist stays behind the synthesized master.
    assert.equal(plan.fallbacks[0].url, signedVideo().url);
    // The master embeds the audio, but the fallback rung keeps it for failover.
    assert.equal(plan.primary.audioFiles.length, 1, "the raw fallback keeps its paired audio");
    assert.equal(plan.fallbacks[0].audioFiles.length, 1);
    assert.equal(plan.primary.subs.length, 1, "raw sidecars stay on the entry for sub-add");
    assert.equal(plan.primary.subs[0].url, "https://page.test/subs/en.vtt");
    assert.deepEqual(plan.primary.embeddedSubUrls, []);
  } finally {
    try { fs.unlinkSync(localPath); } catch { /* already gone */ }
  }
});

test("a signed master's variant playlist is fetched once and reused by the planner", async () => {
  const masterUrl = "https://cdn.test/master.m3u8?token=master";
  const variantUrl = "https://cdn.test/video_720.m3u8?token=variant";
  const masterBody = Buffer.from(
    "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720\nvideo_720.m3u8?token=variant\n"
  );
  const calls = [];
  const plan = await buildPlan(
    {
      pageUrl: "https://page.test/watch",
      currentHeight: 720,
      candidates: [{ url: masterUrl, kind: "hls-master", staticScore: 2000, headers: { Referer: "https://page.test/" } }],
    },
    {},
    {
      fetch: async (url, init) => {
        calls.push({ url, headers: init.headers });
        if (url === masterUrl) return fakeResponse({ body: masterBody, headers: HLS_TYPE, url });
        if (url === variantUrl) return fakeResponse({ body: MEDIA, headers: HLS_TYPE, url });
        return fakeResponse({ status: 206, body: Buffer.from([0x47]), headers: { "content-type": "video/mp2t" }, url });
      },
    }
  );
  assert.equal(plan.primary.url, variantUrl);
  assert.equal(plan.primary.kind, "hls-media");
  assert.equal(calls.filter((call) => call.url === masterUrl).length, 1);
  assert.equal(calls.filter((call) => call.url === variantUrl).length, 1, "the signed variant must not be fetched twice");
  assert.equal(calls.filter((call) => call.url.endsWith("seg-0.ts")).length, 1);
  assert.equal(plan.fallbacks[0].url, masterUrl);
});

test("a verified variant satisfies an equivalent secondary master without waiting for its read", async () => {
  const signed = signedVideo({ kind: "hls-master" });
  const alternate = { ...signed, url: "https://cdn.test/alternate.m3u8", staticScore: 100 };
  const variantUrl = "https://cdn.test/video_720.m3u8";
  const subtitle = "https://page.test/captions.vtt";
  const master = Buffer.concat([
    Buffer.from('#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Main",URI="audio.m3u8"\n'),
    Buffer.from('#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720,AUDIO="aud"\nvideo_720.m3u8\n'),
  ]);
  let variantReads = 0;
  let segmentReads = 0;
  let secondaryRead;
  let release;
  const secondaryStarted = new Promise((resolve) => { secondaryRead = resolve; });
  const slow = new Promise((resolve) => { release = resolve; });
  const planning = buildPlan({
    candidates: [signed, alternate],
    currentHeight: 720,
    tracks: [{ url: subtitle, language: "en" }],
  }, {}, {
    fetch: async (url, init) => {
      if (url === signed.url || url === alternate.url) return fakeResponse({ body: master, headers: HLS_TYPE, url });
      if (url === variantUrl) {
        variantReads += 1;
        if (variantReads > 1) {
          secondaryRead();
          await slow;
        }
        return fakeResponse({ body: MEDIA, headers: HLS_TYPE, url });
      }
      segmentReads += 1;
      assert.equal(init.headers.Range, "bytes=0-2047");
      return fakeResponse({ status: 206, body: Buffer.from([0x47]), url });
    },
  });
  try {
    const outcome = await Promise.race([planning, secondaryStarted.then(() => null)]);
    assert.ok(outcome, "a redundant secondary read held up the plan");
    assert.equal(outcome.primary.url, variantUrl);
    assert.deepEqual(outcome.fallbacks.map((rung) => rung.url === signed.url), [true]);
    assert.deepEqual(outcome.primary.audioFiles.map((track) => track.url), ["https://cdn.test/audio.m3u8"]);
    assert.deepEqual(outcome.primary.subs.map((track) => track.url), [subtitle]);
    assert.deepEqual(outcome.primary.headers, outcome.primary.audioFiles[0].headers);
    assert.equal(variantReads, 1);
    assert.equal(segmentReads, 1);
    assert.equal(outcome.probes.length, 2);
  } finally {
    release();
    await planning;
  }
});

test("reusing a signed fallback's variant preserves the winning variant's ad-marker evidence", async () => {
  const signed = signedVideo({ kind: "hls-master" });
  const first = { ...signed, url: "https://cdn.test/master.m3u8", staticScore: 4000 };
  const variant = "https://cdn.test/video_720.m3u8";
  const media = MEDIA.toString().replace("#EXTINF", '#EXT-X-DATERANGE:ID="ad",CLASS="twitch-stitched-ad"\n#EXTINF');
  let variantReads = 0;
  const plan = await buildPlan({ candidates: [first, signed], currentHeight: 720 }, {}, {
    fetch: async (url) => {
      if (url === first.url || url === signed.url) return fakeResponse({ body: MASTER, headers: HLS_TYPE, url });
      if (url === variant) {
        variantReads += 1;
        return fakeResponse({ body: media, headers: HLS_TYPE, url });
      }
      return fakeResponse({ status: 206, body: Buffer.from([0x47]), url });
    },
  });
  assert.equal(plan.primary.sourceUrl, first.url);
  assert.equal(plan.primary.ssaiAds, true);
  assert.equal(variantReads, 1);
});

test("parallel fallback planning shares only identical variant requests within a launch", async (t) => {
  const origin = "https://cdn.test";
  const variantUrl = origin + "/video_720.m3u8";
  for (const scenario of [
    { name: "identical", expectedReads: 1 },
    { name: "different headers", expectedReads: 2, headers: { Referer: origin + "/other-page" } },
    { name: "different selection", expectedReads: 2, alternateBody: MASTER.toString().replace("2000000", "3000000") },
    { name: "different redirect base", expectedReads: 2, redirect: origin + "/other/alternate.m3u8" },
    { name: "failed read", expectedReads: 2, status: 404 },
    { name: "unsafe redirect", expectedReads: 2, variantRedirect: "http://127.0.0.1/playlist.m3u8" },
    { name: "unsafe first segment", expectedReads: 2, unsafeChild: true,
      variantBody: MEDIA.toString().replace("seg-0.ts", "http://127.0.0.1/segment.ts") },
    { name: "protected variant", expectedReads: 2, variantBody: "#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,KEYFORMAT=widevine\n" },
    { name: "short preview", expectedReads: 2, duration: 90 },
  ]) {
    await t.test(scenario.name, async () => {
      const first = { url: origin + "/master.m3u8", kind: "hls-master", staticScore: 200 };
      const second = { url: origin + "/alternate.m3u8", kind: "hls-master", staticScore: 100, headers: scenario.headers };
      let variantReads = 0;
      const fetch = async (url) => {
        if (url === first.url || url === second.url) {
          const body = url === second.url && scenario.alternateBody ? scenario.alternateBody : MASTER.toString();
          return fakeResponse({
            body: body.replace("\nvideo_720.m3u8", "\n" + variantUrl), headers: HLS_TYPE,
            url: url === second.url && scenario.redirect ? scenario.redirect : url,
          });
        }
        assert.equal(url, variantUrl);
        variantReads += 1;
        return fakeResponse({
          body: scenario.variantBody || MEDIA, status: scenario.status, headers: HLS_TYPE,
          url: scenario.variantRedirect || url,
        });
      };
      const launch = () => buildPlan({
        candidates: [first, second], currentHeight: 720, duration: scenario.duration,
      }, {}, { fetch });
      const plan = await launch();
      assert.equal(variantReads, scenario.expectedReads);
      if (scenario.name === "protected variant") {
        assert.equal(plan.primary, null);
        assert.deepEqual(plan.reasons, ["DRM protected"]);
      } else if (scenario.duration) {
        assert.equal(plan.primary, null);
        assert.deepEqual(plan.reasons, ["short preview"]);
      } else if (!scenario.unsafeChild) {
        assert.equal(plan.primary.url, variantUrl);
        assert.deepEqual(plan.fallbacks.map((rung) => rung.url), [first.url]);
      }
      await launch();
      assert.equal(variantReads, 2 * scenario.expectedReads);
    });
  }
});

test("the verification opt-out restores the old blind signed promotion", async () => {
  const videoUrl = "https://cdn.test/video.m3u8?KEY2=1796111259&sign=video";
  const audioUrl = "https://cdn.test/audio.m3u8?token=audio";
  let calls = 0;
  const plan = await buildPlan(
    {
      pageUrl: "https://page.test/watch",
      candidates: [
        signedVideo(),
        signedAudio(),
      ],
    },
    {},
    {
      verifiedPrimary: false,
      verifySegmentFetch: false,
      fetch: async () => {
        calls += 1;
        return fakeResponse({ status: 500, url: videoUrl });
      },
    }
  );
  assert.equal(calls, 0, "the opt-out must not touch the signed playlist");
  assert.equal(plan.primary.kind, "hls-media");
  assert.equal(plan.primary.url, videoUrl);
  assert.equal(plan.primary.audioFiles.length, 1);
  assert.equal(plan.primary.audioFiles[0].url, audioUrl);
  assert.equal(plan.fallbacks.some((rung) => rung.url === audioUrl), false);
});

test("synthesizeMaster resolves relative URIs, rejects a real master, and leaves video-only alone", () => {
  const entry = {
    url: "https://cdn.test/hls/video.m3u8",
    kind: "hls-media",
    effectiveUrl: "https://cdn.test/hls/video.m3u8",
    headers: { Referer: "https://page.test/" },
    audioFiles: [{ url: "audio/en.m3u8", language: "en", name: "English" }],
    subs: [
      { url: "subs/en.vtt", language: "en", name: "English" },
      { url: "subs/en.m3u8", language: "en", name: "English HLS" },
    ],
  };
  const local = synthesizeMaster(entry, { pageUrl: "https://page.test/watch" }, {
    manifestText: MEDIA.toString("utf8"),
    synthesizedMasterTtlMs: 0,
  });
  try {
    assert.notEqual(local, null);
    const master = fs.readFileSync(local.localPath, "utf8");
    assert.match(master, /URI="https:\/\/cdn\.test\/hls\/audio\/en\.m3u8"/);
    assert.match(master, /URI="https:\/\/page\.test\/subs\/en\.m3u8"/);
    assert.equal(master.includes("en.vtt"), false,
      "sidecar WebVTT must not be written into #EXT-X-MEDIA");
    assert.equal(local.subs.length, 1);
    assert.equal(local.subs[0].url, "https://page.test/subs/en.vtt");
    assert.deepEqual(local.embeddedSubUrls, ["https://page.test/subs/en.m3u8"]);
    assert.match(master, /https:\/\/cdn\.test\/hls\/video\.m3u8/);
  } finally {
    if (local) { try { fs.unlinkSync(local.localPath); } catch { /* already gone */ } }
  }

  assert.equal(synthesizeMaster({ ...entry, kind: "hls-master" }, {}, { manifestText: MASTER.toString("utf8") }), null);
  assert.equal(synthesizeMaster({ ...entry, audioFiles: [], subs: [] }, {}, { manifestText: MEDIA.toString("utf8") }), null);
  assert.equal(synthesizeMaster({ ...entry, audioFiles: [], subs: [entry.subs[0]] }, {},
    { manifestText: MEDIA.toString("utf8") }), null,
    "a lone raw sidecar has nothing to bind, so no master is needed");
  assert.equal(synthesizeMaster(entry, {}, { manifestText: MASTER.toString("utf8") }), null,
    "a fetched real master body must never be wrapped again");
});

test("protocol accepts hls-synthesized only inside os.tmpdir() and never leaks the path", () => {
  const tmpRoot = path.resolve(os.tmpdir());
  const good = path.join(tmpRoot, "enhanced-mpv-abc123.m3u8");
  const accepted = validateLaunchPlan({
    ladder: [{
      url: "https://cdn.test/video.m3u8",
      localPath: good,
      kind: "hls-synthesized",
      sourceUrl: "https://cdn.test/video.m3u8",
      headers: { Referer: "https://page.test/" },
      start: 5,
    }],
  });
  assert.equal(accepted.ok, true);
  assert.equal(accepted.ladder.length, 1);
  assert.equal(accepted.ladder[0].kind, "hls-synthesized");
  assert.equal(accepted.ladder[0].localPath, good);
  assert.equal(accepted.ladder[0].url, good, "the raw url must not replace the local master");
  assert.equal(accepted.ladder[0].sourceUrl, "https://cdn.test/video.m3u8");
  assert.equal(accepted.ladder[0].headers.Referer, "https://page.test/");
  assert.equal(accepted.ladder[0].start, 5);

  // A repo checked out under os.tmpdir() (e.g. /tmp in a CI container) would
  // make process.cwd() an accepted path, so derive a guaranteed-outside dir.
  const tmpResolved = path.resolve(os.tmpdir());
  const homeResolved = path.resolve(os.homedir());
  const outsideDir = !homeResolved.startsWith(tmpResolved + path.sep) && homeResolved !== tmpResolved
    ? homeResolved
    : path.parse(tmpResolved).root;
  const rejected = [
    path.join(tmpRoot, "..", "enhanced-mpv-abc123.m3u8"),
    path.join(tmpRoot, "evil.m3u8"),
    path.join(outsideDir, "enhanced-mpv-abc123.m3u8"),
    "https://cdn.test/enhanced-mpv-abc123.m3u8",
    "enhanced-mpv-abc123.m3u8",
  ];
  for (const localPath of rejected) {
    const result = validateLaunchPlan({ ladder: [{ kind: "hls-synthesized", localPath }] });
    assert.equal(result.ok, false, String(localPath));
    const serialized = JSON.stringify(result);
    assert.equal(serialized.includes(tmpRoot), false);
    assert.equal(serialized.includes("enhanced-mpv-"), false);
    assert.equal(serialized.includes("cdn.test"), false);
  }
});

test("VERIFY_TIMEOUT_MS is 1000 and verifyCandidates short-circuits grace when no higher score is pending", async () => {
  assert.equal(VERIFY_TIMEOUT_MS, 1000);

  const abortedShortCircuit = [];
  const shortRace = await verifyCandidates(
    [
      { url: "https://a.test/top.m3u8", staticScore: 200 },
      { url: "https://b.test/lower.m3u8", staticScore: 50 },
    ],
    {
      scoreGraceMs: 300,
      fetch: async (url, init) => {
        if (url.includes("top")) return fakeResponse({ body: MEDIA, headers: HLS_TYPE, url });
        return new Promise((_resolve, reject) => {
          init.signal.addEventListener("abort", () => {
            abortedShortCircuit.push(url);
            const error = new Error("aborted");
            error.name = "AbortError";
            reject(error);
          });
        });
      },
    }
  );
  assert.equal(shortRace.winner.candidate.url, "https://a.test/top.m3u8");
  assert.deepEqual(abortedShortCircuit, ["https://b.test/lower.m3u8"]);
  assert.equal(shortRace.elapsedMs < 150, true, "must not wait 300ms grace when no higher-scored candidate is pending");

  // When a higher-scored candidate is still in flight, scoreGraceMs still waits for it.
  const delayedRace = await verifyCandidates(
    [
      { url: "https://a.test/lower-fast.m3u8", staticScore: 50 },
      { url: "https://b.test/higher-slow.m3u8", staticScore: 200 },
    ],
    {
      scoreGraceMs: 250,
      fetch: async (url) => {
        if (url.includes("higher-slow")) {
          await new Promise((resolve) => setTimeout(resolve, 40));
        }
        return fakeResponse({ body: MEDIA, headers: HLS_TYPE, url });
      },
    }
  );
  assert.equal(delayedRace.winner.candidate.url, "https://b.test/higher-slow.m3u8");
});

test("an unverified fallback winner still pairs and synthesizes the captured split audio", async () => {
  // Every probe fails, so the planner falls back to the highest-scored captured
  // manifest without verifying anything. The audio sibling's own probe failed
  // too, but the fallback winner proved nothing: dropping the sibling here made
  // a fallback FebBox launch play silent video with nothing to synthesize.
  const fetchMock = async (url) => fakeResponse({ status: 500, body: "nope", url: String(url) });
  const plan = await buildPlan({
    pageUrl: "https://page.test/watch",
    candidates: [signedVideo(), signedAudio()],
  }, {}, { fetch: fetchMock, synthesizedMasterTtlMs: 0 });
  const localPath = plan.primary.localPath;
  try {
    assert.equal(plan.primary.kind, "hls-synthesized");
    assert.deepEqual(plan.primary.embeddedAudioUrls, [signedAudio().url]);
    assert.equal(fs.existsSync(localPath), true);
    const master = fs.readFileSync(localPath, "utf8");
    assert.match(master, /#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud"/);
    assert.match(master, /URI="https:\/\/cdn\.test\/audio\.m3u8\?token=audio"/);
  } finally {
    try { fs.unlinkSync(localPath); } catch { /* already gone */ }
  }
});

test("a warm prepared plan synthesizes a master for audio that arrived after the hover prepare", async () => {
  // The prepare worker saw only the video-only candidate (no audio sibling, no
  // synthesized master cached). By click time the capture carries the audio;
  // the warm entry must pair it and synthesize the master before launch.
  const plan = await buildPlan({
    pageUrl: "https://page.test/watch",
    candidates: [signedVideo(), signedAudio()],
  }, {}, {
    prepared: [{
      candidate: signedVideo(),
      ok: true,
      reason: "prepared",
      kind: "hls-video-only",
      headers: {},
      parsed: null,
      live: false,
      effectiveUrl: signedVideo().url,
      status: 200,
      prepared: true,
      completedAt: Date.now(),
    }],
    synthesizedMasterTtlMs: 0,
  });
  const localPath = plan.primary.localPath;
  try {
    assert.equal(plan.primary.kind, "hls-synthesized");
    assert.deepEqual(plan.primary.embeddedAudioUrls, [signedAudio().url]);
    assert.equal(fs.existsSync(localPath), true);
    // The raw media playlist fallback keeps the paired audio for failover.
    assert.equal(plan.fallbacks.length >= 1, true);
    assert.equal(plan.fallbacks[0].audioFiles.length, 1);
  } finally {
    try { fs.unlinkSync(localPath); } catch { /* already gone */ }
  }
});

// The segment check must prove the variant that will actually play. The old
// verifier always fetched variants[0] (here the 360p rung) and planEntry then
// fetched the picked 1080p playlist as a fourth, unverified request.
test("signed master: verifies the picked variant and plans it from the same fetch", async () => {
  const master = "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360\nlow.m3u8?sign=a\n" +
    "#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080\nhigh.m3u8?sign=a\n";
  const mediaFor = (tag) => "#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6.0,\nseg-" + tag + ".ts?sign=a\n#EXT-X-ENDLIST\n";
  const run = async (intentExtra) => {
    const calls = [];
    const fetchMock = async (url, init) => {
      calls.push(url.replace("https://cdn.test/", "") + (init.headers && init.headers.Range ? " [Range]" : ""));
      if (url.includes("master.m3u8")) return fakeResponse({ body: master, headers: HLS_TYPE, url });
      if (url.includes("low.m3u8")) return fakeResponse({ body: mediaFor("L"), headers: HLS_TYPE, url });
      if (url.includes("high.m3u8")) return fakeResponse({ body: mediaFor("H"), headers: HLS_TYPE, url });
      return fakeResponse({ status: 206, body: Buffer.alloc(64, 1), url });
    };
    const plan = await buildPlan({
      candidates: [signedVideo({ url: "https://cdn.test/master.m3u8?sign=a", kind: "hls-master" })],
      ...intentExtra,
    }, {}, { fetch: fetchMock, verifiedPrimary: true, verifySegmentFetch: true, pageRung: false });
    return { plan, calls };
  };
  const picked = await run({ currentHeight: 1080 });
  assert.equal(picked.plan.primary.url, "https://cdn.test/high.m3u8?sign=a");
  assert.deepEqual(picked.calls, ["master.m3u8?sign=a", "high.m3u8?sign=a", "seg-H.ts?sign=a [Range]"]);
  const viaNowPlaying = await run({ nowPlaying: { height: 1080 } });
  assert.deepEqual(viaNowPlaying.calls, picked.calls);
  // No page height: nothing is picked, the master launches as-is and the
  // verifier keeps checking the first variant exactly as before.
  const unknown = await run({});
  assert.equal(unknown.plan.primary.kind, "hls-master");
  assert.deepEqual(unknown.calls, ["master.m3u8?sign=a", "low.m3u8?sign=a", "seg-L.ts?sign=a [Range]"]);
});

test("simultaneous signed masters share only matching variant and range reads", async () => {
  for (const separate of [false, true]) {
    const first = signedVideo({ kind: "hls-master" });
    const second = { ...first, url: first.url.replace("video.m3u8", "mirror.m3u8") };
    if (separate) second.headers = { ...first.headers, "X-Rendition": "other" };
    let variants = 0;
    let segments = 0;
    const result = await verifyCandidates([first, second], {
      fetch: async (url) => {
        let body = MASTER;
        if (url.endsWith("video_720.m3u8")) { variants++; body = MEDIA; }
        if (url.endsWith("seg-0.ts")) { segments++; body = Buffer.alloc(188, 0x47); }
        return fakeResponse({ url, body, headers: HLS_TYPE });
      },
    });
    assert.ok(result.winner.mediaVerified);
    assert.equal(variants, separate ? 2 : 1);
    assert.equal(segments, separate ? 2 : 1);
  }
});
