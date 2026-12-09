"use strict";

// Phase 0 measurement: summarize what the host already records, with no
// product change. Reads two files under ~/.enhanced-mpv (or the directory in
// argv[2]) and prints counts, median and p95. Labels and numbers only: no URL,
// header or token value is read into the output.
//
//   launch-telemetry.jsonl  firstFrameMs, failoverCount, heightRatio per launch
//   last-launch.log         "plan decision source=<s> decision_ms=<n>" lines and
//                           "thin resolve cacheHit=.. inFlightWaited=.. resolve_ms=<n>" lines
//
// Run from the repo root: node scripts/live/summarize-launch-data.js [dir]

const fs = require("fs");
const os = require("os");
const path = require("path");
const { STATUS_CODES } = require("http");

function percentile(sorted, p) {
  if (!sorted.length) return null;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index];
}

function stats(values) {
  const sorted = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  return { n: sorted.length, median: percentile(sorted, 50), p95: percentile(sorted, 95) };
}

function readLines(file) {
  try {
    return fs.readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean);
  } catch {
    return [];
  }
}

function summarizeDecisions(lines) {
  const bySource = new Map();
  for (const line of lines) {
    const match = /plan decision source=(\w+) decision_ms=(\d+)/.exec(line);
    if (!match) continue;
    if (!bySource.has(match[1])) bySource.set(match[1], []);
    bySource.get(match[1]).push(Number(match[2]));
  }
  return [...bySource].map(([source, values]) => ({ source, ...stats(values) }));
}

// YouTube thin launches. inFlightLost is the case a longer wait would fix: the
// click found a prewarm still running, gave up, and paid a second cold yt-dlp.
function summarizeThinResolve(lines) {
  const buckets = { warmHit: [], inFlightWon: [], inFlightLost: [], cold: [] };
  for (const line of lines) {
    const match = /thin resolve cacheHit=(true|false) ytdl=(?:true|false) inFlightWaited=(true|false) resolve_ms=(\d+)/.exec(line);
    if (!match) continue;
    const hit = match[1] === "true";
    const waited = match[2] === "true";
    const key = waited ? (hit ? "inFlightWon" : "inFlightLost") : (hit ? "warmHit" : "cold");
    buckets[key].push(Number(match[3]));
  }
  const total = Object.values(buckets).reduce((sum, values) => sum + values.length, 0);
  const out = { total };
  for (const [key, values] of Object.entries(buckets)) out[key] = stats(values);
  return out;
}

// Telemetry is written for planned launches only (launchPlanned), not for thin
// page-URL launches. firstFrame:false means the PRIMARY rung missed before any
// frame; the launch may still have played through a fallback rung. So the time
// to first frame is read from firstFrameMs > 0 for every launch, split by
// whether a failover happened, and firstFrameMs === 0 means nothing rendered.
function countBy(records, keyOf) {
  const counts = {};
  for (const record of records) {
    const key = keyOf(record);
    if (!key) continue;
    counts[key] = (counts[key] || 0) + 1;
  }
  return counts;
}

const FAILURE_REASONS = new Set([
  "timeout", "exit-before-frame", "http-error", "load-error", "pre-load-stall", "health", "no-audio",
]);

function noFrameReason(record) {
  const reason = record.firstFailReason;
  if (typeof reason !== "string" || !reason) return "unknown";
  if (FAILURE_REASONS.has(reason)) return reason;
  if (reason === "no frame") return "timeout";
  if (/^exit (?:-?\d+|null)$/.test(reason)) return "exit-before-frame";
  if (reason === "error" || reason === "loading failed" || reason === "unrecognized file format") return "load-error";
  return "other";
}

function noFrameStatus(record) {
  const status = Number(record.firstFailStatus);
  if (!Number.isInteger(status) || status < 100 || status > 599) return "unknown";
  return Object.hasOwn(STATUS_CODES, status) ? String(status) : "other";
}

function summarizeTelemetry(lines) {
  const records = [];
  for (const line of lines) {
    try {
      const record = JSON.parse(line);
      if (record && typeof record === "object") records.push(record);
    } catch {
      // skip a torn line
    }
  }
  const failedOver = (r) => Number(r.failoverCount) > 0;
  const rendered = records.filter((r) => Number(r.firstFrameMs) > 0);
  const nothingRendered = records.filter((r) => !(Number(r.firstFrameMs) > 0));
  const synthesizedNoFailover = rendered.filter((r) => r.failoverCount === 0 &&
    (r.primaryKind === "hls-synthesized" || (!r.primaryKind && r.arm === "synthesized-master")));
  const noFrameReasons = countBy(nothingRendered, noFrameReason);
  const noFrameStatuses = countBy(nothingRendered, noFrameStatus);
  const byCdn = {};
  for (const record of records) {
    const key = String(record.cdnArchetype || "unknown");
    if (!byCdn[key]) byCdn[key] = [];
    byCdn[key].push(record);
  }
  return {
    launches: records.length,
    primaryMiss: records.filter((r) => r.firstFrame !== true).length,
    withFailover: records.filter(failedOver).length,
    nothingRendered: nothingRendered.length,
    timeToFrameMs: {
      all: stats(rendered.map((r) => Number(r.firstFrameMs))),
      noFailover: stats(rendered.filter((r) => !failedOver(r)).map((r) => Number(r.firstFrameMs))),
      withFailover: stats(rendered.filter(failedOver).map((r) => Number(r.firstFrameMs))),
    },
    renderedSynthesizedNoFailover: stats(synthesizedNoFailover.map((r) => Number(r.firstFrameMs))),
    nothingRenderedAttribution: {
      reasonKnown: nothingRendered.length - (noFrameReasons.unknown || 0) - (noFrameReasons.other || 0),
      statusObserved: nothingRendered.length - (noFrameStatuses.unknown || 0),
      byReason: noFrameReasons,
      byStatus: noFrameStatuses,
    },
    byCdn: Object.fromEntries(Object.entries(byCdn).map(([key, list]) => [key, {
      n: list.length,
      primaryMiss: list.filter((r) => r.firstFrame !== true).length,
      withFailover: list.filter(failedOver).length,
      medianMs: stats(list.filter((r) => Number(r.firstFrameMs) > 0).map((r) => Number(r.firstFrameMs))).median,
    }])),
    // Present only for launches recorded after the failure-attribution change.
    primaryKind: countBy(records, (r) => r.primaryKind),
    firstFailReason: countBy(records, (r) => r.firstFailReason),
    firstFailStatus: countBy(records, (r) => (Number(r.firstFailStatus) > 0 ? String(r.firstFailStatus) : "")),
    capKnown: records.filter((r) => Number(r.targetHeight) > 0).length,
    capExceeded: records.filter((r) => Number(r.targetHeight) > 0 && Number(r.actualHeight) > Number(r.targetHeight)).length,
  };
}

function main(argv) {
  const dir = argv[2] || path.join(os.homedir(), ".enhanced-mpv");
  const logLines = readLines(path.join(dir, "last-launch.log"));
  const decisions = summarizeDecisions(logLines);
  const thinResolve = summarizeThinResolve(logLines);
  const telemetry = summarizeTelemetry(readLines(path.join(dir, "launch-telemetry.jsonl")));
  console.log(JSON.stringify({ decisions, thinResolve, telemetry }, null, 2));
}

module.exports = { percentile, stats, summarizeDecisions, summarizeThinResolve, summarizeTelemetry };
if (require.main === module) main(process.argv);
