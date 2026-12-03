#!/usr/bin/env node
"use strict";

// Manifest validation without any browser or web-ext dependency: the shipped
// Chrome manifest must be MV3, every file it points at must exist, and the
// generated Firefox manifest must keep background.scripts (the build script
// rewrites that field, so the shipped file must not gain it).
const fs = require("fs");
const path = require("path");
const { makePng } = require("./generate-icons");

// EMP_LINT_ROOT lets the test suite point the linter at a scratch checkout
// (with no generated icons) instead of the working tree.
const root = process.env.EMP_LINT_ROOT
  ? path.resolve(process.env.EMP_LINT_ROOT)
  : path.join(__dirname, "..");
const extDir = path.join(root, "browser-extension");
const problems = [];

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    problems.push(path.basename(file) + ": invalid JSON (" + error.message + ")");
    return null;
  }
}

// Icon PNGs are generated at install time and gitignored, so a clean CI
// checkout has none and every manifest icon would fail requireFile. Materialize
// just the missing icon sizes; everything else must already be in the tree.
// Track what this run synthesized so a failed write names the actual remedy.
const synthesized = new Set();
function ensureIcon(rel) {
  const file = path.join(extDir, rel);
  if (fs.existsSync(file)) return true;
  const match = /^icons[\\/]icon(\d+)\.png$/i.exec(String(rel));
  if (!match) return false;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, makePng(Number(match[1])));
    synthesized.add(rel);
    return true;
  } catch {
    return false;
  }
}

function requireFile(rel, why) {
  if (fs.existsSync(path.join(extDir, rel))) return;
  if (why === "icon" && !synthesized.has(rel)) {
    problems.push("missing generated asset: " + rel + " — run npm run generate-icons");
    return;
  }
  problems.push(why + ": missing " + rel);
}

const manifest = readJson(path.join(extDir, "manifest.json"));
if (manifest) {
  if (manifest.manifest_version !== 3) problems.push("manifest.json: manifest_version must be 3");
  if (!manifest.background || typeof manifest.background.service_worker !== "string") {
    problems.push("manifest.json: background.service_worker is required");
  } else {
    requireFile(manifest.background.service_worker, "background");
  }
  if (manifest.background && manifest.background.scripts) {
    problems.push("manifest.json: background.scripts is a Firefox build field; package-extension.js adds it");
  }
  const content = (manifest.content_scripts || []).flatMap((entry) => entry.js || []);
  if (!content.length) problems.push("manifest.json: no content_scripts.js entries");
  for (const rel of content) requireFile(rel, "content script");
  for (const rel of Object.values(manifest.icons || {})) {
    ensureIcon(rel);
    requireFile(rel, "icon");
  }
  for (const rel of Object.values((manifest.action && manifest.action.default_icon) || {})) {
    ensureIcon(rel);
    requireFile(rel, "action icon");
  }
  if (!manifest.action || !manifest.action.default_popup) {
    problems.push("manifest.json: action.default_popup is required");
  } else {
    requireFile(manifest.action.default_popup, "popup");
  }
  for (const entry of manifest.web_accessible_resources || []) {
    for (const rel of entry.resources || []) {
      if (!rel.includes("*")) requireFile(rel, "web accessible resource");
    }
  }
}

const pkg = readJson(path.join(root, "package.json"));
if (manifest && pkg && manifest.version !== pkg.version) {
  problems.push("manifest.json: version " + manifest.version + " differs from package.json " + pkg.version);
}

const ffManifest = path.join(extDir, "manifest.firefox.json");
if (fs.existsSync(ffManifest)) {
  const ff = readJson(ffManifest);
  if (ff && !(ff.background && Array.isArray(ff.background.scripts))) {
    problems.push("manifest.firefox.json: background.scripts is required");
  }
}

if (problems.length) {
  process.stderr.write("manifest lint failed:\n  " + problems.join("\n  ") + "\n");
  process.exit(1);
}
process.stdout.write("manifest lint ok\n");
