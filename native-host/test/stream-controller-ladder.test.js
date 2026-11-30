"use strict";

// stream-controller.lua runs inside mpv, which the unit suite must not start.
// These assertions pin the ladder guard that the FebBox 389 ms failover broke:
// an end-file with no start-file ever seen is the initial idle state, not a
// rung outcome. Real load failures still advance the ladder, and mpv reports
// them as reason="error" + file_error="loading failed" (reason.error is nil),
// so the failover reason must read file_error first.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..", "..");
const source = fs.readFileSync(
  path.join(ROOT, "mpv-config", "scripts", "stream-controller.lua"), "utf8");

test("ladder ignores end-file until a load has actually started", () => {
  const startFile = source.indexOf('mp.register_event("start-file"');
  const guard = source.indexOf("if not ladder.started then return end");
  const entryIdFallback = source.indexOf("reason.playlist_entry_id");
  assert.ok(startFile > 0, "start-file must mark the ladder as started");
  assert.ok(guard > startFile, "the guard must run inside the ladder end-file handler");
  assert.ok(entryIdFallback > guard, "the guard must run before the entry-id fallback");
  // The guard must not depend on reason.error: mpv leaves it nil for a real
  // load failure (reason="error", file_error="loading failed").
  assert.equal(source.includes("ladder.entry < 0 and not reason.error"), false);
});

test("ladder failover reports the real mpv error, not just no playback", () => {
  assert.match(source, /local failed = reason\.error or reason\.file_error or reason\.reason == "error" or ladder\.pos < 1/);
  assert.match(source, /reason = tostring\(reason\.file_error or reason\.error or reason\.reason or "no playback"\)/);
});
