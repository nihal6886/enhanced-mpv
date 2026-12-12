"use strict";

// The tmpdir sweep must stay off the click path: main() may only schedule it.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { scheduleStartupSweep, STARTUP_SWEEP_DELAY_MS } = require("../index");

function fakeTimer() {
  const state = { fn: null, ms: null, unref: false };
  state.setTimer = (fn, ms) => {
    state.fn = fn;
    state.ms = ms;
    return { unref() { state.unref = true; } };
  };
  return state;
}

test("scheduleStartupSweep defers the sweep to an unref'd timer", () => {
  const timer = fakeTimer();
  const calls = [];
  scheduleStartupSweep({
    sweepSockets: async () => {},
    setTimer: timer.setTimer,
    sweep: (options) => calls.push(options),
    readConfig: () => ({ synthesizedMasterTtlMs: 1234 }),
  });
  assert.deepEqual(calls, [], "nothing may run synchronously");
  assert.equal(timer.ms, STARTUP_SWEEP_DELAY_MS);
  assert.ok(STARTUP_SWEEP_DELAY_MS >= 1000);
  assert.equal(timer.unref, true, "the timer must not keep the host alive");
  timer.fn();
  assert.deepEqual(calls, [{ synthesizedMasterTtlMs: 1234 }]);
});

test("a throwing sweep or config read never escapes the timer", () => {
  const timer = fakeTimer();
  scheduleStartupSweep({
    sweepSockets: async () => {},
    setTimer: timer.setTimer,
    sweep: () => { throw new Error("EPERM"); },
    readConfig: () => ({}),
  });
  assert.doesNotThrow(() => timer.fn());
  const timer2 = fakeTimer();
  scheduleStartupSweep({
    sweepSockets: async () => {},
    setTimer: timer2.setTimer,
    sweep: () => assert.fail("not reached"),
    readConfig: () => { throw new Error("bad config"); },
  });
  assert.doesNotThrow(() => timer2.fn());
});

test("main() schedules the sweep and never calls it directly", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "index.js"), "utf8");
  const start = source.indexOf("function main() {");
  assert.ok(start > 0);
  const body = source.slice(start);
  assert.match(body, /scheduleStartupSweep\(\);/);
  assert.equal(/\bsweepSynthesizedMasters\(/.test(body), false);
});
