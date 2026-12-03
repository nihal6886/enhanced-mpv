"use strict";

// Regression lock for F16 and the A4 event-loop leaks: when the host's stdin
// reaches EOF (the browser closed the native-messaging port), no ref'd
// background handle (keepAlive interval, clipboard watch, unref-forgotten
// timers) may keep the event loop alive. The process must exit within 1500 ms.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const path = require("node:path");

test("host exits within 1500 ms after stdin EOF (no ref'd handle leaks)", async () => {
  const hostIndex = path.join(__dirname, "..", "index.js");
  const startedAt = Date.now();
  const child = spawn(process.execPath, [hostIndex], { stdio: ["pipe", "ignore", "ignore"] });
  child.stdin.end(); // EOF: the native-messaging reader should end the process.

  const outcome = await new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      child.kill();
      finish({ timedOut: true, code: null });
    }, 1500);
    child.once("exit", (code) => finish({ timedOut: false, code }));
    child.once("error", (err) => finish({ timedOut: false, code: -1, error: String(err) }));
  });

  const elapsedMs = Date.now() - startedAt;
  assert.ok(!outcome.timedOut,
    "host was still alive 1500 ms after stdin EOF: a ref'd background handle is keeping the loop alive");
  assert.strictEqual(outcome.code, 0, `host should exit 0 after stdin EOF, got ${outcome.code}`);
  assert.ok(elapsedMs < 1500, `host took ${elapsedMs} ms to exit, expected < 1500 ms`);
});
