"use strict";

// A throttled caption reply must never become a blank sidecar: sid=auto would
// select an empty track and the player would look like it has no subtitles.
// The server below listens on loopback only; nothing leaves the machine.

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const { materializeSubtitles, subtitleSkipReason } = require("../mpv-launcher");

const REASON_RE = /^(http-status \d{3}|timeout|unsafe-url|network [A-Z0-9_]{2,32}|network unknown|storyboard|empty)$/;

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

  it("reports a fixed reason for each skipped track", async () => {
    const server = await serve((req, res) => {
      if (req.url.startsWith("/empty")) { res.statusCode = 200; res.end(""); return; }
      if (req.url.startsWith("/throttled")) { res.statusCode = 429; res.end("slow down"); return; }
      res.statusCode = 200;
      res.end("WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nhello\n");
    });
    const base = "http://127.0.0.1:" + server.address().port;
    const reasons = [];
    let files = [];
    try {
      files = await materializeSubtitles({
        subtitles: [
          { url: base + "/empty.vtt", language: "en" },
          { url: base + "/throttled.vtt", language: "en-en" },
          { url: base + "/ok.vtt", language: "en" },
        ],
        onSkip: (reason) => reasons.push(reason),
      });
      assert.equal(files.length, 1);
      assert.ok(reasons.includes("empty"), "an empty 200 must report empty");
      assert.ok(reasons.includes("http-status 429"), "a 429 must report its status");
      for (const reason of reasons) assert.match(reason, REASON_RE);
    } finally {
      for (const file of files) fs.rmSync(file, { force: true });
      server.close();
    }
  });

  it("a throwing onSkip never breaks materialization", async () => {
    const server = await serve((req, res) => {
      if (req.url.startsWith("/throttled")) { res.statusCode = 429; res.end("slow down"); return; }
      res.statusCode = 200;
      res.end("WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nhello\n");
    });
    const base = "http://127.0.0.1:" + server.address().port;
    let files = [];
    try {
      files = await materializeSubtitles({
        subtitles: [
          { url: base + "/throttled.vtt", language: "en-aa" },
          { url: base + "/ok.vtt", language: "en" },
        ],
        onSkip: () => { throw new Error("the log callback must not matter"); },
      });
      assert.equal(files.length, 1, "the real caption must still materialize");
      assert.ok(fs.statSync(files[0]).size > 0);
    } finally {
      for (const file of files) fs.rmSync(file, { force: true });
      server.close();
    }
  });

  it("no reason ever contains a URL, query, or header", async () => {
    const server = await serve((_req, res) => {
      res.statusCode = 429;
      res.end("slow down");
    });
    const base = "http://127.0.0.1:" + server.address().port;
    const reasons = [];
    try {
      await materializeSubtitles({
        subtitles: [{
          url: base + "/en.vtt?token=SECRET123&sig=abc",
          language: "en",
        }],
        headers: ["Cookie: a=b"],
        onSkip: (reason) => reasons.push(reason),
      });
      assert.deepEqual(reasons, ["http-status 429"]);
      for (const reason of reasons) {
        assert.ok(!reason.includes("SECRET123"));
        assert.ok(!reason.includes("token"));
        assert.ok(!reason.includes("sig"));
        // "http-status NNN" is itself a fixed token, so only a URL scheme is
        // forbidden here; nothing else may import a URL into the reason.
        assert.ok(!/https?:/.test(reason.replace(/^http-status \d{3}$/, "")));
        assert.ok(!reason.includes("127.0.0.1"));
        assert.ok(!reason.includes("Cookie"));
      }
    } finally {
      server.close();
    }
  });

  it("maps every download error to one fixed reason token", () => {
    const status = (code) => Object.assign(new Error("download failed: " + code), {});
    const networked = (code) => Object.assign(new Error("read ECONNRESET"), { code });
    const cases = [
      [status(429), "http-status 429"],
      [status(503), "http-status 503"],
      [new Error("timeout"), "timeout"],
      [new Error("unsafe subtitle url"), "unsafe-url"],
      [new Error("unsafe redirect target"), "unsafe-url"],
      [networked("ECONNRESET"), "network ECONNRESET"],
      [networked("weird code!"), "network unknown"],
    ];
    for (const [error, expected] of cases) {
      assert.equal(subtitleSkipReason(error), expected);
      assert.match(subtitleSkipReason(error), REASON_RE);
    }
  });
});
