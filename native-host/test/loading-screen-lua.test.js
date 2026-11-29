"use strict";

// loading-screen.lua runs inside mpv, which the unit suite must not start.
// These assertions pin the drawing/arming contract that the live bug broke.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const source = fs.readFileSync(
  path.join(__dirname, "..", "..", "mpv-config", "scripts", "loading-screen.lua"), "utf8");
const lines = source.split(/\r?\n/);

test("loading-screen paints the warm off-white canvas with non-FF alpha while armed", () => {
  const index = lines.findIndex((line) => line.includes("\\p1}m 0 0"));
  assert.ok(index > 0, "full-screen canvas event not found");
  const background = lines.slice(Math.max(0, index - 2), index + 1).join("\n");
  assert.match(source, /local CANVAS_HEX = "#EFF3F3"/);
  assert.match(source, /local COUNTER_HEX = "#AFB2AF"/);
  assert.match(source, /local COUNTER_FONT = "Goga"/);
  assert.ok(lines.some((line) => line.includes("local back = CANVAS_ASS")), "canvas colour not sourced from CANVAS_ASS");
  assert.match(background, /\.\. back/);
  assert.doesNotMatch(background, /\\alpha&HFF&/, "canvas must not be 100% transparent");
  assert.match(source, /local alpha_hex = string\.format\("%02X", alpha\)/,
    "ASS alpha must be a two-digit hex byte, not a decimal number");
  assert.match(background, /alpha_hex/, "canvas alpha must follow the loading/fade alpha");
  assert.match(source, /local alpha = fade_started and .* or 0/, "alpha starts opaque (0) while loading");
  // Every painted layer (canvas, stickers, digits) must use the same alpha byte.
  assert.ok((source.match(/alpha&H" \.\. alpha_hex/g) || []).length >= 3,
    "canvas, stickers and digits must share alpha_hex");
  const z = Number((source.match(/overlay\.z = (\d+)/) || [])[1]);
  assert.ok(Number.isFinite(z) && z >= 1000, "loading overlay must render above the z=1000 OSC");
});

test("loading-screen keeps the reference layout: clean minimal canvas and 2-digit odometer", () => {
  assert.doesNotMatch(source, /Preparing video/);
  assert.doesNotMatch(source, /Taking longer than usual/);
  assert.match(source, /CORE\.odometer_roll/);
  assert.match(source, /frac = CORE\.digit_offset\(frac\)/);
  // Exact reference SVG geometry is generated, not hand-approximated.
  assert.match(source, /pcall\(require, "sticker-geometry"\)/);
  assert.match(source, /local REFERENCE_STAGGER = 5 \/ 12/);
  assert.match(source, /local REFERENCE_POP = 0\.2/);
  assert.match(source, /local TRAIL_LERP = 0\.1/);
  assert.match(source, /local TRAIL_THRESHOLD = 80/);
  // Exactly two digit columns, ones first, tens second, drawn from clipped glyphs.
  assert.match(source, /for place = 1, 0, -1 do/);
  assert.match(source, /\\clip\(/);
  assert.doesNotMatch(source, /%%/);
});

test("loading-screen has bounded liveness and a portable frame fallback", () => {
  assert.match(source, /max_visible = 20/, "ceiling defaults to 20 s and is configurable via script-opts");
  assert.match(source, /now >= max_visible_deadline/, "ceiling must fade even when readiness gates are unmet");
  assert.match(source, /ceiling .* reached without a ready frame/, "ceiling must leave a trace");
  assert.match(source, /paused and restarted/, "paused starts must bypass core-idle/paused-for-cache");
  assert.match(source, /reason == "eof"[\s\S]*END_FILE_GRACE/, "terminal end-file must dismiss with a failover grace");
  assert.match(source, /terminal end-file .* without failover/, "terminal dismissal must be traced");
  assert.match(source, /if passes ~= nil then/, "vo-passes gate must distinguish unsupported VOs");
  assert.match(source, /no vo-passes/, "unsupported vo-passes must use the playback-restart fallback");
  assert.match(source, /playback_restart_at = mp\.get_time\(\)/, "restart time gates the fallback");
});

test("loading-screen arms on force-window/idle and survives rapid end-file", () => {
  assert.match(source, /local forced_window = .*force-window/);
  assert.match(source, /if forced_window or init_width <= 0 then\s*\n\s*arm_cold\(false\)/);
  const onEndFile = source.slice(source.indexOf("local function on_end_file(event)"), source.indexOf("local function dimensions()"));
  assert.match(onEndFile, /if cold_armed then/);
  assert.match(onEndFile, /if not visible then arm_cold\(false\) end/);
  assert.match(source, /mp\.observe_property\("vo-configured", "bool"/);
});
