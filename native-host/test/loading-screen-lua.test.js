"use strict";

// loading-screen.lua runs inside mpv, which the unit suite must not start.
// These assertions pin the drawing/arming contract that the live bug broke.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawnSync } = require("node:child_process");

const ROOT = path.join(__dirname, "..", "..");
const source = fs.readFileSync(
  path.join(ROOT, "mpv-config", "scripts", "loading-screen.lua"), "utf8");
const assetsLua = fs.readFileSync(
  path.join(ROOT, "mpv-config", "scripts", "script-modules", "sticker-assets.lua"), "utf8");
const lines = source.split(/\r?\n/);

test("browser-owned startup bypasses the curtain through the acknowledged reveal", () => {
  const arm = source.slice(source.indexOf("arm_cold = function(restart)"), source.indexOf('mp.register_event("start-file"'));
  assert.match(arm, /if browser_startup then[\s\S]*?return\s+end\s+cold_armed = true/);
  assert.match(source, /register_script_message\("handoff-reveal", function\(\) browser_startup = false end\)/);
});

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
  assert.match(source, /local function canvas_alpha\(now\)/);
  assert.match(source, /local alpha = canvas_alpha\(now\)/);
  assert.match(source, /return math\.floor\(\(1 - opacity\) \* 255 \+ 0\.5\)/,
    "alpha is 0 (opaque) once the intro fade has finished and no reveal is running");
  assert.match(source, /CORE\.ease_out\(\(now - started\) \/ INTRO_FADE\)/,
    "canvas eases in instead of flashing from black to off-white");
  assert.match(source, /CORE\.ease_out_cubic\(\(now - fade_started\) \/ REVEAL_FADE\)/,
    "canvas fades out with a cubic ease-out over the reveal");
  assert.match(source, /local INTRO_FADE, INTRO_DELAY = 0\.16, 0\.10/, "0.16 s intro fade-in");
  // Every painted layer (canvas, stickers, digits) must use the same alpha byte.
  assert.ok((source.match(/alpha_hex/g) || []).length >= 3,
    "canvas, stickers and digits must share alpha_hex");
  const z = Number((source.match(/overlay\.z = (\d+)/) || [])[1]);
  assert.equal(z, 2000, "loading overlay must render above the z=1000 OSC");
  assert.equal((source.match(/overlay\.z = /g) || []).length, 1,
    "z is set once at creation, not rewritten on every tick");
});

test("loading-screen keeps the reference layout: clean minimal canvas and 2-digit odometer", () => {
  assert.doesNotMatch(source, /Preparing video/);
  assert.doesNotMatch(source, /Taking longer than usual/);
  assert.match(source, /CORE\.column_split\(pos\)/);
  assert.match(source, /CORE\.odometer_target\(shown_progress\)/);
  assert.match(source, /cols\[2\]\.pos = CORE\.tens_position\(cols\[1\]\.pos\)/,
    "tens roll with the ones column, so 49 -> 50 never reads 40");
  assert.match(source, /local x = right - place \* step_x/,
    "ones column is rightmost and tens sits to its left: 47 reads 47, not 74");
  // Pre-rendered BGRA sticker overlays replace the ASS geometry path loop.
  assert.match(source, /pcall\(require, "sticker-assets"\)/);
  assert.doesNotMatch(source, /sticker%-geometry/);
  assert.match(source, /local REFERENCE_STAGGER = 5 \/ 12/);
  assert.doesNotMatch(source, /REFERENCE_POP/, "retire stagger is gone: the tail now retires into the head");
  assert.match(source, /local TRAIL_LERP = 0\.1/);
  assert.match(source, /local TRAIL_THRESHOLD = 80/);
  assert.match(source, /local REFERENCE_FPS = 60/);
  assert.doesNotMatch(source, /TRAIL_CADENCE/, "the fixed 60 Hz cadence is replaced by display pacing");
  assert.match(source, /local count = #stickers/, "all 12 stickers stay in the trail");
  assert.match(source, /mp\.observe_property\("mouse-pos", "native", function\(_, value\) cached_mouse = value end\)/,
    "the real cursor arrives as an observed property, not a per-frame poll");
  assert.match(source, /local mouse = cached_mouse/,
    "tick reads the cached pointer");
  assert.doesNotMatch(source, /mp\.get_property_native\("mouse-pos"\)/,
    "tick must never synchronously poll mouse-pos");
  assert.match(source, /CORE\.idle_path\(now - started, cx, cy, math\.min\(w, h\)\)/,
    "idle/outside cursor falls back to the figure-8 path");
  // Exactly two digit columns, ones first, tens second, drawn from clipped glyphs.
  assert.match(source, /for place = 1, 0, -1 do/);
  assert.match(source, /\\clip\(/);
  assert.doesNotMatch(source, /%%/);
});

test("stage telemetry moves from the canvas pill into the window titlebar", () => {
  // The dark ASS pill painted on the #EFF3F3 canvas is gone: the pill colours,
  // font and draw call must not come back, or the loader paints text twice.
  assert.doesNotMatch(source, /STAGE_INK_ASS/);
  assert.doesNotMatch(source, /STAGE_LIME_ASS/);
  assert.doesNotMatch(source, /STAGE_FONT/);
  assert.doesNotMatch(source, /draw_stage_badge/);
  // …and the same three stages are reported through mpv's window title.
  const core = fs.readFileSync(
    path.join(ROOT, "mpv-config", "scripts", "script-modules", "loading-screen-core.lua"), "utf8");
  assert.match(core, /function M\.stage_title\(raw_status, file_loaded, tracks_ready\)/,
    "stage_title mirrors stage_label for titlebar callers");
  assert.match(core, /function M\.stage_label\(raw_status, file_loaded, tracks_ready\)/,
    "stage_label stays intact for existing callers");
  assert.match(source, /mp\.set_property\("title",/);
  assert.match(source, /local function resolve_base_title\(\)/);
  assert.match(source, /function restore_titlebar\(\)/);
  // The title is refreshed every tick and on every status message...
  assert.match(source, /render_sticker_overlays\(active, #active\)\r?\n {4}update_titlebar_stage\(\)/);
  assert.match(source, /raw_stage_status = tostring\(status or ""\)\r?\n {4}update_titlebar_stage\(\)/);
  // ...and put back on every reveal/teardown path.
  const cleanupBody = source.slice(source.indexOf("local function cleanup()"),
    source.indexOf("local function on_end_file"));
  assert.match(cleanupBody, /restore_titlebar\(\)/, "cleanup restores the title");
  const frameBody = source.slice(source.indexOf("local function frame_arrived()"),
    source.indexOf("local function remove_overlay"));
  assert.match(frameBody, /fade_started = mp\.get_time\(\)\r?\n {8}restore_titlebar\(\)/,
    "reaching a real frame restores the title immediately");
});

test("loading-screen has bounded liveness and a portable frame fallback", () => {
  assert.match(source, /max_visible = 20/, "ceiling defaults to 20 s and is configurable via script-opts");
  assert.match(source, /now >= max_visible_deadline/, "ceiling must fade even when readiness gates are unmet");
  assert.match(source, /ceiling .* reached without a ready frame/, "ceiling must leave a trace");
  assert.match(source, /paused and restarted/, "paused starts must bypass core-idle/paused-for-cache");
  assert.match(source, /reason == "eof"[\s\S]*END_FILE_GRACE/, "terminal end-file must dismiss with a failover grace");
  assert.match(source, /terminal end-file .* without failover/, "terminal dismissal must be traced");
  assert.match(source, /if pass_count ~= nil then/, "vo-passes gate must distinguish unsupported VOs");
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
  assert.match(source, /for id = 23 - count, 22 do/, "adds run bottom id first, newest (rank 1) lands on id 22");
  assert.match(source, /local badge = badges\[23 - id\]/, "rank 1 -> id 22 (top), rank 12 -> id 11");
  assert.match(source, /fmt = "bgra"/);
  assert.match(source, /offset = 0/);
  assert.match(source, /for id = 11, 22 do[\s\S]*name = "overlay-remove"/, "full teardown removes ids 11..22");
  assert.match(source, /for id = 11, 22 - count do\s*\n\s*overlay_hide\(id\)/, "frees run after every add");
  const adds = source.indexOf("for id = 23 - count, 22 do");
  const frees = source.indexOf("for id = 11, 22 - count do");
  assert.ok(adds > 0 && frees > adds, "free ids are released after the adds, never before");
});

test("overlay-add is dirty-state cached per id: only integer x/y/asset/visibility changes are sent", () => {
  assert.match(source, /local overlay_state = \{\}/);
  assert.doesNotMatch(source, /overlay_cache/, "the old per-id cache is replaced");
  assert.match(source, /state and state\.visible and state\.x == x and state\.y == y and state\.asset == asset_index/,
    "an identical (x, y, asset, visible) state must return before any command is issued");
  assert.match(source, /state\.x, state\.y, state\.asset, state\.visible = x, y, asset_index, true/);
  // Exactly one overlay-add call site, and it sits behind that early return.
  assert.equal((source.match(/name = "overlay-add"/g) || []).length, 1, "single overlay-add call site");
  const put = source.slice(source.indexOf("local function overlay_put"), source.indexOf("local function overlay_hide"));
  assert.ok(put.indexOf("return\n    end") < put.indexOf('name = "overlay-add"'), "dirty check precedes overlay-add");
  // Hiding is a one-time remove on the visible -> hidden edge; nothing is parked off-screen.
  assert.doesNotMatch(source, /OFFSCREEN|hide_sticker|-100000/, "no parked off-screen overlay-add");
  const hide = source.slice(source.indexOf("local function overlay_hide"), source.indexOf("local function render_sticker_overlays"));
  assert.match(hide, /if not state or not state\.visible then return end/);
  assert.match(hide, /name = "overlay-remove"/);
  assert.match(hide, /state\.visible = false/);
  // Hysteresis: the emitted pixel comes from CORE.snap and is remembered on the badge.
  assert.match(source, /local x = CORE\.snap\(badge\.x - asset\.w \/ 2, badge\.sx, SETTLE_PX\)/);
  assert.match(source, /local y = CORE\.snap\(badge\.y - asset\.h \/ 2, badge\.sy, SETTLE_PX\)/);
  assert.match(source, /badge\.sx, badge\.sy = x, y/);
});

test("start-file / file-loaded / osd-dimensions never clear or re-upload live overlays", () => {
  const armStart = source.indexOf("arm_cold = function(restart)");
  const armEnd = source.indexOf("local function first_tick()");
  const restartBranch = source.slice(armStart, source.indexOf("    cleanup()\n    cold_armed, visible = true, true", armStart));
  assert.ok(armEnd > armStart && restartBranch.length > 0);
  assert.match(restartBranch, /if visible and restart then/);
  assert.doesNotMatch(restartBranch, /overlay-remove|remove_overlay|cleanup\(|overlay:remove|overlay-add/,
    "a start-file restart while visible must keep the sticker overlays untouched");
  const fileLoaded = source.slice(source.indexOf('mp.register_event("file-loaded"'), source.indexOf('mp.observe_property("track-list"'));
  assert.doesNotMatch(fileLoaded, /overlay|remove/);
  const dims = source.slice(source.indexOf('mp.observe_property("osd-dimensions"'), source.indexOf('mp.observe_property("display-fps"'));
  assert.match(dims, /width, height = CORE\.round\(w\), CORE\.round\(h\)/);
  assert.doesNotMatch(dims, /overlay|remove|update/, "a resize only updates the size; the next tick recomputes positions");
  // The canvas is only re-sent when its content or size changed.
  assert.match(source, /if data ~= last_overlay_data or w ~= last_res_x or h ~= last_res_y then/);
  assert.match(source, /last_overlay_data, last_res_x, last_res_y = nil, nil, nil/, "state resets with overlay:remove()");
});

test("timer is paced to display-fps (60..144 Hz) with measured wall-clock dt", () => {
  const core = fs.readFileSync(
    path.join(ROOT, "mpv-config", "scripts", "script-modules", "loading-screen-core.lua"), "utf8");
  assert.match(source, /mp\.get_property_number\("display-fps"\)/);
  assert.match(source, /CORE\.refresh_rate\(mp\.get_property_number\("display-fps"\), opts\.max_fps\)/);
  assert.match(source, /local function apply_refresh_rate\(\)/);
  assert.match(source, /tick_interval = 1 \/ fps/);
  assert.match(source, /if ticking and timer then timer\.timeout = tick_interval end/,
    "a monitor change retunes the running timer without restarting it");
  assert.match(source, /mp\.add_periodic_timer\(tick_interval, function\(\) tick\(mp\.get_time\(\)\) end\)/);
  assert.match(source, /mp\.observe_property\("display-fps", "number"/);
  assert.match(source, /local dt = CORE\.frame_dt\(now, last_time, 0\.05\)/, "measured dt, clamped to 50 ms");
  assert.match(source, /CORE\.lerp_factor\(TRAIL_LERP, dt, REFERENCE_FPS\)/, "follower is rate-independent");
  assert.match(source, /spawn_sticker\(now - \(steps - k\) \/ REFERENCE_FPS, /);
  assert.match(source, /local READY_POLL = 1 \/ 12/, "readiness probing does not run at display rate");
  assert.match(source, /is_frame_truly_ready\(\)/, "readiness contract is preserved");
  assert.match(source, /local MAX_VISIBLE_SECONDS = clamp\(tonumber\(opts\.max_visible\) or 20, 2, 300\)/);
  assert.match(core, /M\.MIN_FPS, M\.MAX_FPS, M\.FALLBACK_FPS = 60, 144, 60/);
  assert.match(core, /function M\.refresh_rate\(raw, max_fps\)/);
  assert.match(core, /fps ~= fps/, "NaN display-fps falls back to 60 Hz");
  assert.match(core, /function M\.frame_dt\(now, last, max_dt\)/);
});

test("sub-pixel hysteresis: round half-up, 0.35 px deadband, settled springs are pinned", () => {
  const core = fs.readFileSync(
    path.join(ROOT, "mpv-config", "scripts", "script-modules", "loading-screen-core.lua"), "utf8");
  assert.match(core, /function M\.round\(value\)\s*\n\s*return math\.floor\(value \+ 0\.5\)/);
  assert.match(core, /function M\.snap\(value, last, band\)/);
  assert.match(core, /math\.abs\(value - last\) < 0\.5 \+ \(band or 0\)/);
  assert.match(core, /function M\.settle\(position, velocity, target, pos_band, vel_band\)/);
  assert.match(core, /return target, 0, true/);
  assert.match(source, /local SETTLE_PX = 0\.35/);
  assert.match(source, /local SETTLE_VEL = SETTLE_PX \* REFERENCE_FPS/);
  assert.match(source, /b\.x, b\.vx = CORE\.settle\(b\.x, b\.vx, gx, SETTLE_PX, SETTLE_VEL\)/);
  assert.match(source, /b\.y, b\.vy = CORE\.settle\(b\.y, b\.vy, gy, SETTLE_PX, SETTLE_VEL\)/);
  const enter = source.slice(source.indexOf('if phase == "enter" then\n            -- The enter target is fixed'));
  assert.ok(enter.indexOf("CORE.settle(b.x") < enter.indexOf('if phase == "retire" then'),
    "only the fixed-target enter phase is pinned; retire and exit chase moving targets");
  assert.match(source, /SETTLE_PX \/ digit_px, SETTLE_VEL \/ digit_px/, "odometer deadband is 0.35 px in digit units");
  assert.match(source, /CORE\.round\(y - frac \* h\)/, "digit rows round half-up instead of flooring");
  assert.match(source, /local ODO_ONES = \{ omega = 22, zeta = 0\.9 \}/);
});

test("tick stays split so it fits LuaJIT's 60-upvalue limit", () => {
  assert.match(source, /local function step_badges\(now, dt, w, h, cx, cy, count, idle\)/);
  assert.match(source, /local function update_counter\(now, dt, scale\)/);
  assert.match(source, /local active = step_badges\(now, dt, w, h, cx, cy, count, idle\)/);
  assert.match(source, /update_counter\(now, dt, scale\)/);
  assert.ok(source.indexOf("local function step_badges") < source.indexOf("local function tick(now)"));
  assert.ok(source.indexOf("local function update_counter") < source.indexOf("local function tick(now)"));
});

test("loader trail physics: fixed-origin walk, velocity-born badges, spring phases", () => {
  const core = fs.readFileSync(
    path.join(ROOT, "mpv-config", "scripts", "script-modules", "loading-screen-core.lua"), "utf8");
  assert.match(source, /local TRAIL_LERP = 0\.1/);
  assert.match(source, /local TRAIL_THRESHOLD = 80/);
  assert.match(source, /local TRAIL_REF_HEIGHT = 760/);
  assert.match(source, /local TRAIL_MAX_PER_TICK = 4/);
  assert.match(source, /CORE\.lerp_factor\(TRAIL_LERP, dt, REFERENCE_FPS\)/);
  assert.match(source, /local spacing = TRAIL_THRESHOLD \* clamp\(math\.min\(w, h\) \/ TRAIL_REF_HEIGHT, 0\.75, 1\.5\)/);
  assert.match(source, /local function spawn_sticker\(born, from_x, from_y, to_x, to_y, vx, vy\)/);
  // Regression: stepping from the UPDATED last_spawn while scaling dx compounded
  // (2 steps landed 50% past the pointer, 4 steps 150% past, a stall diverged).
  assert.match(source, /local origin_x, origin_y = last_spawn_x, last_spawn_y/, "walk from a fixed origin");
  assert.match(source, /local px, py = origin_x \+ dx \* ratio, origin_y \+ dy \* ratio/);
  assert.doesNotMatch(source, /last_spawn_x \+ dx \* ratio/, "compounding spawn walk must not return");
  assert.match(source, /local steps = math\.min\(TRAIL_MAX_PER_TICK, math\.floor\(distance \/ spacing\)\)/);
  assert.match(source, /spawn_sticker\(now - \(steps - k\) \/ REFERENCE_FPS, cache_x, cache_y, px, py, birth_vx, birth_vy\)/);
  // Badge x/y are CENTRES; render_sticker_overlays subtracts half the bitmap once.
  // (Subtracting half at spawn as well offset every badge half a sticker up-left.)
  assert.match(source, /b\.x, b\.y = from_x, from_y/);
  assert.doesNotMatch(source, /(?:from|to)_[xy] - half_[wh]/, "badges must not be offset by half a bitmap twice");
  // One spring per phase, newest first, no ease-to-spring hand-off.
  assert.match(source, /CORE\.spring_step\(b\.x, b\.vx, gx, dt, omega, zeta\)/);
  assert.match(source, /CORE\.spring_step\(b\.y, b\.vy, gy, dt, omega, zeta\)/);
  assert.match(source, /local phase = "enter"/);
  assert.match(source, /phase = "retire"/);
  assert.match(source, /phase = "exit"/);
  assert.match(source, /b\.zeta = math\.min\(1, ENTER_ZETA \+ \(1 - ENTER_ZETA\) \* travel \/ ENTER_ZETA_SPAN\)/,
    "long throws are damped harder so they do not overshoot the pointer");
  assert.match(source, /limit_vector\(/);
  assert.match(source, /z_index = z_index \+ 1/);
  assert.match(source, /img_position = img_position < 12 and img_position \+ 1 or 1/);
  assert.match(source, /INTRO_DELAY \+ intro_spawned \* REFERENCE_STAGGER/);
  assert.match(source, /local TRAIL_LIFETIME = 1\.2/);
  assert.match(source, /table\.sort\(live, function\(a, b\) return a\.spawn_order > b\.spawn_order end\)/);
  assert.match(source, /render_sticker_overlays\(active, #active\)/);
  assert.match(core, /function M\.spring_step\(position, velocity, target, dt, omega, zeta\)/);
  assert.match(core, /function M\.spring\(position, velocity, target, dt\)/, "legacy follower API is kept");
  assert.match(core, /function M\.lerp_factor\(per_frame, dt, fps\)/);
  assert.match(core, /function M\.ease_power1_in_out\(t\)/);
  assert.doesNotMatch(source, /push_trajectory|by_delay|TRAIL_HISTORY/);
  assert.doesNotMatch(source, /TRAIL_ENTRY|TRAIL_SETTLE/, "the ease-then-spring entry is replaced by one spring");
});

test("pointer target blends from the idle path instead of switching", () => {
  assert.match(source, /local blend_goal = idle and 0 or 1/);
  assert.match(source, /mouse_blend = mouse_blend \+ \(blend_goal - mouse_blend\) \* \(1 - math\.exp\(-dt \/ tau\)\)/);
  assert.match(source, /tx = tx \+ \(mouse_x - tx\) \* mouse_blend/);
  assert.doesNotMatch(source, /if not idle then tx, ty = mouse_x, mouse_y end/, "no hard target switch");
});

test("expired badges retire into the head; reveal flings them off-screen", () => {
  assert.match(source, /gx, gy = head and head\.x or cache_x, head and head\.y or cache_y/,
    "retiring badges are pulled into the newest live badge (or the follower)");
  assert.match(source, /local function begin_reveal\(live, cx, cy, w, h\)/);
  assert.match(source, /if fade_started and not reveal_pinned then\s*\n\s*begin_reveal\(live, cx, cy, w, h\)\s*\n\s*reveal_pinned = true\s*\n\s*end/,
    "the reveal choreography is pinned on its first frame");
  assert.match(source, /b\.exit_at = fade_started \+ \(rank - 1\) \* EXIT_STAGGER/, "newest leaves first");
  assert.match(source, /if fade_started and now - fade_started >= REVEAL_TOTAL then cleanup\(\); return end/);
  assert.match(source, /if not fade_started then\s*\n\s*if intro_spawned < count/,
    "no new badges may pop in while the reveal is running");
  assert.match(source, /reveal = 0\.25/);
  assert.match(source, /local REVEAL_TOTAL = clamp\(tonumber\(opts\.reveal\) or 0\.25, 0\.15, 2\)/);
  assert.match(source, /local CURTAIN_LIFT = 0\.22/, "the curtain lift is brief but eased");
  assert.match(source, /local REVEAL_FADE = math\.min\(REVEAL_TOTAL, 0\.25\)/,
    "the canvas dissolve completes with the 250 ms sticker exit");
  assert.match(source, /local EXIT_OMEGA, EXIT_STAGGER = 14, 0\.008/, "peel clears every badge inside REVEAL_TOTAL");
});

test("a fully transparent reveal stops rebuilding ASS canvas bytes", () => {
  assert.match(source, /if fade_started and alpha >= 255 then/);
  const skip = source.slice(source.indexOf("if fade_started and alpha >= 255 then"),
    source.indexOf("local alpha_hex ="));
  assert.match(skip, /render_sticker_overlays\(active, #active\)/,
    "BGRA stickers keep gliding after the canvas is invisible");
  assert.match(skip, /update_titlebar_stage\(\)/);
  assert.match(skip, /return/, "the ASS canvas/odometer build and overlay:update are skipped");
});

test("counter tracks cache and renderer state before the first-frame sprint", () => {
  const core = fs.readFileSync(
    path.join(ROOT, "mpv-config", "scripts", "script-modules", "loading-screen-core.lua"), "utf8");
  assert.match(source, /local PROGRESS_SPRINT_GAIN, PROGRESS_SPRINT_MAX = 24, 600/,
    "the odometer reaches 99 during the shorter reveal");
  assert.match(source, /mp\.observe_property\("demuxer-cache-duration", "number", function\(_, value\)\s*\n\s*cached_demuxer_duration = tonumber\(value\) or 0/,
    "cache duration arrives through an observer");
  assert.match(source, /mp\.observe_property\("video-out-params", "native"/);
  assert.match(source, /mp\.observe_property\("vo-passes", "native"/);
  const counterBody = source.slice(source.indexOf("local function update_counter"),
    source.indexOf("local function tick"));
  assert.match(counterBody, /local cache = cached_demuxer_duration/);
  assert.doesNotMatch(counterBody, /get_property_number/, "the hot counter tick never polls a property");
  assert.match(counterBody, /CORE\.buffer_progress\(/);
  assert.match(counterBody, /CORE\.creep\(target_progress, now - target_changed_at, 2\)/,
    "creep is capped at two points and only used before real buffer progress");
  assert.match(source, /CORE\.frame_advancing\(restarted, vf_fps, cached_rendered_passes\)/);
  assert.match(source, /CORE\.network_buffer_ready\(/);
  assert.match(source, /CORE\.progress_ease\(shown_progress, goal, dt\)/);
  assert.match(source, /CORE\.progress_ease\(shown_progress, 99, dt, PROGRESS_SPRINT_GAIN, PROGRESS_SPRINT_MAX\)/);
  assert.doesNotMatch(source, /if current_frame_ready then shown_progress = 99 end/, "no instant snap to 99");
  assert.match(source, /if file_loaded then set_progress\(32\) end/);
  assert.match(source, /if tracks_ready then set_progress\(55\) end/);
  assert.doesNotMatch(counterBody, /cache >= 2|set_progress\(78\)/,
    "there is no unreachable two-second cache milestone");
  assert.match(core, /function M\.creep\(target, waited, max_points\)/);
  assert.match(core, /function M\.buffer_progress\(cache_seconds, target_seconds/);
  assert.match(core, /function M\.frame_advancing\(restarted, vf_fps, rendered_passes\)/);
  assert.match(core, /function M\.network_buffer_ready\(cache_seconds/);
  assert.match(core, /function M\.tens_position\(ones_pos\)/);
  assert.match(core, /function M\.progress\(shown, target, dt\)/, "legacy progress API is kept");
});

test("cache and reveal state reset on cleanup and start-file", () => {
  const cleanupBody = source.slice(source.indexOf("local function cleanup()"),
    source.indexOf("local function on_end_file"));
  assert.match(cleanupBody, /cached_demuxer_duration = 0/);
  assert.match(cleanupBody, /cached_video_configured, cached_rendered_passes = false, false/);
  assert.match(cleanupBody, /reveal_pinned = false/);
  const startBody = source.slice(source.indexOf('mp.register_event("start-file"'),
    source.indexOf('mp.register_event("file-loaded"'));
  assert.match(startBody, /cached_demuxer_duration = 0/);
  assert.match(startBody, /cached_video_configured, cached_rendered_passes = false, false/);
});

test("a failover during the reveal restores the whole scene", () => {
  assert.match(source, /local was_revealing = fade_started ~= nil/);
  assert.match(source, /if was_revealing then[\s\S]*reset_trail\(cx, cy\)[\s\S]*reset_progress\(4\)/);
});

test("no drop shadows are painted behind the stickers", () => {
  const core = fs.readFileSync(
    path.join(ROOT, "mpv-config", "scripts", "script-modules", "loading-screen-core.lua"), "utf8");
  assert.doesNotMatch(source, /shadow_cache|draw_shadows|SHADOW_DX|shadow_path|H000000/);
  assert.doesNotMatch(core, /shadow_path|ease_power3_out/);
  const render = source.slice(source.indexOf("local alpha = canvas_alpha"), source.indexOf("overlay:update()"));
  assert.match(render, /render_sticker_overlays\(active, #active\)/);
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

test("every CORE.* helper the loader calls exists in loading-screen-core.lua", () => {
  // The loader requires this module at startup; a missing field would crash
  // the first tick with "attempt to call a field (a nil value)" instead of
  // painting the overlay, so the two files must stay API-compatible.
  const core = fs.readFileSync(
    path.join(ROOT, "mpv-config", "scripts", "script-modules", "loading-screen-core.lua"), "utf8");
  const used = new Set([...source.matchAll(/CORE\.([a-z_0-9]+)/g)].map((m) => m[1]));
  assert.ok(used.size > 0, "the loader must reference CORE helpers");
  for (const name of used) {
    assert.match(core, new RegExp(`function M\\.${name}\\b`),
      `loading-screen-core.lua must define M.${name} (used as CORE.${name})`);
  }
  // The pointer-velocity and micro-stage helpers are called every tick; pin
  // them explicitly so a rename on either side is caught even if the loader
  // stopped matching the generic pattern.
  for (const name of ["smooth_velocity", "predict_target", "stage_title"]) {
    assert.ok(used.has(name), `loading-screen.lua must still call CORE.${name}`);
  }
});

test("tick defaults to 144 Hz without pre-load upload rationing", () => {
  assert.match(source, /max_fps = 144 \}/, "tick ceiling defaults to 144 Hz");
  assert.doesNotMatch(source, /INIT_SNAP_BAND|MOVE_BUDGET_INIT|flush_queued/,
    "pre-load upload rationing and 2 px snap band are removed");
  assert.equal((source.match(/name = "overlay-add"/g) || []).length, 1, "still a single overlay-add call site");
});

test("readiness is polled at 12 Hz and reads playback flags from observers", () => {
  const ready = source.slice(source.indexOf("local function is_frame_truly_ready()"),
    source.indexOf("local function frame_arrived()"));
  assert.ok(ready.length > 0);
  for (const name of ["pause", "core-idle", "paused-for-cache", "seeking"]) {
    assert.doesNotMatch(ready, new RegExp(`get_property_native\\("${name}"\\)`),
      `${name} must come from its observer, not a poll`);
    assert.match(source, new RegExp(`mp\\.observe_property\\("${name}", "bool"`));
  }
  assert.match(ready, /cached_core_idle ~= false/, "an unknown core-idle still reads as not ready");
  assert.match(source, /cached_core_idle = value\r?\n\s+if value == false then frame_arrived\(\) end/,
    "core-idle turning false re-checks readiness at once, so the slower poll adds no latency");
});

test("snappy spring phases and pointer_target upvalue split stay intact", () => {
  assert.doesNotMatch(source, /RETIRE_BLEND|EXIT_SOFT|EXIT_RAMP|ARC_MAX_RAD/);
  assert.match(source, /local progress = CORE\.ease_out_cubic\(clamp\(\(now - fade_started\) \/ CURTAIN_LIFT, 0, 1\)\)/);
  assert.match(source, /local function pointer_target\(now, dt, inv_dt, w, h, cx, cy\)/,
    "pointer handling stays out of tick() to keep it under LuaJIT's 60-upvalue limit");
  assert.ok(source.indexOf("local function pointer_target") < source.indexOf("local function tick(now)"));
});

function findLua() {
  for (const candidate of [process.env.LUA_BIN, "luajit", "lua"].filter(Boolean)) {
    const probe = spawnSync(candidate, ["-v"], { encoding: "utf8" });
    if (probe.status === 0) return candidate;
  }
  return null;
}

const LUA_HARNESS = `
local scripts, modules = arg[1], arg[2]
for _, file in ipairs({ scripts .. "/loading-screen.lua", modules .. "/loading-screen-core.lua" }) do
  local chunk, err = loadfile(file)
  if not chunk then io.stderr:write("COMPILE FAIL " .. tostring(err) .. "\\n") os.exit(1) end
end
package.path = modules .. "/?.lua;" .. package.path
local core = require("loading-screen-core")
assert(core.stage_title("TRYING BACKUP SOURCE", true, true) == "Trying another source...")
assert(core.stage_title("NO WORKING STREAMS", false, false) == "Return to browser")
local span, cx, cy = 720, 640, 360
local px, py = core.idle_path(0, cx, cy, span)
local worst = 0
for i = 1, 600 * 60 do
  local x, y = core.idle_path(i / 60, cx, cy, span)
  assert(math.abs(x - cx) < span * 0.45 and math.abs(y - cy) < span * 0.45, "idle path stays near the centre")
  worst = math.max(worst, math.sqrt((x - px) ^ 2 + (y - py) ^ 2))
  px, py = x, y
end
assert(worst < 6, "idle path moves under 6 px per 60 Hz frame, got " .. worst)
    assert(core.frame_advancing(false, 24, true) == false, "restart is required to confirm advancing frames")
    assert(core.frame_advancing(true, 0, true), "rendered VO passes confirm advancing frames")
    assert(core.frame_advancing(true, 24, false), "estimated VF FPS confirms advancing frames")
    assert(core.buffer_progress(0, 0.30, false, false, false) == 55, "buffer progress starts at 55")
    assert(core.buffer_progress(0.15, 0.30, false, false, false) == 70, "half buffer maps to 70")
    assert(core.buffer_progress(0.30, 0.30, true, true, true) == 95, "buffer and renderer readiness cap at 95")
    assert(core.buffer_progress(2, 0.30, true, true, true) == 95, "buffer progress is capped at 95")
    assert(core.progress_ease(55, 70, 1 / 60) > 55, "display progress moves smoothly")
    assert(core.progress_ease(55, 70, 1 / 60) < 70, "display progress does not jump to its goal")
    assert(not core.network_buffer_ready(0.29, 120, 100, false, true, 0.30), "VOD waits for the shallow target")
    assert(core.network_buffer_ready(0.30, 120, 100, false, true, 0.30), "advancing VOD reveals at the shallow target")
    assert(not core.network_buffer_ready(1.49, 120, 100, false, false, 0.30), "slow VOD keeps its deeper fallback")
    assert(core.network_buffer_ready(1.5, 120, 100, false, false, 0.30), "slow VOD can pass the fallback")
    assert(not core.network_buffer_ready(0.49, 0, 0, false, true, 0.30), "live streams keep the 0.5 s floor")
    assert(core.network_buffer_ready(0.5, 0, 0, false, true, 0.30), "live streams pass at the existing floor")
    assert(core.creep(55, 100, 2) <= 57, "fallback creep stays gentle")
print("LOADER_LUA_OK")
`;

test("loading-screen.lua compiles under the available Lua and the new core helpers behave", (t) => {
  const lua = findLua();
  if (!lua) {
    t.skip("no Lua interpreter found (set LUA_BIN to run this test)");
    return;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "loader-lua-"));
  const file = path.join(dir, "harness.lua");
  fs.writeFileSync(file, LUA_HARNESS);
  const scripts = path.join(ROOT, "mpv-config", "scripts");
  const run = spawnSync(lua, [file, scripts, path.join(scripts, "script-modules")], { encoding: "utf8" });
  fs.rmSync(dir, { recursive: true, force: true });
  assert.equal(run.status, 0, `${run.stderr}${run.stdout}`);
  assert.match(run.stdout, /LOADER_LUA_OK/);
});

const LUA_TITLE_HARNESS = `
local scripts, modules = arg[1], arg[2]
package.path = modules .. "/?.lua;" .. package.path
local values = { title = "Literal window title", filename = "episode.m3u8" }
local events, messages = {}, {}
local function noop() end
local timer = { kill = noop }
package.loaded["mp"] = {
    get_property = function(name, default) return values[name] or default end,
    get_property_number = function(_, default) return default end,
    set_property = function(name, value) values[name] = value end,
    command_native = noop,
    create_osd_overlay = function() return { remove = noop } end,
    find_config_file = function() return "fake-asset" end,
    get_time = function() return 1 end,
    get_osd_size = function() return 640, 360 end,
    add_timeout = function() return timer end,
    observe_property = noop,
    register_event = function(name, fn) events[name] = fn end,
    register_script_message = function(name, fn) messages[name] = fn end,
}
package.loaded["mp.options"] = { read_options = noop }
package.loaded["mp.msg"] = { warn = noop, error = error, verbose = noop, info = noop }
assert(loadfile(scripts .. "/loading-screen.lua"))()
local start = events["start-file"]
local loaded = events["file-loaded"]
local hint = messages["enhanced-mpv-loading"]
local status = messages["loading-screen-status"]
local function has_prefix(prefix)
    assert(values.title:sub(1, #prefix) == prefix, values.title)
end
start({ playlist_entry_id = 1 })
hint("Episode One", "1")
values["media-title"] = "episode.m3u8"
loaded()
status("buffering")
has_prefix("Episode One \\194\\183 ")
assert(values.title:lower():find("buffer", 1, true), values.title)
status("")
assert(values.title:find("Episode One", 1, true))
events["shutdown"]()
assert(values.title == "Literal window title", values.title)
values.title = "\${media-title}"
hint("Queued $ episode", "3")
start({ playlist_entry_id = 2 })
hint("Stale episode", "1")
has_prefix("Enhanced MPV \\194\\183 ")
start({ playlist_entry_id = 3 })
has_prefix("Queued $$ episode \\194\\183 ")
events["shutdown"]()
assert(values.title == "\${media-title}", values.title)
`;

test("loader binds a title hint to its playlist entry and restores the exact window title", (t) => {
  const lua = findLua();
  if (!lua) return t.skip("no Lua interpreter found (set LUA_BIN to run this test)");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "loader-title-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "harness.lua");
  fs.writeFileSync(file, LUA_TITLE_HARNESS);
  const scripts = path.join(ROOT, "mpv-config", "scripts");
  const run = spawnSync(lua, [file, scripts, path.join(scripts, "script-modules")], { encoding: "utf8", timeout: 5000 });
  assert.equal(run.status, 0, `${run.stderr}${run.stdout}`);
});
