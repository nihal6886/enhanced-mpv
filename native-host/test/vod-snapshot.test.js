"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { mediaSnapshot } = require("../vod-snapshot");

test("only complete same-context VOD evidence can supply a launch playlist", () => {
  const url = "https://cdn.test/split/video.m3u8";
  const source = { sourceUrl: url, headers: { Origin: "https://page.test" } };
  const probe = { ok: true, ttfbMs: 150, status: 200, kind: "hls-media", candidate: { url }, effectiveUrl: url,
    parsed: { live: false }, headers: { origin: "https://page.test" },
    manifestText: "#EXTM3U\n#EXTINF:5,\nfirst.ts\n#EXT-X-ENDLIST\n" };
  assert.ok(mediaSnapshot(probe, source).includes("https://cdn.test/split/first.ts"));
  for (const patch of [{ ttfbMs: 5 }, { status: 206 }, { fromBrowserCache: true }, { prepared: true }, { headers: {} },
    { parsed: { live: true } }, { parsed: { live: false, truncated: true } }, { effectiveUrl: "https://other.test/" },
    { manifestText: probe.manifestText.replace("first.ts", "https://other.test/first.ts") },
    { manifestText: probe.manifestText.replace("#EXTINF:5,", '#EXT-X-MAP:URI="init.mp4"') },
    { manifestText: probe.manifestText.replace("#EXT-X-ENDLIST", "") }]) {
    assert.equal(mediaSnapshot({ ...probe, ...patch }, source), null);
  }
});
