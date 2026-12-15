"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const vm = require("node:vm");
const { createAppendQueue, startMseStreamRelay } = require("../mse-relay");
const { createAppendQueue: createBrowserAppendQueue } = require("../../browser-extension/shared/bridge-session.js");

const b64 = (text) => Buffer.from(text).toString("base64");
const part = (append, index, text, extra = {}) => ({
  kind: "video", append, index, count: 1, dataBase64: b64(text), ...extra,
});

describe("append flow", () => {
  it("native append throwing emits zero bytes", () => {
    const source = fs.readFileSync(
      path.join(__dirname, "..", "..", "browser-extension", "media-hook.js"), "utf8");
    class FakeSourceBuffer {
      constructor() { this.timestampOffset = 0; this.mode = "segment"; this.throwNext = false; }
      appendBuffer() {
        if (this.throwNext) throw new Error("native append failed");
      }
    }
    class FakeMediaSource {
      addSourceBuffer() { return new FakeSourceBuffer(); }
    }
    class FakeMediaElement {
      play() { return undefined; }
      load() {}
    }
    class FakeMutationObserver { observe() {} disconnect() {} }
    class FakeElement { attachShadow() { return { addEventListener() {} }; } }
    const dispatched = [];
    const listeners = {};
    const sandbox = {
      MediaSource: FakeMediaSource,
      SourceBuffer: FakeSourceBuffer,
      HTMLMediaElement: FakeMediaElement,
      Element: FakeElement,
      MutationObserver: FakeMutationObserver,
      EventTarget,
      CustomEvent: class {
        constructor(type, opts = {}) { this.type = type; this.detail = opts.detail; }
      },
      document: {
        addEventListener: (name, fn) => { (listeners[name] = listeners[name] || []).push(fn); },
        removeEventListener: () => {},
        dispatchEvent: (event) => { dispatched.push(event); return true; },
        querySelectorAll: () => [],
        createElement: () => ({ style: {}, setAttribute() {} }),
        documentElement: { addEventListener() {} },
        body: { appendChild() {} },
      },
      location: { href: "https://page.test/watch" },
      history: { pushState() {}, replaceState() {} },
      navigator: { userAgent: "test" },
      URL,
      fetch: async () => { throw new Error("no fetch"); },
      XMLHttpRequest: class {},
      performance: { now: () => 0 },
      addEventListener: () => {},
      removeEventListener: () => {},
      setTimeout, clearTimeout, setInterval, clearInterval,
      console: { log() {}, warn() {}, error() {} },
    };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(source, sandbox, { filename: "media-hook.js" });
    const sb = new FakeMediaSource().addSourceBuffer("video/mp4");
    const box = (type, payload) => {
      const body = Buffer.from(payload);
      const head = Buffer.alloc(8);
      head.writeUInt32BE(body.length + 8, 0);
      head.write(type, 4, "ascii");
      return Buffer.concat([head, body]);
    };
    sb.appendBuffer(box("ftyp", "isom0000"));
    sb.appendBuffer(box("moov", box("mvhd", "0000")));
    const reqListeners = listeners["__empv_media_req"] || [];
    assert.ok(reqListeners.length > 0, "hook request listener registered");
    for (const fn of reqListeners) {
      fn({ detail: JSON.stringify({ id: "1", op: "mseStart", attemptId: "attempt-1" }) });
    }
    const chunkEvents = () => dispatched.filter((e) => e.type === "__empv_mse_chunk");
    assert.equal(chunkEvents().length, 0);
    sb.throwNext = true;
    assert.throws(() => sb.appendBuffer(box("moof", "12345678")), /native append failed/);
    assert.equal(chunkEvents().length, 0);
  });

  it("five pending slices leave only four in flight", async () => {
    for (const create of [createAppendQueue, createBrowserAppendQueue]) {
      let calls = 0;
      const q = create({
        ordered: false,
        now: () => 0,
        push: () => { calls++; return new Promise(() => {}); },
      });
      const pending = [1, 2, 3, 4].map((append) => q.accept(part(append, 0, "x")));
      void pending;
      const fifth = await q.accept(part(5, 0, "x"));
      assert.equal(calls, 4);
      assert.equal(fifth.ok, false);
      assert.equal(fifth.code, "MSE_PRESSURE");
      assert.equal(fifth.data.status, "dropped");
      q.close();
    }
  });

  it("duplicate or missing slices cannot yield a partial write", async () => {
    const pushes = [];
    const t = 0;
    const q = createAppendQueue({
      ordered: true, now: () => t,
      push: (meta, buffer) => { pushes.push(buffer.toString()); return { status: "accepted" }; },
    });
    const first = await q.accept(part(1, 0, "AA", { count: 2 }));
    assert.equal(first.data.status, "buffered");
    const done = await q.accept(part(1, 1, "BB", { count: 2 }));
    assert.equal(done.data.status, "accepted");
    assert.deepEqual(pushes, ["AABB"]);

    const missingPushes = [];
    let t2 = 0;
    const q2 = createAppendQueue({
      ordered: true, now: () => t2,
      push: (meta, buffer) => { missingPushes.push(buffer.toString()); return { status: "accepted" }; },
    });
    await q2.accept(part(1, 0, "AA", { count: 2 }));
    t2 = 1001;
    const late = await q2.accept(part(1, 1, "BB", { count: 2 }));
    assert.equal(late.ok, false);
    assert.equal(late.code, "MSE_GAP");
    assert.deepEqual(missingPushes, []);

    const conflictPushes = [];
    const q3 = createAppendQueue({
      ordered: true, now: () => 0,
      push: (meta, buffer) => { conflictPushes.push(buffer.toString()); return { status: "accepted" }; },
    });
    await q3.accept(part(1, 0, "AA", { count: 2 }));
    const conflict = await q3.accept(part(1, 0, "ZZ", { count: 2 }));
    assert.equal(conflict.ok, false);
    assert.equal(conflict.code, "MSE_GAP");
    const after = await q3.accept(part(1, 1, "BB", { count: 2 }));
    assert.equal(after.ok, false);
    assert.deepEqual(conflictPushes, []);
  });

  it("a full paused channel drops whole appends and keeps init", async () => {
    const relay = await startMseStreamRelay({
      tracks: [{ kind: "video", mime: "video/mp4", initBase64: b64("INIT") }],
    });
    try {
      const big1 = Buffer.alloc(9 * 1024 * 1024, 1);
      const big2 = Buffer.alloc(9 * 1024 * 1024, 2);
      assert.equal(relay.pushAppend("video", big1), "accepted");
      assert.equal(relay.pushAppend("video", big2), "dropped");
      assert.equal(relay.pushAppend("video", Buffer.from("tail")), "accepted");
      const received = await new Promise((resolve, reject) => {
        const chunks = [];
        const req = http.get(relay.videoRelayUrl, (res) => {
          res.on("data", (chunk) => chunks.push(chunk));
          res.on("end", () => resolve(Buffer.concat(chunks)));
        });
        req.on("error", reject);
        setTimeout(() => relay.endStream(), 100);
      });
      const expected = Buffer.concat([Buffer.from("INIT"), big1, Buffer.from("tail")]);
      assert.deepEqual(received, expected);
    } finally {
      relay.close();
    }
  });

  it("changing offset stops the old generation", async () => {
    const pushes = [];
    const q = createAppendQueue({
      ordered: true, now: () => 0,
      push: (meta, buffer) => { pushes.push(buffer.toString()); return { status: "accepted" }; },
    });
    await q.accept(part(1, 0, "AA", { count: 2 }));
    q.close();
    const after = await q.accept(part(1, 1, "BB", { count: 2 }));
    assert.equal(after.ok, false);
    assert.equal(after.code, "MSE_GAP");
    assert.deepEqual(pushes, []);
  });

  it("clock cancellation emits MSE_CLOCK", async () => {
    for (const create of [createAppendQueue, createBrowserAppendQueue]) {
      const pushes = [];
      const q = create({
        ordered: true, now: () => 0,
        push: (meta, buffer) => { pushes.push(buffer.toString()); return { status: "accepted" }; },
      });
      await q.accept(part(1, 0, "AA", { count: 2 }));
      q.close("MSE_CLOCK");
      const after = await q.accept(part(1, 1, "BB", { count: 2 }));
      assert.equal(after.ok, false);
      assert.equal(after.code, "MSE_CLOCK");
      assert.equal(after.data.status, "dropped");
      assert.deepEqual(pushes, []);
    }
  });
});
