"use strict";

// Measurement hook: every YouTube thin launch logs how its resolve went, so
// in-flight prewarm waits can be counted from last-launch.log.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { formatThinResolveLog } = require("../index");

test("formatThinResolveLog renders one stable, URL-free line", () => {
  assert.equal(
    formatThinResolveLog({ cacheHit: true, useYtdl: false, inFlightWaited: true, playUrl: "https://x/y?sig=1" }, 1234.6),
    "thin resolve cacheHit=true ytdl=false inFlightWaited=true resolve_ms=1235"
  );
  assert.equal(formatThinResolveLog({}, -5), "thin resolve cacheHit=false ytdl=false inFlightWaited=false resolve_ms=0");
  assert.equal(formatThinResolveLog(null, NaN), "thin resolve cacheHit=false ytdl=false inFlightWaited=false resolve_ms=0");
});

test("launchThin times the resolver and logs the line for YouTube ids", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "index.js"), "utf8");
  const start = source.indexOf("async function launchThin(");
  const end = source.indexOf("\nasync function ", start + 10);
  const body = source.slice(start, end);
  assert.match(body, /resolveStartedAt = Date\.now\(\);/);
  assert.match(body, /if \(resolved\.videoId\) \{[\s\S]*formatThinResolveLog\(resolved,/);
});
