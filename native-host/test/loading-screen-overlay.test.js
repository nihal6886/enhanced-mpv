"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const SOURCE = fs.readFileSync(
  path.join(__dirname, "..", "..", "mpv-config", "scripts", "loading-screen.lua"), "utf8");

function section(startMarker, endMarker) {
  const start = SOURCE.indexOf(startMarker);
  assert.notEqual(start, -1, startMarker + " not found");
  const end = SOURCE.indexOf(endMarker, start);
  assert.notEqual(end, -1, endMarker + " not found");
  return SOURCE.slice(start, end);
}

describe("loading screen sticker overlays", () => {
  it("sets the canvas z-index once, above the OSC, at creation", () => {
    const create = section("local overlay = mp.create_osd_overlay", "local timer");
    assert.match(create, /overlay\.z = 2000/);
    assert.equal((SOURCE.match(/overlay\.z = /g) || []).length, 1,
      "z belongs to the overlay object, not to a per-tick update");
  });

  it("only sends overlay-add when an id's integer state changes", () => {
    const put = section("local function overlay_put", "local function overlay_hide");
    const earlyReturn = put.indexOf("state.visible and state.x == x and state.y == y and state.asset == asset_index");
    assert.ok(earlyReturn > 0, "unchanged ids must be skipped");
    assert.ok(earlyReturn < put.indexOf('name = "overlay-add"'), "dirty check precedes the upload");
    // Each overlay-add re-reads the .bgra and re-uploads the texture.
    assert.equal((SOURCE.match(/name = "overlay-add"/g) || []).length, 1, "single overlay-add call site");
    assert.equal(put.includes("overlay-remove"), false);
  });

  it("removes a hidden slot once instead of parking it off-screen", () => {
    const hide = section("local function overlay_hide", "local function render_sticker_overlays");
    assert.match(hide, /name = "overlay-remove"/);
    assert.equal(hide.includes("overlay-add"), false);
    assert.match(hide, /if not state or not state\.visible then return end/,
      "only the visible -> hidden transition issues a command");
    assert.match(hide, /state\.visible = false/);
    assert.equal(/OFFSCREEN|-100000/.test(SOURCE), false, "a parked id is no longer used");
  });

  it("adds bottom id first and frees unused ids after every add", () => {
    const render = section("local function render_sticker_overlays", "local function vo_passes_count");
    const addLoop = render.indexOf("for id = 23 - count, 22 do");
    const freeLoop = render.indexOf("for id = 11, 22 - count do");
    assert.ok(addLoop > 0, "adds walk ids upwards: 23 - count first");
    assert.ok(freeLoop > addLoop, "frees run last, or a shifted ring blanks a sticker for a frame");
    // A spawn/retirement shifts ids down, so id k must be filled before the
    // slot it takes is emptied; no remove may run inside the add loop.
    const addBody = render.slice(addLoop, freeLoop);
    assert.equal(addBody.includes("overlay-remove"), false);
    assert.match(addBody, /overlay_put\(id, badge\.asset, x, y\)/);
  });

  it("renders only the canvas backdrop and the 2-digit odometer, with no stage pill", () => {
    const tick = section("    local out = draw_buffer", "    -- Skip the update when nothing changed");
    assert.ok(tick.includes("draw_digit(out, scale, alpha_hex, lift_px)"),
      "the odometer is the only painted text layer");
    assert.ok(tick.includes("update_titlebar_stage()"),
      "the stage is reported through the window title instead");
    assert.equal(SOURCE.includes("draw_stage_badge"), false,
      "the ASS stage pill is gone");
    assert.equal(/STAGE_(INK|LIME)_ASS/.test(SOURCE), false);
    assert.match(SOURCE, /local back = CANVAS_ASS/);
    assert.match(SOURCE, /local CANVAS_HEX = "#EFF3F3"/);
  });

  it("still frees every overlay id on teardown", () => {
    const remove = section("local function remove_overlay", "local function cleanup");
    assert.match(remove, /for id = 11, 22 do[\s\S]*overlay-remove/);
    assert.match(remove, /for k in pairs\(overlay_state\) do overlay_state\[k\] = nil end/,
      "per-id state is reset with the overlays");
  });
});
