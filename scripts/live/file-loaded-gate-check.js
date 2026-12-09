"use strict";

// Phase 4 recon: does the host's file-loaded gate (idle-active=false plus a
// filename) fire before the real file-loaded event, and does mpv drop commands
// sent in that window? Uses a local HTTP server that delays the first byte and
// an optional on_load hook (a stand-in for ytdl_hook). No external network.
//
// Run from the repo root: node scripts/live/file-loaded-gate-check.js
// Env: MPV_BIN=<path to mpv>   (default: mpv on PATH)
// Prints labels and milliseconds only.

const fs = require("fs");
const http = require("http");
const net = require("net");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");

const DELAY_MS = 1500;

function wavBuffer(seconds) {
  const pcm = Buffer.alloc(16000 * seconds);
  const h = Buffer.alloc(44);
  h.write("RIFF", 0); h.writeUInt32LE(36 + pcm.length, 4); h.write("WAVEfmt ", 8);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(8000, 24); h.writeUInt32LE(16000, 28); h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34); h.write("data", 36); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function scenario(label, useHook, sendEarly, workDir) {
  const media = wavBuffer(20);
  const server = http.createServer((req, res) => {
    setTimeout(() => {
      res.writeHead(200, { "Content-Type": "audio/wav", "Content-Length": media.length });
      res.end(media);
    }, useHook ? 0 : DELAY_MS);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const ipcPath = process.platform === "win32"
    ? "\\\\.\\pipe\\empv-gate-check-" + process.pid + (useHook ? "h" : "d") + (sendEarly ? "e" : "t")
    : path.join(workDir, "gate-" + (useHook ? "h" : "d") + (sendEarly ? "e" : "t") + ".sock");
  const args = ["--no-config", "--idle=yes", "--force-window=no", "--vo=null", "--ao=null", "--no-terminal",
    "--input-ipc-server=" + ipcPath];
  if (useHook) args.push("--script=" + path.join(workDir, "hook.lua"));
  const mpv = spawn(process.env.MPV_BIN || "mpv", args, { stdio: "ignore" });
  let socket = null;
  for (let i = 0; i < 100 && !socket; i += 1) {
    await sleep(50);
    socket = await new Promise((resolve) => {
      const s = net.connect(ipcPath);
      s.once("connect", () => resolve(s));
      s.once("error", () => resolve(null));
    });
  }
  if (!socket) throw new Error("could not connect to mpv IPC");
  let t0 = 0;
  const marks = {};
  const waiters = {};
  let nextId = 0;
  let buffer = "";
  const mark = (name) => { if (!(name in marks)) marks[name] = Date.now() - t0; };
  socket.on("data", (chunk) => {
    buffer += chunk;
    let i;
    while ((i = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, i);
      buffer = buffer.slice(i + 1);
      let m;
      try { m = JSON.parse(line); } catch { continue; }
      if (m.request_id && waiters[m.request_id]) waiters[m.request_id](m);
      if (m.event === "file-loaded") mark("file-loaded event");
      if (m.event === "property-change" && t0) {
        if (m.name === "idle-active" && m.data === false) mark("idle-active=false");
        if (m.name === "filename" && m.data) mark("filename set");
        if (m.name === "track-list/count" && m.data > 0) mark("track-list/count>0");
      }
    }
  });
  const send = (command) => new Promise((resolve) => {
    nextId += 1;
    waiters[nextId] = resolve;
    socket.write(JSON.stringify({ command, request_id: nextId }) + "\n");
  });
  ["idle-active", "filename", "track-list/count"].forEach((name, i) => {
    socket.write(JSON.stringify({ command: ["observe_property", i + 1, name] }) + "\n");
  });
  await sleep(300);
  t0 = Date.now();
  await send(["loadfile", "http://127.0.0.1:" + server.address().port + "/m.wav"]);
  await sleep(250);
  let early = null;
  if (sendEarly) {
    early = {
      "sub-add": (await send(["sub-add", path.join(workDir, "x.srt")])).error,
      "audio-add": (await send(["audio-add", path.join(workDir, "ext.wav")])).error,
      seek: (await send(["seek", "3", "absolute"])).error,
    };
  }
  await sleep(DELAY_MS + 800);
  const tracks = (await send(["get_property", "track-list"])).data || [];
  console.log("scenario:", label, sendEarly ? "[early commands at +250 ms]" : "[timing only, no commands]");
  if (!sendEarly) console.log("  gate marks (ms after loadfile):", JSON.stringify(marks));
  if (early) {
    console.log("  early command replies:", JSON.stringify(early));
    console.log("  after load: external subs=" + tracks.filter((t) => t.type === "sub" && t.external).length +
      " audio tracks=" + tracks.filter((t) => t.type === "audio").length);
  }
  mpv.kill();
  server.close();
  socket.destroy();
}

async function main() {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "empv-gate-"));
  fs.writeFileSync(path.join(workDir, "x.srt"), "1\n00:00:00,000 --> 00:00:01,000\nhello\n");
  fs.writeFileSync(path.join(workDir, "ext.wav"), wavBuffer(20));
  fs.writeFileSync(path.join(workDir, "hook.lua"),
    "mp.add_hook(\"on_load\", 50, function(hook)\n  hook:defer()\n  mp.add_timeout(" + (DELAY_MS / 1000) +
    ", function() hook:cont() end)\nend)\n");
  try {
    for (const [label, hook] of [["slow first byte (demuxer open delayed)", false],
      ["on_load hook delayed (ytdl_hook stand-in)", true]]) {
      await scenario(label, hook, false, workDir);
      await scenario(label, hook, true, workDir);
    }
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
  process.exit(0);
}

main().catch((error) => { console.error("check failed:", error.message); process.exit(1); });
