"use strict";

// Offline weight calibration for the shared candidate scorer.
//
// Zero dependencies. Reads the anonymized launch telemetry ring buffer (see
// native-host/index.js) and fits an L2-regularized logistic regression on the
// DELTA around the baseline STREAM_SCORE_CONFIG.weights. Keeping the model
// centered on w0 means a small or one-sided log can never move a weight further
// than half of its prior value, and features with no prior are clamped to +/-30.
//
//   node scripts/train-scorer.js --input ~/.enhanced-mpv/launch-telemetry.jsonl \
//     --out browser-extension/shared/calibrated-weights.js
//
// Each record may carry an explicit `features` object; otherwise the vector is
// derived from what the host records (arm, archetype, failover count, height).

const fs = require("fs");
const os = require("os");
const path = require("path");

const FEATURES = Object.freeze([
  "playingEvidence", "activeFrame", "matchingResolution", "matchingDuration",
  "hlsMaster", "dash", "hlsMedia", "progressive", "probeVerified", "fastProbe",
  "capturedHeaders", "fresh", "failedEarlier", "liveOnlyOnVod", "lowBandwidth",
  "missingAuthHeaders", "adPodPenalty", "qualityMatch",
]);

const DEFAULTS = Object.freeze({
  epochs: 400,
  lr: 0.05,
  l2: 0.05,
  beta1: 0.9,
  beta2: 0.999,
  epsilon: 1e-8,
  zeroWeightClamp: 30,
  priorFraction: 0.5,
});

const EPSILON = 1e-12;

function clampUnit(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, n));
}

function round(value, digits = 6) {
  const factor = 10 ** digits;
  return Math.round(Number(value) * factor) / factor;
}

// Fallback vector for a record without an explicit feature map. Only what the
// host can observe without the page is derivable here.
function deriveFeatures(record) {
  const source = record && typeof record === "object" ? record : {};
  const arm = String(source.arm || "");
  const failovers = Number(source.failoverCount);
  return {
    hlsMaster: arm === "synthesized-master" ? 1 : 0,
    hlsMedia: arm === "ipc-audio-add" || arm === "direct-primary" ? 1 : 0,
    progressive: arm === "ytdl-page-rung" ? 1 : 0,
    failedEarlier: Number.isFinite(failovers) && failovers > 0 ? 1 : 0,
    qualityMatch: clampUnit(source.heightRatio),
  };
}

function featureVector(record) {
  const explicit = record && record.features && typeof record.features === "object"
    ? record.features
    : deriveFeatures(record);
  return FEATURES.map((name) => clampUnit(explicit && explicit[name]));
}

// A launch is a positive only when it really played: first frame, sound, and no
// failover needed.
function labelFor(record) {
  const source = record && typeof record === "object" ? record : {};
  const failovers = Number(source.failoverCount);
  return source.firstFrame === true && source.audioOk !== false &&
    !(Number.isFinite(failovers) && failovers > 0) ? 1 : 0;
}

function baseVector(baseWeights) {
  const base = baseWeights && typeof baseWeights === "object" ? baseWeights : {};
  return FEATURES.map((name) => (Number.isFinite(Number(base[name])) ? Number(base[name]) : 0));
}

function clampDelta(value, prior, options) {
  const limit = prior !== 0
    ? Math.abs(prior) * options.priorFraction
    : options.zeroWeightClamp;
  return Math.max(-limit, Math.min(limit, value));
}

function sigmoid(z) {
  if (z >= 0) {
    const e = Math.exp(-z);
    return 1 / (1 + e);
  }
  const e = Math.exp(z);
  return e / (1 + e);
}

function dot(a, b) {
  let total = 0;
  for (let index = 0; index < a.length; index += 1) total += a[index] * b[index];
  return total;
}

// The baseline weights are on a scoring scale (|z| in the tens), so the raw
// sigmoid saturates and the gradient vanishes. Fitting divides z by the average
// prior magnitude: the decision boundary (z = 0) is unchanged, only the loss
// surface is softened enough to move a weight.
function priorScale(rows, w0) {
  const magnitudes = rows.map((row) => Math.abs(dot(w0, row.x)));
  const mean = magnitudes.reduce((sum, value) => sum + value, 0) / (rows.length || 1);
  return Math.max(1, mean);
}

function predict(weights, x, zScale) {
  return sigmoid(dot(weights, x) / zScale);
}

function evaluate(rows, weights, zScale) {
  let loss = 0;
  let brier = 0;
  let correct = 0;
  for (const row of rows) {
    const p = predict(weights, row.x, zScale);
    const q = Math.max(EPSILON, Math.min(1 - EPSILON, p));
    loss += -(row.y * Math.log(q) + (1 - row.y) * Math.log(1 - q));
    brier += (p - row.y) ** 2;
    if ((p >= 0.5 ? 1 : 0) === row.y) correct += 1;
  }
  const total = rows.length || 1;
  return {
    loss: round(loss / total),
    brier: round(brier / total),
    accuracy: round(correct / total),
  };
}

// Mini-batch (full-batch when batchSize <= 0) gradient descent with Adam.
function trainWeights(records, baseWeights, options) {
  const config = { ...DEFAULTS, ...(options || {}) };
  const w0 = baseVector(baseWeights);
  const rows = (Array.isArray(records) ? records : [])
    .map((record) => ({ x: featureVector(record), y: labelFor(record) }));
  const dimensions = FEATURES.length;
  if (!rows.length) {
    return {
      weights: {},
      deltas: {},
      metrics: { loss: 0, brier: 0, accuracy: 0, samples: 0, positives: 0, epochs: 0 },
      lossHistory: [],
    };
  }
  const zScale = priorScale(rows, w0);
  const delta = new Array(dimensions).fill(0);
  const firstMoment = new Array(dimensions).fill(0);
  const secondMoment = new Array(dimensions).fill(0);
  const lossHistory = [];
  const batchSize = Number(config.batchSize) > 0 ? Math.floor(Number(config.batchSize)) : rows.length;
  const epochs = Math.max(1, Math.floor(Number(config.epochs) || DEFAULTS.epochs));

  for (let epoch = 1; epoch <= epochs; epoch += 1) {
    for (let start = 0; start < rows.length; start += batchSize) {
      const batch = rows.slice(start, start + batchSize);
      const gradient = new Array(dimensions).fill(0);
      for (const row of batch) {
        const weights = w0.map((value, index) => value + delta[index]);
        const error = predict(weights, row.x, zScale) - row.y;
        for (let index = 0; index < dimensions; index += 1) {
          gradient[index] += error * row.x[index];
        }
      }
      for (let index = 0; index < dimensions; index += 1) {
        gradient[index] = gradient[index] / batch.length + config.l2 * delta[index];
        firstMoment[index] = config.beta1 * firstMoment[index] + (1 - config.beta1) * gradient[index];
        secondMoment[index] = config.beta2 * secondMoment[index] +
          (1 - config.beta2) * gradient[index] * gradient[index];
        const correctedFirst = firstMoment[index] / (1 - config.beta1 ** epoch);
        const correctedSecond = secondMoment[index] / (1 - config.beta2 ** epoch);
        delta[index] -= config.lr * correctedFirst / (Math.sqrt(correctedSecond) + config.epsilon);
        delta[index] = clampDelta(delta[index], w0[index], config);
      }
    }
    const weights = w0.map((value, index) => value + delta[index]);
    // Report the data term only: the penalty is an optimizer constraint, not a
    // metric a maintainer should read as model quality.
    lossHistory.push(round(evaluate(rows, weights, zScale).loss));
  }

  const weights = w0.map((value, index) => value + delta[index]);
  const deltas = {};
  const absolute = {};
  for (let index = 0; index < dimensions; index += 1) {
    if (delta[index] === 0) continue;
    deltas[FEATURES[index]] = round(delta[index]);
    absolute[FEATURES[index]] = round(weights[index]);
  }
  const metrics = {
    ...evaluate(rows, weights, zScale),
    zScale: round(zScale, 3),
    samples: rows.length,
    positives: rows.reduce((sum, row) => sum + row.y, 0),
    epochs,
  };
  return { weights: absolute, deltas, metrics, lossHistory };
}

function readRecords(file) {
  const text = fs.readFileSync(file, "utf8");
  const records = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object") records.push(parsed);
    } catch {
      // A truncated last line from a killed host is not a training example.
    }
  }
  return records;
}

function formatModule(result) {
  const deltas = Object.keys(result.deltas).sort()
    .map((key) => "      " + JSON.stringify(key) + ": " + result.deltas[key] + ",")
    .join("\n");
  return [
    "\"use strict\";",
    "// Generated by scripts/train-scorer.js from anonymized launch telemetry.",
    "// Only keys present in STREAM_SCORE_CONFIG.weights affect scoring; the rest",
    "// are recorded for the next training round.",
    "(function exposeCalibratedWeights(root, factory) {",
    "  const api = factory();",
    "  root.EnhancedMpvCalibratedWeights = api;",
    "  if (typeof module !== \"undefined\" && module.exports) module.exports = api;",
    "})(typeof globalThis === \"undefined\" ? this : globalThis, function makeCalibratedWeights() {",
    "  return Object.freeze({",
    "    version: 1,",
    "    trainedAt: " + JSON.stringify(result.trainedAt) + ",",
    "    samples: " + result.metrics.samples + ",",
    "    metrics: Object.freeze({",
    "      loss: " + result.metrics.loss + ",",
    "      brier: " + result.metrics.brier + ",",
    "      accuracy: " + result.metrics.accuracy + ",",
    "    }),",
    "    weights: Object.freeze({",
    deltas || "      // no delta: every feature stayed at its prior",
    "    }),",
    "  });",
    "});",
    "",
  ].join("\n");
}

function parseArgs(argv) {
  const args = Array.isArray(argv) ? argv : [];
  const valueOf = (name, fallback) => {
    const index = args.indexOf("--" + name);
    return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
  };
  return {
    input: valueOf("input", path.join(os.homedir(), ".enhanced-mpv", "launch-telemetry.jsonl")),
    out: valueOf("out", path.join(__dirname, "..", "browser-extension", "shared", "calibrated-weights.js")),
    epochs: Number(valueOf("epochs", DEFAULTS.epochs)),
    lr: Number(valueOf("lr", DEFAULTS.lr)),
    l2: Number(valueOf("l2", DEFAULTS.l2)),
  };
}

function main(argv) {
  const options = parseArgs(argv);
  const { STREAM_SCORE_CONFIG } = require("../browser-extension/shared/stream-score.js");
  let records = [];
  try {
    records = readRecords(options.input);
  } catch (error) {
    process.stderr.write("train-scorer: cannot read " + options.input + ": " +
      String((error && error.message) || error) + "\n");
    return 1;
  }
  const result = trainWeights(records, STREAM_SCORE_CONFIG.weights, {
    epochs: options.epochs,
    lr: options.lr,
    l2: options.l2,
  });
  result.trainedAt = records.length ? new Date().toISOString() : null;
  fs.mkdirSync(path.dirname(options.out), { recursive: true });
  fs.writeFileSync(options.out, formatModule(result), "utf8");
  process.stdout.write("train-scorer: samples=" + result.metrics.samples +
    " positives=" + result.metrics.positives +
    " loss=" + result.metrics.loss +
    " brier=" + result.metrics.brier +
    " accuracy=" + result.metrics.accuracy +
    " deltas=" + Object.keys(result.deltas).length +
    " -> " + options.out + "\n");
  return 0;
}

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}

module.exports = {
  FEATURES,
  DEFAULTS,
  featureVector,
  labelFor,
  deriveFeatures,
  trainWeights,
  readRecords,
  formatModule,
  parseArgs,
};
