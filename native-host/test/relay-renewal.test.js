"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { createRelayWindow } = require("../relay-window");
const { sanitizeEvent } = require("../protocol");

const BASE = "https://cdn.example.test/show/index.m3u8";

function vodRows(count, sigFor, mutate) {
  const lines = ["#EXTM3U", "#EXT-X-TARGETDURATION:4", '#EXT-X-MAP:URI="init.mp4"'];
  for (let i = 0; i < count; i++) {
    if (mutate === "disc" && i === count - 1) lines.push("#EXT-X-DISCONTINUITY");
    lines.push("#EXTINF:4,", "seg" + i + ".ts?sig=" + sigFor(i));
  }
  lines.push("#EXT-X-ENDLIST", "");
  return lines.join("\n");
}

function windowWithParent(initial, parentText, nowFn, parentStatus = 200) {
  const parentReads = [];
  const scope = createRelayWindow(BASE, initial, async (url) => {
    if (url === BASE) {
      parentReads.push(url);
      return { url, statusCode: parentStatus, body: Buffer.from(parentText) };
    }
    return { url, statusCode: 200, body: Buffer.from("bytes") };
  }, nowFn, false, { targetSec: 0, canWarm: () => true });
  return { scope, parentReads };
}

describe("relay renewal", () => {
  it("5000 row expiry after a simulated hour renews only the matching row", async () => {
    let now = 1000;
    const oldSig = () => "old";
    const initial = vodRows(5000, oldSig);
    const parent = vodRows(5000, (i) => i === 4999 ? "new" : "rotated");
    const { scope, parentReads } = windowWithParent(initial, parent, () => now);
    const lastOld = "https://cdn.example.test/show/seg4999.ts?sig=old";
    const firstOld = "https://cdn.example.test/show/seg0.ts?sig=old";
    now += 3600000;
    const result = await scope.renewChecked({
      url: lastOld, status: 403, generation: scope.generationNow(), bytesSent: 0,
    });
    assert.equal(result.code, "RENEWED");
    assert.equal(result.url, "https://cdn.example.test/show/seg4999.ts?sig=new");
    assert.equal(parentReads.length, 1);
    assert.equal(scope.replacement(lastOld), result.url);
    assert.equal(scope.replacement(firstOld), firstOld,
      "only the matching row is replaced atomically");
    scope.close();
  });

  it("two concurrent rejections fetch one parent", async () => {
    const initial = vodRows(3, () => "old");
    const parent = vodRows(3, () => "new");
    let parentReads = 0;
    const scope = createRelayWindow(BASE, initial, async (url) => {
      if (url === BASE) {
        parentReads++;
        await new Promise((resolve) => setTimeout(resolve, 30));
        return { url, statusCode: 200, body: Buffer.from(parent) };
      }
      return { url, statusCode: 200, body: Buffer.from("bytes") };
    }, Date.now, false, { targetSec: 0, canWarm: () => true });
    const generation = scope.generationNow();
    const [first, second] = await Promise.all([
      scope.renewChecked({ url: "https://cdn.example.test/show/seg0.ts?sig=old", status: 403, generation, bytesSent: 0 }),
      scope.renewChecked({ url: "https://cdn.example.test/show/seg2.ts?sig=old", status: 410, generation, bytesSent: 0 }),
    ]);
    assert.equal(first.code, "RENEWED");
    assert.equal(second.code, "RENEWED");
    assert.equal(parentReads, 1, "one shared parent fetch per generation");
    scope.close();
  });

  it("changed discontinuity or map prevents replay", async () => {
    const first = "https://cdn.example.test/show/seg2.ts?sig=old";
    const discParent = vodRows(3, () => "new", "disc");
    const discWindow = windowWithParent(vodRows(3, () => "old"), discParent, Date.now);
    const discResult = await discWindow.scope.renewChecked({
      url: first, status: 403, generation: discWindow.scope.generationNow(), bytesSent: 0,
    });
    assert.equal(discResult.code, "TIMELINE_CHANGED");
    assert.equal(discResult.url, null);
    discWindow.scope.close();

    const mapParent = vodRows(3, () => "new").replace("init.mp4", "init2.mp4");
    const mapWindow = windowWithParent(vodRows(3, () => "old"), mapParent, Date.now);
    const mapResult = await mapWindow.scope.renewChecked({
      url: first, status: 403, generation: mapWindow.scope.generationNow(), bytesSent: 0,
    });
    assert.equal(mapResult.code, "TIMELINE_CHANGED");
    assert.equal(mapResult.url, null);
    mapWindow.scope.close();
  });

  it("partial output never retries", async () => {
    const initial = vodRows(3, () => "old");
    const { scope, parentReads } = windowWithParent(initial, vodRows(3, () => "new"), Date.now);
    const url = "https://cdn.example.test/show/seg1.ts?sig=old";
    const generation = scope.generationNow();
    assert.equal((await scope.renewChecked({
      url, status: 403, generation, bytesSent: 12,
    })).code, "RENEW_DENIED");
    assert.equal((await scope.renewChecked({
      url, status: 429, generation, bytesSent: 0,
    })).code, "RENEW_DENIED");
    assert.equal((await scope.renewChecked({
      url, status: 403, generation: generation - 1, bytesSent: 0,
    })).code, "RENEW_DENIED", "a changed generation aborts renewal");
    assert.equal(parentReads.length, 0, "denied renewals spend no parent fetch");
    scope.close();
  });

  it("expired parent and index miss report distinct codes", async () => {
    const missing = windowWithParent(vodRows(3, () => "old"), vodRows(3, () => "new"), Date.now);
    const miss = await missing.scope.renewChecked({
      url: "https://cdn.example.test/show/seg99.ts?sig=old", status: 403,
      generation: missing.scope.generationNow(), bytesSent: 0,
    });
    assert.equal(miss.code, "INDEX_MISS");
    missing.scope.close();

    const expired = windowWithParent(vodRows(3, () => "old"), vodRows(3, () => "new"), Date.now, 403);
    const gone = await expired.scope.renewChecked({
      url: "https://cdn.example.test/show/seg1.ts?sig=old", status: 403,
      generation: expired.scope.generationNow(), bytesSent: 0,
    });
    assert.equal(gone.code, "PARENT_EXPIRED");
    assert.notEqual(miss.code, gone.code);
    expired.scope.close();

    const stage = sanitizeEvent({ event: "bridge-stage", stage: "renewal", code: "PARENT_EXPIRED", ms: 12, attemptId: "a1" });
    assert.equal(stage?.stage, "renewal");
    assert.equal(stage?.code, "PARENT_EXPIRED");
  });

  it("opaque signed parent under a denying gate yields RENEW_DENIED with zero parent reads", async () => {
    const signedBase = "https://cdn.example.test/show/index.m3u8?expire=9999999999&sig=opaque-token";
    const initial = vodRows(3, () => "old");
    const seg = "https://cdn.example.test/show/seg1.ts?sig=old";
    let parentReads = 0;
    const read = async (url) => {
      if (url === signedBase) parentReads++;
      return { url, statusCode: 200, body: Buffer.from(vodRows(3, () => "new")) };
    };
    const denied = createRelayWindow(signedBase, initial, read, Date.now, false,
      { targetSec: 0, canWarm: () => false });
    const deniedResult = await denied.renewChecked({
      url: seg, status: 403, generation: denied.generationNow(), bytesSent: 0,
    });
    assert.equal(deniedResult.code, "RENEW_DENIED");
    assert.equal(deniedResult.url, null);
    assert.equal(parentReads, 0, "an opaque parent is never spent on a refresh");
    denied.close();

    const predicateDenied = createRelayWindow(BASE, initial, read, Date.now, false,
      { targetSec: 0, canWarm: () => true, parentRepeatable: () => false });
    const predicateResult = await predicateDenied.renewChecked({
      url: seg, status: 403, generation: predicateDenied.generationNow(), bytesSent: 0,
    });
    assert.equal(predicateResult.code, "RENEW_DENIED");
    assert.equal(parentReads, 0, "a false parentRepeatable predicate denies before any fetch");
    predicateDenied.close();
  });
});
