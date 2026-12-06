"use strict";

// Zero-idle MSE fallback: the relay replays the captured init segment before any
// teed chunk, the client always wins the race with a fresh append, and the host
// start/chunk/stop actions are a token-addressed round trip over loopback only.

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");

const { startMseStreamRelay } = require("../stream-relay");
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
