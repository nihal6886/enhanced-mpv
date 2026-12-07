"use strict";

// Zero-idle MSE fallback: the relay replays the captured init segment before any
// teed chunk, the client always wins the race with a fresh append, and the host
// start/chunk/stop actions are a token-addressed round trip over loopback only.

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");

const streamRelay = require("../stream-relay");
const { startMseStreamRelay } = streamRelay;
const { buildPlan, parseHls, manifestResultFromBody, readHlsMedia } = require("../stream-plan");
const { handle } = require("../index");

function readRelay(url, onResponse) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      }));
      res.on("error", reject);
      if (onResponse) onResponse(res);
    });
    req.on("error", reject);
  });
}

test("mse relay replays the init segment before the first teed chunk", async () => {
  const relay = await startMseStreamRelay({
    tracks: [{ kind: "video", mime: "video/mp4", initBase64: Buffer.from("INIT").toString("base64") }],
  });
  try {
    assert.equal(relay.pushChunk("video", Buffer.from("CHUNK1")), true);
    const received = await readRelay(relay.videoRelayUrl, () => relay.endStream());
    assert.equal(received.status, 200);
    assert.equal(received.headers["content-type"], "video/mp4");
    assert.equal(received.body, "INITCHUNK1");
    assert.equal(relay.audioRelayUrl, "", "a video-only relay exposes no audio url");
  } finally {
    relay.close();
  }
});

test("mse relay replays the init segment to a second connection", async () => {
  const relay = await startMseStreamRelay({
    tracks: [{ kind: "video", mime: "video/mp4", initBase64: Buffer.from("INIT").toString("base64") }],
  });
  try {
    assert.equal(relay.pushChunk("video", Buffer.from("CHUNK1")), true);
    // First client behaves like a probe: it reads the stream and keeps the
    // connection open, which is exactly how the init segment used to be eaten.
    let firstConnected;
    const firstConnectedPromise = new Promise((resolve) => { firstConnected = resolve; });
    const firstPromise = readRelay(relay.videoRelayUrl, () => firstConnected());
    await firstConnectedPromise;
    // The second connect ends the first response on the server side.
    const second = await readRelay(relay.videoRelayUrl, () => relay.endStream());
    const first = await firstPromise;
    assert.equal(first.body, "INITCHUNK1", "the first client gets init plus the queued chunk");
    assert.equal(second.body, "INIT", "the init segment is replayed, not consumed by the first client");
  } finally {
    relay.close();
  }
});

test("mse relay candidate shape skips the click-time probe and keeps paired audio", async () => {
  const videoRelayUrl = "http://127.0.0.1:45678/token/video";
  const audioRelayUrl = "http://127.0.0.1:45678/token/audio";
  let fetches = 0;
  const plan = await buildPlan({
    pageUrl: "https://page.example.test/watch",
    candidates: [{
      url: videoRelayUrl,
      kind: "progressive",
      type: "mp4",
      headers: {},
      // tryMseFallbackLaunch's exact shape: the relay is live and already
      // verified, so a probe would steal the init segment from the player.
      liveBoosted: true,
      verified: true,
      score: 1,
      audioUrl: audioRelayUrl,
      audioHeaders: {},
    }],
  }, {}, {
    allowLoopback: true,
    fetch: () => {
      fetches += 1;
      throw new Error("the relay candidate must not be probed");
    },
  });
  assert.equal(fetches, 0, "liveBoosted + verified must skip probeCandidate");
  assert.equal(plan.primary.url, videoRelayUrl);
  assert.equal(plan.primary.audioFiles[0].url, audioRelayUrl, "audioUrl must survive as a split-audio file");
});

test("mse relay only serves its own token and path", async () => {
  const relay = await startMseStreamRelay({
    tracks: [{ kind: "video", mime: "video/mp4", initBase64: Buffer.from("INIT").toString("base64") }],
  });
  try {
    const wrongPath = relay.videoRelayUrl.replace(/\/video$/, "/nope");
    const received = await readRelay(wrongPath);
    assert.equal(received.status, 404);
  } finally {
    relay.close();
  }
});

test("host mseStart, mseChunk and mseStop form a token-addressed round trip", async () => {
  const initBase64 = Buffer.from("INIT").toString("base64");
  const started = await handle({
    action: "mseStart",
    tracks: [{ kind: "video", mime: "video/mp4", initBase64 }],
  });
  assert.equal(started.ok, true);
  assert.match(started.token, /^[a-f0-9]{24}$/);
  assert.match(started.videoRelayUrl, /^http:\/\/127\.0\.0\.1:\d+\/[a-f0-9]{24}\/video$/);
  assert.equal(started.audioRelayUrl, "");
  assert.deepEqual(started.command, []);

  const token = started.token;
  const chunk = await handle({
    action: "mseChunk",
    token,
    kind: "video",
    dataBase64: Buffer.from("CHUNK1").toString("base64"),
  });
  assert.equal(chunk.ok, true);

  const body = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("relay delivered no chunks")), 2000);
    if (timer.unref) timer.unref();
    const req = http.get(started.videoRelayUrl, (res) => {
      const chunks = [];
      res.on("data", (part) => {
        chunks.push(part);
        const text = Buffer.concat(chunks).toString("utf8");
        if (text.length >= 10) {
          clearTimeout(timer);
          req.destroy();
          resolve(text);
        }
      });
      res.on("error", () => {});
    });
    req.on("error", (err) => {
      if (err && err.code !== "ECONNRESET") reject(err);
    });
  });
  assert.equal(body.slice(0, 10), "INITCHUNK1");

  const stopped = await handle({ action: "mseStop", token });
  assert.equal(stopped.ok, true);

  const late = await handle({
    action: "mseChunk",
    token,
    kind: "video",
    dataBase64: Buffer.from("CHUNK2").toString("base64"),
  });
  assert.equal(late.ok, false, "a stopped relay rejects further chunks");
  assert.equal(late.code, "BAD_STATE");

  const unknown = await handle({ action: "mseStop", token: "unknown-token" });
  assert.equal(unknown.ok, true, "stopping an unknown relay is a no-op");

  const bogus = await handle({ action: "mseChunk", token, kind: "video", dataBase64: "" });
  assert.equal(bogus.ok, false);
});

test("parseHls and manifestResultFromBody strip loopback URIs when allowLoopback is false", async () => {
  const master = [
    "#EXTM3U",
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Secret",URI="http://127.0.0.1:9999/secret-audio.m3u8"',
    '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="Sub",URI="http://127.0.0.1:9999/secret-sub.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=1000000,AUDIO="aud",SUBTITLES="subs"',
    "http://127.0.0.1:9999/secret.m3u8",
    "#EXT-X-STREAM-INF:BANDWIDTH=800000",
    "https://cdn.example.test/720p.m3u8",
    "",
  ].join("\n");

  const parsed = parseHls(master, "https://cdn.example.test/master.m3u8");
  assert.deepEqual(parsed.variants.map((v) => v.url), ["https://cdn.example.test/720p.m3u8"]);
  assert.equal(parsed.groups.audio[0].url, null);
  assert.equal(parsed.groups.subtitles[0].url, null);

  const fromBody = manifestResultFromBody({
    url: "https://cdn.example.test/master.m3u8",
    kind: "hls-master",
    headers: {},
    manifestBody: master,
  });
  assert.equal(fromBody.ok, true);
  assert.deepEqual(fromBody.parsed.variants.map((v) => v.url), ["https://cdn.example.test/720p.m3u8"]);
  assert.equal(fromBody.parsed.groups.audio[0].url, null);
  assert.equal(fromBody.parsed.groups.subtitles[0].url, null);
  assert.equal(manifestResultFromBody({
    url: "http://127.0.0.1:9999/master.m3u8",
    kind: "hls-master",
    headers: {},
    manifestBody: master,
  }), null);

  let cancelled = false;
  const media = await readHlsMedia("https://cdn.example.test/variant.m3u8", {}, {
    fetch: async () => ({
      status: 200,
      url: "http://127.0.0.1:9999/secret.m3u8",
      headers: { get: () => "application/vnd.apple.mpegurl" },
      body: { cancel: async () => { cancelled = true; } },
      arrayBuffer: async () => Buffer.from("#EXTM3U\n"),
    }),
  });
  assert.equal(media, null);
  assert.equal(cancelled, true);
});

test("mse relay invokes onClose once and keeps an open socket alive under backpressure", async () => {
  const closedTokens = [];
  const relay = await startMseStreamRelay({
    tracks: [{ kind: "video", mime: "video/mp4", initBase64: Buffer.from("INIT").toString("base64") }],
    onClose: (t) => closedTokens.push(t),
  });
  let req = null;
  try {
    let clientRes = null;
    await new Promise((resolve, reject) => {
      req = http.get(relay.videoRelayUrl, (res) => {
        res.pause();
        clientRes = res;
        resolve();
      });
      req.on("error", (err) => {
        if (err && err.code !== "ECONNRESET") reject(err);
      });
    });
    assert.ok(clientRes);

    const megabyte = Buffer.alloc(1024 * 1024, 0x61);
    const results = [];
    for (let i = 0; i < 24; i += 1) {
      results.push(relay.pushChunk("video", megabyte));
    }
    assert.equal(results[0], true, "initial writes under the cap succeed");
    assert.equal(results.includes(false), false, "backpressure drops chunks without closing the relay");
    assert.equal(relay.isClosed(), false, "a slow client must not close the relay");
    assert.equal(relay.pushChunk("video", Buffer.from("AFTER")), true);
  } finally {
    if (req) req.destroy();
    relay.close();
    relay.close();
  }
  assert.deepEqual(closedTokens, [relay.token]);
  assert.equal(relay.isClosed(), true);
  assert.equal(relay.pushChunk("video", Buffer.from("AFTER")), false);
});

test("host mseChunk does not evict an open relay under backpressure", async () => {
  const origStart = streamRelay.startMseStreamRelay;
  let capturedRelay = null;
  streamRelay.startMseStreamRelay = async (opts) => {
    capturedRelay = await origStart(opts);
    return capturedRelay;
  };
  let req = null;
  try {
    const started = await handle({
      action: "mseStart",
      tracks: [{ kind: "video", mime: "video/mp4", initBase64: Buffer.from("INIT").toString("base64") }],
    });
    assert.equal(started.ok, true);

    let clientRes = null;
    await new Promise((resolve, reject) => {
      req = http.get(capturedRelay.videoRelayUrl, (res) => {
        res.pause();
        clientRes = res;
        resolve();
      });
      req.on("error", (err) => {
        if (err && err.code !== "ECONNRESET") reject(err);
      });
    });
    assert.ok(clientRes);

    const megabyte = Buffer.alloc(1024 * 1024, 0x61);
    const dataBase64 = megabyte.toString("base64");
    const results = [];
    for (let i = 0; i < 24; i += 1) {
      results.push(await handle({
        action: "mseChunk",
        token: started.token,
        kind: "video",
        dataBase64,
      }));
    }
    assert.equal(results.every((r) => r.ok === true), true,
      "excess chunks are acknowledged while the relay stays registered");
    assert.equal(capturedRelay.isClosed(), false);

    const stopped = await handle({ action: "mseStop", token: started.token });
    assert.equal(stopped.ok, true);
  } finally {
    streamRelay.startMseStreamRelay = origStart;
    if (req) req.destroy();
    if (capturedRelay) capturedRelay.close();
  }
});

test("isLoopbackUrl rejects all literal loopback forms but keeps RFC1918 hosts", () => {
  const { isLoopbackUrl } = require("../sanitizer");
  for (const url of [
    "http://127.0.0.2/",
    "http://127.255.0.1/",
    "http://0.0.0.0/",
    "http://[::]/",
    "http://[::ffff:7f00:1]/",
  ]) {
    assert.equal(isLoopbackUrl(url), true, url + " is loopback");
  }
  for (const url of [
    "http://localhost/",
    "http://[::1]/",
  ]) {
    assert.equal(isLoopbackUrl(url), true, url + " is loopback");
  }
  for (const url of [
    "http://192.168.1.10/",
    "http://10.0.0.5/",
    "http://172.16.0.9/",
  ]) {
    assert.equal(isLoopbackUrl(url), false, url + " stays allowed for LAN media servers");
  }
});

test("host mseChunk evicts closed relays and returns BAD_STATE without mseStop", async () => {
  const origStart = streamRelay.startMseStreamRelay;
  let capturedRelay = null;
  streamRelay.startMseStreamRelay = async (opts) => {
    capturedRelay = await origStart(opts);
    return capturedRelay;
  };
  try {
    const started = await handle({
      action: "mseStart",
      tracks: [{ kind: "video", mime: "video/mp4", initBase64: Buffer.from("INIT").toString("base64") }],
    });
    assert.equal(started.ok, true);

    const okChunk = await handle({
      action: "mseChunk",
      token: started.token,
      kind: "video",
      dataBase64: Buffer.from("CHUNK1").toString("base64"),
    });
    assert.equal(okChunk.ok, true);

    // Simulate the 30 s idle timer closing the relay without an mseStop message.
    capturedRelay.close();

    const rejected = await handle({
      action: "mseChunk",
      token: started.token,
      kind: "video",
      dataBase64: Buffer.from("CHUNK2").toString("base64"),
    });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.code, "BAD_STATE");
  } finally {
    streamRelay.startMseStreamRelay = origStart;
    if (capturedRelay) capturedRelay.close();
  }

  // Also verify pushChunk() === false evicts a still-registered entry and returns BAD_STATE.
  let pushCalls = 0;
  streamRelay.startMseStreamRelay = async () => ({
    token: "fakeclosed00000000000001",
    port: 0,
    videoRelayUrl: "http://127.0.0.1:1/fakeclosed00000000000001/video",
    audioRelayUrl: "",
    pushChunk: () => {
      pushCalls += 1;
      return false;
    },
    endStream: () => {},
    close: () => {},
  });
  try {
    const started = await handle({ action: "mseStart", tracks: [] });
    assert.equal(started.ok, true);

    const first = await handle({
      action: "mseChunk",
      token: started.token,
      kind: "video",
      dataBase64: Buffer.from("CHUNK").toString("base64"),
    });
    assert.deepEqual(first, { ok: false, error: "mse relay closed", code: "BAD_STATE", command: [] });

    const second = await handle({
      action: "mseChunk",
      token: started.token,
      kind: "video",
      dataBase64: Buffer.from("CHUNK").toString("base64"),
    });
    assert.deepEqual(second, { ok: false, error: "mse relay not found", code: "BAD_STATE", command: [] });
    assert.equal(pushCalls, 1, "the evicted token must not call pushChunk again");
  } finally {
    streamRelay.startMseStreamRelay = origStart;
  }
});
