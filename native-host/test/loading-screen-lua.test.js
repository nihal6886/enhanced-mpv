"use strict";

// loading-screen.lua runs inside mpv, which the unit suite must not start.
// These assertions pin the drawing/arming contract that the live bug broke.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..", "..");
const source = fs.readFileSync(
  path.join(ROOT, "mpv-config", "scripts", "loading-screen.lua"), "utf8");
const assetsLua = fs.readFileSync(
  path.join(ROOT, "mpv-config", "scripts", "script-modules", "sticker-assets.lua"), "utf8");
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
  assert.ok((source.match(/alpha_hex/g) || []).length >= 3,
    "canvas, stickers and digits must share alpha_hex");
  const z = Number((source.match(/overlay\.z = (\d+)/) || [])[1]);
  assert.ok(Number.isFinite(z) && z >= 1000, "loading overlay must render above the z=1000 OSC");
});

test("loading-screen keeps the reference layout: clean minimal canvas and 2-digit odometer", () => {
  assert.doesNotMatch(source, /Preparing video/);
  assert.doesNotMatch(source, /Taking longer than usual/);
  assert.match(source, /CORE\.odometer_roll/);
  assert.match(source, /frac = CORE\.digit_offset\(frac\)/);
  // Pre-rendered BGRA sticker overlays replace the ASS geometry path loop.
  assert.match(source, /pcall\(require, "sticker-assets"\)/);
  assert.doesNotMatch(source, /sticker%-geometry/);
  assert.match(source, /local REFERENCE_STAGGER = 5 \/ 12/);
  assert.match(source, /local REFERENCE_POP = 0\.2/);
  assert.match(source, /local TRAIL_LERP = 0\.1/);
  assert.match(source, /local TRAIL_THRESHOLD = 80/);
  assert.match(source, /local TRAIL_CADENCE = 1 \/ 60/);
  assert.match(source, /local count = #stickers/, "all 12 stickers stay in the trail");
  assert.match(source, /local mouse = mp\.get_property_native\("mouse-pos"\)/,
    "the real cursor is polled every frame, not only at high tier");
  assert.match(source, /tx = cx \+ math\.min\(w, h\) \* 0\.34 \* math\.sin\(angle\)/,
    "idle/outside cursor falls back to a Lissajous path");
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

test("sticker assets: 12 pre-rendered BGRA overlays", () => {
  const entries = [...assetsLua.matchAll(
    /\{ id = (\d+), file = "([^"]+)", w = (\d+), h = (\d+), stride = (\d+) \}/g)];
  assert.equal(entries.length, 12);
  entries.forEach((m, idx) => {
    const [, id, file, w, h, stride] = m;
    assert.equal(Number(id), idx + 1); // DOM order 1..12
    assert.equal(Number(stride), Number(w) * 4);
    const abs = path.join(ROOT, "mpv-config", file);
    assert.equal(fs.statSync(abs).size, Number(w) * Number(h) * 4);
    const longest = Math.max(Number(w), Number(h));
    assert.ok(longest >= 210 && longest <= 212,
      "finished sticker must be 210..212 px (TARGET + PAD)");
  });
});

test("stickers render via overlay-add in DOM stacking order", () => {
  assert.match(source, /name = "overlay-add"/);
  assert.match(source, /id = 10 \+ \(13 - i\)/); // sticker 1 -> id 22 on top
  assert.match(source, /fmt = "bgra"/);
  assert.match(source, /offset = 0/);
  assert.match(source, /for id = 11, 22 do/); // removed in remove_overlay
  assert.match(source, /name = "overlay-remove"/);
});

test("reference cursor tracker: 0.1 lerp, 80 px spawn, newest-on-top ring buffer", () => {
  assert.match(source, /local TRAIL_LERP = 0\.1/);
  assert.match(source, /local TRAIL_THRESHOLD = 80/);
  assert.match(source, /CORE\.lerp_factor\(TRAIL_LERP, dt, 1 \/ TRAIL_CADENCE\)/);
  assert.match(source, /local function spawn_sticker\(now, from_x, from_y, to_x, to_y\)/);
  assert.match(source, /z_index = z_index \+ 1/);
  assert.match(source, /img_position = img_position < 12 and img_position \+ 1 or 1/);
  assert.match(source, /math\.sqrt\(dx \* dx \+ dy \* dy\) > TRAIL_THRESHOLD/);
  assert.match(source, /intro_spawned \* REFERENCE_STAGGER/);
  assert.match(source, /CORE\.ease_power1_in_out/);
  assert.match(source, /CORE\.ease_power3_out/);
  assert.match(source, /local TRAIL_LIFETIME = 1\.2/);
  assert.match(source, /TRAIL_LIFETIME \+ REFERENCE_POP/);
  assert.match(source, /table\.sort\(active, function\(a, b\) return a\.spawn_order > b\.spawn_order end\)/);
  assert.doesNotMatch(source, /push_trajectory|by_delay|head\.vx|TRAIL_HISTORY/,
    "the v1.2.0 spring chain must be replaced by the exact reference tracker");
});

test("soft drop shadows sit on the ASS canvas beneath the sticker bitmaps", () => {
  const core = fs.readFileSync(
    path.join(ROOT, "mpv-config", "scripts", "script-modules", "loading-screen-core.lua"), "utf8");
  assert.match(source, /local SHADOW_DX, SHADOW_DY = 5, 8/);
  assert.match(source, /local function draw_shadows\(out, badges, now, alpha\)/);
  assert.match(source, /CORE\.shadow_path\(/);
  assert.match(source, /H000000&\\\\alpha&H%s&\\\\p1/);
  assert.match(core, /function M\.shadow_path\(cx, cy, rx, ry\)/);
  assert.match(core, /function M\.lerp_factor\(per_frame, dt, fps\)/);
  assert.match(core, /function M\.ease_power1_in_out\(t\)/);
  assert.match(core, /function M\.ease_power3_out\(t\)/);
  const render = source.slice(source.indexOf("local alpha = fade_started"), source.indexOf("overlay:update()"));
  assert.match(render, /draw_shadows\(out, active, now, alpha\)/);
  assert.ok(render.indexOf("draw_shadows") < render.indexOf("render_sticker_overlays"),
    "shadows must be painted before the sticker overlays are stacked");
  assert.match(render, /render_sticker_overlays\(active, #active\)/);
});

test("shadows are removed with stickers on remove_overlay and cleanup", () => {
  const removals = source.match(/for k in pairs\(shadow_cache\) do shadow_cache\[k\] = nil end/g) || [];
  assert.ok(removals.length >= 3, "shadow cache must be cleared on render, remove_overlay and cleanup");
  const removeOverlay = source.slice(source.indexOf("local function remove_overlay()"), source.indexOf("local function cleanup()"));
  assert.match(removeOverlay, /for k in pairs\(shadow_cache\)/);
  const cleanup = source.slice(source.indexOf("local function cleanup()"), source.indexOf("local function on_end_file"));
  assert.match(cleanup, /for k in pairs\(shadow_cache\)/);
  assert.match(source, /local shadow_cache = \{\}/);
});

test("odometer paints two-tone clipped digits directly on the canvas", () => {
  assert.match(source, /local DIGIT_LIT = COUNTER_ASS/);
  assert.match(source, /local DIGIT_DARK = "8F928E"/);
  assert.doesNotMatch(source, /969996/, "no gray slot backdrop behind the digits");
  assert.doesNotMatch(source, /slot_rect/, "no recessed slot geometry");
  assert.match(source, /local strips = \{/);
  assert.match(source, /\\clip\(/);
  assert.match(source, /\\fn%s/); // COUNTER_FONT = Goga
});
