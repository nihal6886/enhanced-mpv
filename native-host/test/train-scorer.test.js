"use strict";

// Offline calibration: L2-regularized logistic regression around the baseline
// scorer weights, clamped so a small log can only nudge a weight, and a
// generated module the shared scorer merges without changing defaults.

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");

const trainer = require("../../scripts/train-scorer");
const { STREAM_SCORE_CONFIG } = require("../../browser-extension/shared/stream-score.js");

const SHARED = path.join(__dirname, "..", "..", "browser-extension", "shared");
const SCORER_FILE = path.join(SHARED, "stream-score.js");

function positive() {
  return {
    features: { hlsMaster: 1, fastProbe: 1 },
    firstFrame: true,
    firstFrameMs: 280,
    audioOk: true,
    failoverCount: 0,
    actualHeight: 1080,
    targetHeight: 1080,
  };
}

function negative() {
  return {
    features: { hlsMedia: 1, failedEarlier: 1, adPodPenalty: 1 },
    firstFrame: false,
    firstFrameMs: 0,
    audioOk: false,
    failoverCount: 2,
  };
}

function diagnosticRecords() {
  return [
    ...Array.from({ length: 8 }, () => positive()),
    ...Array.from({ length: 8 }, () => negative()),
  ];
}

function loadScorer(calibration) {
  const sandbox = { console, URL, Date, JSON, Math, Number, Object, Array, String };
  sandbox.globalThis = sandbox;
  if (calibration) sandbox.EnhancedMpvCalibratedWeights = calibration;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(SCORER_FILE, "utf8"), sandbox, { filename: "stream-score.js" });
  return sandbox.EnhancedMpvStreamScore;
}

describe("weight calibration", () => {
  it("separates fast audio-ok HLS masters from slow, silent, ad-polluted streams", () => {
    const result = trainer.trainWeights(diagnosticRecords(), STREAM_SCORE_CONFIG.weights, { epochs: 200 });
    assert.ok(result.lossHistory.length === 200);
    assert.ok(result.lossHistory[result.lossHistory.length - 1] < result.lossHistory[0],
      "the loss must fall from the first epoch to the last");
    assert.ok(result.metrics.accuracy >= 0.95, `accuracy ${result.metrics.accuracy}`);
    assert.ok(result.metrics.brier < 0.2, `brier ${result.metrics.brier}`);
    for (const [name, delta] of Object.entries(result.deltas)) {
      const prior = Number(STREAM_SCORE_CONFIG.weights[name]) || 0;
      const limit = prior !== 0 ? Math.abs(prior) * 0.5 : 30;
      assert.ok(Math.abs(delta) <= limit + 1e-9, `${name} delta ${delta} beyond ${limit}`);
    }
    assert.ok(Object.keys(result.deltas).length > 0);
    // The master signal is already correct, so it is pushed up or left alone.
    assert.ok((result.deltas.hlsMaster || 0) >= 0);
    assert.ok((result.deltas.failedEarlier || 0) <= 0);
  });

  it("never increases the objective after an epoch completes", () => {
    const history = trainer.trainWeights(diagnosticRecords(), STREAM_SCORE_CONFIG.weights, { epochs: 120 }).lossHistory;
    assert.equal(history.length, 120);
    for (let index = 1; index < history.length; index += 1) {
      assert.ok(history[index] <= history[index - 1] + 1e-5,
        `loss rose at epoch ${index + 1}: ${history[index - 1]} -> ${history[index]}`);
    }
  });

  it("keeps the shipped calibrated-weights module uncalibrated by default", () => {
    const defaults = require(path.join(SHARED, "calibrated-weights.js"));
    assert.deepEqual(defaults.weights, {});
    assert.equal(defaults.trainedAt, null);
  });
});

describe("calibrated scorer wiring", () => {
  const candidates = [
    { id: "master", url: "https://cdn.test/master.m3u8", kind: "hls-master" },
    { id: "media", url: "https://cdn.test/video.m3u8", kind: "hls-media" },
  ];

  it("merges deltas only for known weights and honours useCalibrated: false", () => {
    const base = loadScorer(null);
    assert.equal(base.scoreCandidates(candidates, { duration: 600 }, {}, {})[0].id, "master");

    const tuned = loadScorer({ version: 1, trainedAt: null, weights: { hlsMedia: 40, notAWeight: 99 } });
    const ranked = tuned.scoreCandidates(candidates, { duration: 600 }, {}, {});
    assert.equal(ranked[0].id, "media", "the calibrated delta flips the winner");
    assert.equal(ranked[0].candidate.url, "https://cdn.test/video.m3u8");
    const off = tuned.scoreCandidates(candidates, { duration: 600 }, {}, {}, { useCalibrated: false });
    assert.equal(off[0].id, "master", "the baseline stays available");
  });

  it("writes a loadable module from a telemetry file", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "empv-train-"));
    try {
      const input = path.join(dir, "launch-telemetry.jsonl");
      const out = path.join(dir, "calibrated-weights.js");
      fs.writeFileSync(input, diagnosticRecords().map((record) => JSON.stringify(record)).join("\n") + "\n");
      const run = spawnSync(process.execPath, [
        path.join(__dirname, "..", "..", "scripts", "train-scorer.js"),
        "--input", input, "--out", out, "--epochs", "80",
      ], { encoding: "utf8" });
      assert.equal(run.status, 0, run.stderr);
      const generated = require(out);
      assert.equal(generated.version, 1);
      assert.ok(generated.trainedAt, "a trained module records when it was produced");
      assert.ok(Object.keys(generated.weights).length > 0);
      assert.ok(generated.metrics.accuracy >= 0.9);
      // The generated file must satisfy the same delta clamp.
      for (const [name, delta] of Object.entries(generated.weights)) {
        const prior = Number(STREAM_SCORE_CONFIG.weights[name]) || 0;
        const limit = prior !== 0 ? Math.abs(prior) * 0.5 : 30;
        assert.ok(Math.abs(delta) <= limit + 1e-9, name);
      }
      delete require.cache[out];
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
