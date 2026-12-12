"use strict";

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const { configDir, writeConfig } = require("./config");
const { isWindows, isMacOS } = require("./platform");

const HOST_NAME = "com.enhanced.mpv.host";

function buildRegistryKeys(hostName = HOST_NAME) {
  const chromium = [
    "HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\" + hostName,
    "HKCU\\Software\\Chromium\\NativeMessagingHosts\\" + hostName,
    "HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\" + hostName,
    "HKCU\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts\\" + hostName,
  ];
  const firefox = "HKCU\\Software\\Mozilla\\NativeMessagingHosts\\" + hostName;
  return {
    chromium,
    firefox,
    all: [...chromium, firefox],
  };
}

function buildManifestPaths({
  hostName = HOST_NAME,
  execDir = path.dirname(process.execPath),
  userConfigDir = configDir(),
  moduleDir = __dirname,
} = {}) {
  const dirs = [
    path.join(execDir, "manifests"),
    path.join(userConfigDir, "native-messaging"),
    path.join(moduleDir, "manifests"),
  ];
  const chromium = [];
  const firefox = [];
  for (const dir of dirs) {
    chromium.push(path.join(dir, hostName + ".chrome.json"));
    chromium.push(path.join(dir, "chrome.json"));
    firefox.push(path.join(dir, hostName + ".firefox.json"));
    firefox.push(path.join(dir, "firefox.json"));
  }
  return { chromium, firefox };
}

const CHROME_REG_KEYS = buildRegistryKeys().chromium;

// Where a Native Messaging manifest for Chromium may live: next to the compiled
// host, in the legacy install.ps1 folder, or inside the source checkout.
function manifestCandidates() {
  if (isWindows()) return buildManifestPaths().chromium;
  const home = require("os").homedir();
  const base = isMacOS() ? path.join(home, "Library/Application Support")
    : process.env.XDG_CONFIG_HOME || path.join(home, ".config");
  const browsers = isMacOS()
    ? ["Google/Chrome", "Chromium", "Google/Chrome Canary", "Microsoft Edge", "BraveSoftware/Brave-Browser", "Vivaldi"]
    : ["google-chrome", "chromium", "google-chrome-unstable", "microsoft-edge", "microsoft-edge-dev",
      "BraveSoftware/Brave-Browser", "vivaldi"];
  return browsers.map((browser) => path.join(base, browser, "NativeMessagingHosts", HOST_NAME + ".json"));
}

function registryManifestPaths() {
  if (!isWindows()) return [];
  const out = [];
  for (const key of CHROME_REG_KEYS) {
    const r = spawnSync("reg", ["query", key, "/ve"], { encoding: "utf8", windowsHide: true });
    if (r.status !== 0 || !r.stdout) continue;
    const m = /REG_SZ\s+(\S.*?)\s*$/m.exec(r.stdout);
    if (m && m[1]) out.push(m[1].trim());
  }
  return out;
}

function readManifest(file) {
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function manifestHasOrigin(file, origin) {
  const data = readManifest(file);
  return Boolean(data && Array.isArray(data.allowed_origins) && data.allowed_origins.includes(origin));
}

function linkOneManifest(file, origin) {
  const data = readManifest(file);
  if (!data) return false;
  if (!Array.isArray(data.allowed_origins)) data.allowed_origins = [];
  if (data.allowed_origins.includes(origin)) return true;
  data.allowed_origins.push(origin);
  try {
    fs.writeFileSync(file, JSON.stringify(data, null, 2), "utf8");
    return true;
  } catch {
    return false;
  }
}

function psQuote(value) {
  return "'" + String(value).replace(/'/g, "''") + "'";
}

// Native OS Yes/No dialog. Fails closed: if the platform helper is missing, the
// session is non-interactive, or anything errors, we return false and leave the
// Native Messaging manifest untouched.
function confirmWithOS(message, title) {
  try {
    if (isWindows()) {
      const script = [
        "Add-Type -AssemblyName System.Windows.Forms;",
        "$r=[System.Windows.Forms.MessageBox]::Show(" + psQuote(message) + "," + psQuote(title) +
          ",[System.Windows.Forms.MessageBoxButtons]::YesNo,[System.Windows.Forms.MessageBoxIcon]::Warning);",
        "if($r -eq [System.Windows.Forms.DialogResult]::Yes){exit 0}else{exit 1}",
      ].join(" ");
      const r = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", script], { windowsHide: true, timeout: 120000 });
      return r.status === 0;
    }
    if (isMacOS()) {
      const script = "display dialog " + JSON.stringify(message) + " with title " + JSON.stringify(title) +
        ' buttons {"Cancel", "Link"} default button "Link" cancel button "Cancel"';
      const r = spawnSync("osascript", ["-e", script], { timeout: 120000 });
      return r.status === 0;
    }
    const zenity = spawnSync("zenity", ["--title", title, "--question", "--text", message, "--ok-label=Link", "--cancel-label=Cancel"], { timeout: 120000 });
    if (zenity.error || zenity.status === null) {
      const kdialog = spawnSync("kdialog", ["--title", title, "--warningyesno", message, "--yes-label", "Link", "--no-label", "Cancel"], { timeout: 120000 });
      return kdialog.status === 0;
    }
    return zenity.status === 0;
  } catch {
    return false;
  }
}

// Idempotently write "chrome-extension://<id>/" into every discovered Chromium
// Native Messaging manifest so the user never has to paste their extension id.
// The id is validated strictly and the user must confirm through a native OS
// prompt before any manifest is modified.
function registerId(extensionId) {
  const id = String(extensionId || "")
    .trim()
    .replace(/^chrome-extension:\/\//, "")
    .replace(/\/$/, "");
  if (!/^[a-p]{32}$/.test(id)) {
    return { ok: false, error: "invalid extension id", code: "BAD_ID", command: [] };
  }
  const origin = "chrome-extension://" + id + "/";
  const targets = [...new Set([...registryManifestPaths(), ...manifestCandidates()])];
  const existing = targets.filter((file) => fs.existsSync(file));

  // Already linked everywhere: nothing to modify, so skip the prompt entirely.
  if (existing.length > 0 && existing.every((file) => manifestHasOrigin(file, origin))) {
    try {
      writeConfig({ extensionId: id });
    } catch {
      // non-fatal
    }
    return { ok: true, error: null, code: "OK", extensionId: id, updated: existing, command: [] };
  }

  const ok = confirmWithOS(
    "Link this browser extension to Enhanced MPV?\n\n" +
      "Extension ID: " + id + "\n\n" +
      "This adds \"" + origin + "\" to the Native Messaging manifest so the " +
      "extension can launch mpv. Only continue if you started this yourself.",
    "Enhanced MPV — Register browser extension"
  );
  if (!ok) {
    return { ok: false, error: "registration declined", code: "DECLINED", extensionId: id, updated: [], command: [] };
  }

  const updated = [];
  for (const file of targets) {
    if (linkOneManifest(file, origin)) updated.push(file);
  }
  try {
    writeConfig({ extensionId: id });
  } catch {
    // non-fatal: linking still succeeded where it could
  }
  return {
    ok: updated.length > 0,
    error: updated.length ? null : "no native messaging manifest found",
    code: updated.length ? "OK" : "NO_MANIFEST",
    extensionId: id,
    updated,
    command: [],
  };
}

module.exports = { HOST_NAME, buildRegistryKeys, buildManifestPaths, manifestCandidates, registerId };
