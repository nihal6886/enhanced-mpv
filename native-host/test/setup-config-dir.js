"use strict";

// Preloaded by `npm test` (node --require). Points the host's config directory
// at a throwaway temp dir so no test can read or write the real
// ~/.enhanced-mpv (last-launch.log, players.json, config.json). A test that
// needs a specific directory still sets ENHANCED_MPV_CONFIG_DIR itself.

const fs = require("fs");
const os = require("os");
const path = require("path");

if (!process.env.ENHANCED_MPV_CONFIG_DIR) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "empv-test-config-"));
  process.env.ENHANCED_MPV_CONFIG_DIR = dir;
  process.on("exit", () => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // best effort
    }
  });
}

// The resolve cache lives under LOCALAPPDATA on Windows and XDG on Linux. Point
// it at a throwaway directory too: a test that deletes an invalidated entry
// must never unlink a real prewarm or thin-launch cache file.
if (!process.env.ENHANCED_MPV_CACHE_DIR) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "empv-test-cache-"));
  process.env.ENHANCED_MPV_CACHE_DIR = dir;
  process.on("exit", () => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // best effort
    }
  });
}
