"use strict";

// WP-25 stage inspection: verify a staged extension tree (chrome/firefox) or
// the checkout mpv-config tree (lua) carries every required module, in the
// exact background order, with stable browser identities and the exported
// helper globals. Read-only: no profile reads, no mutations, no installs.

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { backgroundFiles } = require("../package-extension");
const installed = require("../../native-host/installed");

const REPO_ROOT = path.join(__dirname, "..", "..");
const CHROME_EXTENSION_ID = "oaholhjabdiapfijakeojjjoideniecl";
const FIREFOX_EXTENSION_ID = "enhanced-mpv@enhanced-mpv.local";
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
const HELPER_GLOBALS = {
  "shared/player-taxonomy.js": "EnhancedMpvTaxonomy",
  "shared/calibrated-weights.js": "EnhancedMpvCalibratedWeights",
  "shared/stream-score.js": "EnhancedMpvStreamScore",
  "shared/token-horizon.js": "EnhancedMpvTokenHorizon",
  "shared/browser-subtitles.js": "browserSubtitleCues",
  "shared/bridge-session.js": "EnhancedMpvBridge",
  "shared/intent-policy.js": "EnhancedMpvIntent",
  "shared/launch-status.js": "EnhancedMpvLaunchStatus",
};
// Entry points whose static relative require() paths must resolve in the
// checkout, including the WP-24 leaf modules (plan-media, relay-playlist,
// launch-events) reached through these facades.
const NATIVE_ENTRY_POINTS = [
  "native-host/index.js",
  "native-host/stream-plan.js",
  "native-host/stream-relay.js",
  "native-host/doctor.js",
  "native-host/installed.js",
];

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function sameList(a, b) {
  return Array.isArray(a) && Array.isArray(b) && a.length === b.length
    && a.every((value, index) => value === b[index]);
}

function chromeIdFromKey(key) {
  const der = Buffer.from(String(key || ""), "base64");
  const hash = crypto.createHash("sha256").update(der).digest();
  const alphabet = "abcdefghijklmnop";
  let id = "";
  for (let i = 0; i < 16; i += 1) id += alphabet[hash[i] >> 4] + alphabet[hash[i] & 15];
  return id;
}

function importScriptsOf(text) {
  const match = /importScripts\(([^)]*)\)/.exec(String(text || ""));
  if (!match) return [];
  const found = [];
  const stringRe = /"([^"]+)"/g;
  let m = null;
  while ((m = stringRe.exec(match[1])) !== null) found.push(m[1]);
  return found;
}

function nativeStaticMissing(out) {
  for (const rel of NATIVE_ENTRY_POINTS) {
    const file = path.join(REPO_ROOT, rel);
    let text = "";
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      out.push(rel);
      continue;
    }
    const requireRe = /require\(["'](\.[^"']+)["']\)/g;
    let m = null;
    while ((m = requireRe.exec(text)) !== null) {
      const target = path.join(path.dirname(file), m[1]);
      const candidates = [target, target + ".js", path.join(target, "index.js")];
      if (!candidates.some((c) => fs.existsSync(c))) {
        const shown = path.relative(REPO_ROOT, target).split(path.sep).join("/");
        out.push(shown.endsWith(".js") ? shown : shown + ".js");
      }
    }
  }
}

function resolveExtensionRoot(root, kind) {
  const candidates = [
    root,
    path.join(root, "browser-extension"),
    path.join(root, "dist", "stage-" + kind),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, "manifest.json"))) return candidate;
  }
  return root;
}

function resolveLuaRoot(root) {
  const candidates = [root, path.join(root, "mpv-config")];
  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, "scripts"))) return candidate;
  }
  return root;
}

function luaVersion(root, base) {
  const candidates = [
    path.join(root, "package.json"),
    path.join(base, "..", "package.json"),
    path.join(REPO_ROOT, "package.json"),
  ];
  for (const file of candidates) {
    const pkg = readJson(file);
    if (pkg && typeof pkg.version === "string") return pkg.version;
  }
  return null;
}

function checkStageChromeFirefox(root, kind, missing) {
  const base = resolveExtensionRoot(root, kind);
  const manifest = readJson(path.join(base, "manifest.json"));
  let version = null;
  if (!manifest) {
    missing.push("manifest.json");
  } else {
    version = typeof manifest.version === "string" ? manifest.version : null;
    if (!sameList(manifest.permissions, EXPECTED_PERMISSIONS)) missing.push("manifest.json");
    if (!sameList(manifest.host_permissions, ["<all_urls>"])) missing.push("manifest.json");
    if (kind === "chrome") {
      const bg = manifest.background || {};
      if (bg.service_worker !== "background.js") missing.push("background.js");
      if (!manifest.key || chromeIdFromKey(manifest.key) !== CHROME_EXTENSION_ID) {
        missing.push("manifest.json");
      }
    } else {
      const bg = manifest.background || {};
      if (!sameList(bg.scripts, backgroundFiles())) missing.push("background.js");
      const gecko = manifest.browser_specific_settings && manifest.browser_specific_settings.gecko;
      if (!gecko || gecko.id !== FIREFOX_EXTENSION_ID) missing.push("manifest.json");
    }
  }
  const files = backgroundFiles();
  for (const rel of files) {
    const file = path.join(base, rel);
    if (!fs.existsSync(file)) {
      missing.push(rel);
      continue;
    }
    const globalName = HELPER_GLOBALS[rel];
    if (globalName && !fs.readFileSync(file, "utf8").includes(globalName)) missing.push(rel);
  }
  if (kind === "chrome" && fs.existsSync(path.join(base, "background.js"))) {
    const prefix = importScriptsOf(fs.readFileSync(path.join(base, "background.js"), "utf8"));
    if (!sameList(prefix, files.slice(0, -1))) missing.push("background.js");
  }
  return version;
}

function checkStageLua(root, missing) {
  const base = resolveLuaRoot(root);
  const required = installed.REQUIRED_SCRIPTS.concat(installed.REQUIRED_OPTS);
  for (const rel of required) {
    if (!fs.existsSync(path.join(base, rel))) missing.push(rel);
  }
  return luaVersion(root, base);
}

function checkStage(root, kind) {
  const missing = [];
  let version = null;
  if (kind === "chrome" || kind === "firefox") {
    version = checkStageChromeFirefox(root, kind, missing);
  } else if (kind === "lua") {
    version = checkStageLua(root, missing);
  } else {
    missing.push("manifest.json");
  }
  nativeStaticMissing(missing);
  const deduped = [...new Set(missing)];
  return {
    ok: deduped.length === 0,
    missing: deduped,
    version: version || null,
    code: deduped.length ? "MISSING_MODULE" : "OK",
  };
}

function main(argv) {
  const args = argv || process.argv.slice(2);
  const repoRoot = REPO_ROOT;
  let results = [];
  if (args.length >= 2) {
    results = [{ root: args[0], kind: args[1], ...checkStage(args[0], args[1]) }];
  } else {
    const dist = path.join(repoRoot, "dist");
    results = [
      { root: path.join(dist, "stage-chrome"), kind: "chrome",
        ...checkStage(path.join(dist, "stage-chrome"), "chrome") },
      { root: path.join(dist, "stage-firefox"), kind: "firefox",
        ...checkStage(path.join(dist, "stage-firefox"), "firefox") },
      { root: path.join(repoRoot, "mpv-config"), kind: "lua",
        ...checkStage(path.join(repoRoot, "mpv-config"), "lua") },
    ];
    for (const archive of ["enhanced-mpv-extension.zip", "enhanced-mpv-firefox.xpi"]) {
      if (!fs.existsSync(path.join(dist, archive))) {
        results.push({ root: dist, kind: "archive", ok: false,
          missing: [archive], version: null, code: "MISSING_MODULE" });
      }
    }
  }
  const failed = results.filter((r) => !r.ok);
  if (failed.length) {
    for (const r of failed) {
      process.stderr.write(
        "FAIL " + r.kind + " " + r.root + " " + r.code + " missing: " + r.missing.join(", ") + "\n");
    }
    process.exitCode = 1;
    return;
  }
  process.stdout.write("PASS stage\n");
}

if (require.main === module) {
  main();
}

module.exports = {
  checkStage,
  chromeIdFromKey,
  importScriptsOf,
  HELPER_GLOBALS,
  NATIVE_ENTRY_POINTS,
  EXPECTED_PERMISSIONS,
  CHROME_EXTENSION_ID,
  FIREFOX_EXTENSION_ID,
};
