"use strict";

// WP-27 bench summary contract. Pure injected rows only: no browser, media
// binary, network or profile is touched here (SPEC §5). Live trials run
// under scripts/live/bridge-bench.js.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const {
  summarize, summarizeCells, qualifiesPrimed, primedEligible,
} = require("../../scripts/live/bridge-bench");

function row(overrides = {}) {
  return {
    route: "direct", class: "cold", run: 1, code: "OK",
    firstFrameMs: 100, commitMs: 200, returnMs: 50, gestureRevealMs: 210,
    gestureReturnMs: 60, audioReadyMs: 180, seekSettledMs: null,
    captionReadyMs: null, stalls: 0, ownerErrors: 0, mediaOpens: 3,
    primed: false, primeHit: false, adapter: "host",
    ...overrides,
  };
}

test("nearest rank handles odd samples and singletons", () => {
  const odd = summarize([10, 20, 30].map((commitMs, i) =>
    row({ run: i + 1, commitMs, gestureRevealMs: commitMs + 5 })));
  assert.equal(odd.n, 3);
  assert.equal(odd.failed, 0);
  assert.equal(odd.p50.commitMs, 20); // ceil(0.5*3)-1 = 1
  assert.equal(odd.p95.commitMs, 30); // ceil(0.95*3)-1 = 2
  assert.equal(odd.max.commitMs, 30);
  assert.equal(odd.p50.gestureRevealMs, 25);

  const single = summarize([row({ commitMs: 7 })]);
  assert.equal(single.p50.commitMs, 7);
  assert.equal(single.p95.commitMs, 7);
  assert.equal(single.max.commitMs, 7);

  const empty = summarize([]);
  assert.equal(empty.n, 0);
  assert.equal(empty.p50.commitMs, null);
  assert.equal(empty.p95.commitMs, null);
  assert.equal(empty.max.commitMs, null);
});

test("timeouts and missing values remain visible", () => {
  const rows = [
    row({ run: 1, commitMs: 100 }),
    row({ run: 2, code: "TIMEOUT", commitMs: null, firstFrameMs: null }),
    row({ run: 3, commitMs: 300 }),
  ];
  const summary = summarize(rows);
  assert.equal(summary.n, 3); // failed trial stays in the denominator
  assert.equal(summary.failed, 1);
  assert.equal(summary.missing.commitMs, 1);
  assert.equal(summary.missing.firstFrameMs, 1);
  assert.equal(summary.p50.commitMs, 100); // over observed [100, 300]
  assert.equal(summary.p95.commitMs, 300);
  assert.equal(summary.max.commitMs, 300);
});

test("cold repeat and primed results cannot mix", () => {
  const cold = row({ class: "cold", commitMs: 100 });
  const repeat = row({ class: "repeat", commitMs: 900 });
  const primed = row({ class: "primed", primed: true, commitMs: 500 });
  const worker = row({ class: "cold", adapter: "worker", commitMs: 700 });
  assert.throws(() => summarize([cold, repeat]), /mixed bench cells/);
  assert.throws(() => summarize([cold, primed]), /mixed bench cells/);
  assert.throws(() => summarize([cold, worker]), /mixed bench cells/);

  const cells = summarizeCells([cold, repeat, primed, worker]);
  assert.deepEqual(Object.keys(cells).sort(), [
    "direct|cold|host", "direct|cold|worker",
    "direct|primed|host", "direct|repeat|host",
  ]);
  assert.equal(cells["direct|cold|host"].p50.commitMs, 100);
  assert.equal(cells["direct|repeat|host"].p50.commitMs, 900);
  assert.equal(cells["direct|primed|host"].n, 1);
});

test("a warm downgrade cannot qualify as primed", () => {
  const accepted = row({ class: "primed", primed: true, primeHit: false, code: "OK" });
  const downgrade = row({ class: "primed", primed: false, primeHit: false, code: "OK" });
  const downgradedTimeout = row({ class: "primed", primed: true, code: "TIMEOUT" });
  const coldPrimedFlag = row({ class: "cold", primed: true, code: "OK" });
  assert.equal(qualifiesPrimed(accepted), true);
  assert.equal(qualifiesPrimed(downgrade), false);
  assert.equal(qualifiesPrimed(downgradedTimeout), false);
  assert.equal(qualifiesPrimed(coldPrimedFlag), false);
  assert.deepEqual(primedEligible([accepted, downgrade, coldPrimedFlag]), [accepted]);
});

test("all four release versions agree", () => {
  const root = path.join(__dirname, "..", "..");
  const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");
  const pkg = JSON.parse(read("package.json")).version;
  const manifest = JSON.parse(read("browser-extension/manifest.json")).version;
  const issVersion = (rel) => {
    const match = read(rel).match(/#define\s+MyAppVersion\s+"([^"]+)"/);
    assert.ok(match, rel + " MyAppVersion define");
    return match[1];
  };
  const versions = {
    package: pkg,
    manifest,
    setup: issVersion("installer/setup.iss"),
    enhanced: issVersion("installer/enhanced-mpv.iss"),
  };
  assert.equal(versions.manifest, versions.package);
  assert.equal(versions.setup, versions.package);
  assert.equal(versions.enhanced, versions.package);
  assert.equal(versions.package, "1.9.0");
});
