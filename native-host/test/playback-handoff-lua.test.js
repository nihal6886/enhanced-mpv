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

test("return begin captures pause, time, rate, mute and volume, then pauses once", () => {
  // WP-22: an actively seeking entry is rejected before anything is captured
  // or paused; the capture itself is atomic with the single pause.
  assert.match(source, /if not pts or pts < 0 or mp\.get_property_native\("seeking"\) then return end/);
  assert.match(source, /returning, was_paused = true, mp\.get_property_native\("pause"\)/);
  assert.match(source, /was_muted = mp\.get_property_native\("mute"\)/);
  assert.match(source, /was_volume = mp\.get_property_number\("volume"\)/);
  assert.match(source, /local rate = mp\.get_property_number\("speed", 1\)/);
});

test("the Lua return watchdog restores the captured pause at five seconds", () => {
  assert.match(source, /return_timer = mp\.add_timeout\(5, function\(\)/);
  assert.match(source, /mp\.set_property_native\("pause", was_paused\)/);
  assert.match(source, /elseif op == "returnFailed" then/);
});

test("returnAccepted verifies the paused entry, emits return-accepted, then quits", () => {
  assert.match(source, /elseif op == "returnAccepted" then/);
  assert.match(source, /if mp\.get_property_native\("pause"\) then/);
  assert.match(source, /emit\("return-accepted", \{ epoch = generation, entryId = entry \}\)/);
  assert.match(source, /mp\.commandv\("quit"\)/);
});

test("a paused handoff never resumes the browser element or the feeder path", () => {
  assert.doesNotMatch(source, /ENHANCED_MPV_HANDOFF_PAUSED.*mp\.commandv\("set", "pause"/);
  assert.match(source, /local feeder = os\.getenv\("ENHANCED_MPV_HANDOFF_FEEDER"\) == "1"/);
  assert.match(source, /if not feeder then\s*\n\s*mp\.commandv\("seek", tostring\(target\), "absolute\+exact"\)/);
});
