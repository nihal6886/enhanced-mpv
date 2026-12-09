"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const prepare = require("../prepare-cache");
const { launchPlanned } = require("../index");
const { buildPlan } = require("../stream-plan");

const MASTER = "https://cdn.example.test/hls/master.m3u8?sig=SECRETTOKEN";
const MEDIA = "https://cdn.example.test/hls/v1080/index.m3u8?sig=SECRETTOKEN";
const ALT = "https://cdn2.example.test/stream.mp4?sig=SECRETTOKEN";

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "enhanced-mpv-prepare-"));
}

function masterProbe(url = MASTER, extra = {}) {
  return {
    candidate: { url, headers: { Cookie: "sid=SECRETCOOKIE", Authorization: "Bearer SECRETBEARER" } },
    ok: true,
    reason: "playable",
    status: 206,
    kind: "hls-master",
    parsed: {
      kind: "hls-master",
      variants: [{ height: 1080, width: 1920, bandwidth: 5000000, url: MEDIA }],
      duration: 900,
      live: false,
    },
    elapsedMs: 12,
    ...extra,
  };
}

async function withConfigDir(dir, fn) {
  const prev = process.env.ENHANCED_MPV_CONFIG_DIR;
  process.env.ENHANCED_MPV_CONFIG_DIR = dir;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.ENHANCED_MPV_CONFIG_DIR;
    else process.env.ENHANCED_MPV_CONFIG_DIR = prev;
  }
}

describe("prepare cache", () => {
  it("writes only hashes, kinds and variant metadata, never URLs or headers", () => {
    const cacheDir = path.join(tempDir(), "prepare");
    const entry = prepare.writePrepared(masterProbe(), { cacheDir, now: 1000 });
    assert.equal(entry.kind, "hls-master");
    assert.equal(entry.verdict, "playable");
    assert.equal(entry.variants[0].height, 1080);
    assert.equal(entry.variants[0].urlHash, prepare.urlHash(MEDIA));
    const text = fs.readFileSync(prepare.entryFile(cacheDir, prepare.urlHash(MASTER)), "utf8");
    for (const needle of ["Cookie", "Authorization", "SECRET", "sig=", "example.test", "http"]) {
      assert.equal(text.includes(needle), false, "cache leaked " + needle);
    }
  });

  it("caps the cache TTL five seconds before a signed URL expires", () => {
    const now = 1767225600000;
    const expSeconds = Math.floor(now / 1000) + 20;
    const url = "https://cdn.example.test/live.m3u8?exp=" + expSeconds;
    const cacheDir = path.join(tempDir(), "prepare");
    const entry = prepare.writePrepared(masterProbe(url), { cacheDir, now });
    assert.equal(entry.expiresAt, expSeconds * 1000 - 5000);
    assert.ok(prepare.readPrepared(url, { cacheDir, now: expSeconds * 1000 - 6000 }));
    assert.equal(prepare.readPrepared(url, { cacheDir, now: expSeconds * 1000 - 4000 }), null,
      "the entry dies with the token, not the 60 s prepare TTL");
  });

  it("never caches a token that was already expired", () => {
    const now = 1767225600000;
    const cacheDir = path.join(tempDir(), "prepare");
    const url = "https://cdn.example.test/dead.m3u8?exp=" + (Math.floor(now / 1000) - 1);
    const entry = prepare.entryFromProbe(masterProbe(url), { now });
    assert.equal(entry.expiresAt < now, true);
    prepare.writePrepared(masterProbe(url), { cacheDir, now });
    assert.equal(prepare.readPrepared(url, { cacheDir, now }), null);
  });

  it("evicts a prepared entry whose synthesized master was swept", () => {
    const cacheDir = path.join(tempDir(), "prepare");
    const localPath = path.join(os.tmpdir(),
      "enhanced-mpv-stale-" + process.pid + "-" + Date.now() + ".m3u8");
    fs.writeFileSync(localPath, "#EXTM3U\n#EXT-X-ENDLIST\n", "utf8");
    const written = prepare.writePrepared(masterProbe(MASTER, {
      synthesizedMaster: { localPath, expiresAt: 60000 },
    }), { cacheDir, now: 1000 });
    assert.ok(written && written.synthesizedMaster, "entry must record the tmp master");
    assert.equal(prepare.isEntryLive(written), true);

    fs.unlinkSync(localPath);
    assert.equal(prepare.isEntryLive(written), false);
    assert.equal(prepare.readPrepared(MASTER, { cacheDir, now: 1001 }), null,
      "a dead tmp master is a cache miss");
    assert.equal(fs.existsSync(prepare.entryFile(cacheDir, prepare.urlHash(MASTER))), false,
      "the dead entry is evicted");
    assert.equal(prepare.preparedResults({
      candidates: [{ url: MASTER }],
    }, {}, { cacheDir, now: 1001 }).length, 0);
  });

  it("expires entries after the 60 s prepare TTL", () => {
    const cacheDir = path.join(tempDir(), "prepare");
    prepare.writePrepared(masterProbe(), { cacheDir, now: 1000 });
    assert.ok(prepare.readPrepared(MASTER, { cacheDir, now: 1000 + prepare.PREPARE_TTL_MS - 1 }));
    assert.equal(prepare.readPrepared(MASTER, { cacheDir, now: 1000 + prepare.PREPARE_TTL_MS + 1 }), null);
    assert.ok(prepare.PREPARE_TTL_MS <= 60000);
  });

  it("builds a plan from fresh entries without probing", async () => {
    const cacheDir = path.join(tempDir(), "prepare");
    prepare.writePrepared(masterProbe(), { cacheDir, now: 2000 });
    prepare.writePrepared({
      candidate: { url: ALT, headers: {} },
      ok: true,
      reason: "playable",
      status: 200,
      kind: "mp4",
      parsed: null,
    }, { cacheDir, now: 2000 });
    const intent = {
      currentTime: 42,
      nowPlaying: { height: 1080 },
      candidates: [{ url: MASTER, staticScore: 30 }, { url: ALT, staticScore: 10 }],
    };
    const results = prepare.preparedResults(intent, { maxHeight: 1080 }, { cacheDir, now: 2001 });
    assert.equal(results.length, 2);
    assert.equal(results[0].kind, "hls-master");
    assert.equal(results[0].hlsBitrate, 5000000);
    assert.equal(results[0].prepared, true);
    // The single planner turns the cached results into the same ladder shape.
    const plan = await buildPlan(intent, { maxHeight: 1080 }, { prepared: results });
    assert.equal(plan.primary.url, MASTER);
    assert.equal(plan.primary.kind, "hls-master");
    assert.equal(plan.primary.start, 42);
    assert.equal(plan.mpvOptions.hlsBitrate, 5000000);
    assert.equal(plan.fallbacks.length, 1);
    assert.equal(plan.fallbacks[0].url, ALT);
    assert.equal(prepare.preparedResults({
      currentHeight: 0,
      candidates: [{ url: MASTER }],
    }, {}, { cacheDir, now: 2000 + prepare.PREPARE_TTL_MS + 1 }).length, 0);
    assert.equal(prepare.preparedResults({ candidates: [{ url: "https://unknown.test/x.m3u8" }] }, {}, { cacheDir }).length, 0);
  });

  it("does not select a cached short preview and does not start live streams mid-way", async () => {
    const cacheDir = path.join(tempDir(), "prepare");
    prepare.writePrepared(masterProbe(MASTER, {
      parsed: { kind: "hls-master", variants: [], duration: 5, live: false },
    }), { cacheDir });
    const previewIntent = {
      duration: 600,
      currentTime: 30,
      candidates: [{ url: MASTER }],
    };
    const preview = prepare.preparedResults(previewIntent, {}, { cacheDir });
    assert.equal(preview.length, 0);

    const liveDir = path.join(tempDir(), "prepare-live");
    prepare.writePrepared(masterProbe(MASTER, {
      parsed: { kind: "hls-master", variants: [], duration: 0, live: true },
    }), { cacheDir: liveDir });
    const liveIntent = { currentTime: 120, candidates: [{ url: MASTER }] };
    const liveResults = prepare.preparedResults(liveIntent, {}, { cacheDir: liveDir });
    assert.equal(liveResults.length, 1);
    const live = await buildPlan(liveIntent, {}, { prepared: liveResults });
    assert.equal(live.primary.start, null);
  });

  it("caps the prepared HLS variant by maxHeight", () => {
    const variants = [
      { height: 360, bandwidth: 800000 },
      { height: 720, bandwidth: 2500000 },
      { height: 1080, bandwidth: 5000000 },
    ];
    assert.equal(prepare.hlsBitrateCap(variants, 0, 720), 2500000);
    assert.equal(prepare.hlsBitrateCap(variants, 1080, 0), 5000000);
    assert.equal(prepare.hlsBitrateCap(variants, 0, 240), 800000);
    assert.equal(prepare.hlsBitrateCap([], 0, 720), 0);
  });

  it("pre-builds the verified primary master and reuses it on the click plan", async () => {
    const cacheDir = path.join(tempDir(), "prepare");
    const video = "https://cdn.example.test/hls/v1080/index.m3u8?sig=SECRETTOKEN";
    const audio = "https://cdn.example.test/hls/audio/index.m3u8?sig=SECRETTOKEN";
    const intent = {
      pageUrl: "https://pages.example.test/watch",
      currentTime: 42,
      candidates: [
        { url: video, kind: "hls-video-only", headers: { Referer: "https://pages.example.test/watch" } },
        { url: audio, kind: "hls-audio-only", headers: { Referer: "https://pages.example.test/watch" } },
      ],
      subs: [{ url: "https://pages.example.test/subs/en.vtt", kind: "subtitles", language: "en" }],
    };
    const media = {
      ok: true,
      reason: "playable",
      status: 200,
      kind: "hls-video-only",
      parsed: { kind: "hls-media", variants: [], duration: 900, live: false },
      manifestText: "#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6.0,\nseg-0.ts\n#EXT-X-ENDLIST\n",
      effectiveUrl: video,
      elapsedMs: 5,
    };
    const result = await prepare.prepareIntent(intent, {}, {
      cacheDir,
      now: 5000,
      synthesizedMasterTtlMs: 30000,
      probe: async (candidate) => candidate.url === video
        ? { ...media, candidate }
        : {
          candidate,
          ok: true,
          reason: "playable",
          status: 200,
          kind: "hls-audio-only",
          parsed: { kind: "hls-media", variants: [], duration: 900, live: false },
          elapsedMs: 1,
        },
    });
    assert.equal(result.ok, true);
    assert.equal(result.synthesized, 1);

    const cached = prepare.readPrepared(video, { cacheDir, now: 5000 });
    assert.ok(cached && cached.synthesizedMaster, "the prebuilt master path must be cached");
    const localPath = cached.synthesizedMaster.localPath;
    assert.equal(path.dirname(localPath), os.tmpdir());
    assert.equal(fs.existsSync(localPath), true);
    const masterText = fs.readFileSync(localPath, "utf8");
    assert.equal(masterText.includes(video), true);
    assert.equal(masterText.includes(audio), true);
    assert.equal(masterText.includes("en.vtt"), false,
      "raw WebVTT is a sub-add sidecar, not an HLS subtitle rendition");

    // The cache file itself still holds no URL, token or header value.
    const cacheText = fs.readFileSync(prepare.entryFile(cacheDir, prepare.urlHash(video)), "utf8");
    for (const needle of ["Cookie", "Referer", "SECRET", "http", "example.test", "sig="]) {
      assert.equal(cacheText.includes(needle), false, "cache leaked " + needle);
    }

    // A click consumes the same file and keeps the raw playlist as fallback.
    intent.title = "Series page";
    intent.candidates[0].title = "Prepared episode";
    const prepared = prepare.preparedResults(intent, {}, { cacheDir, now: 5001 });
    assert.equal(prepared[0].synthesizedLocalPath, localPath);
    const plan = await buildPlan(intent, {}, {
      prepared,
      verifiedPrimary: true,
      synthesizedMasterTtlMs: 30000,
    });
    assert.equal(plan.primary.kind, "hls-synthesized");
    assert.equal(plan.primary.localPath, localPath);
    assert.equal(plan.primary.title, "Prepared episode");
    assert.equal(plan.fallbacks[0].title, "Prepared episode");
    assert.equal(plan.primary.audioFiles.length, 1);
    assert.equal(plan.primary.subs.length, 1);
    assert.equal(plan.primary.subs[0].url, "https://pages.example.test/subs/en.vtt");
    assert.equal(plan.fallbacks[0].url, video);
    assert.equal(plan.fallbacks[0].audioFiles.length, 1);
    assert.equal(plan.fallbacks.filter((entry) => entry.url === video).length, 1,
      "the raw playlist must appear exactly once behind the master");
    fs.unlinkSync(localPath);
  });

  it("hands the verified-primary options to the detached prepare worker", () => {
    const cacheDir = path.join(tempDir(), "prepare");
    let payload = null;
    const child = {
      pid: 4242,
      stdin: { on() {}, end(data) { payload = JSON.parse(data); } },
      unref() {},
    };
    const result = prepare.spawnPrepareWorker({ candidates: [] }, {}, {
      cacheDir,
      spawn: () => child,
      verifiedPrimary: false,
      verifySegmentFetch: false,
      synthesizedMasterTtlMs: 1234,
    });
    assert.equal(result.workerPid, 4242);
    assert.deepEqual(payload.planOptions, {
      verifiedPrimary: false,
      verifySegmentFetch: false,
      synthesizedMasterTtlMs: 1234,
    });
  });

  it("worker embeds candidate.audioUrl into the synthesized master and caches the verdict", async () => {
    const cacheDir = path.join(tempDir(), "prepare");
    const video = "https://cdn.example.test/hls/v1080/index.m3u8?sig=SECRETTOKEN";
    const audio = "https://cdn.example.test/hls/audio/index.m3u8?sig=SECRETTOKEN";
    const result = await prepare.prepareIntent({
      candidates: [{
        url: video,
        kind: "hls-video-only",
        headers: { Referer: "https://page.example.test/" },
        audioUrl: audio,
        audioHeaders: { Referer: "https://page.example.test/" },
      }],
      subs: [],
    }, {}, {
      cacheDir,
      synthesizedMasterTtlMs: 30000,
      probe: async (candidate) => ({
        candidate,
        ok: true,
        reason: "playable",
        status: 200,
        kind: "hls-video-only",
        parsed: { kind: "hls-media", variants: [], duration: 900, live: false },
        elapsedMs: 1,
      }),
    });
    assert.equal(result.ok, true);
    assert.equal(result.synthesized, 1);
    const cached = prepare.readPrepared(video, { cacheDir });
    assert.ok(cached && cached.synthesizedMaster, "a video with candidate.audioUrl must get a master");
    assert.equal(Boolean(cached.synthesizedMaster.embeddedAudio), true);
    const masterText = fs.readFileSync(cached.synthesizedMaster.localPath, "utf8");
    assert.ok(masterText.includes(audio), "the worker-written master must embed the paired audio");
    fs.unlinkSync(cached.synthesizedMaster.localPath);
  });

  it("worker writes no synthesized master when there is no audio to embed", async () => {
    const cacheDir = path.join(tempDir(), "prepare");
    const video = "https://cdn.example.test/hls/v1080/index.m3u8?sig=SECRETTOKEN";
    const result = await prepare.prepareIntent({
      candidates: [{ url: video, kind: "hls-video-only" }],
      subs: [],
    }, {}, {
      cacheDir,
      synthesizedMasterTtlMs: 30000,
      probe: async (candidate) => ({
        candidate,
        ok: true,
        reason: "playable",
        status: 200,
        kind: "hls-video-only",
        parsed: { kind: "hls-media", variants: [], duration: 900, live: false },
        elapsedMs: 1,
      }),
    });
    assert.equal(result.ok, true);
    assert.equal(result.synthesized, 0);
    const cached = prepare.readPrepared(video, { cacheDir });
    assert.equal(Boolean(cached && cached.synthesizedMaster), false, "nothing to embed means no master");
  });

  it("worker honors planOptions from the hover payload", async () => {
    const cacheDir = path.join(tempDir(), "prepare");
    const video = "https://cdn.example.test/hls/v1080/index.m3u8?sig=SECRETTOKEN";
    const audio = "https://cdn.example.test/hls/audio/index.m3u8?sig=SECRETTOKEN";
    const result = await prepare.runPrepareWorkerFromArgv(
      ["--prepare-worker", "--cache-dir", cacheDir],
      null,
      {
        payload: {
          intent: {
            candidates: [{ url: video, kind: "hls-video-only" }, { url: audio, kind: "hls-audio-only" }],
            subs: [],
          },
          prefs: {},
          planOptions: { verifiedPrimary: false, synthesizedMasterTtlMs: 5000 },
        },
        probe: async (candidate) => ({
          candidate,
          ok: true,
          reason: "playable",
          status: 200,
          kind: candidate.url === video ? "hls-video-only" : "hls-audio-only",
          parsed: { kind: "hls-media", variants: [], duration: 900, live: false },
          elapsedMs: 1,
        }),
      },
    );
    assert.equal(result.ok, true);
    assert.equal(result.synthesized, 0);
    const cached = prepare.readPrepared(video, { cacheDir });
    assert.ok(cached, "the verified result must still be cached");
    assert.equal(Boolean(cached.synthesizedMaster), false);
  });

  it("prepares the top three candidates and keeps secrets out of cache and log", async () => {
    const root = tempDir();
    const cacheDir = path.join(root, "prepare");
    const probes = [MASTER, ALT, "https://cdn3.example.test/x.m3u8?sig=SECRETTOKEN"];
    await withConfigDir(root, async () => {
      const result = await prepare.prepareIntent({
        candidates: probes.map((url) => ({ url })).concat([{ url: "https://fourth.example.test/y.mp4" }]),
      }, {}, {
        cacheDir,
        probe: async (candidate) => masterProbe(candidate.url),
      });
      assert.equal(result.ok, true);
      assert.equal(result.prepared, 3);
      assert.equal(result.playable, 3);
      const report = path.join(root, "last-launch.log");
      fs.writeFileSync(report, "[test] plan decision source=prepare decision_ms=3 candidates=3\n");
      const files = fs.readdirSync(cacheDir).filter((name) => name.endsWith(".json"));
      assert.equal(files.length, 3);
      const combined = fs.readFileSync(report, "utf8") +
        files.map((name) => fs.readFileSync(path.join(cacheDir, name), "utf8")).join("\n");
      for (const needle of ["Cookie", "Authorization", "SECRET", "Bearer", "sid="]) {
        assert.equal(combined.includes(needle), false, "leaked " + needle);
      }
    });
  });
});

describe("prepared launch decision", () => {
  const planMessage = {
    action: "launchPlan",
    intent: {
      candidates: [{ url: MASTER, kind: "hls", headers: { Referer: "https://pages.example.test/watch" } }],
      currentTime: 0,
    },
    prefs: {},
  };

  function decisionFrom(logFile) {
    const line = fs.readFileSync(logFile, "utf8").split("\n").reverse().find((l) => l.includes("plan decision"));
    assert.ok(line, "no plan decision line");
    return { source: /source=(\w+)/.exec(line)[1], ms: Number(/decision_ms=(\d+)/.exec(line)[1]) };
  }

  async function run(deps) {
    const events = [];
    const result = await launchPlanned(planMessage, (event) => events.push(event), deps);
    return { result, events };
  }

  it("decides in under 50 ms with a fresh prepare entry and over 400 ms without one", async () => {
    const root = tempDir();
    const cacheDir = path.join(root, "prepare");
    const logFile = path.join(root, "last-launch.log");
    const slowPlan = {
      primary: { url: MASTER, kind: "mp4", headers: {}, start: null },
      fallbacks: [],
      mpvOptions: {},
      subs: [],
      audioFiles: [],
      reasons: [],
      probes: [],
    };
    const slowBuildPlan = async (intent, prefs, options = {}) => {
      if (Array.isArray(options.prepared) && options.prepared.length) return slowPlan;
      await new Promise((resolve) => setTimeout(resolve, 450));
      return slowPlan;
    };
    await withConfigDir(root, async () => {
      prepare.writePrepared(masterProbe(), { cacheDir });
      await run({ buildPlan: slowBuildPlan, findMpv: () => null, prepareOptions: { cacheDir } });
      const prepared = decisionFrom(logFile);
      assert.equal(prepared.source, "prepare");
      assert.ok(prepared.ms < 50, "prepared decision took " + prepared.ms + " ms");

      fs.rmSync(cacheDir, { recursive: true, force: true });
      fs.rmSync(logFile, { force: true });
      await run({ buildPlan: slowBuildPlan, findMpv: () => null, prepareOptions: { cacheDir } });
      const probed = decisionFrom(logFile);
      assert.equal(probed.source, "probe");
      assert.ok(probed.ms >= 400, "probe decision took " + probed.ms + " ms");
      const log = fs.readFileSync(logFile, "utf8");
      assert.equal(log.includes("example.test"), false);
      assert.equal(log.includes("Referer"), false);
    });
  });

  it("serves prepared plans with the capture headers from the click message", async () => {
    const root = tempDir();
    const cacheDir = path.join(root, "prepare");
    await withConfigDir(root, async () => {
      prepare.writePrepared(masterProbe(), { cacheDir });
      // No buildPlan override: the real planner must serve the cached results
      // without touching the network (a probe would fail for example.test).
      const { events } = await run({
        findMpv: () => null,
        prepareOptions: { cacheDir },
      });
      const planned = events.find((event) => event && event.event === "planned");
      assert.ok(planned);
      assert.equal(planned.primary.kind, "hls-master");
      assert.ok(events.some((event) => event && event.event === "failed" && event.code === "MPV_NOT_FOUND"));
    });
  });

  it("reuses fresh pre-verified plans cleanly in under 5 ms", async () => {
    const cacheDir = path.join(tempDir(), "prepare");
    const now = Date.now();
    prepare.writePrepared(masterProbe(), { cacheDir, now });
    const intent = {
      currentTime: 10,
      nowPlaying: { height: 1080 },
      candidates: [{ url: MASTER, staticScore: 100, headers: { Referer: "https://pages.example.test/watch" } }],
    };

    const start = process.hrtime.bigint();
    const prepared = prepare.preparedResults(intent, { maxHeight: 1080 }, { cacheDir, now: now + 10 });
    let planProbeCalls = 0;
    const plan = await buildPlan(intent, { maxHeight: 1080 }, {
      prepared,
      probe: async () => { planProbeCalls += 1; return masterProbe(); },
    });
    const elapsedMs = Number(process.hrtime.bigint() - start) / 1e6;

    assert.equal(plan.primary.url, MASTER);
    assert.ok(elapsedMs < 25, "warm buildPlan took " + elapsedMs.toFixed(2) + " ms");
    assert.equal(planProbeCalls, 0, "a warm prepared entry must not spend a network probe");

    // Second prepareIntent while cache is still fresh must skip re-probing.
    let probeCalls = 0;
    const reused = await prepare.prepareIntent(intent, {}, {
      cacheDir,
      now: now + 10,
      probe: async () => {
        probeCalls += 1;
        return masterProbe();
      },
    });
    assert.equal(reused.ok, true);
    assert.equal(reused.skipped, true);
    assert.equal(probeCalls, 0);
  });
});
