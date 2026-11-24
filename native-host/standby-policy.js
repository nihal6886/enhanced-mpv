"use strict";

const { PipelineStage } = require("./pipeline-state");

function shouldHideStandby(stage) {
  return stage !== PipelineStage.LAUNCHING && stage !== PipelineStage.PLAYING;
}

module.exports = { shouldHideStandby };
