"use strict";

// window-icon.lua owns the titlebar hairline overlay. The icon itself is
// applied through WM_SETICON, so there must be exactly one ASS overlay and no
// second outline/stroke pass around the icon or the hairline.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const source = fs.readFileSync(
  path.join(__dirname, "..", "..", "mpv-config", "scripts", "window-icon.lua"),
  "utf8",
);

test("an armed handoff suppresses automatic Windows foreground requests until the ownership commit", () => {
  assert.match(source, /local handoff_hidden = os\.getenv\("ENHANCED_MPV_HANDOFF"\) == "1" or\s+os\.getenv\("ENHANCED_MPV_PRIME"\) == "1"/);
  assert.match(source, /local function reveal_window\(hwnd\)\s+if handoff_hidden or revealed_hwnd == hwnd then return end/);
  assert.match(source, /register_script_message\("handoff-reveal", function\(\)\s+handoff_hidden = false/);
});

test("window icon path never adds a second overlay or outline stroke", () => {
  assert.equal((source.match(/create_osd_overlay/g) || []).length, 1,
    "the hairline must be the only ASS overlay in this script");
  assert.match(source, /WM_SETICON/, "the taskbar/window icon uses WM_SETICON");
  assert.equal(/(?:outline_icon|stroke_icon|icon_quad|draw_icon)/i.test(source), false,
    "no render-time icon outline pass may wrap the bitmap");
  assert.match(source, /\\bord0/, "the hairline itself uses zero ASS border");
  assert.doesNotMatch(source, /\\bord[1-9]/, "no positive ASS border may stroke the line");
});

test("hairline reads the separator token and scales to one device pixel", () => {
  assert.match(source, /design-tokens/, "the overlay must load the shared token module");
  assert.match(source, /chromeSeparator/, "the separator color/thickness comes from tokens");
  assert.match(source, /display-hidpi-scale/, "the overlay must observe DPI scaling");
  assert.match(source, /separator_thickness\(\) \/ scale/,
    "the 1px token thickness must be divided by display-hidpi-scale");
  assert.match(source, /mp\.observe_property\("display-hidpi-scale", "number", hairline_update\)/,
    "a DPI change must repaint the hairline");
});
