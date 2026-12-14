"use strict";

// Bounded milestone trace for one launch attempt (WP-03). A mark is recorded
// only when the corresponding base callback actually fires; stages are
// deduplicated, capped at 32 per side, and codes survive only from the
// closed vocabulary below. Absent stages stay absent (null in reports).

const HOST_STAGES = [
  "received", "plan", "spawn", "loaded", "seekSent", "seekSettled",
  "audioReady", "captionReady", "motion", "revealed", "ended",
];
const BROWSER_STAGES = ["gesture", "discovery", "hold", "sent", "revealAck", "returned"];
const TRACE_CODES = new Set([
  "OK", "BAD_MESSAGE", "UNSUPPORTED", "NOT_READY", "STALE_OWNER", "WRONG_PHASE",
  "BUSY", "TIMEOUT", "CANCELLED", "HOST_DISCONNECTED", "LIMIT", "IPC_ERROR",
  "UNAVAILABLE", "BAD_PLAN", "BAD_URL", "NO_PLAYABLE_STREAM", "PLAN_NO_FRAME",
  "LAUNCH_FAILED", "LAUNCH_SUPERSEDED", "MPV_NOT_FOUND", "HANDOFF_CANCELLED",
  "HOST_TIMEOUT", "HOST_ERROR", "DRM", "EXPIRED",
]);
const MAX_TRACE_MARKS = 32;

function cleanTraceCode(code) {
  return TRACE_CODES.has(code) ? code : "UNAVAILABLE";
}

function createTrace(now) {
  const clock = typeof now === "function" ? now : Date.now;
  const startedAt = clock();
  const marks = [];
  const seen = new Set();
  return {
    mark(stage, code = "OK") {
      if (!HOST_STAGES.includes(stage) && !BROWSER_STAGES.includes(stage)) return;
      if (seen.has(stage) || marks.length >= MAX_TRACE_MARKS) return;
      seen.add(stage);
      const elapsed = Math.round(Number(clock()) - Number(startedAt));
      marks.push({
        stage,
        ms: Number.isFinite(elapsed) && elapsed > 0 ? elapsed : 0,
        code: cleanTraceCode(code),
      });
    },
    snapshot() {
      return marks.map((m) => ({ stage: m.stage, ms: m.ms, code: m.code }));
    },
  };
}

module.exports = {
  createTrace,
  cleanTraceCode,
  HOST_STAGES,
  BROWSER_STAGES,
  TRACE_CODES: Array.from(TRACE_CODES),
  MAX_TRACE_MARKS,
};
