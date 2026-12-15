"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { createCaptionQueue } = require("../caption-queue");

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const VTT = "WEBVTT\n\n00:00.000 --> 00:01.000\nHello\n\n";

describe("caption queue", () => {
  it("a fast selected track beats three slow alternatives", async () => {
    const tracks = [
      { url: "https://cdn.example.test/slow1.vtt" },
      { url: "https://cdn.example.test/selected.vtt", selected: true },
      { url: "https://cdn.example.test/slow2.vtt" },
      { url: "https://cdn.example.test/slow3.vtt" },
    ];
    let remainingDone = false;
    const queue = createCaptionQueue(tracks, {
      materialize: async (sub) => {
        await delay(sub.selected ? 10 : 300);
        return [{ file: "/tmp/" + sub.url.split("/").pop(), sub }];
      },
    });
    void queue.remaining.then(() => { remainingDone = true; });
    const started = Date.now();
    const selected = await queue.selected;
    const elapsed = Date.now() - started;
    assert.equal(selected.length, 1);
    assert.equal(selected[0].sub.url, "https://cdn.example.test/selected.vtt");
    assert.equal(selected[0].outcome, "READY");
    assert.ok(elapsed < 150, "selected resolves without waiting for alternatives, took " + elapsed + "ms");
    assert.equal(remainingDone, false);
    const rest = await queue.remaining;
    assert.equal(rest.length, 3);
    queue.close();
  });

  it("a throttled origin issues no further request and uses existing cues", async () => {
    const now = 1000000;
    const nowFn = () => now;
    let calls = 0;
    const first = createCaptionQueue(
      [{ url: "https://throttle.example.test/api/timedtext?lang=en", selected: true }],
      {
        now: nowFn,
        materialize: async () => {
          calls++;
          throw Object.assign(new Error("http-status 429"), { code: "RATE_LIMITED" });
        },
      });
    assert.deepEqual(await first.selected, []);
    assert.equal(calls, 1);
    first.close();

    let secondMaterializeCalls = 0;
    const second = createCaptionQueue(
      [{ url: "https://throttle.example.test/api/timedtext?lang=es", selected: true }],
      {
        now: nowFn,
        requestCues: async () => VTT,
        materialize: async (sub) => {
          secondMaterializeCalls++;
          assert.ok(sub.inlineVtt, "existing cues are materialized locally, not re-fetched");
          return [{ file: "/tmp/cues.srt", sub }];
        },
      });
    const selected = await second.selected;
    assert.equal(selected.length, 1);
    assert.equal(selected[0].outcome, "READY");
    assert.equal(secondMaterializeCalls, 1, "only the local inline materialization runs");
    assert.equal(calls, 1, "the throttled origin receives no further request in cooldown");
    second.close();
  });

  it("a changed sid prevents delayed reselection", async () => {
    let releaseSlow;
    const slow = new Promise((resolve) => { releaseSlow = resolve; });
    const stale = createCaptionQueue(
      [{ url: "https://cdn.example.test/stale.vtt", selected: true }],
      {
        materialize: async (sub) => {
          await slow;
          return [{ file: "/tmp/stale.srt", sub }];
        },
      });
    stale.close();
    const fresh = createCaptionQueue(
      [{ url: "https://cdn.example.test/fresh.vtt", selected: true }],
      { materialize: async (sub) => [{ file: "/tmp/fresh.srt", sub }] });
    assert.equal((await fresh.selected)[0].file, "/tmp/fresh.srt");
    releaseSlow();
    assert.deepEqual(await stale.selected, [],
      "the superseded selection never reselects after its replacement lands");
    fresh.close();
  });

  it("expired generation drops a late cue reply", async () => {
    let materializeCalls = 0;
    const queue = createCaptionQueue(
      [{ url: "blob:https://page.test/selected", selected: true }],
      {
        requestCues: async () => { await delay(80); return VTT; },
        materialize: async (sub) => { materializeCalls++; return [{ file: "/tmp/late.srt", sub }]; },
      });
    await delay(20);
    queue.close();
    assert.deepEqual(await queue.selected, []);
    await delay(100);
    assert.equal(materializeCalls, 0, "a late cue reply is dropped, never materialized");
  });

  it("oversize cue text creates no temp file", async () => {
    let materializeCalls = 0;
    const oversize = "WEBVTT\n\n00:00.000 --> 00:01.000\n" + "x".repeat(300 * 1024) + "\n\n";
    const queue = createCaptionQueue(
      [{ url: "blob:https://page.test/selected", selected: true }],
      {
        requestCues: async () => oversize,
        materialize: async (sub) => { materializeCalls++; return [{ file: "/tmp/oversize.srt", sub }]; },
      });
    assert.deepEqual(await queue.selected, []);
    assert.equal(materializeCalls, 0, "oversize inline text never reaches a temp file");
    queue.close();
  });

  it("captionReady requires selected readback of an external sub", async () => {
    const { readSelectedExternalSub } = require("../index");
    const senderFor = (tracks) => async (command) => {
      assert.equal(command[0], "get_property");
      assert.equal(command[1], "track-list");
      return { error: "success", data: tracks };
    };
    assert.equal(await readSelectedExternalSub(
      senderFor([{ type: "sub", external: true, selected: true }])), true,
      "an external selected sub proves the attach landed");
    assert.equal(await readSelectedExternalSub(
      senderFor([{ type: "sub", external: true, selected: false }])), false,
      "an unselected external sub is not the selected caption");
    assert.equal(await readSelectedExternalSub(
      senderFor([{ type: "sub", external: false, selected: true }])), false,
      "an embedded track does not prove the sidecar landed");
    assert.equal(await readSelectedExternalSub(senderFor([])), false,
      "an empty track-list after an accepted sub-add is a dropped caption");
    assert.equal(await readSelectedExternalSub(
      async () => ({ error: "success", data: null })), null,
      "no track list at all is unknown, not proven absent");
    assert.equal(await readSelectedExternalSub(
      async () => { throw new Error("ipc gone"); }), null,
      "a failed readback is unknown, never a crash");
  });
});
