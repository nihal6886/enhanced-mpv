"use strict";

// The extension PNGs are generated at install time and gitignored, so a clean
// CI checkout has none. lint:manifest must materialize the missing icon sizes
// instead of failing the job.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync, spawnSync } = require("node:child_process");

const lintScript = path.join(__dirname, "..", "..", "scripts", "lint-manifest.js");

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

test("lint-manifest generates missing extension icons on a clean checkout", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "empv-lint-"));
  try {
    const ext = path.join(root, "browser-extension");
    write(path.join(root, "package.json"), JSON.stringify({ version: "1.0.0" }));
    write(path.join(ext, "manifest.json"), JSON.stringify({
      manifest_version: 3,
      version: "1.0.0",
      background: { service_worker: "background.js" },
      content_scripts: [{ js: ["content.js"] }],
      icons: { 16: "icons/icon16.png", 128: "icons/icon128.png" },
      action: { default_icon: { 16: "icons/icon16.png" }, default_popup: "popup.html" },
    }));
    write(path.join(ext, "background.js"), "");
    write(path.join(ext, "content.js"), "");
    write(path.join(ext, "popup.html"), "");
    assert.equal(fs.existsSync(path.join(ext, "icons", "icon16.png")), false);

    execFileSync(process.execPath, [lintScript], {
      env: { ...process.env, EMP_LINT_ROOT: root },
      stdio: "pipe",
    });

    assert.equal(fs.existsSync(path.join(ext, "icons", "icon16.png")), true);
    assert.equal(fs.existsSync(path.join(ext, "icons", "icon128.png")), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("lint-manifest names the missing generated asset and the fix", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "empv-lint-fail-"));
  try {
    const ext = path.join(root, "browser-extension");
    write(path.join(root, "package.json"), JSON.stringify({ version: "1.0.0" }));
    write(path.join(ext, "manifest.json"), JSON.stringify({
      manifest_version: 3,
      version: "1.0.0",
      background: { service_worker: "background.js" },
      content_scripts: [{ js: ["content.js"] }],
      icons: { 16: "icons/brand.png" },
      action: { default_popup: "popup.html" },
    }));
    write(path.join(ext, "background.js"), "");
    write(path.join(ext, "content.js"), "");
    write(path.join(ext, "popup.html"), "");

    const result = spawnSync(process.execPath, [lintScript], {
      env: { ...process.env, EMP_LINT_ROOT: root },
      encoding: "utf8",
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /missing generated asset: icons\/brand\.png/);
    assert.match(result.stderr, /npm run generate-icons/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
