"use strict";

// The window chrome separator is drawn by window-icon.lua, which owns the
// windowed OSD overlay. It must be a single token-driven line and exactly one
// device pixel tall after DPI scaling, never a video margin or uosc padding.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const source = fs.readFileSync(
  path.join(__dirname, "..", "..", "mpv-config", "scripts", "window-icon.lua"),
  "utf8",
);

function separatorSection() {
  const start = source.indexOf("local function separator_color");
  const end = source.indexOf('mp.observe_property("osd-width"', start);
  assert.ok(start >= 0 && end > start, "separator draw section must exist");
  return source.slice(start, end);
}

test("separator reads the chromeSeparator token instead of a raw hex literal", () => {
  const section = separatorSection();
  assert.match(section, /TOKENS\.ass/, "the color must come from the ASS token map");
  assert.match(section, /chromeSeparator/, "the separator token key must be referenced");
  assert.match(section, /TOKENS\.stroke/, "the thickness must come from the stroke token map");
  assert.doesNotMatch(section, /#[0-9a-f]{6}\b/i, "draw code must not hard-code a separator color");
});

test("separator paints one full-width device-pixel rect at the viewport top", () => {
  const section = separatorSection();
  assert.match(section, /\\\\an7\\\\pos\(0,0\)\\\\bord0\\\\shad0\\\\1c&H%s&/,
    "the ASS snippet must be a borderless top-left rect");
  assert.match(section, /m 0 0 l %\.1f 0 l %\.1f %\.4f l 0 %\.4f/,
    "the rect must span the full width and use the computed thickness");
  assert.match(section, /local thickness = separator_thickness\(\) \/ scale/,
    "the token thickness must be divided by display-hidpi-scale");
  assert.match(section, /display-hidpi-scale/);
});

test("separator is hidden in fullscreen", () => {
  const fullscreen = source.indexOf("if fs then");
  const cleared = source.indexOf('hairline.data = ""', fullscreen);
  assert.ok(fullscreen >= 0 && cleared > fullscreen,
    "fullscreen must clear the separator overlay");
});
