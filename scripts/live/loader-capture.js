"use strict";

// Captures the loader with the real modernz OSC loaded, during a throttled
// remote start. Usage: node scripts/live/loader-capture.js [outPath]
const fs = require("fs");
const net = require("net");
const path = require("path");
const { spawn } = require("child_process");
const { start, stop } = require("../fixtures/server");

const out = process.argv[2] || path.join(__dirname, "..", "..", "docs", "diagnosis", "evidence", "loader-capture.png");
const root = path.join(__dirname, "..", "..");
const ipc = "\\\\.\\pipe\\enhanced-mpv-loader-capture-" + process.pid;

(async () => {
  const fixture = await start({ slowBytesPerSecond: 20000, slowSeekDelayMs: 2500 });
  const child = spawn("mpv", [
    "--config-dir=" + path.join(root, "mpv-config"),
    "--force-window=immediate", "--keep-open=no", "--ao=null", "--autofit=1000x760",
    "--start=5", "--input-ipc-server=" + ipc,
    fixture.urls.mp4,
  ], { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
  child.stderr.on("data", () => {});
  child.stdout.on("data", () => {});
  // Screenshot requires a decoded frame on Windows, so arm the loader over IPC
  // after the first frame and show the real modernz OSC before capturing.
  await new Promise((resolve) => setTimeout(resolve, Number(process.env.CAPTURE_DELAY_MS) || 6500));
  const shot = await new Promise((resolve, reject) => {
    const socket = net.createConnection(ipc);
    const send = (id, command) => socket.write(JSON.stringify({ command, request_id: id }) + "\n");
    socket.on("connect", () => {
      send(1, ["script-message-to", "modernz", "osc-show"]);
      send(2, ["script-message", "enhanced-mpv-loading"]);
      setTimeout(() => send(3, ["screenshot-to-file", out, "window"]), 120);
    });
    let reply = "";
    socket.on("data", (chunk) => {
      reply += String(chunk);
      if (/"request_id":3/.test(reply)) { socket.end(); resolve(reply); }
    });
    socket.on("error", reject);
    setTimeout(() => { socket.destroy(); reject(new Error("IPC screenshot timed out")); }, 5000);
  });
  child.kill();
  await stop(fixture);
  console.log(JSON.stringify({ out, exists: fs.existsSync(out), bytes: fs.existsSync(out) ? fs.statSync(out).size : 0, reply: shot.trim() }, null, 2));
})().catch((err) => { console.error(err); process.exitCode = 1; });
