"use strict";

// The installers record hashes; the doctor compares them with this checkout.
// These tests use a temp tree, never the real ~/.enhanced-mpv.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const installed = require("../installed");
const defaults = require("../../scripts/generate-default-config");

const REQUIRED = installed.REQUIRED_SCRIPTS.concat(installed.REQUIRED_OPTS);

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, "utf8");
}

function fixture(mutate) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "empv-installed-"));
  const repo = path.join(root, "repo");
  const mpvDir = path.join(root, "mpv");
  const cfg = path.join(root, "cfg");
  for (const rel of REQUIRED) {
    write(path.join(repo, "mpv-config", rel), "repo:" + rel + "\n");
    write(path.join(mpvDir, rel), "repo:" + rel + "\n");
  }
  if (mutate) mutate({ repo, mpvDir, cfg });
  return { root, repo, mpvDir, cfg };
}

test("matching install verifies against the checkout", () => {
  const { repo, mpvDir, cfg } = fixture();
  const check = installed.verify(mpvDir, repo, { configDir: () => cfg });
  assert.equal(check.ok, true);
  assert.deepEqual(check.missing, []);
  assert.deepEqual(check.changed, []);
  assert.equal(check.manifest, false, "no manifest until the installer writes one");
});

test("a missing or stale script fails verification", () => {
  const missing = fixture(({ mpvDir }) => fs.rmSync(path.join(mpvDir, "scripts", "stream-controller.lua")));
  assert.deepEqual(installed.verify(missing.mpvDir, missing.repo).missing, ["scripts/stream-controller.lua"]);

  const stale = fixture(({ mpvDir }) => write(path.join(mpvDir, "scripts", "enhanced-mpv.lua"), "old\n"));
  const changed = installed.verify(stale.mpvDir, stale.repo);
  assert.equal(changed.ok, false);
  assert.deepEqual(changed.changed, ["scripts/enhanced-mpv.lua"]);
});

test("the installer manifest records every tracked file and detects later edits", () => {
  const { mpvDir, cfg } = fixture(({ mpvDir: dir }) => {
    write(path.join(dir, "scripts", "script-modules", "stream-controller-core.lua"), "core\n");
  });
  const { file, manifest } = installed.writeManifest(mpvDir, { configDir: () => cfg });
  assert.equal(file, path.join(cfg, "installed.json"));
  assert.ok(manifest.files["scripts/stream-controller.lua"]);
  assert.ok(manifest.files["scripts/script-modules/stream-controller-core.lua"],
    "nested script-modules files must be recorded too");
  const stored = installed.readManifest(file);
  assert.equal(stored.version, installed.MANIFEST_VERSION);

  write(path.join(mpvDir, "scripts", "loading-screen.lua"), "hand edited\n");
  const check = installed.verify(mpvDir, path.join(cfg, "no-repo"), { configDir: () => cfg });
  assert.deepEqual(check.modified, ["scripts/loading-screen.lua"]);
});

test("required scripts include the handoff and readiness modules (WP-25)", () => {
  assert.ok(installed.REQUIRED_SCRIPTS.includes("scripts/script-modules/playback-handoff.lua"));
  assert.ok(installed.REQUIRED_SCRIPTS.includes("scripts/script-modules/bridge-ready.lua"));
  const missing = fixture(({ mpvDir }) =>
    fs.rmSync(path.join(mpvDir, "scripts", "script-modules", "bridge-ready.lua")));
  const check = installed.verify(missing.mpvDir, missing.repo);
  assert.equal(check.ok, false);
  assert.deepEqual(check.missing, ["scripts/script-modules/bridge-ready.lua"]);
});

test("default-config.json is generated from config.js DEFAULTS", () => {
  const onDisk = fs.readFileSync(defaults.target, "utf8").replace(/\r\n/g, "\n");
  assert.equal(onDisk, defaults.render(),
    "run `node scripts/generate-default-config.js` after changing DEFAULTS");
});
