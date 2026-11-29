"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const CONF = path.join(__dirname, "..", "..", "mpv-config", "mpv.conf");
const lines = fs.readFileSync(CONF, "utf8").split(/\r?\n/).map((line) => line.trim());

function setting(key) {
  const line = lines.find((entry) => entry.startsWith(key + "=") && !entry.startsWith("#"));
  return line ? line.slice(key.length + 1) : null;
}

test("mpv.conf points the shader cache at an explicit persistent directory", () => {
  assert.equal(setting("gpu-shader-cache"), "yes");
  assert.equal(setting("gpu-shader-cache-dir"), "~~/cache/shaders");
});

test("mpv.conf keeps the launch-critical cache and window keys", () => {
  assert.equal(setting("cache-pause-initial"), "no");
  assert.equal(setting("force-window"), "immediate");
  assert.equal(setting("load-scripts"), "no");
});
