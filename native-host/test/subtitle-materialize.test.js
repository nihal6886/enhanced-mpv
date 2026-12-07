"use strict";

// A throttled caption reply must never become a blank sidecar: sid=auto would
// select an empty track and the player would look like it has no subtitles.
// The server below listens on loopback only; nothing leaves the machine.

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const { materializeSubtitles } = require("../mpv-launcher");

function serve(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

describe("materializeSubtitles", () => {
  it("skips an empty 200 reply and a 429, and keeps a real caption", async () => {
    const server = await serve((req, res) => {
      if (req.url.startsWith("/empty")) { res.statusCode = 200; res.end(""); return; }
      if (req.url.startsWith("/throttled")) { res.statusCode = 429; res.end("slow down"); return; }
      res.statusCode = 200;
      res.end("WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nhello\n");
    });
    const base = "http://127.0.0.1:" + server.address().port;
    let files = [];
    try {
      files = await materializeSubtitles({
        subtitles: [
          { url: base + "/empty.vtt", language: "en" },
          { url: base + "/throttled.vtt", language: "en-en" },
          { url: base + "/ok.vtt", language: "en" },
        ],
      });
      assert.equal(files.length, 1, "only the real caption becomes a sidecar");
      assert.ok(fs.statSync(files[0]).size > 0);
      assert.match(fs.readFileSync(files[0], "utf8"), /hello/);
    } finally {
      for (const file of files) fs.rmSync(file, { force: true });
      server.close();
    }
  });
});
