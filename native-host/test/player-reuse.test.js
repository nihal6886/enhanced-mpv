"use strict";

const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { launchThin, pageUrlForState } = require("../index");
const players = require("../players");

const PAGE_URL = "https://www.youtube.com/watch?v=jNQXAC9IVRw&token=SECRET";

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "enhanced-mpv-player-"));
}

function resolvedSource() {
  return {
    videoId: "jNQXAC9IVRw",
    playUrl: "https://cdn.example.com/video.mp4",
    audioUrl: null,
    headersPayload: {},
    title: "Test Video",
    duration: 120,
    useYtdl: false,
    cacheHit: true,
    inFlightWaited: false,
  };
}

function baseDeps(registryFile, overrides = {}) {
  return {
    registryFile,
    lockTimeoutMs: 500,
    retireTimeoutMs: 0,
    readConfig: () => ({ launchMode: "replace" }),
    resolveLaunchSource: async () => resolvedSource(),
    findMpv: () => "C:\\mpv\\mpv.exe",
    spawn: () => ({ pid: 6000, unref() {} }),
    isProcessAlive: () => true,
    processLooksLikeMpv: () => true,
    isPlayerWindowVisible: () => true,
    sendIpc: async (command) => ({ error: "success", data: command[1] === "pid" ? 4321 : false }),
    loadFileIpc: async () => true,
    ...overrides,
  };
}

describe("launchThin player registry", () => {
  let dir;
  let registryFile;

  beforeEach(() => {
    dir = makeTempDir();
    registryFile = path.join(dir, "players.json");
  });

  afterEach(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // temp dir cleanup is best effort
    }
  });

  function writeLivePlayer(overrides = {}) {
    players.writeRegistry(registryFile, {
      launches: [{
        id: "thin-old",
        pid: 4321,
        pipe: "\\\\.\\pipe\\enhanced-mpv-4321-0",
        kind: "thin",
        startedAt: "2026-11-29T10:00:00.000Z",
        pageUrl: "https://www.youtube.com/watch",
        ...overrides,
      }],
    });
  }

  it("reuses a live player for Launch and sends loadfile replace", async () => {
    writeLivePlayer();
    const loadCalls = [];
    let spawns = 0;
    const deps = baseDeps(registryFile, {
      spawn: () => { spawns += 1; return { pid: 7000, unref() {} }; },
      loadFileIpc: async (url, mode, start, pipe, extra) => {
        loadCalls.push({ url, mode, start, pipe, extra });
        return true;
      },
    });

    const res = await launchThin({ action: "launch", mode: "play", url: PAGE_URL, start: 42 }, deps);

    assert.equal(res.ok, true);
    assert.equal(res.reused, true);
    assert.equal(res.pid, 4321);
    assert.equal(res.ipcPipe, "\\\\.\\pipe\\enhanced-mpv-4321-0");
    assert.equal(spawns, 0);
    assert.equal(loadCalls.length, 1);
    assert.equal(loadCalls[0].mode, "replace");
    assert.equal(loadCalls[0].pipe, "\\\\.\\pipe\\enhanced-mpv-4321-0");
    assert.equal(loadCalls[0].start, 42);
    assert.equal(loadCalls[0].extra.options.ytdl, "no");
    assert.equal(players.readRegistry(registryFile).launches[0].pageUrl, "https://www.youtube.com/watch");
  });

  it("appends queued files over the recorded pipe", async () => {
    writeLivePlayer();
    const loadCalls = [];
    let spawns = 0;
    const deps = baseDeps(registryFile, {
      spawn: () => { spawns += 1; return { pid: 7000, unref() {} }; },
      loadFileIpc: async (url, mode, start, pipe) => {
        loadCalls.push({ url, mode, start, pipe });
        return true;
      },
    });

    const res = await launchThin({ action: "launch", mode: "queue", url: PAGE_URL, start: 5 }, deps);

    assert.equal(res.ok, true);
    assert.equal(res.reused, true);
    assert.equal(res.queued, true);
    assert.equal(spawns, 0);
    assert.equal(loadCalls.length, 1);
    assert.equal(loadCalls[0].mode, "append");
  });

  it("spawns a new player when the recorded pid is dead and rewrites the registry", async () => {
    writeLivePlayer({ pid: 1111, pipe: "\\\\.\\pipe\\enhanced-mpv-old" });
    let spawns = 0;
    const deps = baseDeps(registryFile, {
      isProcessAlive: () => false,
      spawn: () => { spawns += 1; return { pid: 7777, unref() {} }; },
    });

    const res = await launchThin({ action: "launch", mode: "play", url: PAGE_URL }, deps);

    assert.equal(res.ok, true);
    assert.equal(res.reused, false);
    assert.equal(spawns, 1);
    assert.equal(res.pid, 7777);
    const launches = players.readRegistry(registryFile).launches;
    assert.equal(launches.length, 1);
    assert.equal(launches[0].pid, 7777);
    assert.equal(launches[0].pipe, res.ipcPipe);
    assert.equal(launches[0].kind, "thin");
    assert.ok(launches[0].startedAt);
    assert.equal(launches[0].pageUrl, "https://www.youtube.com/watch");
    assert.ok(!JSON.stringify(launches).includes("SECRET"));
  });

  it("spawns a new player when the pid lives but the pipe does not answer", async () => {
    writeLivePlayer();
    let spawns = 0;
    const deps = baseDeps(registryFile, {
      sendIpc: async () => { throw new Error("ipc connect failed"); },
      spawn: () => { spawns += 1; return { pid: 8888, unref() {} }; },
    });

    const res = await launchThin({ action: "launch", mode: "play", url: PAGE_URL }, deps);

    assert.equal(res.reused, false);
    assert.equal(spawns, 1);
    assert.equal(players.readRegistry(registryFile).launches[0].pid, 8888);
  });

  it("replaces a live player whose recorded window is hidden", async () => {
    writeLivePlayer();
    let spawns = 0;
    let closed = null;
    const deps = baseDeps(registryFile, {
      isPlayerWindowVisible: () => false,
      closeHiddenPlayer: async (state) => { closed = state; },
      spawn: () => { spawns += 1; return { pid: 9999, unref() {} }; },
    });

    const res = await launchThin({ action: "launch", mode: "play", url: PAGE_URL }, deps);

    assert.equal(res.ok, true);
    assert.equal(res.reused, false);
    assert.equal(spawns, 1);
    assert.equal(closed.pid, 4321);
    assert.equal(players.readRegistry(registryFile).launches[0].pid, 9999);
  });

  it("spawns a new window when launchMode is new and keeps the old record", async () => {
    writeLivePlayer();
    let spawns = 0;
    let loads = 0;
    const deps = baseDeps(registryFile, {
      readConfig: () => ({ launchMode: "new" }),
      spawn: () => { spawns += 1; return { pid: 9000, unref() {} }; },
      loadFileIpc: async () => { loads += 1; return true; },
    });

    const res = await launchThin({ action: "launch", mode: "play", url: PAGE_URL }, deps);

    assert.equal(res.reused, false);
    assert.equal(spawns, 1);
    assert.equal(loads, 0);
    assert.equal(players.readRegistry(registryFile).launches.length, 2);
  });

  it("retires the old live player before spawning the replacement", async (t) => {
    writeLivePlayer();
    const killed = [];
    let alive = true;
    // The host kills the tree with taskkill /F /T on Windows and signals the pid
    // with SIGKILL elsewhere, so the test records whichever path this OS takes.
    const realKill = process.kill;
    t.mock.method(process, "kill", (pid, signal) => {
      if (String(pid) === "4321") {
        killed.push(String(pid));
        alive = false;
        return true;
      }
      return realKill.call(process, pid, signal);
    });
    const deps = baseDeps(registryFile, {
      isProcessAlive: () => alive,
      spawnSync: (cmd, args) => { killed.push(args[args.length - 1]); return { status: 0 }; },
      spawn: () => { alive = false; return { pid: 5551, unref() {} }; },
    });

    // noReuse forces the replace path: the old window is retired, not attached to.
    const res = await launchThin({ action: "launch", mode: "play", url: PAGE_URL, noReuse: true }, deps);

    assert.equal(res.ok, true);
    assert.equal(killed.length, 1, "the recorded pid is terminated exactly once");
    assert.equal(killed[0], "4321");
    assert.equal(players.readRegistry(registryFile).launches.length, 1);
    assert.equal(players.readRegistry(registryFile).launches[0].pid, 5551);
  });

  it("treats Queue with no recorded player like Launch", async () => {
    let spawns = 0;
    const deps = baseDeps(registryFile, {
      spawn: () => { spawns += 1; return { pid: 5555, unref() {} }; },
    });

    const res = await launchThin({ action: "launch", mode: "queue", url: PAGE_URL }, deps);

    assert.equal(res.ok, true);
    assert.equal(res.reused, false);
    assert.equal(res.queued, true);
    assert.equal(spawns, 1);
  });

  it("falls back to a fresh spawn when loadfile over the pipe fails", async () => {
    writeLivePlayer();
    let spawns = 0;
    const deps = baseDeps(registryFile, {
      retireTimeoutMs: 0,
      loadFileIpc: async () => { throw new Error("loadfile rejected"); },
      spawn: () => { spawns += 1; return { pid: 4444, unref() {} }; },
    });

    const res = await launchThin({ action: "launch", mode: "play", url: PAGE_URL }, deps);

    assert.equal(res.ok, true);
    assert.equal(res.reused, false);
    assert.equal(spawns, 1);
    assert.equal(players.readRegistry(registryFile).launches[0].pid, 4444);
  });

  it("strips query strings and fragments from the stored page URL", () => {
    assert.equal(pageUrlForState(PAGE_URL), "https://www.youtube.com/watch");
    assert.equal(pageUrlForState("https://example.com/a/b?token=x#frag"), "https://example.com/a/b");
    assert.equal(pageUrlForState("not a url"), "");
  });
});
