const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const conf = fs.readFileSync(path.join(__dirname, "../../mpv-config/mpv.conf"), "utf8");
const icon = fs.readFileSync(path.join(__dirname, "../../mpv-config/scripts/window-icon.lua"), "utf8");
const tokens = JSON.parse(fs.readFileSync(path.join(__dirname, "../../shared/tokens.json"), "utf8"));

test("mpv.conf: aspect-locked ink frame, no video margin keys", () => {
  assert.match(conf, /^keepaspect=yes$/m);
  assert.match(conf, /^keepaspect-window=yes$/m);
  assert.match(conf, /^auto-window-resize=yes$/m);
  assert.doesNotMatch(conf.replace(/^#.*$/gm, ""), /^keepaspect-window=no$/m);
  assert.match(conf, /background-color="#141514"/);
  assert.doesNotMatch(conf.replace(/^#.*$/gm, ""), /video-margin-ratio-/);
});
test("window-icon.lua: hairline overlay precedes FFI gate and hides in fullscreen", () => {
  const ffiGate = icon.indexOf("jit.os ==");
  assert.ok(icon.indexOf('hairline.z = 500') > 0);
  assert.ok(icon.indexOf("create_osd_overlay") < ffiGate, "hairline must run on non-Windows too");
  assert.match(icon, /\\1c&H%s&/);
  assert.match(icon, /chromeSeparator/);
  assert.match(icon, /local thickness = separator_thickness\(\) \/ scale/);
  assert.match(icon, /display-hidpi-scale/);
  assert.match(icon, /hairline:update\(\)/);
  assert.equal(tokens.colors.chromeSeparator, "#000000");
  assert.equal(tokens.strokeWidth.chromeSeparator, 1);
});
test("ink frame palette stays coherent: mpv.conf, window-icon, tokens", () => {
  assert.match(conf, /background-color="#141514"/);
  assert.match(icon, /0x00141514/);            // DWM text COLORREF
  assert.match(icon, /0x00F3F3EF/);            // #EFF3F3 alabaster caption
  assert.match(icon, /local border_color = ffi\.new\("unsigned int\[1\]", 0x00000000\)/);
  assert.match(icon, /DwmSetWindowAttribute\(h, DWMWA_BORDER_COLOR, border_color, 4\)/);
});
