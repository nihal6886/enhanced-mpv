"use strict";
// Offline-calibrated scorer weights. The default file carries no deltas, so
// stream-score.js keeps STREAM_SCORE_CONFIG.weights untouched out of the box.
// scripts/train-scorer.js rewrites this file from launch-telemetry.jsonl; only
// keys that exist in STREAM_SCORE_CONFIG.weights affect scoring.
(function exposeCalibratedWeights(root, factory) {
  const api = factory();
  root.EnhancedMpvCalibratedWeights = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof globalThis === "undefined" ? this : globalThis, function makeCalibratedWeights() {
  return Object.freeze({
    version: 1,
    trainedAt: null,
    weights: {},
  });
});
