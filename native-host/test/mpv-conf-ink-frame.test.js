const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const conf = fs.readFileSync(path.join(__dirname, "../../mpv-config/mpv.conf"), "utf8");
const icon = fs.readFileSync(path.join(__dirname, "../../mpv-config/scripts/window-icon.lua"), "utf8");

test("mpv.conf: ink background, no video mat margins", () => {
  assert.match(conf, /background-color="#000000"/);
  assert.doesNotMatch(conf.replace(/^#.*$/gm, ""), /video-margin-ratio-/);
});
test("window-icon.lua: hairline overlay precedes FFI gate and hides in fullscreen", () => {
  const ffiGate = icon.indexOf("jit.os ==");
  assert.ok(icon.indexOf('hairline.z = 500') > 0);
  assert.ok(icon.indexOf("create_osd_overlay") < ffiGate, "hairline must run on non-Windows too");
  assert.match(icon, /\\1c&H000000&/);
  assert.match(icon, /hairline:update\(\)/);
});
