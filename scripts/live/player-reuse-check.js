"use strict";

// Live check for Card 6e (one player at a time):
//   1. two launches reuse one mpv process and one IPC pipe
//   2. Queue appends to the running playlist
//   3. after killing mpv, the next launch spawns a fresh player
//
// Run from the repo root: node scripts/live/player-reuse-check.js
// Windows first; other platforms use `ps`. Uses a temp player.json and a
// temp mpv config dir, so the real ~/.enhanced-mpv state is untouched.

const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const { launchThin, readPlayerState } = require("../../native-host/index");
const { sendIpc } = require("../../native-host/mpv-launcher");

const ROOT = path.join(__dirname, "..", "..");
const CLIP = path.join(ROOT, "docs", "screenshots", "test-clip.mp4");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function listMpvPids() {
  if (process.platform === "win32") {
    const r = spawnSync("tasklist", ["/FO", "CSV", "/NH"], {
      encoding: "utf8",
      windowsHide: true,
    });
    return (r.stdout || "").split(/\r?\n/)
      .map((line) => Number((line.match(/^"(?:enhanced-)?mpv\.exe","(\d+)"/i) || [])[1]))
      .filter(Boolean);
  }
  const r = spawnSync("ps", ["-A", "-o", "pid=,comm="], { encoding: "utf8" });
  return (r.stdout || "").split(/\r?\n/)
    .map((line) => line.trim().split(/\s+/))
    .filter((parts) => parts[1] && /^mpv$/i.test(parts[1]))
    .map((parts) => Number(parts[0]))
    .filter(Boolean);
}

function killPid(pid) {
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(pid), "/F", "/T"], { windowsHide: true });
    return;
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // already gone
  }
}

async function waitForIpc(pipe, timeoutMs) {
  const deadline = Date.now() + (timeoutMs || 15000);
  while (Date.now() < deadline) {
    try {
      const reply = await sendIpc(["get_property", "pid"], pipe, 400);
      if (reply && reply.error === "success") return true;
    } catch {
      // pipe not up yet
    }
    await sleep(150);
  }
  return false;
}

function startClipServer() {
  const body = fs.readFileSync(CLIP);
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "video/mp4", "Content-Length": body.length });
    res.end(body);
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
  });
}

async function main() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "enhanced-mpv-live-"));
  const configDir = path.join(tempDir, "mpv-config");
  const playerFile = path.join(tempDir, "player.json");
  fs.mkdirSync(configDir, { recursive: true });
  const { server, port } = await startClipServer();
  const baseUrl = "http://127.0.0.1:" + port + "/test-clip.mp4";
  const deps = { playerFile };
  const failures = [];
  const spawned = new Set();

  const check = (ok, label) => {
    console.log((ok ? "PASS " : "FAIL ") + label);
    if (!ok) failures.push(label);
  };

  try {
    const first = await launchThin({ action: "launch", mode: "play", url: baseUrl + "?launch=1", configDir }, deps);
    check(first.ok && first.reused === false, "first launch spawns a player");
    if (first.pid) spawned.add(first.pid);
    check(await waitForIpc(first.ipcPipe), "first player pipe answers");

    const second = await launchThin({ action: "launch", mode: "play", url: baseUrl + "?launch=2", configDir }, deps);
    check(second.ok && second.reused === true, "second launch reuses the live player");
    check(second.pid === first.pid && second.ipcPipe === first.ipcPipe, "second launch keeps the same pid and pipe");
    const livePids = listMpvPids();
    check(livePids.length === 1, "Get-Process/tasklist shows exactly one mpv (saw " + livePids.join(",") + ")");

    const beforeQueue = await sendIpc(["get_property", "playlist-count"], first.ipcPipe, 500);
    const queued = await launchThin({ action: "launch", mode: "queue", url: baseUrl + "?queue=1", configDir }, deps);
    check(queued.ok && queued.queued === true && queued.reused === true, "Queue appends to the live player");
    await sleep(1000);
    const afterQueue = await sendIpc(["get_property", "playlist-count"], first.ipcPipe, 500);
    const before = beforeQueue && beforeQueue.error === "success" ? Number(beforeQueue.data) : NaN;
    const after = afterQueue && afterQueue.error === "success" ? Number(afterQueue.data) : NaN;
    check(Number.isFinite(before) && Number.isFinite(after) && after > before, "playlist grew after Queue");

    killPid(first.pid);
    for (let i = 0; i < 40 && listMpvPids().includes(first.pid); i++) await sleep(100);
    check(!listMpvPids().includes(first.pid), "mpv process is gone after kill");

    const relaunched = await launchThin({ action: "launch", mode: "play", url: baseUrl + "?launch=3", configDir }, deps);
    check(relaunched.ok && relaunched.reused === false && relaunched.pid !== first.pid, "next launch spawns a new player");
    if (relaunched.pid) spawned.add(relaunched.pid);
    check(await waitForIpc(relaunched.ipcPipe), "new player pipe answers");
    const state = readPlayerState(playerFile);
    check(Boolean(state && state.pid === relaunched.pid && state.pipe === relaunched.ipcPipe), "player.json records the new player");
    check(Boolean(state && !String(state.url).includes("?")), "player.json stores no query string");
  } finally {
    for (const pid of spawned) killPid(pid);
    server.close();
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // temp cleanup is best effort
    }
  }

  if (failures.length > 0) {
    console.error(failures.length + " live check(s) failed");
    process.exitCode = 1;
    return;
  }
  console.log("all live player-reuse checks passed");
}

main().catch((err) => {
  console.error(String((err && err.stack) || err));
  process.exitCode = 1;
});
