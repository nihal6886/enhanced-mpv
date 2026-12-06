"use strict";

// Split-audio race regressions: the winner's abort must never cancel a pending
// hls-audio-only pairing probe, an aborted audio probe is not a failed probe,
// and extensionless signed proxy manifests are detected as signed.

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("events");
const fs = require("fs");
const os = require("os");
const path = require("path");
const prepareCache = require("../prepare-cache");

const { launchPlanned } = require("../index");
const { validateLaunchPlan } = require("../protocol");
const { verifyCandidates, selectVerifyCandidates, splitAudioFor, buildPlan, probeCandidate,
  isSignedManifestCandidate, synthesizeMaster } = require("../stream-plan");

const VIDEO_URL = "https://cdn.example.test/hls/v1080/index.m3u8";
const AUDIO_URL = "https://cdn.example.test/hls/audio/index.m3u8";
const HLS_TYPE = { "content-type": "application/vnd.apple.mpegurl" };
const MEDIA = Buffer.from("#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6.0,\nseg-0.ts\n#EXT-X-ENDLIST\n");

const HEADERS = {
  accept: "*/*",
  Referer: "https://page.example.test/watch",
  Origin: "https://page.example.test",
  "User-Agent": "Mozilla/5.0 TestBrowser/158",
};

function videoCandidate(overrides = {}) {
  return { url: VIDEO_URL, kind: "hls-video-only", staticScore: 3000, headers: { ...HEADERS }, ...overrides };
}

function audioCandidate(overrides = {}) {
  return { url: AUDIO_URL, kind: "hls-audio-only", staticScore: 100, headers: { ...HEADERS }, ...overrides };
}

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

// Like the real fetch, answers after `delayFor(url)` milliseconds and rejects
// with AbortError as soon as its signal aborts.
function respondLater(delayFor) {
  return (url, init = {}) => new Promise((resolve, reject) => {
    const signal = init.signal;
    if (signal && signal.aborted) {
      reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
      return;
    }
    const onAbort = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
    if (signal && typeof signal.addEventListener === "function") signal.addEventListener("abort", onAbort);
    setTimeout(() => {
      if (signal && typeof signal.removeEventListener === "function") signal.removeEventListener("abort", onAbort);
      if (/\.m3u8(?:$|[?#])/i.test(url)) {
        resolve(fakeResponse({ body: MEDIA, headers: HLS_TYPE, url }));
        return;
      }
      resolve(fakeResponse({ status: 206, body: Buffer.from([0x47]), headers: { "content-type": "video/mp2t" }, url }));
    }, Math.max(0, Number(delayFor(url)) || 0));
  });
}

test("a slow hls-audio-only probe survives the winner's race abort", async () => {
  const video = videoCandidate();
  const audio = audioCandidate();
  const race = await verifyCandidates([video, audio], {
    scoreGraceMs: 0,
    fetch: respondLater((url) => (/audio/i.test(url) ? 40 : 2)),
  });
  const audioResult = race.results.find((result) => result.ok && result.candidate.kind === "hls-audio-only");
  assert.ok(audioResult, "the 40 ms audio probe must still verify after the video winner aborted the race");
  const split = splitAudioFor(race.winner, { candidates: [video, audio] }, race.results);
  assert.ok(split, "split audio must survive the race");
  assert.equal(split.url, AUDIO_URL);
});

test("an audio probe cancelled by the pair-grace window is not a failed probe", async () => {
  const video = videoCandidate();
  const audio = audioCandidate();
  const race = await verifyCandidates([video, audio], {
    scoreGraceMs: 0,
    audioGraceMs: 40,
    fetch: respondLater((url) => (/audio/i.test(url) ? 5000 : 2)),
  });
  const audioResult = race.results.find((result) => result.candidate.url === AUDIO_URL);
  assert.ok(audioResult && !audioResult.ok, "the audio probe must have been cancelled by the pair-grace window");
  assert.equal(audioResult.reason, "probe aborted");
  const split = splitAudioFor(race.winner, { candidates: [video, audio] }, race.results);
  assert.ok(split, "an aborted audio probe must fall back to the captured candidate, not be marked failed");
  assert.equal(split.url, AUDIO_URL);
});

test("verifyCandidates cancels pending audio probes immediately when the winner already carries audioUrl", async () => {
  const video = videoCandidate({ audioUrl: AUDIO_URL });
  const audio = audioCandidate();
  const startedAt = Date.now();
  const race = await verifyCandidates([video, audio], {
    scoreGraceMs: 0,
    audioGraceMs: 500,
    fetch: respondLater((url) => (/audio/i.test(url) ? 5000 : 2)),
  });
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed < 200, "a paired winner must not wait out the audio grace window (took " + elapsed + " ms)");
  const audioResult = race.results.find((result) => result.candidate.url === AUDIO_URL);
  assert.ok(audioResult && !audioResult.ok, "the pending audio probe must have been cancelled");
  assert.equal(audioResult.reason, "probe aborted");
});

test("an extensionless signed proxy manifest counts as a signed manifest candidate", () => {
  const url = "https://hls.shegu.net/m3u8_proxy/video/abc123?KEY2=1796111259&sign=deadbeef";
  assert.equal(isSignedManifestCandidate({ url, kind: "hls-video-only", headers: { ...HEADERS } }), true);
  assert.equal(isSignedManifestCandidate({ url, kind: "progressive", headers: { ...HEADERS } }), false,
    "a non-HLS candidate with signed query params is not a manifest");
});

test("buildPlan synthesizes a master that embeds the paired audio when the audio probe lands late", async () => {
  const video = videoCandidate();
  const audio = audioCandidate();
  const plan = await buildPlan(
    { pageUrl: "https://page.example.test/watch", candidates: [video, audio] },
    {},
    {
      scoreGraceMs: 0,
      synthesizedMasterTtlMs: 0,
      fetch: respondLater((url) => (/audio/i.test(url) ? 40 : 2)),
    }
  );
  const localPath = plan.primary && plan.primary.localPath;
  try {
    assert.equal(plan.primary.kind, "hls-synthesized");
    const master = fs.readFileSync(localPath, "utf8");
    assert.match(master, new RegExp('TYPE=AUDIO.*URI="' + AUDIO_URL.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + '"'));
  } finally {
    if (localPath) {
      try { fs.unlinkSync(localPath); } catch { /* already gone */ }
    }
  }
});

function mp4Box(type, payload) {
  const body = Buffer.alloc(8 + payload.length);
  body.writeUInt32BE(8 + payload.length, 0);
  body.write(type, 4, "ascii");
  payload.copy(body, 8);
  return body;
}

// ftyp + moov with no mdat: an init-only body unless the response proves it is
// a whole file that simply keeps its moov before the media data.
const AUDIO_TRACK = Buffer.concat([
  mp4Box("ftyp", Buffer.from("M4A isomM4A ")),
  mp4Box("moov", Buffer.alloc(4096, 0)),
]);

test("probeCandidate accepts a split .m4a whose moov fills the probe window", async () => {
  const result = await probeCandidate({ url: AUDIO_URL, kind: "audio", headers: { ...HEADERS } }, {
    fetch: async (url) => fakeResponse({ status: 206, body: AUDIO_TRACK, headers: { "content-type": "audio/mp4", "content-range": "bytes 0-4095/5242880" }, url }),
  });
  assert.equal(result.ok, true, `a large split audio track is not an init segment (${result.reason})`);
  assert.equal(result.kind, "mp4");
});

test("probeCandidate still rejects a standalone init segment with no length", async () => {
  const result = await probeCandidate({ url: AUDIO_URL, kind: "audio", headers: { ...HEADERS } }, {
    fetch: async (url) => fakeResponse({ body: AUDIO_TRACK, headers: { "content-type": "audio/mp4" }, url }),
  });
  assert.equal(result.ok, false, "an init-only body with no total length is still not playable");
  assert.equal(result.reason, "init segment (no mdat)");
});

test("splitAudioFor pairs a progressive winner with a captured audio track", () => {
  const videoUrl = "https://cdn.example.test/movie/video.mp4";
  const audioUrl = "https://cdn.example.test/movie/audio.m4a";
  const foreignAudio = "https://other.example.test/movie/audio.m4a";
  const winner = {
    candidate: { url: videoUrl, kind: "progressive", headers: { ...HEADERS } },
    ok: true,
    effectiveUrl: videoUrl,
  };
  const split = splitAudioFor(winner, {
    audioLang: "en",
    candidates: [
      { url: videoUrl, kind: "progressive", headers: { ...HEADERS } },
      { url: foreignAudio, kind: "audio", language: "en", headers: { ...HEADERS } },
      { url: audioUrl, kind: "audio", language: "en", headers: { ...HEADERS } },
    ],
  }, [winner]);
  assert.ok(split, "a progressive winner must pair a captured audio track");
  assert.equal(split.url, audioUrl, "the winner's own host wins over a foreign track");
  assert.equal(split.language, "en");
});

test("buildPlan pairs a DASH primary with its audio track on the first pass", async () => {
  const dashUrl = "https://cdn.example.test/dash/video.mpd";
  const dashAudioUrl = "https://cdn.example.test/dash/audio.m4a";
  const MPD = Buffer.from('<?xml version="1.0"?><MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static"></MPD>');
  const plan = await buildPlan(
    {
      pageUrl: "https://page.example.test/watch",
      candidates: [
        { url: dashUrl, kind: "dash", staticScore: 3000, headers: { ...HEADERS } },
        { url: dashAudioUrl, kind: "audio", staticScore: 100, headers: { ...HEADERS } },
      ],
    },
    {},
    {
      scoreGraceMs: 0,
      pageRung: false,
      fetch: async (url) => {
        if (url === dashUrl) {
          return fakeResponse({ body: MPD, headers: { "content-type": "application/dash+xml" }, url });
        }
        return fakeResponse({
          status: 206,
          body: AUDIO_TRACK,
          headers: { "content-type": "audio/mp4", "content-range": "bytes 0-4095/5242880" },
          url,
        });
      },
    }
  );
  assert.ok(plan.primary, "a DASH primary must survive planning");
  assert.equal(plan.primary.kind, "dash");
  assert.ok((plan.primary.audioFiles || []).some((file) => file.url === dashAudioUrl),
    "the DASH primary must carry its split audio on the first pass");
  assert.ok((plan.audioFiles || []).some((file) => file.url === dashAudioUrl));
});

test("probeCandidate accepts a small split .m4a whose totalBytes exceeds PROBE_READ_CAP", async () => {
  const result = await probeCandidate({ url: AUDIO_URL, kind: "audio", headers: { ...HEADERS } }, {
    fetch: async (url) => fakeResponse({
      status: 206,
      body: AUDIO_TRACK,
      headers: { "content-type": "audio/mp4", "content-range": "bytes 0-4095/16384" },
      url,
    }),
  });
  assert.equal(result.ok, true, `a 16 KB audio track > PROBE_READ_CAP must not be treated as init (${result.reason})`);
});

test("buildPlan carries split audio onto non-synthesized progressive fallback rungs", async () => {
  const primaryVideo = "https://cdn.example.test/v1080.mp4";
  const fallbackVideo = "https://cdn.example.test/v720.mp4";
  const audioUrl = "https://cdn.example.test/audio.m4a";
  const MP4 = Buffer.concat([mp4Box("ftyp", Buffer.from("isom")), mp4Box("mdat", Buffer.alloc(16, 1))]);
  const plan = await buildPlan(
    {
      pageUrl: "https://page.example.test/watch",
      candidates: [
        { url: primaryVideo, kind: "progressive", staticScore: 3000, headers: { ...HEADERS } },
        { url: fallbackVideo, kind: "progressive", staticScore: 2000, headers: { ...HEADERS } },
        { url: audioUrl, kind: "audio", staticScore: 100, headers: { ...HEADERS } },
      ],
    },
    {},
    {
      scoreGraceMs: 0,
      pageRung: false,
      fetch: async (url) => fakeResponse({
        status: 206,
        body: url === audioUrl ? AUDIO_TRACK : MP4,
        headers: {
          "content-type": url === audioUrl ? "audio/mp4" : "video/mp4",
          "content-range": "bytes 0-4095/5242880",
        },
        url,
      }),
    }
  );
  assert.equal(plan.primary.url, primaryVideo);
  assert.equal(plan.fallbacks.length, 1);
  assert.equal(plan.fallbacks[0].url, fallbackVideo);
  assert.ok((plan.fallbacks[0].audioFiles || []).some((file) => file.url === audioUrl),
    "non-synthesized progressive fallback must keep the split audio");
});

test("splitAudioFor prefers the audio sibling sharing the video path and query-key shape", () => {
  const videoUrl = "https://cdn.example.test/media/show/video.m3u8?alpha=1&beta=2&gamma=3";
  const siblingUrl = "https://cdn.example.test/media/show/renditions/audio.m3u8?alpha=1&beta=2&gamma=3";
  const unrelatedUrl = "https://cdn.example.test/root.m3u8?delta=4";
  const winner = {
    candidate: { url: videoUrl, kind: "hls-video-only", headers: { ...HEADERS } },
    ok: true,
    effectiveUrl: videoUrl,
  };
  const split = splitAudioFor(winner, {
    audioLang: "en",
    candidates: [
      { url: unrelatedUrl, kind: "hls-audio-only", language: "en", headers: { ...HEADERS } },
      { url: siblingUrl, kind: "hls-audio-only", headers: { ...HEADERS } },
    ],
  }, [winner]);
  assert.ok(split, "a split-audio sibling must be paired");
  assert.equal(split.url, siblingUrl,
    "shared directories and query parameter names must beat the unrelated root audio");
});

class FakeChild extends EventEmitter {
  constructor(pid = 5321) {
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

test("a failover rung waits for its own file-loaded before audio-add", async () => {
  const child = new FakeChild();
  const batches = [];
  let waitCalls = 0;
  let releaseRungOne;
  const rungOneLoaded = new Promise((resolve) => { releaseRungOne = resolve; });
  const session = {
    closed: false,
    send() { return Promise.resolve({ error: "success", data: null }); },
    batchSend(commands) {
      batches.push(commands);
      return Promise.resolve(commands.map(() => ({ error: "success", data: null })));
    },
    waitForFileLoadedEvent() {
      waitCalls += 1;
      return waitCalls === 1 ? Promise.resolve(true) : rungOneLoaded;
    },
    close() { this.closed = true; },
  };
  const firstAudio = "https://hls.shegu.net/m3u8_proxy/8700/audio_a.m3u8";
  const secondAudio = "https://hls.shegu.net/m3u8_proxy/8700/audio_b.m3u8";
  const audioAdds = () => batches.flat()
    .filter((command) => command[0] === "audio-add")
    .map((command) => command[1]);
  const pending = launchPlanned({
    action: "launchPlan",
    intent: { candidates: [{ url: "https://cdn.example.test/video.m3u8", kind: "hls-video-only" }] },
  }, () => {}, {
    findMpv: () => "C:/mpv/mpv.exe",
    spawn: () => child,
    ipcSession: session,
    ipcWaitMs: 50,
    hlsDurationWaitMs: 50,
    fileLoadedWaitMs: 50,
    pollMs: 150,
    noFrameTimeoutMs: 2000,
    retireTimeoutMs: 10,
    isProcessAlive: () => false,
    launchThin: async () => ({ ok: false, error: "unused", code: "NOPE" }),
    buildPlan: async () => ({
      primary: {
        url: "https://cdn.example.test/video.m3u8",
        kind: "hls-video-only",
        headers: {},
        audioFiles: [{ url: firstAudio }],
      },
      fallbacks: [{
        url: "https://cdn.example.test/fallback.m3u8",
        kind: "hls-video-only",
        headers: {},
        audioFiles: [{ url: secondAudio }],
      }],
      reasons: [],
    }),
  });

  await until(() => audioAdds().includes(firstAudio));
  child.stdout.emit("data", Buffer.from(
    'ENHANCED_EVENT {"event":"failover","from":0,"to":1,"reason":"health"}\n'));
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.ok(waitCalls >= 2, "the failover rung must start a fresh file-loaded wait");
  assert.equal(audioAdds().includes(secondAudio), false,
    "rung 1 audio must not ride rung 0's already-resolved wait");
  releaseRungOne(true);
  await until(() => audioAdds().includes(secondAudio));
  child.emit("exit", 0);
  await pending;
  assert.equal(session.closed, true);
});

test("selectVerifyCandidates and verifyCandidates probe all 3 video rungs alongside split audio", async () => {
  const video1 = videoCandidate({ url: "https://cdn.example.test/v1080/index.m3u8" });
  const audio1 = audioCandidate({ url: "https://cdn.example.test/audio-en/index.m3u8" });
  const audio2 = audioCandidate({ url: "https://cdn.example.test/audio-es/index.m3u8" });
  const video2 = videoCandidate({ url: "https://cdn.example.test/v720/index.m3u8", staticScore: 2500 });
  const video3 = videoCandidate({ url: "https://cdn.example.test/v480/index.m3u8", staticScore: 2000 });
  const video4 = videoCandidate({ url: "https://cdn.example.test/v360/index.m3u8", staticScore: 1500 });
  const audio3 = audioCandidate({ url: "https://cdn.example.test/audio-fr/index.m3u8" });

  const selected = selectVerifyCandidates([video1, audio1, audio2, video2, video3, video4, audio3]);
  assert.deepEqual(selected.map((c) => c.url), [
    video1.url,
    audio1.url,
    audio2.url,
    video2.url,
    video3.url,
  ]);

  const probedUrls = [];
  const race = await verifyCandidates([video1, audio1, audio2, video2, video3], {
    scoreGraceMs: 40,
    audioGraceMs: 40,
    fetch: async (url) => {
      probedUrls.push(url);
      return fakeResponse({ status: 200, body: MEDIA, headers: HLS_TYPE, url });
    },
  });
  assert.equal(probedUrls.length, 5);
  assert.ok(probedUrls.includes(video1.url));
  assert.ok(probedUrls.includes(video2.url));
  assert.ok(probedUrls.includes(video3.url));
  assert.ok(probedUrls.includes(audio1.url));
  assert.ok(probedUrls.includes(audio2.url));
  assert.equal(race.results.length, 5);
});

test("synthesizeMaster keeps the resume offset on the entry without EXT-X-START", () => {
  const make = (start) => synthesizeMaster({
    url: "https://cdn.example.test/v1080/index.m3u8",
    kind: "hls-video-only",
    headers: { ...HEADERS },
    start,
    audioFiles: [{ url: "https://cdn.example.test/audio/index.m3u8", language: "en", name: "English", headers: { ...HEADERS } }],
  }, {}, { synthesizedMasterTtlMs: 0 });
  const read = (master) => {
    const text = fs.readFileSync(master.localPath, "utf8");
    try { fs.unlinkSync(master.localPath); } catch { /* already gone */ }
    return text;
  };
  // The seek is applied over IPC after file-loaded, so opening the master must
  // not make FFmpeg scan both playlists for #EXT-X-START.
  const resumed = make(45);
  assert.ok(resumed && resumed.localPath, "a resume entry still synthesizes a master");
  assert.equal(resumed.start, 45);
  assert.doesNotMatch(read(resumed), /#EXT-X-START/);
  const fractional = make(44.9);
  assert.equal(fractional.start, 44.9);
  assert.doesNotMatch(read(fractional), /#EXT-X-START/);
  for (const start of [0, null, undefined]) {
    const master = make(start);
    assert.ok(master && master.localPath);
    assert.doesNotMatch(read(master), /#EXT-X-START/);
  }
});

test("buildPlan skips the click-time probe race for a live verified non-HLS candidate", async () => {
  for (const kind of ["dash", "progressive"]) {
    const probed = [];
    const plan = await buildPlan(
      {
        pageUrl: "https://page.example.test/watch",
        candidates: [{
          url: "https://cdn.example.test/stream/index." + (kind === "dash" ? "mpd" : "mp4"),
          kind,
          staticScore: 3000,
          liveBoosted: true,
          verified: true,
          headers: { ...HEADERS },
        }],
      },
      {},
      {
        synthesizedMasterTtlMs: 0,
        fetch: (url) => { probed.push(url); throw new Error("should not probe a live verified candidate"); },
      }
    );
    assert.equal(probed.length, 0, kind + " must not be probed on click");
    assert.ok(plan.primary, kind + " still plans a primary entry");
    assert.equal(plan.primary.kind, kind);
    assert.equal(plan.probes[0].probeSkipped, true);
  }
});
test("buildPlan flags an SSAI ad-pod playlist so the host routes it through the relay", async () => {
  // A realistic mid-roll: 6 s of ad inside 60 s of content, so the ad-pod
  // gate never fires and the plan survives.
  const playlist = [
    "#EXTM3U",
    "#EXT-X-VERSION:3",
    "#EXT-X-TARGETDURATION:6",
    "#EXTINF:6.0,",
    "seg-0.ts",
    "#EXT-X-CUE-OUT:15",
    "#EXTINF:6.0,",
    "ad-0.ts",
    "#EXT-X-CUE-IN",
    ...Array.from({ length: 8 }, (_, index) => "#EXTINF:6.0,\nseg-" + (index + 1) + ".ts"),
    "#EXT-X-ENDLIST",
    "",
  ].join("\n");
  const plan = await buildPlan(
    {
      pageUrl: "https://page.example.test/watch",
      candidates: [{ url: "https://cdn.example.test/hls/index.m3u8", kind: "hls-media", staticScore: 3000, headers: { ...HEADERS } }],
    },
    {},
    {
      scoreGraceMs: 0,
      synthesizedMasterTtlMs: 0,
      fetch: async (url) => fakeResponse({ status: 200, body: Buffer.from(playlist), headers: HLS_TYPE, url }),
    }
  );
  assert.ok(plan.primary, "a mid-roll SSAI playlist must still plan a primary");
  assert.equal(plan.primary.ssaiAds, true, "the SSAI marker must reach the planned entry");
});

test("prepare-cache keeps the disguised and SSAI relay flags on a warm hit", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "enhanced-mpv-prepare-flags-"));
  try {
    const candidate = {
      url: "https://cdn.example.test/hls/index.m3u8",
      kind: "hls-media",
      headers: { Referer: "https://page.example.test/watch" },
    };
    const now = Date.now();
    prepareCache.writePrepared({
      candidate,
      ok: true,
      reason: "playable",
      kind: "hls-media",
      status: 200,
      parsed: null,
      effectiveUrl: candidate.url,
      elapsedMs: 5,
      disguisedSegment: true,
      ssaiAds: true,
    }, { cacheDir: dir, now, ttlMs: 600000 });

    const results = prepareCache.preparedResults({ candidates: [candidate] }, {}, { cacheDir: dir, now: now + 1000 });
    assert.equal(results.length, 1, "the warm entry must still answer the click");
    // Without these the warm click skipped the relay and played the ad pod and
    // the disguised segment straight to mpv.
    assert.equal(results[0].disguisedSegment, true, "disguisedSegment must survive the cache");
    assert.equal(results[0].ssaiAds, true, "ssaiAds must survive the cache");
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows may still hold it */ }
  }
});

test("buildPlan uses browser-captured manifestBody with zero fetch calls and pairs split audio", async () => {
  const video = videoCandidate({ manifestBody: MEDIA.toString("utf8") });
  const audio = audioCandidate();
  const validated = validateLaunchPlan({
    action: "launchPlan",
    intent: { pageUrl: "https://page.example.test/watch", candidates: [video, audio] },
  });
  assert.equal(validated.ok, true);
  assert.equal(validated.intent.candidates[0].manifestBody, video.manifestBody,
    "the host must keep the captured body across the protocol boundary");
  let fetchCount = 0;
  const plan = await buildPlan(
    { pageUrl: "https://page.example.test/watch", candidates: [video, audio] },
    {},
    {
      scoreGraceMs: 0,
      synthesizedMasterTtlMs: 0,
      fetch: () => { fetchCount += 1; throw new Error("fetch must not be called when manifestBody is present"); },
    }
  );
  const localPath = plan.primary && plan.primary.localPath;
  try {
    assert.equal(fetchCount, 0, "the browser body must replace every probe request");
    assert.equal(plan.probes[0].fromBrowserCache, true,
      "the primary probe result must come from the captured body");
    assert.equal(plan.primary.kind, "hls-synthesized");
    assert.ok(plan.primary.embeddedAudioUrls.includes(AUDIO_URL),
      "the synthesized master must still embed the split audio");
  } finally {
    if (localPath) {
      try { fs.unlinkSync(localPath); } catch { /* already gone */ }
    }
  }
});
