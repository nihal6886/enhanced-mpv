"use strict";

// Two-tier discounted Gaussian Thompson sampling: a hostname with no history inherits the
// (cdn|player) archetype prior, the host's own pulls take over after three
// launches, and the scorer's site-memory projection stays inside [-10, +20].

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const strategy = require("../origin-strategy");

const CONTEXT = { cdnArchetype: "mux", playerArchetype: "hls-js" };

function withTempProfile(run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "empv-bandit-"));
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

describe("archetype store migration", () => {
  it("records all attempted arms with one launch count and one discount", () => {
    for (const winner of ["direct-primary", "ipc-audio-add"]) {
      withTempProfile(() => {
        const host = "cdn.example.test";
        const miss = { firstFrame: false };
        const win = { firstFrame: true, firstFrameMs: 800, audioOk: true };
        strategy.recordOutcome(host, "direct-primary", { ...CONTEXT, ...win });
        const before = readStore();
        strategy.recordLaunchOutcomes(host, [
          { arm: "direct-primary", ...miss },
          { arm: winner, ...win },
        ], CONTEXT);
        const after = readStore();
        assert.equal(after.seq, before.seq + 1);
        assert.equal(after.hosts[host].observations, 2);
        for (const node of [after.hosts[host], after.archetypes["mux|hls-js"]]) {
          const primary = node.arms["direct-primary"];
          assert.equal(primary.pulls, winner === "direct-primary" ? 2.9 : 1.9);
          const expected = strategy.rewardFor(win) * 0.9 + strategy.rewardFor(miss) +
            (winner === "direct-primary" ? strategy.rewardFor(win) : 0);
          assert.ok(Math.abs(primary.reward - expected) < 0.001);
          if (winner !== "direct-primary") assert.equal(node.arms[winner].pulls, 1);
        }
      });
    }
  });

  it("zeros stray reward when a stored arm has no pulls", () => {
    withTempProfile(() => {
      const host = "cdn.example.test";
      fs.writeFileSync(strategy.storePath(), JSON.stringify({
        version: strategy.STORE_VERSION,
        hosts: { [host]: { arms: { "direct-primary": { pulls: 0, reward: 99 } } } },
      }), "utf8");
      assert.equal(strategy.loadStore().hosts[host].arms["direct-primary"].reward, 0);
    });
  });
  it("reads a v1 store, keeps host stats and writes v2 on the next outcome", () => {
    withTempProfile(() => {
      fs.writeFileSync(strategy.storePath(), JSON.stringify({
        version: 1,
        seq: 5,
        hosts: {
          "cdn.example.test": { lastUsed: 5, arms: { "direct-primary": { pulls: 2, reward: 1.5 } } },
        },
      }), "utf8");

      const ranked = strategy.rankArms("cdn.example.test", ["synthesized-master", "direct-primary"], {}, { random: () => 0 });
      assert.equal(ranked[0], "direct-primary");
      const store = strategy.loadStore();
      assert.equal(store.version, strategy.STORE_VERSION);
      assert.deepEqual(store.archetypes, {});
      assert.equal(store.hosts["cdn.example.test"].arms["direct-primary"].pulls, 2);

      strategy.recordOutcome("cdn.example.test", "direct-primary", {
        firstFrame: true, firstFrameMs: 800, audioOk: true,
      });
      assert.equal(readStore().version, strategy.STORE_VERSION);
    });
  });

  it("decays pre-fix v2 host and archetype penalties by 0.25x and writes v3 on save", () => {
    withTempProfile(() => {
      fs.writeFileSync(strategy.storePath(), JSON.stringify({
        version: 2,
        seq: 10,
        hosts: {
          "febbox.example.test": {
            lastUsed: 10,
            observations: 4,
            arms: { "direct-primary": { pulls: 4, reward: -1.6 } },
          },
        },
        archetypes: {
          "mux|hls-js": {
            lastUsed: 9,
            observations: 4,
            arms: { "direct-primary": { pulls: 8, reward: -2.0 } },
          },
        },
      }), "utf8");

      const store = strategy.loadStore();
      assert.equal(store.version, strategy.STORE_VERSION);
      assert.equal(store.hosts["febbox.example.test"].arms["direct-primary"].pulls, 1);
      assert.equal(store.hosts["febbox.example.test"].arms["direct-primary"].reward, -0.4);
      assert.equal(store.archetypes["mux|hls-js"].arms["direct-primary"].pulls, 2);
      assert.equal(store.archetypes["mux|hls-js"].arms["direct-primary"].reward, -0.5);

      strategy.recordOutcome("febbox.example.test", "direct-primary", {
        firstFrame: true, firstFrameMs: 400, audioOk: true, ...CONTEXT,
      });
      assert.equal(readStore().version, strategy.STORE_VERSION);
    });
  });

  it("never lets a URL-shaped archetype token reach the bucket", () => {
    assert.equal(strategy.normalizeArchetypeKey("https://cdn.test/live?token=x"), "");
    assert.equal(strategy.normalizeArchetypeKey("mux"), "mux");
    assert.equal(strategy.archetypeKeyFor({ cdnArchetype: "Mux", playerArchetype: "hls-js" }),
      "mux|hls-js");
    assert.equal(strategy.archetypeKeyFor({}), "");
  });
});

describe("cold-start archetype prior", () => {
  it("unpins from chronic archetype failovers until the new host has its own evidence", () => {
    withTempProfile(() => {
      const host = "new.example.test";
      for (const expected of [false, false, true]) {
        strategy.recordOutcome("old.example.test", "synthesized-master", {
          ...CONTEXT, firstFrame: true, firstFrameMs: 2400, failoverCount: 1,
        });
        assert.equal(strategy.hasSynthesizedFailureHistory(host, CONTEXT), expected);
      }
      strategy.recordOutcome(host, "synthesized-master", { ...CONTEXT, firstFrame: true });
      assert.equal(strategy.hasSynthesizedFailureHistory(host, CONTEXT), false);
    });
  });

  it("tapers the archetype prior as independent host evidence arrives", () => {
    withTempProfile(() => {
      const arms = ["direct-primary", "ipc-audio-add"];
      const host = "fresh.example.test";
      for (let i = 0; i < 4; i++) {
        strategy.recordOutcome("other.example.test", arms[0], { ...CONTEXT, firstFrame: true });
      }
      for (let i = 0; i < 2; i++) {
        strategy.recordOutcome(host, arms[0], { firstFrame: false, audioOk: false });
      }
      assert.equal(strategy.rankArms(host, arms, CONTEXT, { random: () => 0 })[0], arms[1]);
      for (const seed of [0, 0.01, 0.5, 0.99999]) {
        const ranked = strategy.rankArms(host, [...arms, ...arms], CONTEXT, { random: () => seed });
        assert.deepEqual(ranked.sort(), arms);
      }
    });
  });

  it("inherits the cdn/player prior and converges within three host pulls", () => {
    withTempProfile(() => {
      const good = { firstFrame: true, firstFrameMs: 500, audioOk: true, ...CONTEXT };
      const bad = { firstFrame: false, firstFrameMs: 0, audioOk: false, ...CONTEXT };
      for (let round = 0; round < 3; round += 1) {
        strategy.recordOutcome("old-a.example.test", "ipc-audio-add", good);
        strategy.recordOutcome("old-b.example.test", "direct-primary", bad);
      }
      const store = readStore();
      assert.ok(store.archetypes["mux|hls-js"], "the archetype bucket is learned");

      const arms = ["direct-primary", "ipc-audio-add"];
      const cold = strategy.rankArms("brand-new.example.test", arms, CONTEXT, { random: () => 0 });
      assert.equal(cold[0], "ipc-audio-add", "a new hostname starts from the archetype prior");
      assert.deepEqual(strategy.rankArms("brand-new.example.test", arms), arms,
        "without context the caller order is kept");

      for (let round = 0; round < 3; round += 1) {
        strategy.recordOutcome("brand-new.example.test", "direct-primary", good);
      }
      const warm = strategy.rankArms("brand-new.example.test", arms, CONTEXT, { random: () => 0 });
      assert.equal(warm[0], "direct-primary", "the host's own evidence takes over");
    });
  });
});

describe("site memory projection", () => {
  it("stays strictly inside [-10, +20] and rewards success", () => {
    withTempProfile(() => {
      assert.equal(strategy.siteMemoryScore("unknown.example.test"), 0, "no history is neutral");
      assert.equal(strategy.siteMemoryScore(""), 0);
      assert.equal(strategy.siteMemoryScore("javascript:alert(1)"), 0);

      for (let round = 0; round < 20; round += 1) {
        strategy.recordOutcome("good.example.test", "direct-primary", {
          firstFrame: true, firstFrameMs: 200, audioOk: true, actualHeight: 1080, targetHeight: 1080,
        });
      }
      for (let round = 0; round < 20; round += 1) {
        strategy.recordOutcome("bad.example.test", "direct-primary", {
          firstFrame: false, audioOk: false, failoverCount: 2,
        });
      }

      const good = strategy.siteMemoryScore("good.example.test");
      const bad = strategy.siteMemoryScore("bad.example.test");
      assert.ok(good > 0 && good <= 20, `good host scored ${good}`);
      assert.ok(bad < 0 && bad >= -10, `bad host scored ${bad}`);
      for (const score of [good, bad]) {
        assert.ok(Number.isFinite(score));
        assert.ok(score >= -10 && score <= 20);
      }
    });
  });

  it("keeps the multi-objective reward bounded", () => {
    assert.equal(strategy.rewardFor({ firstFrame: true, firstFrameMs: 0, audioOk: true,
      failoverCount: 0, actualHeight: 1080, targetHeight: 1080 }), 1.15);
    assert.equal(strategy.rewardFor({ firstFrame: false, audioOk: false, failoverCount: 3 }), -0.65);
    assert.ok(strategy.rewardFor({ firstFrame: false, audioOk: false, failoverCount: 1 }) <
      strategy.rewardFor({ firstFrame: false, audioOk: false }));
  });
});
