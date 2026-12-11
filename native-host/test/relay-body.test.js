"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { PassThrough, Readable, Writable } = require("node:stream");
const { once } = require("node:events");
const { rewriteManifestUrls, sendRelayBody } = require("../stream-relay");

function relay(chunks, headers = {}, statusCode = 200) {
  const upstream = Object.assign(Readable.from(chunks), { headers, statusCode });
  const body = [];
  const response = new Writable({ write(chunk, _, done) { body.push(chunk); done(); } });
  const sent = {};
  response.setHeader = (key, value) => { sent[key.toLowerCase()] = value; };
  response.writeHead = (status) => { sent.status = status; };
  const completion = sendRelayBody(upstream, response, "http://relay.test/", "https://cdn.test/path/media", "video/mp2t");
  return { completion, body, sent, response, upstream };
}

test("split BOM and opaque HLS marker rebase relative resources at the effective URL", async () => {
  const bytes = Buffer.from("\uFEFF#EXTM3U\r\n#EXTINF:2,\r\nseg.ts\r\n#EXT-X-ENDLIST\r\n");
  const { completion, sent, body } = relay(Array.from(bytes, (byte) => Buffer.from([byte])));
  await completion;
  assert.equal(sent["content-type"], "application/vnd.apple.mpegurl");
  assert.ok(Buffer.concat(body).toString().includes("http://relay.test/" + encodeURIComponent("https://cdn.test/path/seg.ts")));
});

test("a binary body with playlist MIME streams before upstream EOF", async () => {
  const prefix = Buffer.alloc(188, 0x47);
  let release;
  const tail = new Promise((resolve) => { release = resolve; });
  async function* media() { yield prefix; await tail; yield prefix; }
  const { completion, body, sent } = relay(media(), { "content-type": "application/vnd.apple.mpegurl" });
  try {
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(body, [prefix]);
    assert.equal(sent["content-type"], "video/mp2t");
  } finally {
    release();
    await completion;
  }
  assert.deepEqual(Buffer.concat(body), Buffer.concat([prefix, prefix]));
});

test("a partial range that contains a playlist marker retains its bytes and coordinates", async () => {
  const bytes = Buffer.from("#EXTM3U\npart.ts\n");
  const headers = { "content-range": "bytes 5-20/80", "content-length": String(bytes.length) };
  const { completion, body, sent } = relay([bytes], headers, 206);
  await completion;
  assert.equal(sent.status, 206);
  assert.equal(sent["content-range"], headers["content-range"]);
  assert.deepEqual(Buffer.concat(body), bytes);
});

test("disconnect while an opaque response is undecided releases the upstream", async () => {
  const upstream = new PassThrough();
  upstream.write(Buffer.from("#EXT"));
  upstream.headers = {};
  upstream.statusCode = 200;
  const response = new Writable();
  const closed = once(upstream, "close");
  const done = sendRelayBody(upstream, response, "", "", "");
  response.destroy();
  await assert.rejects(done);
  await closed;
});

test("oversized playlist fails before response headers are committed", async () => {
  const { completion, sent } = relay([Buffer.from("#EXTM3U\n"), Buffer.alloc(8 * 1024 * 1024)]);
  await assert.rejects(completion, /playlist exceeds relay limit/);
  assert.deepEqual(sent, {});
});

test("only this relay's own prefix is exempt from child URL handling", () => {
  const base = "http://relay.test/";
  const child = "http://127.0.0.1:8000/segment.ts";
  const playlist = rewriteManifestUrls("#EXTM3U\n" + child, base, "https://cdn.test/media");
  assert.equal(playlist, "#EXTM3U\n" + base + encodeURIComponent(child));
});
