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
  it("updates overlay bitmaps in place instead of remove-then-add", () => {
    // A remove and a later re-add leaves one rendered frame without the
    // sticker: the cold-start flicker. The per-tick path may only overlay-add.
    const render = section("local function render_sticker_overlays", "local function vo_passes_count");
    assert.equal(render.includes("overlay-remove"), false);
    assert.equal(render.includes("hide_sticker"), true);
  });

  it("parks an unused id off-screen with an in-place overlay-add", () => {
    const hide = section("local function hide_sticker", "local function render_sticker_overlays");
    assert.equal(hide.includes("overlay-add"), true);
    assert.equal(hide.includes("overlay-remove"), false);
    assert.equal(hide.includes("OFFSCREEN"), true);
  });

  it("still frees every overlay id on teardown", () => {
    const remove = section("local function remove_overlay", "local function cleanup");
    assert.equal(remove.includes("overlay-remove"), true);
    assert.equal(remove.includes("for id = 11, 22 do"), true);
  });
});
