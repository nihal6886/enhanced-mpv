"use strict";

// WP-17 prime player: injected fake spawn/session only — no real mpv, no
// network, no media request may leave the prime before a verified claim.

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const path = require("node:path");
const { createPrime } = require("../prime-player");

class FakePrimeSession {
  constructor({ idle = true, ack = true, loadReply = "ok", playlist = [] } = {}) {
    this.commands = [];
    this.markers = new Set();
    this.idle = idle;
    this.ack = ack;
    this.loadReply = loadReply;
    this.playlistData = playlist;
    this.closedFlag = false;
  }
  async send(command) {
    this.commands.push(command);
    const [op, prop] = command;
    if (op === "get_property" && prop === "idle-active") {
      return { error: "success", data: this.idle };
    }
    if (op === "script-message" && command[1] === "enhanced-mpv-arm") {
      if (this.ack) {
        const epoch = JSON.parse(command[2]).epoch;
        queueMicrotask(() => this.emitMarker({ event: "prime-armed", epoch }));
      }
      return { error: "success", data: null };
    }
    if (op === "loadfile") {
      if (this.loadReply === "lost") throw new Error("ipc timeout");
      return { error: "success", data: null };
    }
    if (op === "get_property" && prop === "playlist") {
      return { error: "success", data: this.playlistData };
    }
    return { error: "success", data: null };
  }
  async batchSend(commands) {
    for (const command of commands) this.commands.push(command);
    return commands.map(() => ({ error: "success", data: null }));
  }
  onMarker(fn) {
    this.markers.add(fn);
    return () => this.markers.delete(fn);
  }
  emitMarker(marker) {
    for (const fn of [...this.markers]) fn(marker);
  }
  close() { this.closedFlag = true; }
  loadfiles() { return this.commands.filter((c) => c[0] === "loadfile"); }
}

class FakePrimeChild extends EventEmitter {
  constructor(pid = 777) {
    super();
    this.pid = pid;
    this.killed = false;
  }
  kill() { this.killed = true; }
}

function makePrime(sessionOpts = {}, primeOpts = {}) {
  const child = new FakePrimeChild();
  const session = new FakePrimeSession(sessionOpts);
  const prime = createPrime({
    spawn: () => ({ child, session, pipe: "\\\\.\\pipe\\prime-test" }),
    now: Date.now,
    ...primeOpts,
  });
  return { child, session, prime };
}

const primeCtx = (overrides = {}) => ({
  epoch: 1,
  held: true,
  rate: 1,
  entry: { url: "https://cdn.example.test/movie.mp4", kind: "mp4" },
  ...overrides,
});

describe("prime player", () => {
  it("a cancelled prime opens zero media and exits", async () => {
    const controller = new AbortController();
    const { child, session, prime } = makePrime({}, { signal: controller.signal });
    assert.equal(await prime.start(), true);
    controller.abort();
    assert.equal(prime.state, "closed");
    assert.equal(child.killed, true, "the idle child is exited on cancellation");
    assert.equal(session.loadfiles().length, 0, "zero media opened");
    assert.equal(await prime.claim(primeCtx()), "cold");
    assert.equal(session.loadfiles().length, 0);
  });

  it("a claimed PID is the supervised player", async () => {
    const { child, session, prime } = makePrime();
    assert.equal(await prime.start(), true);
    assert.equal(prime.state, "idle");
    assert.equal(await prime.claim(primeCtx()), "claimed");
    assert.equal(prime.pid, 777);
    assert.equal(prime.child, child, "the same child object is handed to the supervisor");
    assert.equal(prime.session, session, "the same session stays attached");
    assert.equal(prime.pipe, "\\\\.\\pipe\\prime-test");
    assert.equal(session.loadfiles().length, 1);
    const arm = session.commands.find((c) => c[1] === "enhanced-mpv-arm");
    assert.deepEqual(JSON.parse(arm[2]), { epoch: 1, held: true, rate: 1, loader: false, rungs: [0] });
    prime.close();
  });

  it("a stale PID or missing arm ack falls back before dispatch", async () => {
    const stale = makePrime();
    assert.equal(await stale.prime.start(), true);
    stale.child.emit("exit", 0);
    assert.equal(await stale.prime.claim(primeCtx()), "cold");
    assert.equal(stale.session.loadfiles().length, 0, "a dead prime never dispatches");

    const silent = makePrime({ ack: false });
    assert.equal(await silent.prime.start(), true);
    assert.equal(await silent.prime.claim(primeCtx()), "cold",
      "no arm ack within 120 ms falls back before dispatch");
    assert.equal(silent.session.loadfiles().length, 0);
    assert.equal(silent.child.killed, true, "the unacked prime is retired");
  });

  it("a lost load reply never opens the resource twice", async () => {
    const url = "https://cdn.example.test/movie.mp4";
    const adopted = makePrime({
      loadReply: "lost",
      playlist: [{ id: 1, filename: url, playing: true }],
    });
    assert.equal(await adopted.prime.start(), true);
    assert.equal(await adopted.prime.claim(primeCtx()), "claimed",
      "the unique matching playlist entry is adopted on reconcile");
    assert.equal(adopted.session.loadfiles().length, 1,
      "reconcile never dispatches a second loadfile");

    const lost = makePrime({ loadReply: "lost", playlist: [] });
    assert.equal(await lost.prime.start(), true);
    assert.equal(await lost.prime.claim(primeCtx()), "uncertain");
    assert.equal(lost.session.loadfiles().length, 1);
    assert.equal(lost.child.killed, true, "an uncertain prime is retired, not reused");
  });

  it("a fallback ladder uses normal supervised spawn", async () => {
    const ladder = makePrime();
    assert.equal(await ladder.prime.start(), true);
    assert.equal(await ladder.prime.claim(primeCtx({ fallbacks: 1 })), "cold");
    assert.equal(ladder.session.loadfiles().length, 0,
      "a ladder never reuses the prime; the caller spawns normally");
    assert.equal(ladder.child.killed, true);

    const feeder = makePrime();
    assert.equal(await feeder.prime.start(), true);
    assert.equal(await feeder.prime.claim(primeCtx({ feeder: true })), "cold");
    assert.equal(feeder.session.loadfiles().length, 0);
  });

  it("a claim aborted through ctx.signal falls back before dispatch", async () => {
    const { child, session, prime } = makePrime({ ack: false });
    assert.equal(await prime.start(), true);
    const controller = new AbortController();
    const claiming = prime.claim(primeCtx({ signal: controller.signal }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    controller.abort();
    assert.equal(await claiming, "cold",
      "ctx.signal cancellation reaches a claim in progress");
    assert.equal(session.loadfiles().length, 0, "aborted before dispatch: zero loadfiles");
    assert.equal(child.killed, true, "the aborted prime is retired");
  });

  it("a disconnected launch port closes the prime", async () => {
    const { createBridgePort } = require("../bridge-port");
    const controller = new AbortController();
    const { child, prime } = makePrime({}, { signal: controller.signal });
    const port = createBridgePort({
      send: () => {},
      close: () => {},
      primePlayer: async () => {
        void prime.start();
        return "starting";
      },
      primeCancel: () => controller.abort(),
    });
    const reply = await port.receive({ action: "primePlayer", requestId: "prime-1" });
    assert.equal(reply.data.state, "starting");
    for (let i = 0; i < 50 && prime.state !== "idle"; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(prime.state, "idle");
    port.dispose();
    assert.equal(prime.state, "closed", "port EOF cancels the primed player");
    assert.equal(child.killed, true);
  });

  it("idle verification is bounded and closes a never-ready prime", async () => {
    const { child, prime } = makePrime({ idle: false }, { idleDeadlineMs: 60 });
    assert.equal(await prime.start(), false);
    assert.equal(prime.state, "closed");
    assert.equal(child.killed, true);
  });

  it("the awaited delay stays ref'd (Node 20 cannot drain mid-claim)", () => {
    const source = fs.readFileSync(path.join(__dirname, "..", "prime-player.js"), "utf8");
    const start = source.indexOf("function delay(");
    const body = source.slice(start, source.indexOf("\n}", start));
    assert.ok(start > -1 && !/\.unref\s*\(/.test(body),
      "delay() settles idle polls and reconciles; an unref'd timer drains on Node 20");
  });
});
