"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { PipelineStage } = require("../pipeline-state");
const { shouldHideStandby, shouldStartPreload, createSpawnGate } = require("../standby-policy");

test("standby watchdog hides outside an active launch or playback", () => {
  for (const stage of [
    PipelineStage.IDLE,
    PipelineStage.SNIFFING,
    PipelineStage.PROBING,
    PipelineStage.PREWARMING,
    PipelineStage.SHADOW_READY,
    PipelineStage.FAILOVER,
  ]) {
    assert.equal(shouldHideStandby(stage), true, `${stage} should be hidden`);
  }
  assert.equal(shouldHideStandby(PipelineStage.LAUNCHING), false);
  assert.equal(shouldHideStandby(PipelineStage.PLAYING), false);
});

test("verified prewarm skips an active playback and a duplicate pending candidate", () => {
  const candidate = { id: "same", url: "https://media.example/video.mp4" };
  assert.equal(shouldStartPreload(PipelineStage.PLAYING, candidate, candidate), false);
  assert.equal(shouldStartPreload(PipelineStage.LAUNCHING, null, candidate), false);
  assert.equal(shouldStartPreload(PipelineStage.PREWARMING, candidate, candidate), false);
  assert.equal(shouldStartPreload(PipelineStage.PREWARMING, candidate, { id: "new", url: candidate.url }), true);
});

test("standby spawn gate coalesces concurrent spawn requests", async () => {
  let active = null;
  let spawnCount = 0;
  let releaseSpawn;
  const gate = createSpawnGate(
    () => active && active.exitCode === null ? active : null,
    async () => {
      spawnCount += 1;
      await new Promise((resolve) => { releaseSpawn = resolve; });
      active = { exitCode: null, id: spawnCount };
      return active;
    },
  );
  const first = gate();
  const second = gate();
  await Promise.resolve();
  assert.equal(spawnCount, 1);
  releaseSpawn();
  assert.equal(await first, await second);
  assert.equal(await gate(), active);
  assert.equal(spawnCount, 1);
});
