"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createAudioRelays } = require("../audio-relays");
const { createRelayWindow } = require("../relay-window");
const { createHandoffSession, ALIGNING_TIMEOUT_MS } = require("../handoff-session");
const { sanitizeEvent } = require("../protocol");
const { rewriteManifestUrls, fetchSegmentsConcurrently } = require("../stream-relay");
const { raceProbes } = require("../probe-race");

test("launch controls accept only ordered commits, returns and refusal rollback", async () => {
  for (const muted of [true, false]) {
    const calls = [];
    let kills = 0;
    const session = createHandoffSession(async (args) => {
      calls.push(args);
      return { error: "success" };
    }, () => kills++);
    try {
      const control = (op, position, volume) => session.control({ op, position, volume, muted });
      for (const op of ["finish", "beginReturn", "returnFailed", "returned", "invalid"]) {
        assert.equal(await control(op, 4), false);
      }
      for (const position of [NaN, Infinity, -1, undefined]) assert.equal(await control("align", position), false);
      assert.equal(session.requestReturn(), false);
      assert.ok(await control("align", 0));
      assert.ok(await control("commit", 3.5, 2));
      assert.deepEqual(calls.at(-1).slice(-3), ["3.5", muted ? "yes" : "no", "1"]);
      session.markCommitted();
      assert.equal(await control("align", 1), false);
      assert.ok(await control("finish"));
      assert.equal(await control("cancel"), false);
      session.cancel();
      for (const op of ["returnFailed", "returned"]) {
        assert.ok(await control("beginReturn"));
        assert.ok(session.requestReturn());
        assert.equal(session.requestReturn(), false);
        assert.ok(await control(op));
        assert.equal(await control(op), false);
      }
      assert.equal(kills, 0);
    } finally { session.close(); }
  }
  let killed = 0;
  const session = createHandoffSession(async () => null, () => killed++);
  assert.equal(await session.control({ op: "align", position: 0 }), false);
  assert.ok(await session.control({ op: "cancel" }));
  session.cancel();
  assert.equal(killed, 1);
});

test("the handoff aligning deadline outlives the 8500 ms extraction budget", () => {
  assert.equal(ALIGNING_TIMEOUT_MS, 12000);
  assert.ok(ALIGNING_TIMEOUT_MS > 8500, "the host aligning watchdog must outlive the extraction join");
  const delays = [];
  const timers = new Map();
  let nextTimer = 0;
  const clock = {
    now: () => 0,
    setTimeout: (fn, ms) => { delays.push(ms); const id = ++nextTimer; timers.set(id, fn); return id; },
    clearTimeout: (id) => { timers.delete(id); },
  };
  const session = createHandoffSession(async () => null, () => {}, { clock });
  try {
    assert.ok(delays.includes(ALIGNING_TIMEOUT_MS),
      "session creation arms the aligning deadline, got " + delays.join(","));
  } finally {
    session.close();
  }
  assert.equal(timers.size, 0, "close clears the aligning timer");
});

test("termination attribution survives sanitization without secrets", () => {
  const clean = sanitizeEvent({
    event: "ended", code: 0, cause: "eof", launchId: "planned-1-2",
    termination: {
      exitCode: 2, signal: "SIGTERM", elapsedMs: 123, initiator: "host-idle-quit",
      rungReason: "http-error", url: "https://cdn.example.test/secret?token=SECRETTOKEN123",
    },
  });
  assert.deepEqual(clean.termination, {
    exitCode: 2, signal: "SIGTERM", elapsedMs: 123, initiator: "host-idle-quit", rungReason: "http-error",
  });
  const dirty = sanitizeEvent({
    event: "failed", reason: "x", code: "PLAN_NO_FRAME", launchId: "planned-1-3",
    termination: {
      exitCode: "https://cdn.example.test/secret", signal: "https://cdn.example.test/secret",
      elapsedMs: -5, initiator: "https://cdn.example.test/secret", rungReason: "https://cdn.example.test/secret",
    },
  });
  assert.equal(JSON.stringify(dirty).includes("SECRETTOKEN123"), false);
  assert.equal(JSON.stringify(dirty).includes("cdn.example.test"), false);
  assert.deepEqual(dirty.termination, {
    exitCode: null, signal: null, elapsedMs: null, initiator: "mpv", rungReason: "other",
  });
});

test("audio listeners coalesce identical headers, preserve order and close late sockets once", async () => {
  let opens = 0;
  const stopped = [];
  const pool = createAudioRelays(async () => {
    const id = ++opens;
    if (id === 3) throw Error("offline");
    if (id === 4) return "local";
    if (id === 5) return { token: id };
    return { token: id, relayUrl: "local" + id };
  }, (id) => { stopped.push(id); if (id === 2) throw Error("already closed"); });
  const make = (i) => ({ url: "https://media.test/audio", headers: { "X-Track": String(i) } });
  assert.equal((await pool.prepare(make(0), { "x-track": "0" })).url, make(0).url);
  const values = await Promise.all([1, 2, 1, 3, 4, 5].map((n) => pool.prepare(make(n))));
  assert.deepEqual(values.map((item) => item.url), ["local1", "local2", "local1", make(3).url, "local", make(5).url]);
  const late = pool.prepare(make(6));
  pool.close();
  pool.close();
  assert.deepEqual(await late, make(6));
  assert.deepEqual(await pool.prepare(make(7)), make(7));
  assert.deepEqual(stopped.sort(), [1, 2, 5, 6]);
  assert.deepEqual(await fetchSegmentsConcurrently([], {}), []);
});

const base = "https://media.test/index.m3u8";
const playlist = (file, seq = 8, duration = 4) =>
  "#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:" + seq + "\n#EXT-X-MAP:URI=\"init.mp4\"\n#EXTINF:" + duration + ",\n" + file + "\n";

test("renewal matches a unique path, discontinuity, duration, origin and sequence", async () => {
  const old = "https://media.test/movie.ts";
  // A fragment changes URL identity without persisting a signed request.
  const fresh = old + "#revision";
  for (const replacement of [playlist(fresh), playlist(old), playlist(fresh, 9), playlist(fresh, 8, 6),
    playlist(fresh.replace("media", "other")), playlist("other.ts"), playlist("http://127.0.0.1/blocked"),
    playlist("data:invalid"), playlist("http://["), playlist(fresh).replace("#EXTINF", "#EXT-X-DISCONTINUITY\n#EXTINF"),
    playlist(fresh).replace("#EXTINF", "#EXT-X-BYTERANGE:12\n#EXTINF"), "invalid"]) {
    const reads = [];
    const scope = createRelayWindow(base, playlist(old), async (url, limit, signal) => {
      reads.push({ url, limit, signal });
      return { url, statusCode: 200, body: Buffer.from(url === base ? replacement : "bytes") };
    });
    assert.equal(reads.length, 2);
    assert.equal((await scope.take(old)).toString(), "bytes");
    assert.equal(scope.take(old), undefined);
    assert.equal(await scope.renew(base), null);
    const answers = await Promise.all(Array.from({ length: 12 }, () => scope.renew(old)));
    assert.ok(answers.every((url) => url === (replacement === playlist(fresh) ? fresh : null)));
    assert.equal(await scope.renew(old), null);
    assert.equal(reads.length, 3);
    assert.equal(scope.replacement(old), replacement === playlist(fresh) ? fresh : old);
    scope.observe(playlist(old) + "#EXTINF:4,\n" + old);
    assert.equal(await scope.renew(old), null);
    scope.close();
    assert.ok(reads.every((item) => item.signal.aborted));
    assert.equal(await scope.renew(old), null);
  }
});

test("expired prefetch, failed refresh, malformed and cross-origin maps stay on direct reads", async () => {
  const old = "https://media.test/a.ts";
  for (const map of ["http://[", "https://other.test/init"]) {
    let now = 0;
    const scope = createRelayWindow(base, playlist(old).replace("init.mp4", map), async (url) => {
      if (map.endsWith("[")) throw Error("unavailable");
      return { url, statusCode: 404 };
    }, () => now);
    now = 5100;
    assert.equal(scope.take(old), null);
    assert.equal(await scope.renew(old), null);
    scope.close();
  }
  const stitched = "#EXTM3U\n#EXT-X-CUE-OUT:4\n#EXTINF:4,\nad.ts\n#EXT-X-CUE-IN\n#EXTINF:4,\ncontent.ts";
  assert.match(rewriteManifestUrls(stitched, "local/", base, true), /ad\.ts/);
  assert.doesNotMatch(rewriteManifestUrls(stitched, "local/", base), /ad\.ts/);
});

test("a completed probe race cannot be changed by late arrivals or leave a deadline behind", async () => {
  let release;
  const late = new Promise((resolve) => { release = resolve; });
  const candidates = [{ url: "https://media.test/a" }, { url: "https://media.test/b", staticScore: 15 }];
  const signals = [];
  const handle = setTimeout(() => {}, 1000);
  try {
    const result = await raceProbes(candidates, { raceBudgetMs: 20 }, async (item, options) => {
      signals.push(options.signal);
      if (item === candidates[1]) await late;
      return { ok: true };
    });
    assert.ok(signals.every((signal) => signal.aborted));
    assert.equal(result.winner.candidate, candidates[0]);
    release();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(result.results.length, 1);
  } finally { clearTimeout(handle); }
});

test("MSE init replay, queue limits and timer cleanup survive reconnect, idle and bind failure", async () => {
  const { startMseStreamRelay } = require("../mse-relay");
  const { EventEmitter } = require("node:events");
  for (const fail of [true, false]) {
    let accept, at = 0;
    const timers = new Set();
    const server = Object.assign(new EventEmitter(), {
      address: () => ({ port: 12345 }), close() {},
      listen(_port, _ip, ready) { if (fail) this.emit("error", Error("occupied")); else ready(); },
    });
    const tracks = ["video", "audio"].map((kind) => ({ kind, initBase64: Buffer.from(kind).toString("base64") }));
    const pending = startMseStreamRelay({ tracks }, {
      createServer: (handler) => { accept = handler; return server; }, now: () => at,
      setInterval(fn) { timers.add(fn); return fn; }, clearInterval(fn) { timers.delete(fn); },
    });
    if (fail) {
      await assert.rejects(pending, /occupied/);
    } else {
      const relay = await pending;
      const sink = (url) => {
        const writes = [];
        const response = Object.assign(new EventEmitter(), {
          writeHead(code) { this.code = code; }, end() { this.writableEnded = true; },
          write(bytes) { writes.push(bytes.toString()); }, writes,
        });
        accept({ url: new URL(url).pathname }, response);
        return response;
      };
      assert.equal(sink("http://localhost/unknown").code, 404);
      for (const kind of ["video", "audio"]) {
        const url = relay[kind + "RelayUrl"];
        const push = (size) => relay.pushChunk(kind, { length: size, toString: () => "chunk" });
        const limit = 16 * 1024 * 1024;
        push(limit);
        push(4);
        push(limit + 1);
        const first = sink(url);
        assert.deepEqual(first.writes, [kind, "chunk"]);
        first.writableLength = limit - 2;
        assert.ok(push(4));
        assert.equal(first.writes.length, 2);
        const second = sink(url);
        assert.ok(first.writableEnded);
        first.emit("close");
        assert.ok(push(1));
        assert.deepEqual(second.writes, [kind, "chunk"]);
      }
      relay.endStream();
      assert.equal(relay.pushChunk("video", Buffer.from("late")), false);
      assert.ok(sink(relay.videoRelayUrl).writableEnded);
      at = 31000;
      for (const tick of timers) tick();
      assert.ok(relay.isClosed());
      relay.close();
    }
    assert.equal(timers.size, 0);
  }
});
