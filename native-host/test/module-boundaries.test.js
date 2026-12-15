"use strict";

// WP-24 module boundaries: leaf modules stay acyclic, facades re-export the
// moved helpers with identical results, launch history/status projection
// keep their order, and terminal finish is once-only.

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const planMedia = require("../plan-media");
const relayPlaylist = require("../relay-playlist");
const streamPlan = require("../stream-plan");
const streamRelay = require("../stream-relay");
const { createLaunchEvents } = require("../launch-events");
const { sanitizeEvent } = require("../protocol");
const launchStatus = require("../../browser-extension/shared/launch-status.js");

const ROOT = path.join(__dirname, "..");

function box(type, payloadLength = 0) {
  const buf = Buffer.alloc(8 + payloadLength);
  buf.writeUInt32BE(8 + payloadLength, 0);
  buf.write(type, 4, "ascii");
  return buf;
}

describe("module boundaries", () => {
  it("plan media and relay playlist leaf imports are acyclic", () => {
    for (const leaf of ["plan-media.js", "relay-playlist.js"]) {
      const source = fs.readFileSync(path.join(ROOT, leaf), "utf8");
      assert.doesNotMatch(source, /require\(["']\.\/(index|stream-plan|stream-relay)["']\)/,
        leaf + " must not import a facade");
      assert.doesNotMatch(source, /require\(["']\.\/plan-media["']\)|require\(["']\.\/relay-playlist["']\)/,
        leaf + " must not import the other leaf");
    }
    for (const leaf of ["../plan-media", "../relay-playlist"]) {
      const resolved = require.resolve(leaf);
      delete require.cache[resolved];
      delete require.cache[require.resolve("../stream-plan")];
      delete require.cache[require.resolve("../stream-relay")];
      delete require.cache[require.resolve("../index")];
      require(leaf);
      assert.equal(require.cache[require.resolve("../stream-plan")], undefined,
        leaf + " loads without stream-plan");
      assert.equal(require.cache[require.resolve("../stream-relay")], undefined,
        leaf + " loads without stream-relay");
    }
  });

  it("MP4 init fragment and progressive results match the facade", () => {
    const initBody = Buffer.concat([box("ftyp", 8), box("moov", 8)]);
    const fragmentBody = Buffer.concat([box("styp", 8), box("moof", 8)]);
    const progressiveBody = Buffer.concat([box("ftyp", 8), box("moov", 8), box("mdat", 16)]);
    for (const body of [initBody, fragmentBody, progressiveBody]) {
      assert.deepEqual(planMedia.mp4Boxes(body), streamPlan.mp4Boxes(body));
      assert.equal(planMedia.initOnlyBody(body, null), streamPlan.initOnlyBody(body, null));
      assert.equal(planMedia.isFragmentBody(body), streamPlan.isFragmentBody(body));
    }
    assert.equal(planMedia.initOnlyBody(initBody, null), true);
    assert.equal(planMedia.isFragmentBody(fragmentBody), true);
    assert.equal(planMedia.initOnlyBody(progressiveBody, null), false);
    const headers = { get: (name) => (name === "content-range" ? "bytes 0-99/12345" : null) };
    assert.equal(planMedia.totalBytes(headers), 12345);
    assert.equal(streamPlan.totalBytes(headers), 12345);
    assert.equal(planMedia.PROBE_READ_CAP, streamPlan.PROBE_READ_CAP);
    // Relay facade re-exports the playlist leaf unchanged.
    assert.equal(streamRelay.parseM3U8, relayPlaylist.parseM3U8);
    assert.equal(streamRelay.parseAttributes, relayPlaylist.parseAttributes);
    assert.equal(streamRelay.variantInfo, relayPlaylist.variantInfo);
    const master = "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000,RESOLUTION=640x360\nv.m3u8\n";
    assert.deepEqual(
      streamRelay.parseM3U8(master, "http://cdn.test/x/master.m3u8"),
      relayPlaylist.parseM3U8(master, "http://cdn.test/x/master.m3u8"));
  });

  it("legacy launch history and status projection retain event order", () => {
    const emitted = [];
    const events = createLaunchEvents({
      sanitizeEvent: (event) => sanitizeEvent({ launchId: "l1", ...event }, {}),
      emit: (frame) => emitted.push(frame),
      now: () => 1000,
    });
    events.send("planned", { primary: null, fallbackCount: 1, reasons: [] });
    events.send("started", { pid: 42 });
    events.send("first-frame", { ms: 50 });
    events.send("failover", { from: 0, to: 1, reason: "loading failed", position: 3 });
    const order = ["planned", "started", "first-frame", "failover"];
    assert.deepEqual(events.history().map((e) => e.event), order);
    assert.deepEqual(emitted.map((e) => e.event), order);

    const helper = launchStatus.create({
      diagnosticUrlParts: () => ({ host: "cdn.test", pathShape: "/movie.mp4", queryParameterNames: [], expiryTimestamps: [] }),
      diagnosticStderrTail: (value) => (Array.isArray(value) ? value : []).slice(-8),
    });
    let status = helper.launchStatusBase({ intent: { tabId: 7 } });
    status = helper.applyLaunchEvent(status, { event: "planned", launchId: "l1", primary: { kind: "mp4", url: "https://cdn.test/movie.mp4" }, fallbackCount: 1, reasons: [] }, 1000);
    status = helper.applyLaunchEvent(status, { event: "started", launchId: "l1", pid: 42 }, 1001);
    status = helper.applyLaunchEvent(status, { event: "first-frame", launchId: "l1", ms: 50 }, 1002);
    status = helper.applyLaunchEvent(status, { event: "failover", launchId: "l1", from: 0, to: 1, reason: "loading failed", position: 3, stderrTail: ["one"] }, 1003);
    status = helper.applyLaunchEvent(status, { event: "ended", launchId: "l1", code: 0 }, 1004);
    assert.deepEqual(status.events.map((e) => e.event), order.concat("ended"));
    assert.equal(status.state, "ended");
    assert.equal(status.firstFrameMs, 50);
    assert.equal(status.failoverCount, 1);
    assert.equal(status.exitCode, 0);
  });

  it("a duplicate finish cannot produce a second terminal frame", () => {
    const emitted = [];
    const events = createLaunchEvents({
      sanitizeEvent: (event) => sanitizeEvent({ launchId: "l1", ...event }, {}),
      emit: (frame) => emitted.push(frame),
      now: () => 2000,
    });
    events.send("planned", { primary: null, fallbackCount: 0, reasons: [] });
    assert.equal(events.finish({ ok: false, code: "BAD_PLAN", error: "nope" }), true);
    assert.equal(emitted.filter((e) => e.event === "failed").length, 1);
    assert.equal(events.finish({ ok: false, code: "BAD_PLAN", error: "nope" }), false);
    assert.equal(events.send("failed", { code: "BAD_PLAN", reason: "again" }), null);
    assert.equal(emitted.filter((e) => e.event === "failed").length, 1,
      "exactly one terminal frame ever leaves the module");
    assert.equal(events.history().filter((e) => e.event === "failed").length, 1);
  });
});
