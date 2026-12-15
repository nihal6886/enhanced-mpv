"use strict";

// Installed-file verification. The installers copy mpv scripts and script-opts
// into the user's mpv config and record a sha256 per file in
// ~/.enhanced-mpv/installed.json. The doctor hashes the same files again and
// compares them with the repo copies, so "installed" can never silently mean an
// older script than the one in this checkout.
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { configDir } = require("./config");

// The scripts playback and the loading window actually depend on.
const REQUIRED_SCRIPTS = [
  "scripts/stream-controller.lua",
  "scripts/loading-screen.lua",
  "scripts/enhanced-mpv.lua",
  "scripts/performance-governor.lua",
  "scripts/script-modules/playback-handoff.lua",
  "scripts/script-modules/bridge-ready.lua",
];
// Script options the host and the scripts read at runtime.
const REQUIRED_OPTS = [
  "script-opts/enhanced_mpv.conf",
  "script-opts/modernz.conf",
  "script-opts/thumbfast.conf",
];
const TRACKED_DIRS = ["scripts", "script-opts"];
// The installer rewrites these with this machine's mpv/yt-dlp paths, so they
// can never match the repo copy; only their presence and recorded hash count.
const GENERATED_OPTS = ["script-opts/thumbfast.conf", "script-opts/ytdl_hook.conf"];
const MANIFEST_VERSION = 1;

function sha256File(file) {
  try {
    return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  } catch {
    return null;
  }
}

function walkFiles(root, rel, out) {
  const full = path.join(root, rel);
  let entries = [];
  try {
    entries = fs.readdirSync(full, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const next = rel ? rel + "/" + entry.name : entry.name;
    if (entry.isDirectory()) {
      walkFiles(root, next, out);
    } else if (entry.isFile()) {
      out.push(next);
    }
  }
}

// Sorted { "scripts/x.lua": "<sha256>" } for every tracked file under mpvDir.
function hashTree(mpvDir) {
  const files = {};
  const found = fs.existsSync(path.join(mpvDir, "mpv.conf")) ? ["mpv.conf"] : [];
  for (const dir of TRACKED_DIRS) walkFiles(mpvDir, dir, found);
  for (const rel of found.sort()) {
    const hash = sha256File(path.join(mpvDir, rel));
    if (hash) files[rel] = hash;
  }
  return files;
}

function manifestPath(deps = {}) {
  const dir = typeof deps.configDir === "function" ? deps.configDir() : (deps.configDir || configDir());
  return path.join(dir, "installed.json");
}

function buildManifest(mpvDir, deps = {}) {
  return {
    version: MANIFEST_VERSION,
    generatedAt: new Date(deps.nowMs || Date.now()).toISOString(),
    mpvConfigDir: mpvDir,
    files: hashTree(mpvDir),
  };
}

function writeManifest(mpvDir, deps = {}) {
  const manifest = buildManifest(mpvDir, deps);
  const file = manifestPath(deps);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(manifest, null, 2) + "\n", "utf8");
  } catch {
    return { file, manifest, written: false };
  }
  return { file, manifest, written: true };
}

function readManifest(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!parsed || typeof parsed !== "object" || typeof parsed.files !== "object") return null;
    return parsed;
  } catch {
    return null;
  }
}

// Compare the installed tree with the repo it claims to come from.
//   missing  - a required file was never installed
//   changed  - the installed file differs from the repo copy (stale install)
//   modified - a file recorded at install time has since been edited by hand
//   manifest - whether ~/.enhanced-mpv/installed.json exists and is readable
function verify(mpvDir, repoRoot, deps = {}) {
  const repoConfig = path.join(repoRoot, "mpv-config");
  const required = deps.required || REQUIRED_SCRIPTS.concat(REQUIRED_OPTS);
  const generated = new Set(deps.generated || GENERATED_OPTS);
  const missing = [];
  const changed = [];
  const checked = [];
  for (const rel of required) {
    const repoHash = sha256File(path.join(repoConfig, rel));
    if (!repoHash) continue;
    const installedHash = sha256File(path.join(mpvDir, rel));
    checked.push(rel);
    if (!installedHash) {
      missing.push(rel);
    } else if (!generated.has(rel) && installedHash !== repoHash) {
      changed.push(rel);
    }
  }
  const file = deps.manifestFile || manifestPath(deps);
  const manifest = readManifest(file);
  const modified = [];
  if (manifest) {
    for (const [rel, hash] of Object.entries(manifest.files || {})) {
      const installedHash = sha256File(path.join(mpvDir, rel));
      if (installedHash && installedHash !== hash) modified.push(rel);
    }
  }
  return {
    ok: missing.length === 0 && changed.length === 0,
    manifest: Boolean(manifest),
    manifestFile: file,
    checked,
    missing,
    changed,
    modified,
  };
}

module.exports = {
  REQUIRED_SCRIPTS,
  REQUIRED_OPTS,
  GENERATED_OPTS,
  MANIFEST_VERSION,
  sha256File,
  hashTree,
  manifestPath,
  buildManifest,
  writeManifest,
  readManifest,
  verify,
};
