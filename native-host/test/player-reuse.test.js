"use strict";

const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { launchThin, pageUrlForState, launchPlanned } = require("../index");
const players = require("../players");
const { EventEmitter } = require("node:events");
const { randomUUID } = require("node:crypto");
const net = require("node:net");
const { loadFileIpc } = require("../mpv-launcher");

it("logs only loadfile operation, mode and outcome across an indexed-to-legacy retry", async (t) => {
  const opaque = randomUUID();
  const url = "https://media.example.test/" + opaque;
  const options = { "http-header-fields": opaque };
  const logs = [];
  const commands = [];
  t.mock.method(fs, "appendFileSync", (_file, line) => logs.push(line));
  t.mock.method(net, "connect", () => {
    const socket = new EventEmitter();
    socket.end = socket.destroy = () => {};
    socket.write = (body) => {
      const { command, request_id } = JSON.parse(body);
      let error = "success";
      if (command[0] === "loadfile") {
        commands.push(command);
        error = (command.length === 5 ? "invalid parameter " : "rejected ") + opaque;
      }
      socket.emit("data", JSON.stringify({ request_id, error, data: opaque }) + "\n");
    };
    queueMicrotask(() => socket.emit("connect"));
    return socket;
  });
  const failure = await loadFileIpc(url, "replace", 0, "fake", { options }).catch((error) => error);
  assert.equal(failure instanceof Error && !failure.message.includes(opaque), true);
  assert.equal(commands.length, 2);
  assert.equal(commands.every((command) => command[1] === url && command.at(-1)["http-header-fields"] === opaque), true);
  assert.deepEqual(commands.map((command) => command.length), [5, 4]);
  assert.equal(logs.length, 2);
  assert.equal(logs.every((line) => /^\[[^\]]+\] loadfile mode=replace form=(indexed|legacy) outcome=rejected\n$/.test(line)), true);
});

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

  for (const mode of ["thin", "standby"]) {
    it(mode + " handles async spawn failure before reporting a player", async () => {
      const deps = baseDeps(registryFile, { config: {}, spawn: () => {
        const child = new EventEmitter();
        queueMicrotask(() => { if (child.listenerCount("error")) child.emit("error", new Error("spawn failed")); });
        return child;
      } });
      const result = mode === "thin" ? await launchThin({ url: "https://example.test/video.mp4" }, deps)
        : await require("../index").prewarmStandbyPlayer({ prewarmPlayer: true }, deps);
      assert.equal(result.ok, false);
      assert.equal(players.readRegistry(registryFile).launches.length, 0);
    });
  }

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

  for (const replacement of [false, true]) {
    it("reuses the player and requires a new playlist id before attaching sidecars: " + replacement, async () => {
      const sent = [];
      writeLivePlayer();
      const url = resolvedSource().playUrl;
      let id = 1;
      const deps = baseDeps(registryFile, {
        fileLoadedWaitMs: 35,
        fileLoadedPollMs: 10,
        resolveLaunchSource: async () => ({
          ...resolvedSource(), subtitles: [{ url: "https://media.example.test/en.vtt", language: "en" }],
        }),
        materializeSubtitles: async () => ["reused.en.srt"],
        loadFileIpc: async () => { if (replacement) id += 1; return true; },
        sendIpc: async (command) => {
          sent.push(command);
          if (command[1] === "pid") return { error: "success", data: 4321 };
          if (command[1] === "playlist") return { error: "success", data: [{ id, filename: url, playing: true }] };
          if (command[1] === "time-pos") return { error: "success", data: 0 };
          return { error: "success" };
        },
      });
      const result = await launchThin({ url: "https://page.example.test/watch" }, deps);
      assert.equal(result.reused, true);
      assert.equal(sent.filter(([operation]) => operation === "sub-add").length, replacement ? 1 : 0);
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

describe("standby player reuse", () => {
  let dir;
  let registryFile;

  beforeEach(() => {
    dir = makeTempDir();
    registryFile = path.join(dir, "players.json");
  });

  afterEach(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch { /* Windows may still hold the file */ }
  });

  const STANDBY_PIPE = String.raw`\\.\pipe\enhanced-mpv-standby-7001`;

  function writeStandby(pid = 7001, pipe = STANDBY_PIPE) {
    const registry = {
      launches: [
        { id: "standby-" + pid, pid, pipe, kind: "standby", pageUrl: "https://example.com/watch", startedAt: new Date(Date.now() - 1000).toISOString() },
        { id: "old-planned", pid: 6001, pipe: String.raw`\\.\pipe\enhanced-mpv-old`, kind: "planned", pageUrl: "", startedAt: new Date(Date.now() - 5000).toISOString() },
      ],
    };
    fs.writeFileSync(registryFile, JSON.stringify(registry, null, 2));
    return pipe;
  }

  it("findStandby returns a live standby and ignores dead or planned entries", () => {
    const pipe = writeStandby();
    const live = players.findStandby(players.readRegistry(registryFile), { isProcessAlive: () => true });
    assert.ok(live, "a live standby must be found");
    assert.equal(live.pid, 7001);
    assert.equal(live.pipe, pipe);

    const dead = players.findStandby(players.readRegistry(registryFile), { isProcessAlive: () => false });
    assert.equal(dead, null, "a dead standby must never be reused");

    // A registry holding only a real launch has nothing to reuse.
    fs.writeFileSync(registryFile, JSON.stringify({
      launches: [{ id: "planned-1", pid: 6002, pipe: String.raw`\\.\pipe\enhanced-mpv-p1`, kind: "planned", startedAt: new Date().toISOString() }],
    }));
    assert.equal(players.findStandby(players.readRegistry(registryFile), { isProcessAlive: () => true }), null);
  });

  it("launchPlanned supervises a reused standby, attaching subs and audio before ended", async () => {
    const pipe = writeStandby();
    const sent = [];
    const telemetryPath = path.join(dir, "outcomes.jsonl");
    const outcomes = [];
    let reserved = false;
    let loaded = false;
    const session = {
      send(command) {
        sent.push(command);
        const name = command[0] === "get_property" ? command[1] : "";
        if (name === "playlist") return Promise.resolve({ error: "success", data: loaded
          ? [{ id: 2, filename: "https://cdn.example.test/video.m3u8", playing: true }] : [] });
        if (name === "pid") return Promise.resolve({ error: "success", data: 7001 });
        if (name === "time-pos") return Promise.resolve({ error: "success", data: 3.5 });
        if (name === "idle-active") return Promise.resolve({ error: "success", data: true });
        return Promise.resolve({ error: "success", data: null });
      },
      batchSend(commands) {
        reserved = !players.findStandby(players.readRegistry(registryFile), { isProcessAlive: () => true });
        sent.push(...commands);
        if (commands.some(([operation]) => operation === "loadfile")) loaded = true;
        return Promise.resolve(commands.map(() => ({ error: "success", data: null })));
      },
      close() { /* the standby keeps running */ },
    };
    let spawns = 0;
    const events = [];
    const res = await launchPlanned({
      action: "launchPlan",
      intent: {
        title: "Episode title from intent",
        candidates: [{ url: "https://cdn.example.test/video.m3u8", kind: "hls-video-only" }],
      },
    }, (event) => events.push(event), {
      registryFile,
      lockTimeoutMs: 500,
      retireTimeoutMs: 0,
      pollMs: 5,
      idleQuitGraceMs: 0,
      noFrameTimeoutMs: 2000,
      // Hermetic: never read the maintainer's real ~/.enhanced-mpv profile.
      config: { keepWarm: true, synthesizedMasterTtlMs: 0 },
      telemetryPath,
      originStrategy: { recordLaunchOutcomes: (_host, attempts) => outcomes.push(attempts) },
      standbyPipe: pipe,
      openIpcSession: () => session,
      findMpv: () => "C:/mpv/mpv.exe",
      spawn: () => { spawns += 1; throw new Error("a live standby must not be replaced by a spawn"); },
      isProcessAlive: (pid) => pid === 7001,
      materializeSubtitles: async () => ["C:/tmp/enhanced-mpv-sub-0.srt"],
      launchThin: async () => ({ ok: false, error: "unused", code: "NOPE" }),
      buildPlan: async () => ({
        primary: {
          url: "https://cdn.example.test/video.m3u8",
          kind: "hls-video-only",
          title: "Test Video",
          headers: {},
          audioFiles: [{ url: "https://cdn.example.test/audio.m3u8", language: "en", name: "English" }],
        },
        fallbacks: [{ url: "https://cdn.example.test/fallback.m3u8", kind: "hls-video-only", headers: {} }],
        subs: [{ url: "https://cdn.example.test/subs.vtt", language: "en", label: "English" }],
        reasons: [],
      }),
    });

    assert.equal(JSON.parse(fs.readFileSync(telemetryPath, "utf8")).firstFrame, true);
    assert.ok(reserved, "standby must be claimed before IPC handoff");
    assert.equal(outcomes.length, 1);
    assert.deepEqual(outcomes[0].map((a) => [a.firstFrame, a.failoverCount]), [[true, 0]]);
    assert.equal(res.ok, true);
    assert.equal(res.standbyReused, true);
    assert.equal(spawns, 0, "the standby must be reused, not replaced");
    assert.ok(sent.some((command) => command[0] === "set_property" && command[1] === "force-window" && command[2] === "yes"),
      "the reused window must be shown");
    const loads = sent.filter((command) => command[0] === "loadfile");
    assert.deepEqual(loads.map((command) => command[2]), ["replace", "append"]);
    assert.deepEqual(loads.map((command) => command[4]["force-media-title"]), ["Test Video", "Episode title from intent"]);
    assert.equal(sent.some(([operation, property]) => operation === "set_property" && property === "title"), false);
    assert.deepEqual(loads.map((command) => command[1]), [
      "https://cdn.example.test/video.m3u8",
      "https://cdn.example.test/fallback.m3u8",
    ]);
    // A reused window was never given -sub-files/-audio-file on a command line,
    // so both have to arrive over its pipe or the warm click plays bare video.
    assert.ok(sent.some((command) => command[0] === "sub-add"),
      "plan.subs must be attached over the standby pipe");
    assert.ok(sent.some((command) => command[0] === "audio-add"),
      "plan.primary.audioFiles must be attached over the standby pipe");

    // The full lifecycle, in order: a port that closes after "started" reads as
    // host-lost in background.js while it is still waiting for a frame.
    const names = events.map((event) => event.event);
    assert.deepEqual(names.filter((name) => ["started", "first-frame", "ended"].includes(name)),
      ["started", "first-frame", "ended"]);
    assert.equal(events.find((event) => event.event === "started").standbyReused, true);
    assert.ok(events.find((event) => event.event === "first-frame").ms >= 0);
    assert.equal(events.find((event) => event.event === "ended").cause, "quit");
    assert.equal(res.firstFrameMs >= 0, true);
    const registry = players.readRegistry(registryFile);
    const reused = registry.launches.find((entry) => entry.pid === 7001);
    assert.equal(reused.kind, "planned", "the reused player is no longer a standby");
  });

  it("reuses a live standby for an hls-synthesized primary master", async () => {
    const pipe = writeStandby();
    const localPath = path.join(dir, "enhanced-mpv-synthesized.m3u8");
    fs.writeFileSync(localPath, "#EXTM3U\n");
    const sent = [];
    const session = {
      send(command) {
        sent.push(command);
        const name = command[0] === "get_property" ? command[1] : "";
        if (name === "pid") return Promise.resolve({ error: "success", data: 7001 });
        if (name === "time-pos") return Promise.resolve({ error: "success", data: 3.5 });
        if (name === "idle-active") return Promise.resolve({ error: "success", data: true });
        return Promise.resolve({ error: "success", data: null });
      },
      batchSend(commands) {
        sent.push(...commands);
        return Promise.resolve(commands.map(() => ({ error: "success", data: null })));
      },
      close() { /* the standby keeps running */ },
    };
    let spawns = 0;
    const res = await launchPlanned({
      action: "launchPlan",
      intent: { candidates: [{ url: "https://cdn.example.test/video.m3u8", kind: "hls-video-only" }] },
    }, () => {}, {
      registryFile,
      lockTimeoutMs: 500,
      retireTimeoutMs: 0,
      pollMs: 5,
      idleQuitGraceMs: 0,
      noFrameTimeoutMs: 2000,
      config: { keepWarm: true, synthesizedMasterTtlMs: 0 },
      standbyPipe: pipe,
      openIpcSession: () => session,
      findMpv: () => "C:/mpv/mpv.exe",
      spawn: () => { spawns += 1; throw new Error("a live standby must not be replaced by a spawn"); },
      isProcessAlive: (pid) => pid === 7001,
      buildPlan: async () => ({
        primary: {
          url: localPath,
          localPath,
          kind: "hls-synthesized",
          title: "Synthesized Video",
          headers: {},
        },
        fallbacks: [],
        subs: [],
        reasons: [],
      }),
    });

    assert.equal(res.ok, true);
    assert.equal(res.standbyReused, true);
    assert.equal(spawns, 0, "the standby must be reused, not replaced");
    const loads = sent.filter((command) => command[0] === "loadfile");
    assert.equal(loads.length, 1);
    assert.equal(loads[0][1], localPath, "the local synthesized master must load over the standby pipe");
  });

  it("relays header-bearing audio when a standby is reused without global headers", async () => {
    const pipe = writeStandby();
    const sent = [];
    let loaded = false;
    const relayCalls = [];
    const stopped = [];
    const session = {
      send(command) {
        sent.push(command);
        const name = command[0] === "get_property" ? command[1] : "";
        if (name === "playlist") return Promise.resolve({ error: "success", data: loaded
          ? [{ id: 2, filename: "https://cdn.example.test/video.m3u8", playing: true }] : [] });
        if (name === "pid") return Promise.resolve({ error: "success", data: 7001 });
        if (name === "time-pos") return Promise.resolve({ error: "success", data: 3.5 });
        if (name === "idle-active") return Promise.resolve({ error: "success", data: true });
        return Promise.resolve({ error: "success", data: null });
      },
      batchSend(commands) {
        sent.push(...commands);
        if (commands.some(([operation]) => operation === "loadfile")) loaded = true;
        return Promise.resolve(commands.map(() => ({ error: "success", data: null })));
      },
      close() { /* the standby keeps running */ },
    };
    const relayUrl = "http://127.0.0.1:34567/audio/playlist.m3u8";
    const res = await launchPlanned({
      action: "launchPlan",
      intent: { candidates: [{ url: "https://cdn.example.test/video.m3u8", kind: "hls-video-only" }] },
    }, () => {}, {
      registryFile,
      lockTimeoutMs: 500,
      retireTimeoutMs: 0,
      pollMs: 5,
      idleQuitGraceMs: 0,
      noFrameTimeoutMs: 2000,
      config: { keepWarm: true, synthesizedMasterTtlMs: 0 },
      standbyPipe: pipe,
      openIpcSession: () => session,
      findMpv: () => "C:/mpv/mpv.exe",
      spawn: () => { throw new Error("a live standby must not be replaced by a spawn"); },
      isProcessAlive: (pid) => pid === 7001,
      startAudioRelay: async (url, headers) => {
        relayCalls.push({ url, headers });
        return { relayUrl, token: "audio-token" };
      },
      stopAudioRelay: (token) => stopped.push(token),
      buildPlan: async () => ({
        primary: {
          url: "https://cdn.example.test/video.m3u8",
          kind: "hls-video-only",
          title: "Test Video",
          headers: { Referer: "https://site.test/" },
          audioFiles: [{
            url: "https://cdn.example.test/audio.m3u8",
            language: "en",
            name: "English",
            headers: { Referer: "https://site.test/" },
          }],
        },
        fallbacks: [],
        subs: [],
        reasons: [],
      }),
    });

    assert.equal(res.ok, true);
    assert.equal(res.standbyReused, true);
    assert.equal(relayCalls.length, 1, "matching Referer still needs a relay on a standby");
    assert.equal(relayCalls[0].url, "https://cdn.example.test/audio.m3u8");
    assert.deepEqual(relayCalls[0].headers, { Referer: "https://site.test/" });
    assert.ok(sent.some((command) => command[0] === "audio-add" && command[1] === relayUrl),
      "the relayed 127.0.0.1 URL must be handed to audio-add");
    assert.equal(sent.some((command) => command[0] === "audio-add" &&
      command[1] === "https://cdn.example.test/audio.m3u8"), false,
    "the direct header-bearing URL must not be attached");
    assert.ok(sent.some((command) => command[0] === "set_property" &&
      command[1] === "referrer" && command[2] === "https://site.test/"),
    "the standby session must inherit the launch Referer");
    assert.deepEqual(stopped, ["audio-token"], "the relay must close when playback ends");
  });
});

it("binds the loading title to the accepted replace and leaves append on its own playlist entry", async (t) => {
  const commands = [];
  t.mock.method(net, "connect", () => {
    const socket = new EventEmitter();
    socket.end = socket.destroy = () => {};
    socket.write = (body) => {
      const { command, request_id } = JSON.parse(body);
      commands.push(command);
      const data = command[1] === "playlist/0/id" ? 19 : null;
      socket.emit("data", JSON.stringify({ request_id, error: "success", data }) + "\n");
    };
    queueMicrotask(() => socket.emit("connect"));
    return socket;
  });
  const url = "https://media.example.test/episode.mp4";
  await loadFileIpc(url, "replace", 0, "fake", { title: "Playing episode" });
  await loadFileIpc(url, "append", 0, "fake", { title: "Queued episode" });
  assert.deepEqual(commands.filter((c) => c[0] === "loadfile").map((c) => c.at(-1)["force-media-title"]),
    ["Playing episode", "Queued episode"]);
  assert.deepEqual(commands.filter((c) => c[1] === "enhanced-mpv-loading"),
    [["script-message", "enhanced-mpv-loading", "Playing episode", "19"]]);
});
