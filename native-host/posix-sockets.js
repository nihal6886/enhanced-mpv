"use strict";

const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");

function refused(file) {
  return new Promise((resolve) => {
    const socket = net.createConnection(file);
    const finish = (stale) => { socket.destroy(); resolve(stale); };
    socket.setTimeout(150, () => finish(false));
    socket.once("error", (error) => finish(error.code === "ECONNREFUSED"));
    socket.once("connect", () => finish(false));
  });
}

async function sweepStaleSockets(deps = {}) {
  if ((deps.platform || process.platform) === "win32") return;
  const files = deps.fs || fs.promises;
  const uid = deps.uid ?? process.getuid();
  const dirs = deps.dirs || [...new Set([os.tmpdir(), "/tmp"])];
  const cutoff = Date.now() - 86400000;
  for (const dir of dirs) {
    const names = await files.readdir(dir).catch(() => []);
    for (const name of names) {
      if (!/^enhanced-mpv-\d+(?:-\d+)?\.sock$/.test(name)) continue;
      const file = path.join(dir, name);
      try {
        const before = await files.lstat(file);
        if (!before.isSocket() || before.uid !== uid || before.mtimeMs >= cutoff) continue;
        if (!await (deps.refused || refused)(file)) continue;
        const after = await files.lstat(file);
        if (after.isSocket() && after.dev === before.dev && after.ino === before.ino &&
            after.ctimeMs === before.ctimeMs) await files.unlink(file);
      } catch { /* The player or a concurrent sweep may already have removed it. */ }
    }
  }
}

module.exports = { sweepStaleSockets };
