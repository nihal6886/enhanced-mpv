"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { createResolveLease } = require("../resolve-lease");

const PAGE = "https://www.youtube.com/watch?v=abcdefghijk";
const entry = (extra = {}) => ({
  videoUrl: "https://cdn.example.test/video.mp4",
  audioUrl: "https://cdn.example.test/audio.mp4",
  headers: {}, audioHeaders: {}, subtitles: [],
  expiresAtMs: 100000, ...extra,
});
const flush = () => new Promise((resolve) => setImmediate(resolve));

describe("resolve lease", () => {
  it("default audio never serves an explicit dub", async () => {
    let calls = 0;
    const lease = createResolveLease({
      now: () => 1000,
      resolve: async () => { calls++; return entry(); },
    });
    const started = await lease.start({ pageUrl: PAGE, selectedAudioTrack: null, height: 0, holderId: 1 });
    assert.equal(started.data.state, "running");
    await flush();
    const dub = await lease.take({
      pageUrl: PAGE, height: 0, holderId: 2,
      selectedAudioTrack: { id: "140", language: "en", isDefault: false },
    }, 100);
    assert.equal(dub.state, "miss");
    assert.equal(dub.entry, null);
    const hit = await lease.take({ pageUrl: PAGE, height: 0, holderId: 1, selectedAudioTrack: null }, 100);
    assert.equal(hit.state, "hit");
    assert.equal(hit.entry.videoUrl, entry().videoUrl);
    assert.equal(calls, 1);
    lease.close();
  });

  it("a late worker result cannot overwrite a newer lease", async () => {
    const pending = [];
    const lease = createResolveLease({
      now: () => 1000,
      resolve: (input, signal) => new Promise((resolve) => {
        pending.push({ input, signal, resolve });
      }),
    });
    await lease.start({ pageUrl: PAGE, selectedAudioTrack: null, height: 0, holderId: 1 });
    await lease.start({
      pageUrl: "https://www.youtube.com/watch?v=xyzxyzxyz12",
      selectedAudioTrack: null, height: 0, holderId: 1,
    });
    assert.equal(pending.length, 2);
    assert.equal(pending[0].signal.aborted, true);
    pending[0].resolve(entry({ videoUrl: "https://cdn.example.test/stale.mp4" }));
    await flush();
    const stale = await lease.take({ pageUrl: PAGE, height: 0, holderId: 1, selectedAudioTrack: null }, 10);
    assert.equal(stale.state, "miss");
    const joinedPromise = lease.take({
      pageUrl: "https://www.youtube.com/watch?v=xyzxyzxyz12", height: 0, holderId: 1, selectedAudioTrack: null,
    }, 1000);
    pending[1].resolve(entry({ videoUrl: "https://cdn.example.test/fresh.mp4" }));
    const fresh = await joinedPromise;
    assert.equal(fresh.state, "joined");
    assert.equal(fresh.entry.videoUrl, "https://cdn.example.test/fresh.mp4");
    lease.close();
  });

  it("an in flight click starts exactly one extractor", async () => {
    let calls = 0;
    let finishResolve;
    const lease = createResolveLease({
      now: () => 1000,
      resolve: () => { calls++; return new Promise((resolve) => { finishResolve = resolve; }); },
    });
    const input = { pageUrl: PAGE, selectedAudioTrack: null, height: 720 };
    assert.equal((await lease.start({ ...input, holderId: 1 })).data.state, "running");
    assert.equal((await lease.start({ ...input, holderId: 2 })).data.state, "running");
    assert.equal(calls, 1);
    finishResolve(entry());
    const joined = await lease.take({ ...input, holderId: 2 }, 1000);
    assert.equal(joined.state, "joined");
    assert.equal(calls, 1);
    lease.close();
  });

  it("expired audio invalidates the pair", async () => {
    let now = 1000;
    const lease = createResolveLease({
      now: () => now,
      resolve: async () => entry({ expiresAtMs: 11000 }),
    });
    await lease.start({ pageUrl: PAGE, selectedAudioTrack: null, height: 0, holderId: 1 });
    await flush();
    now = 7000;
    const expired = await lease.take({ pageUrl: PAGE, height: 0, holderId: 1, selectedAudioTrack: null }, 100);
    assert.equal(expired.state, "expired");
    assert.equal(expired.entry, null);
    const after = await lease.take({ pageUrl: PAGE, height: 0, holderId: 1, selectedAudioTrack: null }, 100);
    assert.equal(after.state, "miss");
    lease.close();
  });

  it("the last subscriber aborts both worker and child", async () => {
    let seenSignal = null;
    let abortCalls = 0;
    const lease = createResolveLease({
      now: () => 1000,
      abort: () => { abortCalls++; },
      resolve: (_input, signal) => { seenSignal = signal; return new Promise(() => {}); },
    });
    await lease.start({ pageUrl: PAGE, selectedAudioTrack: null, height: 0, holderId: 1 });
    await lease.start({ pageUrl: PAGE, selectedAudioTrack: null, height: 0, holderId: 2 });
    lease.leave(1);
    assert.equal(seenSignal.aborted, false);
    lease.leave(2);
    assert.equal(seenSignal.aborted, true);
    assert.equal(abortCalls, 1);
    lease.close();
  });

  it("overflow and throttling create no retry or disk entry", async () => {
    let calls = 0;
    const lease = createResolveLease({
      now: () => 1000,
      resolve: async () => { calls++; return { overflow: true }; },
    });
    await lease.start({ pageUrl: PAGE, selectedAudioTrack: null, height: 0, holderId: 1 });
    await flush();
    const failed = await lease.take({ pageUrl: PAGE, height: 0, holderId: 1, selectedAudioTrack: null }, 100);
    assert.equal(failed.state, "failed");
    assert.equal(failed.entry, null);
    const again = await lease.take({ pageUrl: PAGE, height: 0, holderId: 1, selectedAudioTrack: null }, 100);
    assert.equal(again.state, "failed");
    assert.equal(calls, 1);
    lease.close();

    let throttleCalls = 0;
    const throttled = createResolveLease({
      now: () => 1000,
      resolve: async () => {
        throttleCalls++;
        const err = new Error("429 throttled");
        err.throttled = true;
        throw err;
      },
    });
    await throttled.start({ pageUrl: PAGE, selectedAudioTrack: null, height: 0, holderId: 1 });
    await flush();
    assert.equal((await throttled.take({ pageUrl: PAGE, height: 0, holderId: 1, selectedAudioTrack: null }, 100)).state, "failed");
    assert.equal(throttleCalls, 1);
    throttled.close();
  });

  it("a resolver ignoring its signal fails EXTRACT_BUSY after the exit window", async () => {
    let calls = 0;
    let seenSignal = null;
    const lease = createResolveLease({
      now: () => 1000,
      resolve: (_input, signal) => { calls++; seenSignal = signal; return new Promise(() => {}); },
    });
    await lease.start({ pageUrl: PAGE, selectedAudioTrack: null, height: 0, holderId: 1 });
    const busy = await lease.take({ pageUrl: PAGE, height: 0, holderId: 1, selectedAudioTrack: null }, 20);
    assert.equal(seenSignal.aborted, true);
    assert.equal(busy.state, "failed");
    assert.equal(busy.code, "EXTRACT_BUSY");
    assert.equal(busy.entry, null);
    assert.equal(calls, 1, "no independent fallback extraction may start");
    lease.close();
  });

  it("a cancelled join that exits within 400 ms returns miss", async () => {
    let calls = 0;
    const lease = createResolveLease({
      now: () => 1000,
      resolve: (_input, signal) => {
        calls++;
        return new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      },
    });
    await lease.start({ pageUrl: PAGE, selectedAudioTrack: null, height: 0, holderId: 1 });
    const miss = await lease.take({ pageUrl: PAGE, height: 0, holderId: 1, selectedAudioTrack: null }, 20);
    assert.equal(miss.state, "miss");
    assert.equal(miss.code, undefined);
    assert.equal(miss.entry, null);
    assert.equal(calls, 1);
    lease.close();
  });
});
