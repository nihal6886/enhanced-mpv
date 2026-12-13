"use strict";

// A throttled caption reply must never become a blank sidecar: sid=auto would
// select an empty track and the player would look like it has no subtitles.
// The server below listens on loopback only; nothing leaves the machine.

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { scheduleStartupSweep } = require("../index");
const { materializeSubtitles, subtitleSkipReason } = require("../mpv-launcher");

const REASON_RE = /^(http-status \d{3}|timeout|unsafe-url|network [A-Z0-9_]{2,32}|network unknown|storyboard|empty)$/;

it("the deferred startup sweep deletes only expired owned subtitle files", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "empv-sub-sweep-"));
  try {
    const ownedName = (ext) => "web-" + randomUUID() + ".en-US." + ext;
    const expired = ownedName("ass");
    const recent = ownedName("srt");
    const unrelated = "custom.srt";
    const directory = ownedName("ssa");
    const time = new Date(Date.now() - 8 * 86400000);
    for (const name of [expired, recent, unrelated]) fs.writeFileSync(path.join(dir, name), "");
    fs.mkdirSync(path.join(dir, directory));
    for (const name of [expired, unrelated, directory]) fs.utimesSync(path.join(dir, name), time, time);
    let tick;
    let masters = 0;
    scheduleStartupSweep({
      subtitleDir: dir,
      sweep: () => { masters += 1; },
      setTimer: (fn) => { tick = fn; },
    });
    assert.equal(fs.existsSync(path.join(dir, expired)), true);
    tick();
    assert.equal(masters, 1);
    assert.deepEqual(fs.readdirSync(dir).sort(), [directory, recent, unrelated].sort());
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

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
      }, { retryDelaysMs: [0, 0, 0] });
      assert.equal(files.length, 1, "only the real caption becomes a sidecar");
      assert.ok(fs.statSync(files[0]).size > 0);
      assert.match(fs.readFileSync(files[0], "utf8"), /hello/);
    } finally {
      for (const file of files) fs.rmSync(file, { force: true });
      server.close();
    }
  });

  // Measured on live Brave: one YouTube /api/timedtext URL answered 429, then 200
  // with 1335 cues, then 429 again within 1.5 s. A single attempt dropped every
  // caption of the launch, so a throttled or cue-less reply gets another chance.
  it("retries a throttled reply and keeps the caption", async () => {
    const hits = new Map();
    const server = await serve((req, res) => {
      const seen = (hits.get(req.url) || 0) + 1;
      hits.set(req.url, seen);
      if (seen === 1) { res.statusCode = 429; res.end("slow down"); return; }
      res.statusCode = 200;
      res.end("WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nhello after retry\n");
    });
    const base = "http://127.0.0.1:" + server.address().port;
    const reasons = [];
    let files = [];
    try {
      files = await materializeSubtitles({
        subtitles: [{ url: base + "/throttled-once.vtt", language: "en" }],
        onSkip: (reason) => reasons.push(reason),
      });
      assert.equal(hits.get("/throttled-once.vtt"), 2, "the throttled track is fetched twice");
      assert.deepEqual(reasons, [], "a recovered track is not reported as skipped");
      assert.equal(files.length, 1);
      assert.match(fs.readFileSync(files[0], "utf8"), /hello after retry/);
    } finally {
      for (const file of files) fs.rmSync(file, { force: true });
      server.close();
    }
  });

  it("retries an empty 200 and stops after the bounded attempts", async () => {
    const hits = new Map();
    const server = await serve((req, res) => {
      const seen = (hits.get(req.url) || 0) + 1;
      hits.set(req.url, seen);
      if (req.url.startsWith("/empty-always")) { res.statusCode = 200; res.end(""); return; }
      if (req.url.startsWith("/empty-once") && seen === 1) { res.statusCode = 200; res.end(""); return; }
      res.statusCode = 200;
      res.end("WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nlate cues\n");
    });
    const base = "http://127.0.0.1:" + server.address().port;
    const reasons = [];
    let files = [];
    try {
      files = await materializeSubtitles({
        subtitles: [
          { url: base + "/empty-once.vtt", language: "en" },
          { url: base + "/empty-always.vtt", language: "en-gb" },
        ],
        onSkip: (reason) => reasons.push(reason),
      }, { retryDelaysMs: [0, 0, 0] });
      assert.equal(hits.get("/empty-once.vtt"), 2, "the cue-less 200 is retried");
      assert.equal(hits.get("/empty-always.vtt"), 4, "retries are bounded");
      assert.equal(files.length, 1);
      assert.deepEqual(reasons, ["empty"]);
    } finally {
      for (const file of files) fs.rmSync(file, { force: true });
      server.close();
    }
  });

  // A second click on the same page carries the same signed URLs, and YouTube
  // kept answering 429 for them. A caption that already materialized in this
  // session must not cost another request.
  it("reuses a caption that already materialized in this session", async () => {
    const name = "/once-" + randomUUID() + ".vtt";
    let requests = 0;
    const server = await serve((_req, res) => {
      requests += 1;
      res.statusCode = 200;
      res.end("WEBVTT\n\n00:00:01.000 --> 00:00:02.000\ncached hello\n");
    });
    const url = "http://127.0.0.1:" + server.address().port + name;
    const files = [];
    try {
      files.push(...await materializeSubtitles({ subtitles: [{ url, language: "en" }] }));
      files.push(...await materializeSubtitles({ subtitles: [{ url, language: "en" }] }));
      assert.equal(requests, 1, "the second launch reuses the converted cues");
      assert.equal(files.length, 2);
      for (const file of files) assert.match(fs.readFileSync(file, "utf8"), /cached hello/);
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
      }, { retryDelaysMs: [0, 0, 0] });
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
      }, { retryDelaysMs: [0, 0, 0] });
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
      }, { retryDelaysMs: [0, 0, 0] });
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

  it("never writes a cue-less caption as a sidecar", async () => {
    // Measured: "WEBVTT\nKind: captions\nLanguage: en\n\n" and a NOTE-only
    // body both convert to "" (length 0), so the existing blank guard already
    // drops them. This pins that behavior for every cue-less shape.
    const server = await serve((req, res) => {
      res.statusCode = 200;
      if (req.url.startsWith("/headers-only")) {
        res.end("WEBVTT\nKind: captions\nLanguage: en\n\n");
        return;
      }
      if (req.url.startsWith("/note-only")) {
        res.end("WEBVTT\n\nNOTE just a comment\n");
        return;
      }
      if (req.url.startsWith("/cue.srt")) {
        res.end("1\n00:00:01,000 --> 00:00:02,000\nhello srt\n");
        return;
      }
      res.end("WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nhello vtt\n");
    });
    const base = "http://127.0.0.1:" + server.address().port;
    let files = [];
    try {
      files = await materializeSubtitles({
        subtitles: [
          { url: base + "/headers-only.vtt", language: "en" },
          { url: base + "/note-only.vtt", language: "en-gb" },
          { url: base + "/cue.vtt", language: "en-au" },
          { url: base + "/cue.srt", language: "en-ca" },
        ],
      }, { retryDelaysMs: [0, 0, 0] });
      assert.equal(files.length, 2, "only the two real cues become sidecars");
      for (const file of files) assert.ok(fs.statSync(file).size > 0);
      const texts = files.map((file) => fs.readFileSync(file, "utf8"));
      assert.ok(texts.some((text) => text.includes("hello vtt")));
      assert.ok(texts.some((text) => text.includes("hello srt")));
    } finally {
      for (const file of files) fs.rmSync(file, { force: true });
      server.close();
    }
  });

  it("preserves .ass and .ssa extensions instead of saving ASS content as .srt", async () => {
    const assText = "[Script Info]\nTitle: Test\n\n[Events]\nDialogue: 0,0:00:01.00,0:00:03.00,Default,,0,0,0,,Hello ASS\n";
    const server = http.createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(assText);
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = "http://127.0.0.1:" + server.address().port;
    let files = [];
    try {
      files = await materializeSubtitles({
        subtitles: [
          { url: base + "/sub.ass", language: "en" },
          { url: base + "/sub.ssa", language: "ja" },
          { url: base + "/sub-no-ext", language: "es" },
        ],
      });
      assert.equal(files.length, 3);
      assert.ok(files[0].endsWith(".en.ass"), "expected .ass extension, got " + files[0]);
      assert.ok(files[1].endsWith(".ja.ssa"), "expected .ssa extension, got " + files[1]);
      assert.ok(files[2].endsWith(".es.ass"), "expected .ass from [Script Info], got " + files[2]);
    } finally {
      for (const file of files) fs.rmSync(file, { force: true });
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

it("a previously unreadable browser selection waits for valid frame cues without opening its object URL", async () => {
  const files = await materializeSubtitles({
    subtitles: [{ selected: true, url: "blob:https://frame.test/captions", language: "en" }],
    requestCues: async () => "WEBVTT\n\n00:00.000 --> 00:02.000\nNew frame cue\n",
  }, { download: async () => assert.fail("a browser-only URL must stay in its owning frame") });
  try {
    assert.equal(files.length, 1);
    assert.match(fs.readFileSync(files[0], "utf8"), /New frame cue/);
  } finally { for (const file of files) fs.unlinkSync(file); }
});

it("materializes browser cues as SRT and rejects a cue-less blob", async () => {
  const url = "blob:https://player.test/captions";
  const files = await materializeSubtitles({ subtitles: [
    { url, language: "en", inlineVtt: "WEBVTT\n\n00:07:25.000 --> 00:07:27.000\nYou scum.\n" },
    { url, language: "es", inlineVtt: "WEBVTT\n\nNOTE no cues" },
  ] });
  try {
    assert.equal(files.length, 1);
    assert.equal(path.extname(files[0]), ".srt");
    assert.match(fs.readFileSync(files[0], "utf8"), /00:07:25,000 --> 00:07:27,000\nYou scum\./);
  } finally {
    for (const file of files) fs.rmSync(file, { force: true });
  }
});

it("skips a proxy's HTML response and saves ordinary dialogue SRT with its correct extension", async () => {
  const replies = ["<html>Access denied</html>", "1\n00:00:01,000 --> 00:00:02,000\nPlease go.\n"];
  const files = await materializeSubtitles({ subtitles: replies.map((_, i) => ({
    url: "https://subs.test/proxy/" + i, language: "en",
  })) }, { download: async (url) => Buffer.from(replies[Number(url.slice(-1))]) });
  try {
    assert.equal(files.length, 1);
    assert.equal(path.extname(files[0]), ".srt");
  } finally {
    for (const file of files) fs.rmSync(file, { force: true });
  }
});

it("uses the caption origin's own request context on thin fallback", async () => {
  const url = "https://subs.test/en.srt";
  let request;
  await materializeSubtitles({ url: "https://media.test/video", headers: { Authorization: randomUUID() },
    subtitles: [{ url, headers: { Referer: "https://frame.test/" } }] }, {
    download: async (_url, headers) => { request = headers; return Buffer.alloc(0); },
  });
  assert.deepEqual(Object.keys(request), ["Referer"]);
  assert.equal(request.Referer, "https://frame.test/");
});
