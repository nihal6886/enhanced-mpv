"use strict";

// playback-handoff.lua runs inside mpv, which the unit suite must not start.
// These assertions pin the reveal contract that the live launch broke: a page
// that answered the pause has no live position, so the player must offer its
// first ready frame instead of waiting for an advancing time-pos.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..", "..");
const source = fs.readFileSync(
  path.join(ROOT, "mpv-config", "scripts", "script-modules", "playback-handoff.lua"), "utf8");

test("a paused handoff offers its first ready frame, not a live position", () => {
  assert.match(source, /local held = os\.getenv\("ENHANCED_MPV_HANDOFF_PAUSED"\) == "1"/);
  assert.match(source, /if loader or \(held and ready\) or mp\.get_time\(\) >= deadline then/);
  // A page that is still playing keeps the advancing-position offer and the
  // in-place alignment correction.
  assert.match(source, /elseif ready and pts and previous and pts > previous then/);
  assert.match(source, /emit_offer\(\{ stage = "position", position = pts, advancing = true \}\)/);
  // WP-16: under readiness V2 the offer waits for the host approval.
  assert.match(source, /local ready_v2 = os\.getenv\("ENHANCED_MPV_READY_V2"\) == "1"/);
  assert.match(source, /if ready_v2 and not ready_approved then pending_offer = data; return end/);
  assert.match(source, /mp\.register_script_message\("enhanced-mpv-ready-approved"/);
  assert.match(source, /elseif op == "commit" or op == "loader" then/);
  // The reveal itself still comes only from an accepted commit/loader op.
  assert.match(source, /mp\.set_property_native\("window-minimized", false\)/);
  assert.match(source, /mp\.commandv\("script-message", "handoff-reveal"\)/);
});

test("a paused handoff never resumes the browser element or the feeder path", () => {
  assert.doesNotMatch(source, /ENHANCED_MPV_HANDOFF_PAUSED.*mp\.commandv\("set", "pause"/);
  assert.match(source, /local feeder = os\.getenv\("ENHANCED_MPV_HANDOFF_FEEDER"\) == "1"/);
  assert.match(source, /if not feeder then\s*\n\s*mp\.commandv\("seek", tostring\(target\), "absolute\+exact"\)/);
});
