"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const path = require("node:path");
const { createBridgePort } = require("../bridge-port");
const { bindRelay, createFramer, encodeMessage } = require("../protocol");
const { isLoopbackUrl, isSafePlanUrl } = require("../sanitizer");

const INIT = Buffer.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70]).toString("base64");
const videoTrack = { kind: "video", mime: "video/mp4", initBase64: INIT };
const audioTrack = { kind: "audio", mime: "audio/mp4", initBase64: INIT };

function planWith(url, extra = {}) {
  return {
    action: "launchPlan",
    intent: { candidates: [{ url, kind: "progressive", headers: {}, ...extra }] },
  };
}

describe("relay authority", () => {
  it("a caller flag grants no loopback on stdio", async () => {
    const child = spawn(process.execPath,
      [path.join(__dirname, "..", "index.js")],
      { windowsHide: true, shell: false, stdio: ["pipe", "pipe", "pipe"] });
    child.stderr.on("data", () => {});
    const messages = [];
    const framer = createFramer((msg) => messages.push(msg));
    child.stdout.on("data", (chunk) => framer.push(chunk));
    const exited = new Promise((resolve) => child.once("exit", (code) => resolve(code)));
    try {
      child.stdin.write(encodeMessage({
        action: "launchPlan",
        requirePlan: true,
        allowLoopback: true,
        intent: { candidates: [{ url: "http://127.0.0.1:9/movie.mp4", kind: "mp4", headers: {} }] },
      }));
      const deadline = Date.now() + 5000;
      while (!messages.some((m) => m && m.ok === false && (m.code === "BAD_PLAN" || m.code === "BAD_URL"))) {
        if (Date.now() > deadline) throw new Error("no terminal reply");
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(messages.some((m) => m.event === "started"), false);
      child.stdin.end();
      assert.equal(await Promise.race([
        exited, new Promise((resolve) => setTimeout(() => resolve("timeout"), 3000)),
      ]), 0);
    } finally {
      try { child.kill("SIGKILL"); } catch { /* already exited */ }
    }
  });

  it("a second port cannot claim another relay", async () => {
    const sent1 = [];
    const sent2 = [];
    const p1 = createBridgePort({ send: (m) => sent1.push(m) });
    const p2 = createBridgePort({ send: (m) => sent2.push(m) });
    try {
      const opened = await p1.receive({
        action: "relayOpen", requestId: "open-1", attemptId: "attempt-1", tracks: [videoTrack],
      });
      assert.equal(opened.ok, true);
      assert.match(opened.data.videoRelayUrl, /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]+\/video$/);
      assert.equal(opened.data.audioRelayUrl, null);
      const second = await p1.receive({
        action: "relayOpen", requestId: "open-2", attemptId: "attempt-1", tracks: [videoTrack],
      });
      assert.equal(second.ok, false);
      assert.equal(second.code, "BUSY");
      const claimed = await p2.receive({
        ...planWith(opened.data.videoRelayUrl),
        requestId: "plan-1", bridge: { version: 2, attemptId: "attempt-1" },
      });
      assert.equal(claimed.code, "BAD_RELAY");
      const wrongClose = await p1.receive({
        action: "relayClose", requestId: "close-1", attemptId: "attempt-other",
      });
      assert.equal(wrongClose.code, "BAD_RELAY");
      const closed = await p1.receive({
        action: "relayClose", requestId: "close-2", attemptId: "attempt-1",
      });
      assert.equal(closed.ok, true);
    } finally {
      p1.dispose();
      p2.dispose();
    }
  });

  it("mismatched audio or subtitle endpoints reject the entire launch", async () => {
    const port = createBridgePort({ send: () => {} });
    try {
      const opened = await port.receive({
        action: "relayOpen", requestId: "open-1", attemptId: "attempt-1",
        tracks: [videoTrack, audioTrack],
      });
      const lease = {
        attemptId: "attempt-1",
        videoRelayUrl: opened.data.videoRelayUrl,
        audioRelayUrl: opened.data.audioRelayUrl,
      };
      const good = planWith(lease.videoRelayUrl, { audioUrl: lease.audioRelayUrl });
      assert.equal(bindRelay(good, lease).ok, true);
      const badAudio = planWith(lease.videoRelayUrl, { audioUrl: "http://127.0.0.1:9/audio" });
      assert.deepEqual(bindRelay(badAudio, lease), { ok: false, code: "BAD_RELAY" });
      const badSub = planWith(lease.videoRelayUrl, { audioUrl: lease.audioRelayUrl });
      badSub.intent.subs = [{ url: lease.videoRelayUrl, kind: "subtitles" }];
      assert.deepEqual(bindRelay(badSub, lease), { ok: false, code: "BAD_RELAY" });
      const rejected = await port.receive({
        ...badSub, requestId: "plan-1", bridge: { version: 2, attemptId: "attempt-1" },
      });
      assert.equal(rejected.code, "BAD_RELAY");
    } finally {
      port.dispose();
    }
  });

  it("IPv4 mapped loopback is refused while LAN playback remains eligible", async () => {
    const mapped = "http://[::ffff:127.0.0.1]:9000/movie.mp4";
    assert.equal(isLoopbackUrl(mapped), true);
    assert.equal(isSafePlanUrl(mapped, {}), false);
    const lease = { attemptId: "attempt-1", videoRelayUrl: "http://127.0.0.1:11000/abcdef/video", audioRelayUrl: null };
    assert.deepEqual(bindRelay(planWith(mapped), lease), { ok: false, code: "BAD_RELAY" });
    const lan = "http://192.168.1.20:32400/movie.mp4";
    assert.equal(isLoopbackUrl(lan), false);
    assert.equal(isSafePlanUrl(lan, {}), true);
    assert.equal(bindRelay(planWith(lan), lease).ok, true);
  });
});
