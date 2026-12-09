"use strict";

// AGENTS.md: unit tests must never touch the real ~/.enhanced-mpv directory.
// `npm test` enforces that by preloading setup-config-dir.js; this guard fails
// if the preload is dropped from the script.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

test("npm test preloads the config-dir isolation setup", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "..", "package.json"), "utf8"));
  assert.match(pkg.scripts.test, /--require\s+\.\/native-host\/test\/setup-config-dir\.js/);
  assert.ok(fs.existsSync(path.join(__dirname, "setup-config-dir.js")));
});
