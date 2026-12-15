"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const http = require("node:http");
const { createMemoryMaster } = require("../memory-master");
const { launchPlanned } = require("../index");
const { synthesizeMaster, renderMaster } = require("../stream-plan");

const VIDEO = "https://cdn.example.test/video.m3u8?sig=SECRET";
const AUDIO = "https://cdn.example.test/audio.m3u8?sig=SECRET";
const lines = () => [
  "#EXTM3U",
  "#EXT-X-VERSION:3",
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Default",DEFAULT=YES,AUTOSELECT=YES,URI="' + AUDIO + '"',
  "#EXT-X-STREAM-INF:BANDWIDTH=8000000,AUDIO=\"aud\"",
  VIDEO,
  "",
];

class FakeChild extends EventEmitter {
  constructor(pid = 7799) {
    super();
    this.pid = pid;
    this.stdout = new EventEmitter();
    this.stderr = new EventEmitter();
    this.killed = false;
  }
  kill() { this.killed = true; }
}

function get(url, method = "GET") {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      }));
    });
    req.on("error", reject);
    req.end();
  });
}

async function until(predicate, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("condition not met in time");
}

describe("memory master", () => {
  it("sensitive synthesis invokes no filesystem writer", () => {
    const writes = [];
    const original = fs.writeFileSync;
    fs.writeFileSync = (...args) => { writes.push(String(args[0])); return original(...args); };
    try {
      const rendered = renderMaster({
        url: VIDEO, kind: "hls-video-only", headers: { Cookie: "s=SECRET" },
        audioFiles: [{ url: AUDIO, headers: {} }],
      }, { pageUrl: "https://page.test/watch" }, {});
      assert.ok(rendered && rendered.sensitive === true, "credentialed material is sensitive");
      const master = synthesizeMaster({
        url: VIDEO, kind: "hls-video-only", headers: { Cookie: "s=SECRET" },
        audioFiles: [{ url: AUDIO, headers: {} }],
      }, { pageUrl: "https://page.test/watch" }, { memoryMaster: true });
      assert.ok(master);
      assert.equal(master.localPath, null);
      assert.equal(master.url, null);
      assert.ok(master.masterSpec && Array.isArray(master.masterSpec.lines));
      assert.equal(master.masterSpec.videoLine, 5);
    } finally {
      fs.writeFileSync = original;
    }
    assert.equal(writes.filter((p) => p.includes("enhanced-mpv-")).length, 0,
      "no master file is written, even briefly");
  });

  it("a wrong route cannot read a master", async () => {
    const handle = await createMemoryMaster({ lines: lines(), children: [VIDEO, AUDIO] });
    try {
      const wrong = await get(handle.url.replace("/master.m3u8", "/other.m3u8"));
      assert.equal(wrong.status, 404);
      const verb = await get(handle.url, "POST");
      assert.equal(verb.status, 405);
      const ok = await get(handle.url);
      assert.equal(ok.status, 200);
      assert.equal(ok.headers["cache-control"], "no-store");
      assert.ok(ok.body.includes(VIDEO));
      const head = await get(handle.url, "HEAD");
      assert.equal(head.status, 200);
      assert.equal(head.body, "");
    } finally {
      handle.close();
    }
  });

  it("publication failure retains isolated audio or fails closed", async () => {
    const spec = { lines: lines(), videoLine: 4, children: [VIDEO, AUDIO], sensitive: true };
    const entry = {
      kind: "hls-synthesized", url: null, localPath: null, masterSpec: spec,
      sourceUrl: VIDEO, headers: {}, subs: [],
      audioFiles: [{ url: AUDIO, headers: {} }],
      embeddedAudioUrls: [AUDIO],
    };
    const child = new FakeChild();
    const spawned = [];
    const pending = launchPlanned({
      action: "launchPlan",
      intent: { pageUrl: "https://page.test/watch", candidates: [{ url: VIDEO, kind: "hls-video-only" }] },
    }, () => {}, {
      config: {}, findMpv: () => "C:/mpv/mpv.exe",
      spawn: (_bin, args) => { spawned.push(args); return child; },
      sendIpc: async () => ({ error: "success", data: null }),
      allowLoopback: true, pollMs: 1000, noFrameTimeoutMs: 10000, retireTimeoutMs: 20,
      launchThin: async () => ({ ok: false, error: "unused", code: "NOPE" }),
      buildPlan: async () => ({ primary: entry, fallbacks: [], reasons: [], subs: [], probes: [] }),
      createMemoryMaster: async () => { throw new Error("bind failed"); },
    });
    await until(() => spawned.length > 0);
    child.emit("exit", 0);
    const result = await pending;
    assert.ok(result && typeof result === "object");
    assert.equal(entry.url, VIDEO, "the original validated source is retained");
    assert.deepEqual(entry.audioFiles.map((a) => a.url), [AUDIO],
      "scoped audio survives the publication failure");

    const doomed = {
      kind: "hls-synthesized", url: null, localPath: null,
      masterSpec: spec, sourceUrl: "file:///outside.m3u8", headers: {}, audioFiles: [], subs: [],
    };
    let spawns = 0;
    const failed = await launchPlanned({
      action: "launchPlan",
      intent: { pageUrl: "https://page.test/watch", candidates: [{ url: VIDEO, kind: "hls-video-only" }] },
    }, () => {}, {
      config: {}, findMpv: () => "C:/mpv/mpv.exe",
      spawn: () => { spawns++; return new FakeChild(); },
      sendIpc: async () => ({ error: "success", data: null }),
      allowLoopback: true, pollMs: 5,
      launchThin: async () => ({ ok: false, error: "unused", code: "NOPE" }),
      buildPlan: async () => ({ primary: doomed, fallbacks: [], reasons: [], subs: [], probes: [] }),
      createMemoryMaster: async () => { throw new Error("bind failed"); },
    });
    assert.equal(failed.ok, false);
    assert.equal(failed.code, "MASTER_UNAVAILABLE");
    assert.equal(spawns, 0, "fail-closed never spawns a player");
  });

  it("replacement after first GET is refused", async () => {
    const handle = await createMemoryMaster({ lines: lines(), children: [VIDEO, AUDIO] });
    try {
      const relayed = "http://127.0.0.1:9999/0123456789abcdef0123456789abcdef/video.m3u8";
      assert.equal(handle.replace(0, relayed), true);
      const first = await get(handle.url);
      assert.ok(first.body.includes(relayed));
      assert.equal(handle.replace(0, VIDEO), false, "served text is frozen");
      const second = await get(handle.url);
      assert.ok(second.body.includes(relayed));
      assert.equal(handle.replace(99, relayed), false);
    } finally {
      handle.close();
    }
  });

  it("close before listen frees every owner", async () => {
    const controller = new AbortController();
    const pending = createMemoryMaster({ lines: lines(), children: [VIDEO, AUDIO], signal: controller.signal });
    controller.abort();
    await assert.rejects(pending, (err) => err && err.code === "MASTER_UNAVAILABLE");

    const handle = await createMemoryMaster({ lines: lines(), children: [VIDEO, AUDIO] });
    const url = handle.url;
    assert.equal((await get(url)).status, 200);
    handle.close();
    await assert.rejects(get(url), (err) => err && err.code === "ECONNREFUSED");
  });
});
