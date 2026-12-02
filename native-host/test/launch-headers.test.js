"use strict";

// Step 1 contract: one header truth. The launcher's argv must never carry the
// same header twice, and the probe must see the same names mpv will send. The
// fixture below returns 403 for a duplicated Referer, which is the failure that
// hls.shegu.net reported when mpv sent the browser's Referer twice.

const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");

const { launchHeaders, sharedHeaderPromotion, probeHeaderMap } = require("../sanitizer");
const { planEntryOptions, planLaunchArgs } = require("../index");
const { buildLaunchArgs } = require("../resolve-cache");

// mpv's --http-header-fields is a comma-separated list where a comma inside a
// value is escaped with a backslash. Parse it the way mpv does so the assertions
// look at header names, not at the framing.
function splitHeaderList(value) {
  const parts = [];
  let current = "";
  for (let i = 0; i < value.length; i += 1) {
    const char = value[i];
    if (char === "\\" && i + 1 < value.length) {
      current += value[i + 1];
      i += 1;
      continue;
    }
    if (char === ",") {
      parts.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  if (current) parts.push(current);
  return parts.map((part) => part.trim()).filter(Boolean);
}

function headerNames(lines) {
  return lines.map((line) => line.slice(0, line.indexOf(":")).trim().toLowerCase()).filter(Boolean);
}

function duplicateNames(names) {
  const seen = new Set();
  const duplicates = new Set();
  for (const name of names) {
    if (seen.has(name)) duplicates.add(name);
    seen.add(name);
  }
  return [...duplicates];
}

// Collect every header the launch will send: global flags and per-file fields.
function launchHeaderLines(args, options) {
  const lines = [];
  for (const arg of args) {
    if (arg.startsWith("--http-header-fields=")) lines.push(...splitHeaderList(arg.slice("--http-header-fields=".length)));
    else if (arg.startsWith("--referrer=")) lines.push("Referer: " + arg.slice("--referrer=".length));
    else if (arg.startsWith("--user-agent=")) lines.push("User-Agent: " + arg.slice("--user-agent=".length));
  }
  if (options && options["http-header-fields"]) {
    lines.push(...splitHeaderList(options["http-header-fields"]));
  }
  return lines;
}

const HEADERS = {
  Referer: "https://page.example.test/watch/1",
  Origin: "https://page.example.test",
  "User-Agent": "Mozilla/5.0 Brave/158",
  Cookie: "sid=abc; theme=dark",
  Accept: "text/html,application/xhtml+xml",
  "Sec-Fetch-Site": "cross-site",
  "Sec-CH-UA": '"Brave";v="158"',
  Priority: "u=1, i",
  "Accept-Encoding": "gzip, deflate, br, zstd",
};

describe("one launch header model", () => {
  it("emits no duplicate header names across the planned launch argv", () => {
    const entry = { url: "https://cdn.example.test/video.m3u8", kind: "hls-media", headers: HEADERS };
    const promote = sharedHeaderPromotion([entry]);
    const options = planEntryOptions(entry, null, promote);
    const args = planLaunchArgs("pipe-1", [], entry, null, { promote });
    // mpv applies the per-file --http-header-fields list in place of the global
    // one for that file (verified on mpv 0.42: the file's requests carried only
    // the per-file Origin), so a name present in both is a replacement, not a
    // duplicate on the wire.
    const perFile = splitHeaderList(options["http-header-fields"] || "");
    const perFileNames = new Set(headerNames(perFile));
    const lines = [
      ...launchHeaderLines(args, null).filter((line) =>
        !perFileNames.has(line.slice(0, line.indexOf(":")).trim().toLowerCase())),
      ...perFile,
    ];
    assert.deepEqual(duplicateNames(headerNames(lines)), []);
    // Browser-only metadata is never replayed.
    const joined = lines.join("|").toLowerCase();
    assert.equal(joined.includes("sec-fetch"), false);
    assert.equal(joined.includes("sec-ch-ua"), false);
    assert.equal(joined.includes("priority"), false);
    // Forwarding the browser's br/zstd list makes the CDN send an encoding
    // mpv's curl cannot decode ("Failed writing received data to disk").
    assert.equal(joined.includes("accept-encoding"), false);
    // A private header still reaches mpv exactly once.
    assert.equal(lines.filter((line) => /^Cookie:/i.test(line)).length, 1);
  });

  it("emits no duplicate header names in the thin launch argv", () => {
    const args = buildLaunchArgs({
      playUrl: "https://cdn.example.test/video.m3u8",
      headersPayload: { headers: HEADERS },
      useYtdl: false,
      ipcPipe: "pipe-1",
    });
    const lines = launchHeaderLines(args, null);
    assert.deepEqual(duplicateNames(headerNames(lines)), []);
    assert.equal(lines.filter((line) => /^Referer:/i.test(line)).length, 1);
    assert.equal(lines.join("|").toLowerCase().includes("accept-encoding"), false);
  });

  it("never emits the scalar legacy trio beside the header map", () => {
    const map = probeHeaderMap({ headers: HEADERS, referer: "https://legacy.example/", cookies: "legacy=1" });
    assert.equal(map.Referer, HEADERS.Referer);
    assert.equal(map.Cookie, HEADERS.Cookie);
    assert.equal(Object.keys(map).filter((name) => /^referer$/i.test(name)).length, 1);
  });

  it("keeps the probe request identical to the launcher request", () => {
    const entry = { url: "https://cdn.example.test/a.m3u8", headers: HEADERS };
    const promoted = sharedHeaderPromotion([entry]);
    const perFile = launchHeaders(entry, { promote: promoted }).fields;
    const probeNames = headerNames(Object.keys(probeHeaderMap(entry)).map((name) => name + ": x"));
    const launchNames = [...headerNames(splitHeaderList(perFile)), ...promoted].sort();
    assert.deepEqual(probeNames.sort(), launchNames);
  });
});

describe("fixture server: duplicate Referer is rejected", () => {
  let server;
  let base;

  before(async () => {
    server = http.createServer((req, res) => {
      const referers = [];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        if (req.rawHeaders[i].toLowerCase() === "referer") referers.push(req.rawHeaders[i + 1]);
      }
      if (referers.length > 1) {
        res.writeHead(403, { "content-type": "text/plain" });
        res.end("duplicate Referer");
        return;
      }
      res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
      res.end("#EXTM3U\n");
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = "http://127.0.0.1:" + server.address().port;
  });

  after(() => new Promise((resolve) => server.close(resolve)));

  function requestWith(lines) {
    return new Promise((resolve, reject) => {
      const headers = {};
      for (const line of lines) {
        const index = line.indexOf(":");
        if (index <= 0) continue;
        const name = line.slice(0, index).trim();
        const value = line.slice(index + 1).trim();
        // Node keeps duplicate headers only as arrays, which is exactly what the
        // fixture detects; a single value stays a string.
        headers[name] = headers[name] === undefined ? value : [].concat(headers[name], value);
      }
      const req = http.request(base + "/master.m3u8", { method: "GET", headers }, (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode));
      });
      req.on("error", reject);
      req.end();
    });
  }

  it("answers 200 for the header list the planned launcher builds", async () => {
    const entry = { url: base + "/master.m3u8", headers: HEADERS };
    const promote = sharedHeaderPromotion([entry]);
    const args = planLaunchArgs("pipe-1", [], entry, null, { promote });
    const options = planEntryOptions(entry, null, promote);
    const lines = launchHeaderLines(args, options);
    assert.equal(lines.some((line) => /^Referer:/i.test(line)), true);
    assert.equal(await requestWith(lines), 200);
  });

  it("answers 403 when the same Referer is sent twice", async () => {
    const entry = { url: base + "/master.m3u8", headers: HEADERS };
    const options = planEntryOptions(entry, null, []);
    const args = planLaunchArgs("pipe-1", [], entry, null, { promote: sharedHeaderPromotion([entry]) });
    // Reproduce the old bug: promoted --referrer plus the per-file Referer.
    const lines = launchHeaderLines(args, options);
    assert.equal(lines.filter((line) => /^Referer:/i.test(line)).length, 2);
    assert.equal(await requestWith(lines), 403);
  });
});
