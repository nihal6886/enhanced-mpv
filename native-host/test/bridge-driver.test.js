"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { PassThrough } = require("node:stream");
const { EventEmitter } = require("node:events");
const { createFramer, encodeMessage } = require("../protocol");
const { runCase } = require("../../scripts/live/bridge-stdio-check");

// A fake host child: stdin/stdout streams plus exit/kill bookkeeping. The
// fake handler is the production framer, so fragmentation and EOF behavior
// are exercised without ever spawning a real process.
function fakeChild() {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = null;
  child.killCalls = [];
  child.finish = (code) => {
    if (child.exitCode !== null) return;
    child.exitCode = code;
    child.emit("exit", code, null);
  };
  child.kill = (signal) => {
    child.killCalls.push(signal || "SIGTERM");
    child.finish(1);
    return true;
  };
  return child;
}

test("fragmented prefix and reversed replies settle both assertions", async () => {
  const child = fakeChild();
  const seen = [];
  const framer = createFramer((msg) => {
    seen.push(msg);
    if (seen.length === 2) {
      child.stdout.write(encodeMessage({
        ok: true, error: null, code: "OK", parsed: { title: "Fixture" }, command: [],
      }));
      child.stdout.write(encodeMessage({
        ok: true, error: null, code: "OK", config: { fixture: true }, command: [],
      }));
    }
  });
  child.stdin.on("data", (chunk) => framer.push(chunk));
  child.stdin.on("end", () => child.finish(0));
  const result = await runCase("smoke", { spawnHost: () => child, deadlineMs: 1000 });
  assert.deepEqual(result, { ok: true, code: "OK" });
  assert.equal(seen.length, 2);
  assert.equal(seen[0].action, "getConfig");
  assert.equal(seen[1].action, "parseFilename");
  assert.equal(seen[1].filename, "fixture.mp4");
  assert.equal(child.exitCode, 0);
  assert.equal(child.killCalls.length, 0);
});

test("EOF before the body never invokes a handler", async () => {
  const child = fakeChild();
  let handlerCalls = 0;
  const framer = createFramer(() => { handlerCalls += 1; });
  child.stdin.on("data", (chunk) => framer.push(chunk));
  child.stdin.on("end", () => child.finish(0));
  const result = await runCase("disconnect", { spawnHost: () => child, deadlineMs: 1000 });
  assert.deepEqual(result, { ok: true, code: "OK" });
  assert.equal(handlerCalls, 0);
  assert.equal(child.exitCode, 0);
  assert.equal(child.killCalls.length, 0);
});

test("timeout disposes the child and returns TIMEOUT once", async () => {
  const child = fakeChild();
  child.stdin.on("data", () => {});
  const result = await runCase("smoke", { spawnHost: () => child, deadlineMs: 40 });
  assert.deepEqual(result, { ok: false, code: "TIMEOUT" });
  assert.equal(child.killCalls.length, 1);
  child.stdout.write(encodeMessage({
    ok: true, error: null, code: "OK", config: { late: true }, command: [],
  }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(result, { ok: false, code: "TIMEOUT" });
  assert.equal(child.killCalls.length, 1);
});
