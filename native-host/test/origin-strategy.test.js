"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { buildPlan, headerMap } = require("../stream-plan");
const strategy = require("../origin-strategy");

function withTempProfile(run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "empv-origin-strategy-"));
  const previous = process.env.ENHANCED_MPV_CONFIG_DIR;
  process.env.ENHANCED_MPV_CONFIG_DIR = dir;
  try {
    return run(dir);
  } finally {
    if (previous === undefined) delete process.env.ENHANCED_MPV_CONFIG_DIR;
    else process.env.ENHANCED_MPV_CONFIG_DIR = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function readStore() {
  return JSON.parse(fs.readFileSync(strategy.storePath(), "utf8"));
}

describe("origin strategy store", () => {
  it("persists only canonical hostnames, never URLs, queries, tokens or headers", () => {
    withTempProfile(() => {
      strategy.recordOutcome(
        "https://user:pass@cdn.example.test:8443/live/secret/master.m3u8?token=TOPSECRET&sig=abc",
        "synthesized-master",
        { firstFrame: true, firstFrameMs: 900, audioOk: true },
      );
      strategy.recordOutcome("cdn.example.test", "direct-primary", {
        firstFrame: true, firstFrameMs: 2000, audioOk: false,
      });
      const raw = fs.readFileSync(strategy.storePath(), "utf8");
      for (const forbidden of [
        "TOPSECRET", "sig=abc", "master.m3u8", "/live/secret", "user:pass",
        "https://", "Referer", "Cookie", "Authorization", "token",
      ]) {
        assert.equal(raw.includes(forbidden), false, forbidden + " must not be persisted");
      }
      const store = readStore();
      assert.deepEqual(Object.keys(store.hosts), ["cdn.example.test"]);
      assert.equal(store.hosts["cdn.example.test"].arms["synthesized-master"].pulls, 0.9);
      assert.equal(store.hosts["cdn.example.test"].arms["direct-primary"].pulls, 1);
      assert.equal(store.hosts["cdn.example.test"].arms["direct-primary"].reward, 0.3);
    });
  });

  it("rejects non-http schemes and malformed hostnames", () => {
    withTempProfile(() => {
      assert.equal(strategy.normalizeHostname("javascript:alert(1)"), "");
      assert.equal(strategy.normalizeHostname("file:///C:/secret.txt"), "");
      assert.equal(strategy.normalizeHostname("not a host"), "");
      assert.equal(strategy.recordOutcome("javascript:alert(1)", "direct-primary", {}), null);
      assert.equal(strategy.recordOutcome("cdn.example.test", "made-up-arm", {}), null);
      assert.equal(fs.existsSync(strategy.storePath()), false);
    });
  });

  it("converges on a successful arm after repeated primary failures", () => {
    withTempProfile(() => {
      for (let round = 0; round < 12; round += 1) {
        strategy.recordOutcome("cdn.example.test", "synthesized-master", {
          firstFrame: false,
          firstFrameMs: 0,
          audioOk: true,
        });
        strategy.recordOutcome("cdn.example.test", "direct-primary", {
          firstFrame: true,
          firstFrameMs: 600,
          audioOk: true,
        });
      }
      const ranked = strategy.rankArms("cdn.example.test", strategy.ARMS, {}, { random: () => 0 });
      assert.equal(ranked[0], "direct-primary");
      assert.ok(ranked.indexOf("synthesized-master") > 0);
      const store = readStore();
      const node = store.hosts["cdn.example.test"];
      // Exponential decay bounds each arm's effective pull count at 1/(1-gamma).
      assert.ok(node.arms["synthesized-master"].pulls <= 10.0001);
      assert.ok(node.arms["direct-primary"].pulls <= 10.0001);
      assert.ok(node.arms["direct-primary"].reward > node.arms["synthesized-master"].reward);
    });
  });

  it("keeps the caller's order for a cold origin", () => {
    withTempProfile(() => {
      const arms = ["ipc-audio-add", "synthesized-master", "direct-primary"];
      assert.deepEqual(strategy.rankArms("cold.example.test", arms, {}, { random: () => assert.fail("cold draw") }), arms);
      assert.equal(fs.existsSync(strategy.storePath()), false, "ranking must not write");
    });
  });

  it("samples both rankings when warm arms have equal discounted means", () => {
    withTempProfile(() => {
      const host = "warm.example.test";
      const arms = ["ipc-audio-add", "direct-primary"];
      for (const arm of arms) strategy.recordOutcome(host, arm, { firstFrame: false });
      for (const [angles, expected] of [[[0, 0.5], arms], [[0.5, 0], [...arms].reverse()]]) {
        const draws = [0.5, angles[0], 0.5, angles[1]];
        const ranked = strategy.rankArms(host, arms, {}, { random: () => draws.shift() });
        assert.deepEqual(ranked, expected);
        assert.equal(draws.length, 0);
      }
    });
  });

  it("unpins a chronically failing synthesized master with a positive mean below 0.55", () => {
    withTempProfile(() => {
      const host = "split.example.test";
      const outcome = { firstFrame: true, firstFrameMs: 2400, failoverCount: 1 };
      assert.equal(strategy.rewardFor(outcome), 0.5);
      for (const expected of [false, false, true]) {
        strategy.recordOutcome(host, "synthesized-master", outcome);
        assert.equal(strategy.hasSynthesizedFailureHistory(host), expected);
      }
    });
  });

  it("bounds the store to 256 hostnames with LRU eviction", () => {
    withTempProfile(() => {
      for (let index = 0; index < 300; index += 1) {
        strategy.recordOutcome("host" + index + ".example.test", "direct-primary", {
          firstFrame: true,
          firstFrameMs: 1000,
          audioOk: true,
        });
      }
      const store = readStore();
      const hosts = Object.keys(store.hosts);
      assert.equal(hosts.length, strategy.MAX_HOSTS);
      assert.equal(Object.hasOwn(store.hosts, "host0.example.test"), false);
      assert.equal(Object.hasOwn(store.hosts, "host43.example.test"), false);
      assert.equal(Object.hasOwn(store.hosts, "host44.example.test"), true);
      assert.equal(Object.hasOwn(store.hosts, "host299.example.test"), true);
    });
  });

  it("computes the documented discounted reward", () => {
    assert.equal(strategy.rewardFor({ firstFrame: false }), 0);
    assert.equal(strategy.rewardFor({ firstFrame: true, firstFrameMs: 0, audioOk: true }), 1);
    assert.equal(strategy.rewardFor({ firstFrame: true, firstFrameMs: 2000, audioOk: true }), 0.75);
    assert.equal(strategy.rewardFor({ firstFrame: true, firstFrameMs: 4000, audioOk: true }), 0.5);
    // Commit 5: the audio miss weighs -0.45 and the reward clamps to
    // [-0.65, 1.15]; a failover and a resolution miss subtract further.
    assert.equal(strategy.rewardFor({ firstFrame: true, firstFrameMs: 4000, audioOk: false }), 0.05);
    assert.equal(strategy.rewardFor({ firstFrame: false, audioOk: false }), -0.45);
    assert.equal(strategy.rewardFor({ firstFrame: true, firstFrameMs: 2000, failoverCount: 1 }), 0.55);
  });

  it("classifies ladder rungs into the four arms", () => {
    assert.equal(strategy.armForEntry({ kind: "hls-synthesized", url: "C:/tmp/master.m3u8" }),
      "synthesized-master");
    assert.equal(strategy.armForEntry({ kind: "hls-media", audioFiles: [{ url: "https://cdn.test/a.m3u8" }] }),
      "ipc-audio-add");
    assert.equal(strategy.armForEntry({ kind: "hls-master", audioFiles: [] }), "direct-primary");
    assert.equal(strategy.armForEntry({ kind: "page" }), "ytdl-page-rung");
    assert.equal(strategy.hostnameForEntry({
      url: "C:/tmp/master.m3u8",
      effectiveUrl: "https://cdn.example.test/live/video.m3u8?token=SECRET",
    }), "cdn.example.test");
  });
});

describe("buildPlan origin routing", () => {
  it("pins the synthesized master ahead of a raw playlist the router prefers", async () => {
    const videoUrl = "https://hls.example.test/proxy/1/video_720.m3u8";
    const audioUrl = "https://hls.example.test/proxy/1/audio_128.m3u8";
    const calls = [];
    const router = {
      rankArms(hostname, arms, context) {
        calls.push({ hostname, arms, context });
        return ["ipc-audio-add", "synthesized-master", "direct-primary", "ytdl-page-rung"];
      },
    };
    const plan = await buildPlan(
      {
        playerArchetype: "hls-js",
        candidates: [
          { url: videoUrl, kind: "hls-video-only", staticScore: 3000, headers: { Referer: "https://page.test/" } },
          { url: audioUrl, kind: "hls-audio-only", staticScore: 100, headers: { Referer: "https://page.test/" } },
        ],
      },
      {},
      {
        originStrategy: router,
        probe: async (candidate) => ({
          candidate,
          ok: true,
          kind: candidate.kind === "hls-audio-only" ? "hls-audio-only" : "hls-media",
          parsed: null,
          headers: headerMap(candidate.headers),
          effectiveUrl: candidate.url,
          completedAt: Date.now(),
        }),
        raceBudgetMs: 100,
      },
    );
    try {
      assert.equal(calls.length, 1);
      assert.equal(calls[0].hostname, "hls.example.test");
      assert.deepEqual(calls[0].arms, ["synthesized-master", "ipc-audio-add"]);
      assert.equal(calls[0].context.playerArchetype, "hls-js");
      assert.ok(typeof calls[0].context.cdnArchetype === "string" && calls[0].context.cdnArchetype.length > 0);
      // The local master embeds the split audio and must stay rung 0 even when
      // memory prefers ipc-audio-add: demoting it makes the host open the raw
      // playlist and attach the same token twice.
      assert.equal(plan.primary.kind, "hls-synthesized");
      assert.equal(plan.primary.localPath, plan.primary.url);
      assert.equal(plan.strategyHost, "hls.example.test");
      assert.equal(plan.strategyArm, "synthesized-master");
      assert.equal(plan.fallbacks[0].kind, "hls-media");
      assert.equal(plan.fallbacks[0].url, videoUrl);
      assert.equal(plan.fallbacks[0].audioFiles[0].url, audioUrl);
    } finally {
      for (const rung of [plan.primary, ...plan.fallbacks]) {
        if (rung && rung.localPath) {
          try { fs.unlinkSync(rung.localPath); } catch { /* already gone */ }
        }
      }
    }
  });

  it("unpins synthesized-master and promotes ipc-audio-add after failure history", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "empv-unpin-"));
    const prev = process.env.ENHANCED_MPV_CONFIG_DIR;
    process.env.ENHANCED_MPV_CONFIG_DIR = dir;
    try {
      const videoUrl = "https://split-cdn.example.test/proxy/1/video_720.m3u8";
      const audioUrl = "https://split-cdn.example.test/proxy/1/audio_128.m3u8";
      const makeProbe = () => async (candidate) => ({
        candidate,
        ok: true,
        kind: candidate.kind === "hls-audio-only" ? "hls-audio-only" : "hls-media",
        parsed: null,
        headers: headerMap(candidate.headers),
        effectiveUrl: candidate.url,
        completedAt: Date.now(),
      });
      const intent = {
        playerArchetype: "hls-js",
        candidates: [
          { url: videoUrl, kind: "hls-video-only", staticScore: 3000, headers: { Referer: "https://page.test/" } },
          { url: audioUrl, kind: "hls-audio-only", staticScore: 100, headers: { Referer: "https://page.test/" } },
        ],
      };

      assert.equal(strategy.hasSynthesizedFailureHistory("split-cdn.example.test", { playerArchetype: "hls-js" }), false);
      const firstPlan = await buildPlan(intent, {}, { originStrategy: strategy, probe: makeProbe(), raceBudgetMs: 100 });
      try {
        assert.equal(firstPlan.primary.kind, "hls-synthesized");
      } finally {
        for (const r of [firstPlan.primary, ...firstPlan.fallbacks]) {
          if (r && r.localPath) try { fs.unlinkSync(r.localPath); } catch { /* already gone */ }
        }
      }

      // Record a failed synthesized-master launch and a healthy ipc-audio-add failover win.
      strategy.recordOutcome("split-cdn.example.test", "synthesized-master", {
        firstFrame: false, failoverCount: 1, playerArchetype: "hls-js", cdnArchetype: "hls-media",
      });
      strategy.recordOutcome("split-cdn.example.test", "ipc-audio-add", {
        firstFrame: true, firstFrameMs: 900, audioOk: true, failoverCount: 0,
        playerArchetype: "hls-js", cdnArchetype: "hls-media",
      });
      assert.equal(strategy.hasSynthesizedFailureHistory("split-cdn.example.test", { playerArchetype: "hls-js" }), true);

      const secondPlan = await buildPlan(intent, {}, {
        originStrategy: { ...strategy, rankArms: (...args) => strategy.rankArms(...args, { random: () => 0 }) },
        probe: makeProbe(), raceBudgetMs: 100,
      });
      try {
        assert.equal(secondPlan.primary.kind, "hls-media");
        assert.equal(secondPlan.primary.url, videoUrl);
        assert.equal(secondPlan.strategyArm, "ipc-audio-add");
      } finally {
        for (const r of [secondPlan.primary, ...secondPlan.fallbacks]) {
          if (r && r.localPath) try { fs.unlinkSync(r.localPath); } catch { /* already gone */ }
        }
      }
    } finally {
      if (prev === undefined) delete process.env.ENHANCED_MPV_CONFIG_DIR;
      else process.env.ENHANCED_MPV_CONFIG_DIR = prev;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps the planner order when the router is absent or throws", async () => {
    const videoUrl = "https://hls.example.test/proxy/2/video.m3u8";
    const intent = { candidates: [
      { url: videoUrl, kind: "hls-video-only", staticScore: 3000, headers: {} },
    ] };
    const probe = async (candidate) => ({
      candidate,
      ok: true,
      kind: "hls-media",
      parsed: null,
      headers: headerMap(candidate.headers),
      effectiveUrl: candidate.url,
      completedAt: Date.now(),
    });
    const plain = await buildPlan(intent, {}, { probe, raceBudgetMs: 100 });
    assert.equal(plain.primary.url, videoUrl);
    assert.equal(plain.strategyHost, undefined);
    const broken = await buildPlan(intent, {}, {
      probe,
      raceBudgetMs: 100,
      originStrategy: { rankArms: () => { throw new Error("boom"); } },
    });
    assert.equal(broken.primary.url, videoUrl);
    assert.equal(broken.strategyHost, undefined);
  });
});
