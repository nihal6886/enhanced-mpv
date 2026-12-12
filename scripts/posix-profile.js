"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { escapeMpvListValue } = require("../native-host/mpv-options");

function setOption(text, key, value) {
  const lines = text.split(/\r?\n/);
  const at = lines.findIndex((line) => line.trimStart().startsWith(key + "="));
  if (at >= 0) lines[at] = key + "=" + value;
  else lines.unshift(key + "=" + value);
  return lines.join("\n");
}

function manifest(kind, host, id) {
  const template = require("../native-host/manifests/" + kind + ".json");
  const result = { ...template, path: host };
  if (kind === "chrome") {
    if (!/^[a-p]{32}$/.test(id)) throw new Error("Invalid extension ID");
    result.allowed_origins = [...new Set(template.allowed_origins.map((s) => s.replace("EXTENSION_ID", id)))];
  }
  return result;
}

function writeProfile(dir, user, root, mpv, extractor, node = process.execPath) {
  const quote = (value) => "'" + value.replace(/'/g, "'\\''") + "'";
  const edit = (name, update) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, update(fs.existsSync(file) ? fs.readFileSync(file, "utf8") : ""));
  };
  edit("mpv.conf", (text) => {
    const ipc = process.env.ENHANCED_MPV_IPC_PATH || path.join(user, "mpv-socket");
    const patched = setOption(text, "input-ipc-server", ipc);
    if (/^ytdl-raw-options=.*\bjs-runtimes=/m.test(patched)) return patched;
    return patched.replace(/^ytdl-raw-options=(.*)$/m, (_, options) =>
      "ytdl-raw-options=" + options + ",js-runtimes=" + escapeMpvListValue("node:" + node));
  });
  edit("script-opts/thumbfast.conf", (text) => setOption(setOption(text, "mpv_path", mpv), "network", "no"));
  if (extractor) edit("script-opts/ytdl_hook.conf", (text) => setOption(text, "ytdl_path", extractor));
  // GUI browsers often inherit a shorter PATH than the installing shell.
  const dirs = [...new Set([node, mpv, extractor].filter(Boolean).map((file) => path.dirname(file)))];
  const wrapper = "#!/bin/sh\nexport PATH=" + quote(dirs.join(":")) + ':"$PATH"\n' +
    "export MPV_PATH=" + quote(mpv) + "\nexport ENHANCED_MPV_CONFIG_DIR=" + quote(user) +
    "\nexec " + quote(node) + " " + quote(path.join(root, "native-host/index.js")) + "\n";
  const file = path.join(user, "host.sh");
  fs.writeFileSync(file, wrapper, { mode: 0o700 });
  fs.chmodSync(file, 0o700);
}

if (require.main === module) {
  const args = process.argv.slice(2);
  if (args[0] === "--manifest") console.log(JSON.stringify(manifest(...args.slice(1)), null, 2));
  else writeProfile(...args);
}

module.exports = { manifest, writeProfile };
