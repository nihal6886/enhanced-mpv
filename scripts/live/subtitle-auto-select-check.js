"use strict";

// Live IPC check: sub-add an English subtitle and verify mpv/smart-sub-manager
// selects it instead of leaving sid=no. Usage: node scripts/live/subtitle-auto-select-check.js
const fs = require("fs");
const net = require("net");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const { makeMedia } = require("../fixtures/make-media");

const root = path.join(__dirname, "..", "..");
const ipc = "\\\\.\\pipe\\enhanced-mpv-sub-check-" + process.pid;
const srt = path.join(os.tmpdir(), "enhanced-mpv-sub-check-" + process.pid + ".en.srt");
fs.writeFileSync(srt, "1\n00:00:01,000 --> 00:00:03,000\nlive subtitle probe\n\n");

let socket;
let id = 0;
const pending = new Map();
function command(name, args) {
  return new Promise((resolve, reject) => {
    const requestId = ++id;
    pending.set(requestId, { resolve, reject });
    socket.write(JSON.stringify({ command: [name, ...args], request_id: requestId }) + "\n");
    setTimeout(() => { if (pending.delete(requestId)) reject(new Error("IPC timeout: " + name)); }, 3000);
  });
}
async function waitFor(predicate, ms = 5000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const reply = await command("get_property", ["path"]);
    if (predicate(reply.data)) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

(async () => {
  const child = spawn("mpv", [
    "--config-dir=" + path.join(root, "mpv-config"),
    "--force-window=immediate", "--vo=null", "--ao=null", "--idle=yes",
    "--input-ipc-server=" + ipc,
  ], { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.on("data", () => {});
  child.stderr.on("data", () => {});
  const deadline = Date.now() + 5000;
  for (;;) {
    try {
      socket = net.createConnection(ipc);
      await new Promise((resolve, reject) => { socket.once("connect", resolve); socket.once("error", reject); });
      break;
    } catch {
      if (Date.now() > deadline) throw new Error("mpv IPC pipe did not appear");
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  }
  socket.on("data", (chunk) => {
    for (const line of String(chunk).split(/\r?\n/)) {
      if (!line.trim()) continue;
      let reply;
      try { reply = JSON.parse(line); } catch { continue; }
      const waiter = pending.get(reply.request_id);
      if (waiter) { pending.delete(reply.request_id); waiter.resolve(reply); }
    }
  });
  await command("loadfile", [makeMedia().mp4, "replace"]);
  if (!(await waitFor((value) => typeof value === "string" && value.length > 0))) throw new Error("file did not load");
  await command("sub-add", [srt, "auto", "eng", "English"]);
  await new Promise((resolve) => setTimeout(resolve, 1000));
  const sid = await command("get_property", ["sid"]);
  const tracks = await command("get_property", ["track-list"]);
  const subs = (tracks.data || []).filter((t) => t.type === "sub");
  socket.destroy();
  child.kill("SIGKILL");
  if (child.stdout) child.stdout.destroy();
  if (child.stderr) child.stderr.destroy();
  fs.unlinkSync(srt);
  console.log(JSON.stringify({ sid: sid.data, subs: subs.map((t) => ({ id: t.id, lang: t.lang, selected: t.selected, external: t.external })) }, null, 2));
  if (!(Number(sid.data) > 0)) process.exitCode = 1;
})().catch((err) => { console.error(err); process.exitCode = 1; });
