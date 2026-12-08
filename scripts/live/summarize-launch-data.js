"use strict";

// Phase 0 measurement: summarize what the host already records, with no
// product change. Reads two files under ~/.enhanced-mpv (or the directory in
// argv[2]) and prints counts, median and p95. Labels and numbers only: no URL,
// header or token value is read into the output.
//
//   launch-telemetry.jsonl  firstFrameMs, failoverCount, heightRatio per launch
//   last-launch.log         "plan decision source=<s> decision_ms=<n>" lines
//
// Run from the repo root: node scripts/live/summarize-launch-data.js [dir]

const fs = require("fs");
const os = require("os");
const path = require("path");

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
  const framed = records.filter((r) => r.firstFrame === true);
  return {
    launches: records.length,
    firstFrameRate: records.length ? framed.length / records.length : null,
    firstFrameMs: stats(framed.map((r) => Number(r.firstFrameMs))),
    withFailover: records.filter((r) => Number(r.failoverCount) > 0).length,
    capKnown: records.filter((r) => Number(r.targetHeight) > 0).length,
    capExceeded: records.filter((r) => Number(r.targetHeight) > 0 && Number(r.actualHeight) > Number(r.targetHeight)).length,
  };
}

function main(argv) {
  const dir = argv[2] || path.join(os.homedir(), ".enhanced-mpv");
  const decisions = summarizeDecisions(readLines(path.join(dir, "last-launch.log")));
  const telemetry = summarizeTelemetry(readLines(path.join(dir, "launch-telemetry.jsonl")));
  console.log(JSON.stringify({ decisions, telemetry }, null, 2));
}

module.exports = { percentile, stats, summarizeDecisions, summarizeTelemetry };
if (require.main === module) main(process.argv);
