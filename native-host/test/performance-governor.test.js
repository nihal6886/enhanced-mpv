"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { test } = require("node:test");

function findMpv() {
  if (process.env.MPV_BIN && fs.existsSync(process.env.MPV_BIN)) return process.env.MPV_BIN;
  if (process.platform === "win32") {
    const local = process.env.LOCALAPPDATA || "";
    const candidate = path.join(local, "Programs", "mpv", "mpv.exe");
    if (fs.existsSync(candidate)) return candidate;
  }
  const lookup = spawnSync(process.platform === "win32" ? "where.exe" : "which", ["mpv"], { encoding: "utf8" });
  return lookup.status === 0 ? lookup.stdout.split(/\r?\n/)[0] : null;
}

test("performance governor pure tier transitions", (t) => {
  const mpv = findMpv();
  if (!mpv) return t.skip("mpv executable unavailable for Lua unit test");
  const root = path.resolve(__dirname, "../..");
  const script = path.join(root, "native-host", "test", "fixtures", "test-performance-governor.lua");
  const result = spawnSync(mpv, ["--no-config", "--idle=yes", `--script=${script}`], {
    cwd: root,
    encoding: "utf8",
    timeout: 15000,
  });
  assert.equal(result.error, undefined, result.error && result.error.message);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /6 assertions passed/);
});
