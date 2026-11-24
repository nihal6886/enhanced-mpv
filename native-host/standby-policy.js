"use strict";

const { PipelineStage } = require("./pipeline-state");

function shouldHideStandby(stage) {
  return stage !== PipelineStage.LAUNCHING && stage !== PipelineStage.PLAYING;
}

function shouldStartPreload(stage, currentCandidate, incomingCandidate) {
  if (stage === PipelineStage.LAUNCHING || stage === PipelineStage.PLAYING) return false;
  return !(currentCandidate && incomingCandidate &&
    currentCandidate.id === incomingCandidate.id && currentCandidate.url === incomingCandidate.url);
}

function createSpawnGate(getExisting, spawn) {
  let standbySpawning = null;
  return async function spawnOrReuseStandby() {
    const existing = getExisting();
    if (existing) return existing;
    if (!standbySpawning) {
      standbySpawning = Promise.resolve().then(spawn).finally(() => { standbySpawning = null; });
    }
    return standbySpawning;
  };
}

module.exports = { shouldHideStandby, shouldStartPreload, createSpawnGate };
