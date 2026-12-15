"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { indexVod, locate } = require("../hls-index");
const { createRelayWindow } = require("../relay-window");

const BASE = "https://cdn.example.test/show/index.m3u8";

function vodText(count, duration = 2, extra = "") {
  const lines = ["#EXTM3U", "#EXT-X-TARGETDURATION:" + duration, "#EXT-X-PLAYLIST-TYPE:VOD", extra].filter(Boolean);
  for (let i = 0; i < count; i++) lines.push("#EXTINF:" + duration + ",", "seg" + i + ".ts");
  lines.push("#EXT-X-ENDLIST", "");
  return lines.join("\n");
}

describe("hls index", () => {
  it("4227 seconds in two second rows selects index 2113", () => {
    const index = indexVod(vodText(2200), BASE, {});
    assert.ok(index);
    assert.equal(index.rows.length, 2200);
    assert.equal(index.rows[2113].startUs, 4226000000);
    assert.equal(index.rows[2113].endUs, 4228000000);
    assert.equal(index.rows[2113].url, "https://cdn.example.test/show/seg2113.ts");
    assert.equal(locate(index, 4227), 2113);
  });

  it("an exact boundary selects the next row and duration selects none", () => {
    const index = indexVod(vodText(4, 4), BASE, {});
    assert.ok(index);
    assert.equal(index.duration, 16000000);
    assert.equal(locate(index, 0), 0);
    assert.equal(locate(index, 8), 2);
    assert.equal(locate(index, 16), null);
    assert.equal(locate(index, 100), null);
    assert.equal(locate(index, -1), null);
  });

  it("a 5000 row VOD reaches its last segment", () => {
    const index = indexVod(vodText(5000, 2), BASE, {});
    assert.ok(index);
    assert.equal(index.rows.length, 5000);
    assert.equal(index.rows[4999].seq, 4999);
    assert.equal(locate(index, 9999), 4999);
    assert.equal(locate(index, 10000), null);
  });

  it("an unknown map grant is never warmed", async () => {
    const reads = [];
    const initial = [
      "#EXTM3U", "#EXT-X-TARGETDURATION:4",
      '#EXT-X-MAP:URI="https://evil.example.test/init.mp4"',
      "#EXTINF:4,", "seg0.ts", "#EXTINF:4,", "seg1.ts", "#EXT-X-ENDLIST", "",
    ].join("\n");
    assert.equal(indexVod(initial, BASE, {}), null, "a cross-origin map declines indexing");
    const scope = createRelayWindow(BASE, initial, async (url) => {
      reads.push(url);
      return { url, statusCode: 200, body: Buffer.from("bytes") };
    }, Date.now, false, { targetSec: 0, canWarm: () => true });
    assert.ok(!reads.some((url) => String(url).includes("evil.example.test")),
      "the unknown map grant is never fetched");
    scope.close();
  });

  it("live partial byterange and changing key playlists decline indexing", () => {
    const live = "#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\nseg0.ts\n";
    assert.equal(indexVod(live, BASE, {}), null, "live without ENDLIST declines");
    const partial = vodText(2, 4).replace("#EXT-X-ENDLIST", "#EXTINF:4,\nseg2.ts");
    assert.equal(indexVod(partial, BASE, {}), null, "a clipped prefix declines");
    const byterange = vodText(2, 4).replace("#EXTINF:4,\nseg1.ts", "#EXT-X-BYTERANGE:100@0\n#EXTINF:4,\nseg1.ts");
    assert.equal(indexVod(byterange, BASE, {}), null, "byte ranges decline");
    const changingKey = vodText(2, 4).replace("#EXTINF:4,\nseg1.ts",
      '#EXT-X-KEY:METHOD=AES-128,URI="key.bin"\n#EXTINF:4,\nseg1.ts');
    assert.equal(indexVod(changingKey, BASE, {}), null, "a changing key declines");
    const duplicate = vodText(2, 4).replace("seg1.ts", "seg0.ts");
    assert.equal(indexVod(duplicate, BASE, {}), null, "duplicate rows decline");
  });

  it("only the reusable target and its matching map are seeded", async () => {
    const initial = [
      "#EXTM3U", "#EXT-X-TARGETDURATION:4",
      '#EXT-X-MAP:URI="init.mp4"',
      "#EXTINF:4,", "seg0.ts", "#EXTINF:4,", "seg1.ts", "#EXTINF:4,", "seg2.ts",
      "#EXT-X-ENDLIST", "",
    ].join("\n");
    const reads = [];
    const scope = createRelayWindow(BASE, initial, async (url) => {
      reads.push(url);
      return { url, statusCode: 200, body: Buffer.from("bytes:" + url) };
    }, Date.now, false, { targetSec: 5, canWarm: () => true });
    assert.deepEqual(reads, [
      "https://cdn.example.test/show/init.mp4",
      "https://cdn.example.test/show/seg1.ts",
    ]);
    assert.equal((await scope.take("https://cdn.example.test/show/seg1.ts")).toString(),
      "bytes:https://cdn.example.test/show/seg1.ts");
    assert.equal(scope.take("https://cdn.example.test/show/seg0.ts"), undefined,
      "unrelated segments are never seeded");
    scope.close();

    const coldReads = [];
    const cold = createRelayWindow(BASE, initial, async (url) => {
      coldReads.push(url);
      return { url, statusCode: 200, body: Buffer.from("bytes") };
    }, Date.now, false, { targetSec: 5, canWarm: () => false });
    assert.deepEqual(coldReads, [], "without canWarm the old first-segment fetch is skipped");
    cold.close();
  });

  it("unsupported text under a denying warm gate performs zero reads", async () => {
    const live = "#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:10\n#EXTINF:4,\nseg10.ts\n#EXTINF:4,\nseg11.ts\n";
    assert.equal(indexVod(live, BASE, {}), null, "live text does not index");
    const deniedReads = [];
    const denied = createRelayWindow(BASE, live, async (url) => {
      deniedReads.push(url);
      return { url, statusCode: 200, body: Buffer.from("bytes") };
    }, Date.now, false, { targetSec: 0, canWarm: () => false });
    assert.deepEqual(deniedReads, [], "a denying V2 gate means zero speculative reads");
    denied.close();

    const allowedReads = [];
    const allowed = createRelayWindow(BASE, live, async (url) => {
      allowedReads.push(url);
      return { url, statusCode: 200, body: Buffer.from("bytes") };
    }, Date.now, false, { targetSec: 0, canWarm: () => true });
    assert.deepEqual(allowedReads, ["https://cdn.example.test/show/seg10.ts"],
      "an allowing gate keeps the legacy first-segment warm");
    allowed.close();
  });
});
