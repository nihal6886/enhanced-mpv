"use strict";

// Low-overhead counter sampler for a playing mpv instance. One batch of IPC
// reads per second avoids observing time-pos (which emits on every frame).
const net = require("net");
const args = Object.fromEntries(process.argv.slice(2).map((arg) => {
  const i = arg.indexOf("=");
  return i < 0 ? [arg, true] : [arg.slice(0, i), arg.slice(i + 1)];
}));
const ipc = args["--ipc"];
const durationMs = Math.max(1000, Number(args["--duration"] || 60) * 1000);
const sampleMs = Math.max(250, Number(args["--sample-ms"] || 1000));
const names = [
  "time-pos", "pause", "video-sync", "interpolation", "scale",
  "mistimed-frame-count", "vo-delayed-frame-count", "frame-drop-count",
  "decoder-frame-drop-count", "display-fps", "estimated-display-fps", "hwdec-current",
];
if (!ipc) {
  process.stderr.write("Usage: node scripts/mpv-frame-sample.js --ipc=<socket-or-pipe> [--duration=60] [--sample-ms=1000]\n");
  process.exit(2);
}
const socket = net.createConnection(ipc);
const started = process.hrtime.bigint();
const nowMs = () => Number(process.hrtime.bigint() - started) / 1e6;
let requestId = 0;
let buffer = "";
const pending = new Map();
const send = (command) => new Promise((resolve, reject) => {
  const id = ++requestId;
  const timer = setTimeout(() => { pending.delete(id); reject(new Error("IPC reply timeout")); }, 10000);
  pending.set(id, (reply) => { clearTimeout(timer); resolve(reply); });
  socket.write(JSON.stringify({ command, request_id: id }) + "\n");
});
socket.on("data", (chunk) => {
  buffer += chunk.toString("utf8");
  let end;
  while ((end = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, end);
    buffer = buffer.slice(end + 1);
    let message;
    try { message = JSON.parse(line); } catch { continue; }
    if (message.request_id && pending.has(message.request_id)) {
      pending.get(message.request_id)(message);
      pending.delete(message.request_id);
    }
  }
});
socket.on("connect", async () => {
  process.stdout.write(JSON.stringify({ t_ms: nowMs(), type: "sampler-start", duration_ms: durationMs, sample_ms: sampleMs }) + "\n");
  const sample = async () => {
    if (nowMs() >= durationMs) { socket.end(); return; }
    try {
      const replies = await Promise.all(names.map((name) => send(["get_property", name])));
      const values = Object.fromEntries(names.map((name, i) => [
        name,
        replies[i].error === "success" ? replies[i].data : { error: replies[i].error },
      ]));
      process.stdout.write(JSON.stringify({ t_ms: nowMs(), type: "frame-sample", ...values }) + "\n");
    } catch (error) {
      process.stdout.write(JSON.stringify({ t_ms: nowMs(), type: "sampler-error", message: error.message }) + "\n");
      socket.end();
      return;
    }
    if (nowMs() < durationMs) setTimeout(sample, sampleMs);
    else socket.end();
  };
  await sample();
});
socket.on("error", (error) => {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
});
socket.on("close", () => process.exit(process.exitCode || 0));
