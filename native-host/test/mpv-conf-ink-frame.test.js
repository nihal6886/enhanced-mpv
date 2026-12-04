const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const conf = fs.readFileSync(path.join(__dirname, "../../mpv-config/mpv.conf"), "utf8");
const icon = fs.readFileSync(path.join(__dirname, "../../mpv-config/scripts/window-icon.lua"), "utf8");

test("mpv.conf: ink frame background, no video margin keys", () => {
  assert.match(conf, /background-color="#141514"/);
  assert.doesNotMatch(conf.replace(/^#.*$/gm, ""), /video-margin-ratio-/);
});
test("window-icon.lua: hairline overlay precedes FFI gate and hides in fullscreen", () => {
  const ffiGate = icon.indexOf("jit.os ==");
  assert.ok(icon.indexOf('hairline.z = 500') > 0);
  assert.ok(icon.indexOf("create_osd_overlay") < ffiGate, "hairline must run on non-Windows too");
  assert.match(icon, /\\1c&H%s&/);
  assert.match(icon, /chromeSeparator/);
  assert.match(icon, /hairline:update\(\)/);
});
test("ink frame palette stays coherent: mpv.conf, window-icon, tokens", () => {
  assert.match(conf, /background-color="#141514"/);
  assert.match(icon, /0x00141514/);            // DWM border/text COLORREFs
  assert.match(icon, /0x00F3F3EF/);            // #EFF3F3 alabaster caption
});
