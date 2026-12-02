"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { DEFAULTS } = require("../config");
const { readaheadRampSeconds } = require("../mpv-options");
const { planEntryOptions, planLaunchArgs } = require("../index");
const { buildLaunchArgs } = require("../resolve-cache");
const { loadfilePlan } = require("../mpv-launcher");

const RAMP = { readaheadRamp: true, startReadaheadSecs: 1.5, playReadaheadSecs: 15 };

test("config defaults keep the readahead ramp off", () => {
  assert.equal(DEFAULTS.readaheadRamp, false);
  assert.equal(DEFAULTS.startReadaheadSecs, 1.5);
  assert.equal(DEFAULTS.playReadaheadSecs, 15);
  const shipped = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "default-config.json"), "utf8"));
  assert.equal(shipped.readaheadRamp, false);
  assert.equal(shipped.startReadaheadSecs, 1.5);
  assert.equal(shipped.playReadaheadSecs, 15);
});

test("the ramp start value is a positive string only when enabled", () => {
  assert.equal(readaheadRampSeconds(RAMP), "1.5");
  assert.equal(readaheadRampSeconds({ readaheadRamp: false, startReadaheadSecs: 1.5 }), null);
  assert.equal(readaheadRampSeconds({ readaheadRamp: true, startReadaheadSecs: 0 }), null);
});

test("planned launches carry the ramp flag only behind the config flag", () => {
  const off = planLaunchArgs("\\\\.\\pipe\\o5", [], null);
  assert.equal(off.some((entry) => entry.startsWith("--demuxer-readahead-secs=")), false);
  const on = planLaunchArgs("\\\\.\\pipe\\o5", [], null, RAMP);
  assert.ok(on.includes("--demuxer-readahead-secs=1.5"));
});

test("plan entries carry a string-typed readahead option", () => {
  const entry = { url: "https://cdn.example.test/a.mp4", headers: {} };
  assert.equal("demuxer-readahead-secs" in planEntryOptions(entry), false);
  const options = planEntryOptions(entry, RAMP);
  assert.equal(options["demuxer-readahead-secs"], "1.5");
  assert.equal(typeof options["demuxer-readahead-secs"], "string");
  for (const value of Object.values(options)) assert.equal(typeof value, "string");
});

test("thin launches gain the flag only behind the config flag", () => {
  const base = { playUrl: "https://cdn.example.test/a.mp4", ipcPipe: "\\\\.\\pipe\\o5" };
  // The fast-start defaults always pin the steady 10 s value; the ramp must
  // replace it rather than append a second flag that the later one overrides.
  const off = buildLaunchArgs(base);
  assert.ok(off.includes("--demuxer-readahead-secs=10"));
  const on = buildLaunchArgs({ ...base, readaheadRamp: true, startReadaheadSecs: 1.5 });
  assert.ok(on.includes("--demuxer-readahead-secs=1.5"));
  assert.equal(on.includes("--demuxer-readahead-secs=10"), false);
});

test("a reused player's loadfile map carries the low value as a string", () => {
  const args = buildLaunchArgs({
    playUrl: "https://cdn.example.test/a.mp4",
    ipcPipe: "\\\\.\\pipe\\o5",
    readaheadRamp: true,
    startReadaheadSecs: 1.5,
  });
  const plan = loadfilePlan(args);
  assert.equal(plan.options["demuxer-readahead-secs"], "1.5");
});
