"use strict";

// WP-25: Chrome, Brave/Edge (Chromium), Firefox and installed Lua must resolve
// the same ordered helper graph and required script-modules. Staging copies
// are compared byte-for-byte without invoking any compiler or installer.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");

const repoRoot = path.join(__dirname, "..", "..");
const extRoot = path.join(repoRoot, "browser-extension");
const EXPECTED_BACKGROUND_FILES = [
  "shared/player-taxonomy.js",
  "shared/calibrated-weights.js",
  "shared/stream-score.js",
  "shared/token-horizon.js",
  "shared/browser-subtitles.js",
  "shared/bridge-session.js",
  "shared/intent-policy.js",
  "shared/launch-status.js",
  "background.js",
];
const EXPECTED_PERMISSIONS = [
  "nativeMessaging",
  "contextMenus",
  "storage",
  "tabs",
  "webRequest",
  "scripting",
  "activeTab",
  "cookies",
  "notifications",
  "clipboardWrite",
];
const NEW_LUA_MODULES = [
  "scripts/script-modules/playback-handoff.lua",
  "scripts/script-modules/bridge-ready.lua",
];

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function chromeIdFromKey(key) {
  const hash = crypto.createHash("sha256").update(Buffer.from(key, "base64")).digest();
  const alphabet = "abcdefghijklmnop";
  let id = "";
  for (let i = 0; i < 16; i += 1) id += alphabet[hash[i] >> 4] + alphabet[hash[i] & 15];
  return id;
}

function importScriptsOf(text) {
  const match = /importScripts\(([^)]*)\)/.exec(text);
  assert.ok(match, "background.js must call importScripts");
  return [...match[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
}

function stageBoth(t) {
  const pkg = require("../../scripts/package-extension");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "empv-stage-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const dirs = {};
  for (const kind of ["chrome", "firefox"]) {
    dirs[kind] = pkg.stage(kind, path.join(tmp, "stage-" + kind));
  }
  return { pkg, dirs };
}

test("Firefox and Chromium load the identical ordered helper graph", (t) => {
  const { pkg, dirs } = stageBoth(t);
  const { checkStage } = require("../../scripts/live/stage-check");
  assert.deepEqual(pkg.backgroundFiles(), EXPECTED_BACKGROUND_FILES);

  const source = readJson(path.join(extRoot, "manifest.json"));
  const chrome = pkg.copyManifest("chrome");
  const firefox = pkg.copyManifest("firefox");
  assert.equal(chrome.background.service_worker, "background.js");
  assert.equal(chrome.background.scripts, undefined);
  assert.deepEqual(firefox.background.scripts, EXPECTED_BACKGROUND_FILES);
  assert.deepEqual(importScriptsOf(fs.readFileSync(path.join(extRoot, "background.js"), "utf8")),
    EXPECTED_BACKGROUND_FILES.slice(0, -1));
  // Content-world ordering is untouched by packaging in either build.
  assert.deepEqual(chrome.content_scripts, source.content_scripts);
  assert.deepEqual(firefox.content_scripts, source.content_scripts);

  for (const kind of ["chrome", "firefox"]) {
    const dir = dirs[kind];
    const staged = readJson(path.join(dir, "manifest.json"));
    if (kind === "chrome") assert.equal(staged.background.service_worker, "background.js");
    else assert.deepEqual(staged.background.scripts, EXPECTED_BACKGROUND_FILES);
    for (const rel of EXPECTED_BACKGROUND_FILES) {
      const expected = fs.readFileSync(path.join(extRoot, rel));
      const actual = fs.readFileSync(path.join(dir, rel));
      assert.ok(actual.equals(expected), kind + " copy of " + rel + " must match the source");
    }
    const checked = checkStage(dir, kind);
    assert.equal(checked.ok, true, kind + " stage must pass: " + checked.missing.join(","));
    assert.equal(checked.version, source.version);
  }
});

test("a missing readiness module fails both install metadata and staging", (t) => {
  const installed = require("../installed");
  const { checkStage } = require("../../scripts/live/stage-check");
  for (const rel of NEW_LUA_MODULES) {
    assert.ok(installed.REQUIRED_SCRIPTS.includes(rel), rel + " must be required");
  }
  const buildRelease = fs.readFileSync(path.join(repoRoot, "scripts", "build-release.ps1"), "utf8");
  assert.ok(buildRelease.includes(
    '"scripts\\script-modules\\playback-handoff.lua", "scripts\\script-modules\\bridge-ready.lua"'));
  assert.ok(buildRelease.includes('Copy-Item (Join-Path $Root "mpv-config\\*") $MpvStage -Recurse -Force'));

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "empv-readiness-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "repo");
  const mpvDir = path.join(root, "mpv");
  for (const rel of installed.REQUIRED_SCRIPTS.concat(installed.REQUIRED_OPTS)) {
    for (const base of [path.join(repo, "mpv-config"), mpvDir]) {
      const file = path.join(base, rel);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "content:" + rel + "\n", "utf8");
    }
  }
  // Install metadata: the installed tree lacks bridge-ready.lua.
  fs.rmSync(path.join(mpvDir, "scripts", "script-modules", "bridge-ready.lua"));
  const verified = installed.verify(mpvDir, repo);
  assert.equal(verified.ok, false);
  assert.deepEqual(verified.missing, ["scripts/script-modules/bridge-ready.lua"]);
  assert.ok(verified.checked.includes("scripts/script-modules/bridge-ready.lua"));

  // Staging: the lua stage (checkout-shape root) lacking it fails the same way.
  const luaRoot = path.join(root, "mpv-config-tree");
  fs.cpSync(path.join(repo, "mpv-config"), luaRoot, { recursive: true });
  fs.rmSync(path.join(luaRoot, "scripts", "script-modules", "bridge-ready.lua"));
  const staged = checkStage(luaRoot, "lua");
  assert.equal(staged.ok, false);
  assert.equal(staged.code, "MISSING_MODULE");
  assert.ok(staged.missing.includes("scripts/script-modules/bridge-ready.lua"));

  const good = checkStage(path.join(repoRoot, "mpv-config"), "lua");
  assert.equal(good.ok, true, "checkout lua stage must pass: " + good.missing.join(","));
  assert.equal(good.code, "OK");
});

test("POSIX wildcard includes every new Lua module", () => {
  const installSh = fs.readFileSync(path.join(repoRoot, "scripts", "install.sh"), "utf8");
  assert.ok(installSh.includes(
    'cp -f "$ROOT/mpv-config/scripts/script-modules/"*.lua "$MPV_DIR/scripts/script-modules/"'));
  const modulesDir = path.join(repoRoot, "mpv-config", "scripts", "script-modules");
  const modules = fs.readdirSync(modulesDir).filter((name) => name.endsWith(".lua"));
  for (const rel of NEW_LUA_MODULES) {
    assert.ok(modules.includes(path.basename(rel)), rel + " must be under the POSIX wildcard");
  }
  const installed = require("../installed");
  for (const rel of installed.REQUIRED_SCRIPTS) {
    if (rel.startsWith("scripts/script-modules/")) {
      assert.ok(modules.includes(path.basename(rel)), rel + " must ship via the wildcard");
    }
  }
  // Windows staging copies the whole mpv-config tree recursively, and the
  // installer copies the bundled tree file-by-file recursively.
  const buildRelease = fs.readFileSync(path.join(repoRoot, "scripts", "build-release.ps1"), "utf8");
  assert.ok(buildRelease.includes('Copy-Item (Join-Path $Root "mpv-config\\*") $MpvStage -Recurse -Force'));
  const installPs1 = fs.readFileSync(path.join(repoRoot, "scripts", "install.ps1"), "utf8");
  assert.ok(installPs1.includes("Get-ChildItem $BundledMpvConfig -File -Recurse"));
});

test("legacy browser identity and permissions remain unchanged", (t) => {
  const { pkg, dirs } = stageBoth(t);
  const source = readJson(path.join(extRoot, "manifest.json"));
  assert.equal(source.manifest_version, 3);
  assert.equal(source.name, "Enhanced MPV");
  assert.deepEqual(source.permissions, EXPECTED_PERMISSIONS);
  assert.deepEqual(source.host_permissions, ["<all_urls>"]);
  assert.equal(chromeIdFromKey(source.key), "oaholhjabdiapfijakeojjjoideniecl");
  assert.equal(source.browser_specific_settings.gecko.id, "enhanced-mpv@enhanced-mpv.local");
  assert.equal(source.browser_specific_settings.gecko.strict_min_version, "128.0");
  assert.match(fs.readFileSync(path.join(extRoot, "background.js"), "utf8"),
    /const BRIDGE_V2_DEFAULT = false;/);

  const chrome = pkg.copyManifest("chrome");
  assert.equal(chrome.key, source.key);
  assert.deepEqual(chrome.permissions, EXPECTED_PERMISSIONS);
  assert.deepEqual(chrome.host_permissions, ["<all_urls>"]);
  assert.deepEqual(chrome.action, source.action);
  assert.deepEqual(chrome.commands, source.commands);
  assert.deepEqual(chrome.options_ui, source.options_ui);

  const firefox = pkg.copyManifest("firefox");
  assert.equal(firefox.key, undefined);
  assert.equal(firefox.browser_specific_settings.gecko.id,
    source.browser_specific_settings.gecko.id);
  assert.deepEqual(firefox.permissions, EXPECTED_PERMISSIONS);
  assert.deepEqual(firefox.host_permissions, ["<all_urls>"]);
  assert.deepEqual(firefox.content_scripts, source.content_scripts);

  for (const kind of ["chrome", "firefox"]) {
    const staged = readJson(path.join(dirs[kind], "manifest.json"));
    assert.deepEqual(staged.permissions, EXPECTED_PERMISSIONS);
    assert.deepEqual(staged.host_permissions, ["<all_urls>"]);
  }
});
