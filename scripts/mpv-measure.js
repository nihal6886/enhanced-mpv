"use strict";

// Attach to an already-running mpv IPC endpoint. Emits JSONL events and samples.
// Windows: node scripts/mpv-measure.js --ipc=\\.\pipe\enhanced-mpv-socket --url=<url>
// Unix: node scripts/mpv-measure.js --ipc=$HOME/.enhanced-mpv/mpv-socket --url=<url>
const net = require("net");
const args = Object.fromEntries(process.argv.slice(2).map((arg) => {
  const i = arg.indexOf("="); return i < 0 ? [arg, true] : [arg.slice(0, i), arg.slice(i + 1)];
}));
const ipc = args["--ipc"];
const url = args["--url"];
if (!ipc || !url) {
  process.stderr.write("Usage: node scripts/mpv-measure.js --ipc=<socket-or-pipe> --url=<media-url> [--duration=10] [--sample-ms=250]\n");
  process.exit(2);
}
const durationMs = Math.max(1000, Number(args["--duration"] || 10) * 1000);
const sampleMs = Math.max(100, Number(args["--sample-ms"] || 250));
const properties = ["time-pos", "audio-pts", "avsync", "mistimed-frame-count", "vo-delayed-frame-count", "frame-drop-count", "decoder-frame-drop-count", "estimated-display-fps", "hwdec-current", "video-out-params", "window-minimized", "file-loaded", "pause", "demuxer-cache-duration", "video-bitrate", "audio-bitrate", "video-codec", "width", "height"];
const started = process.hrtime.bigint();
const nowMs = () => Number(process.hrtime.bigint() - started) / 1e6;
const socket = net.createConnection(ipc);
const hardStop = setTimeout(() => {
  event("timeout", { message: "measurement exceeded duration plus 3 seconds" });
  socket.destroy();
}, durationMs + 3000);
let buffer = "";
let requestId = 1;
const pending = new Map();
const event = (type, data = {}) => process.stdout.write(JSON.stringify({ t_ms: nowMs(), type, ...data }) + "\n");
socket.on("data", (chunk) => {
  buffer += chunk.toString("utf8");
  let nl;
  while ((nl = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, nl); buffer = buffer.slice(nl + 1);
    let msg; try { msg = JSON.parse(line); } catch { continue; }
    if (msg.request_id && pending.has(msg.request_id)) { pending.get(msg.request_id)(msg); pending.delete(msg.request_id); }
    else if (msg.event) {
      event(msg.event, { name: msg.name, data: msg.data });
      if (args["--first-frame-only"] && msg.event === "property-change" && msg.name === "video-out-params" && msg.data) {
        if (!socket.measurementStop) socket.measurementStop = setTimeout(() => socket.end(), 100);
      }
    }
  }
});
function command(command) {
  const id = requestId++;
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => { pending.delete(id); reject(new Error("mpv IPC reply timeout")); }, 2000);
    pending.set(id, (reply) => { clearTimeout(timeout); resolve(reply); });
    socket.write(JSON.stringify({ command, request_id: id }) + "\n");
  });
}
socket.on("connect", async () => {
  event("measurement-start", { url, note: "t=0 is harness dispatch, not physical click" });
  try {
    for (let i = 0; i < properties.length; i++) await command(["observe_property", i + 1, properties[i]]);
    await command(["set_property", "pause", false]);
    const loadOptions = {};
    if (args["--audio-file"]) loadOptions["audio-files-append"] = args["--audio-file"];
    if (args["--initial-audio-sync"]) loadOptions["initial-audio-sync"] = args["--initial-audio-sync"];
    if (args["--probesize"]) loadOptions["demuxer-lavf-probesize"] = args["--probesize"];
    if (args["--analyzeduration"]) loadOptions["demuxer-lavf-analyzeduration"] = args["--analyzeduration"];
    await command(Object.keys(loadOptions).length
      ? ["loadfile", url, "replace", -1, loadOptions]
      : ["loadfile", url, "replace"]);
    event("loadfile-sent");
    const sample = async () => {
      if (nowMs() >= durationMs) { socket.end(); return; }
      const samples = {};
      for (const p of ["time-pos", "audio-pts", "avsync", "mistimed-frame-count", "vo-delayed-frame-count", "frame-drop-count", "decoder-frame-drop-count", "estimated-display-fps", "hwdec-current", "demuxer-cache-duration", "video-bitrate", "audio-bitrate", "video-codec", "track-list", "width", "height"]) {
        try { const r = await command(["get_property", p]); samples[p] = r.data; } catch (e) { samples[p] = null; }
      }
      event("sample", samples);
      if (nowMs() < durationMs) setTimeout(sample, sampleMs);
      else socket.end();
    };
    setTimeout(sample, sampleMs);
  } catch (e) { event("error", { message: e.message }); socket.end(); }
});
socket.on("error", (e) => { event("socket-error", { message: e.message }); process.exitCode = 1; });
socket.on("close", () => { clearTimeout(hardStop); process.exit(process.exitCode || 0); });
