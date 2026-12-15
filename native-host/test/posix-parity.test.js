"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { sweepStaleSockets } = require("../posix-sockets");
const { processLooksLikeMpv } = require("../mpv-launcher");
const { uniqueIpcPipe } = require("../resolve-cache");
const { writeProfile, manifest } = require("../../scripts/posix-profile");

test("POSIX socket sweep requires ownership, age, rejection and stable identity", async () => {
  const removed = [];
  let inode = 1;
  const files = {
    readdir: async () => Array.from({ length: 7 }, (_, i) => "enhanced-mpv-" + i + ".sock"),
    lstat: async (file) => {
      const n = Number(path.basename(file).match(/\d+/)[0]);
      return { isSocket: () => n !== 1, uid: n === 2 ? 7 : 42, ino: n === 3 ? inode++ : 1,
        dev: 1, mtimeMs: n === 4 ? Date.now() : 0, ctimeMs: 0 };
    },
    unlink: async (file) => removed.push(path.basename(file)),
  };
  await sweepStaleSockets({ fs: files, uid: 42, platform: "darwin", dirs: ["/private/tmp"],
    refused: async (file) => !file.endsWith("5.sock") && !file.endsWith("6.sock") });
  assert.deepEqual(removed, ["enhanced-mpv-0.sock"]);
  assert.ok(Buffer.byteLength(uniqueIpcPipe(1, 1, "darwin", "/tmp/" + "é".repeat(100))) < 104);
});

test("POSIX installer wildcard covers the new script-modules (WP-25)", () => {
  const repoRoot = path.join(__dirname, "..", "..");
  const installSh = fs.readFileSync(path.join(repoRoot, "scripts", "install.sh"), "utf8");
  assert.ok(installSh.includes(
    'cp -f "$ROOT/mpv-config/scripts/script-modules/"*.lua "$MPV_DIR/scripts/script-modules/"'));
  const installed = require("../installed");
  const modules = fs.readdirSync(
    path.join(repoRoot, "mpv-config", "scripts", "script-modules"));
  for (const rel of installed.REQUIRED_SCRIPTS) {
    if (rel.startsWith("scripts/script-modules/")) {
      assert.ok(modules.includes(path.basename(rel)), rel + " must ship via the wildcard");
    }
  }
});

test("process identification accepts native package layouts and rejects unrelated executables", () => {
  for (const exe of ["/app/bin/mpv", "/opt/mpv-0.40-x86_64.AppImage", "/usr/bin/mpv (deleted)"]) {
    assert.equal(processLooksLikeMpv(42, { platform: "linux", readlinkSync: () => exe }), true);
  }
  assert.equal(processLooksLikeMpv(42, { platform: "linux", readlinkSync: () => "/usr/bin/flatpak" }), false);
  for (const exe of ["/Applications/mpv.app/Contents/MacOS/mpv", "/opt/homebrew/bin/mpv"]) {
    assert.equal(processLooksLikeMpv(42, { platform: "darwin", spawnSync: () => ({ stdout: exe }) }), true);
  }
});

test("POSIX profile and native manifests preserve literal paths and existing settings", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mpv-profile-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, "script-opts"));
  fs.writeFileSync(path.join(dir, "mpv.conf"), "input-ipc-server=old\nytdl-raw-options=no-playlist=\n");
  fs.writeFileSync(path.join(dir, "script-opts/thumbfast.conf"), "width=200\n");
  const root = "/Users/a b/Tools & Media's";
  const profile = () => writeProfile(dir, dir, root, "/opt/bin/mpv", "/opt/bin/yt-dlp", "/opt/bin/node");
  profile();
  profile();
  const config = fs.readFileSync(path.join(dir, "mpv.conf"), "utf8");
  assert.ok(config.includes("input-ipc-server=" + path.join(dir, "mpv-socket")));
  assert.equal(config.split("js-runtimes=").length, 2);
  const thumbs = fs.readFileSync(path.join(dir, "script-opts/thumbfast.conf"), "utf8");
  for (const line of ["network=no", "mpv_path=/opt/bin/mpv", "width=200"]) assert.ok(thumbs.includes(line));
  assert.match(fs.readFileSync(path.join(dir, "host.sh"), "utf8"), /exec '\/opt\/bin\/node'/);
  const host = root + "/host.sh";
  const id = "a".repeat(32);
  assert.ok(manifest("chrome", host, id).allowed_origins.includes("chrome-extension://" + id + "/"));
  assert.equal(manifest("firefox", host).path, host);
  assert.throws(() => manifest("chrome", host, "."));
});
