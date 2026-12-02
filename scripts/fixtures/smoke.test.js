"use strict";

const { after, before, test } = require("node:test");
const assert = require("node:assert/strict");
const { start, stop } = require("./server");

let fixture;

before(async () => { fixture = await start(); });
after(async () => { await stop(fixture); });

async function get(url, options) {
  return fetch(url, options);
}

test("fixture routes expose streams, pages, DRM, expiry, and failover", async () => {
  const badReferer = await get(fixture.urls.master);
  assert.equal(badReferer.status, 403);
  const master = await get(fixture.urls.master, { headers: { Referer: fixture.appOrigin + "/" } });
  assert.equal(master.status, 200);
  assert.match(await master.text(), /#EXTM3U/);
  for (const url of [fixture.urls.preview, fixture.urls.splitVideo, fixture.urls.splitAudio]) {
    assert.equal((await get(url)).status, 200);
  }
  const ranged = await get(fixture.urls.mp4, { headers: { Range: "bytes=0-99" } });
  assert.equal(ranged.status, 206);
  assert.equal(ranged.headers.get("content-range").startsWith("bytes 0-99/"), true);
  assert.equal((await ranged.arrayBuffer()).byteLength, 100);
  assert.match(await (await get(fixture.urls.iframe)).text(), /iframe/);
  assert.match(await (await get(fixture.urls.player)).text(), /video/);
  assert.equal((await get(fixture.urls.master, { headers: { Referer: fixture.iframeOrigin + "/player.html" } })).status, 200);
  assert.match(await (await get(fixture.urls.twoVideos)).text(), new RegExp(fixture.mediaOrigin.replace(/[./:]/g, "\\$&")));
  const dash = await get(fixture.urls.dash);
  assert.equal(dash.status, 200);
  assert.match(await dash.text(), /ContentProtection/);
  assert.equal((await get(fixture.urls.expired)).status, 403);
  const firstFail = await get(fixture.urls.failAfter);
  assert.equal(firstFail.status, 206);
  assert.equal((await firstFail.arrayBuffer()).byteLength, 1024);
  const retryFail = await get(fixture.urls.failAfter, { headers: { Range: "bytes=1024-" } });
  assert.equal(retryFail.status, 403);
  assert.equal((await get(fixture.urls.mse)).status, fixture.mseAvailable ? 200 : 404);
});
