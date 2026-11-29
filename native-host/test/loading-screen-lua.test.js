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

test("loading-screen paints the canvas with non-FF alpha while armed", () => {
  const index = lines.findIndex((line) => line.includes("\\p1}m 0 0"));
  assert.ok(index > 0, "full-screen canvas event not found");
  const background = lines.slice(Math.max(0, index - 2), index + 1).join("\n");
  assert.ok(lines.some((line) => line.includes("local back = TOKENS.ass.canvas")), "canvas colour not sourced from tokens");
  assert.match(background, /\.\. back/);
  assert.doesNotMatch(background, /\\alpha&HFF&/, "canvas must not be 100% transparent");
  assert.match(background, /string\.format\("%02X", alpha\)/,
    "canvas alpha must follow the loading/fade alpha");
  assert.match(source, /local alpha = fade_started and .* or 0/, "alpha starts opaque (0) while loading");
});

test("loading-screen keeps the reference layout: no 'Preparing video' label", () => {
  assert.doesNotMatch(source, /Preparing video/);
  assert.match(source, /if now - started >= 8 then/);
  assert.match(source, /Taking longer than usual/);
});

test("loading-screen arms on force-window/idle and survives rapid end-file", () => {
  assert.match(source, /local forced_window = .*force-window/);
  assert.match(source, /if forced_window or init_width <= 0 then\s*\n\s*arm_cold\(false\)/);
  const onEndFile = source.slice(source.indexOf("local function on_end_file()"), source.indexOf("local function dimensions()"));
  assert.match(onEndFile, /if cold_armed then/);
  assert.match(onEndFile, /if not visible then arm_cold\(false\) end/);
  assert.match(source, /mp\.observe_property\("vo-configured", "bool"/);
});