"use strict";

// Zero-idle MSE fallback: the relay replays the captured init segment before any
// teed chunk, the client always wins the race with a fresh append, and the host
// start/chunk/stop actions are a token-addressed round trip over loopback only.

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");

const { startMseStreamRelay } = require("../stream-relay");
const { buildPlan } = require("../stream-plan");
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
