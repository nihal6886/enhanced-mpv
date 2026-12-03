"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const root = path.join(__dirname, "..", "..");
const confFile = path.join(root, "mpv-config", "mpv.conf");
const windowIconFile = path.join(root, "mpv-config", "scripts", "window-icon.lua");
const lines = fs.readFileSync(confFile, "utf8").split(/\r?\n/).map((line) => line.trim());

function setting(key) {
  const line = lines.find((entry) => entry.startsWith(key + "=") && !entry.startsWith("#"));
  return line ? line.slice(key.length + 1) : null;
}

const MARGIN_KEYS = [
  "video-margin-ratio-top",
  "video-margin-ratio-bottom",
  "video-margin-ratio-left",
  "video-margin-ratio-right",
];
const INK_BLOCK_OPTIONS = new Set([
  "background",
  "background-color",
  "border",
  "border-background",
  ...MARGIN_KEYS,
]);
const BANNED_OPTIONS = ["video-border", "force-window-size", "panscan", "video-unscaled"];

test("mpv.conf keeps the idle canvas alabaster and insets a bold ink frame", () => {
  assert.equal(setting("background"), "color");
  assert.equal(setting("background-color"), '"#EFF3F3"');
  assert.equal(setting("border"), "yes");
  assert.equal(setting("border-background"), "color");
  for (const key of MARGIN_KEYS) {
    const ratio = Number(setting(key));
    assert.ok(Number.isFinite(ratio), key + " must be set");
    assert.ok(ratio > 0 && ratio <= 0.05, key + " must stay a thin, deliberate mat");
  }
  assert.equal(setting("sub-use-margins"), "no");
  assert.equal(setting("sub-margin-y"), "40");
});

test("the ink-frame block only uses options present in mpv 0.42", () => {
  const start = lines.findIndex((line) => line.includes("Idle canvas stays"));
  const end = lines.findIndex((line, index) => index > start && line.startsWith("force-media-title="));
  assert.ok(start >= 0 && end > start, "ink-frame block must stay easy to audit");
  const options = lines.slice(start, end)
    .filter((line) => line && !line.startsWith("#") && !line.startsWith("[") && !line.startsWith(";"))
    .map((line) => line.split("=")[0]);
  assert.deepEqual(options.sort(), [...INK_BLOCK_OPTIONS].sort());
  for (const banned of BANNED_OPTIONS) {
    assert.equal(setting(banned), null, banned + " must not be invented or re-added");
  }
});

test("window-icon.lua toggles the frame on playback and drops it in fullscreen", () => {
  const lua = fs.readFileSync(windowIconFile, "utf8");
  assert.match(lua, /local function update_ink_frame\(active, fs\)/);
  assert.match(lua, /mp\.observe_property\("fullscreen", "bool", sync_ink_frame\)/);
  assert.match(lua, /mp\.observe_property\("path", "string", sync_ink_frame\)/);
  assert.match(lua, /mp\.observe_property\("idle-active", "bool", sync_ink_frame\)/);
  assert.match(lua, /mp\.observe_property\("eof-reached", "bool", sync_ink_frame\)/);
  for (const key of MARGIN_KEYS) {
    assert.ok(lua.includes('["' + key + '"] ='), key + " must be restored outside fullscreen");
  }
  assert.match(lua, /if revealed_hwnd ~= hwnd then dwm_applied = false end/);
});
