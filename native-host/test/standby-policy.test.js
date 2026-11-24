"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { PipelineStage } = require("../pipeline-state");
const { shouldHideStandby } = require("../standby-policy");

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
