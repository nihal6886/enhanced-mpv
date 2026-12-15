"use strict";

// WP-26 driver contract tests. Pure injected fakes only: no browser, media
// binary, network or profile is touched here (SPEC §5). The live routes run
// under scripts/live/bridge-roundtrip.js.

const test = require("node:test");
const assert = require("node:assert/strict");

const driver = require("../../scripts/live/bridge-roundtrip");
const {
  ROUTES, EXPECTED_CODES, assertTerminal, runRoute, createStallCounter, createDeepSettle,
} = driver;
const {
  DEEP_TOTAL_SECONDS, DEEP_TARGET_SECONDS, deepTimelineSeconds,
  buildDeepPlaylistText, deepSegmentAt,
} = require("../../scripts/fixtures/make-media");

test("all sixteen routes have a terminal assertion", async () => {
  assert.equal(ROUTES.length, 16);
  assert.deepEqual([...ROUTES].sort(), [...Object.keys(EXPECTED_CODES)].sort());
  for (const route of ROUTES) {
    const result = await runRoute(route, {
      liveRun: async () => ({
        code: EXPECTED_CODES[route],
        opens: route === "protected" ? 0 : 2,
        offsetMs: null,
        stalls: 0,
      }),
    });
    assert.equal(result.route, route);
    assert.equal(result.code, EXPECTED_CODES[route], route);
    assert.equal(result.active, 0, route);
    assert.equal(assertTerminal(route, result), result, route);
  }
  const base = { route: "direct", code: "OK", opens: 1, active: 0, offsetMs: null, stalls: 0 };
  assert.throws(() => assertTerminal("direct", { ...base, code: "DRM" }), /expected OK got DRM/);
  assert.throws(() => assertTerminal("protected",
    { ...base, route: "protected", code: "DRM", opens: 1 }), /protected opens=1/);
  assert.throws(() => assertTerminal("return", { ...base, offsetMs: 451 }), /offsetMs=451/);
  assert.throws(() => assertTerminal("mse", { ...base, stalls: 1 }), /stalls=1/);
});

test("wrong frame or duplicate consuming request fails the driver", async () => {
  const wrongFrame = await runRoute("direct", {
    liveRun: async (ctx) => {
      ctx.setExpectedFrame(0);
      ctx.consume("launch:direct", { frameId: 1 });
      return { code: "OK", opens: 0, offsetMs: null, stalls: 0 };
    },
  });
  assert.equal(wrongFrame.code, "WRONG_FRAME");
  assert.equal(wrongFrame.active, 0);

  const duplicate = await runRoute("direct", {
    liveRun: async (ctx) => {
      ctx.consume("segment:0");
      ctx.consume("segment:0");
      return { code: "OK", opens: 0, offsetMs: null, stalls: 0 };
    },
  });
  assert.equal(duplicate.code, "DUPLICATE_REQUEST");
  assert.equal(duplicate.active, 0);
});

test("expired deadline tears down injected resources", async () => {
  let closed = 0;
  const result = await runRoute("direct", {
    deadlineMs: 25,
    liveRun: async (ctx) => {
      ctx.track({ close: async () => { closed += 1; } });
      ctx.track({ close: async () => { closed += 10; } });
      return new Promise(() => {}); // never settles: the deadline must win
    },
  });
  assert.equal(result.code, "TIMEOUT");
  assert.equal(result.active, 0);
  assert.equal(closed, 11, "every injected resource is closed exactly once");
});

test("the deep fixture timeline contains 4227 seconds", () => {
  assert.equal(DEEP_TARGET_SECONDS, 4227);
  const playlist = buildDeepPlaylistText();
  assert.equal(deepTimelineSeconds(playlist), DEEP_TOTAL_SECONDS);
  assert.ok(deepTimelineSeconds(playlist) > DEEP_TARGET_SECONDS);
  const at = deepSegmentAt(DEEP_TARGET_SECONDS);
  assert.equal(at.index, 2113);
  assert.ok(at.start <= DEEP_TARGET_SECONDS && DEEP_TARGET_SECONDS < at.end);
  assert.equal(at.name, "segment_2113.ts");
  // Timeline rows around the target are contiguous 2 s segments.
  const lines = playlist.split("\n").filter((line) => line.startsWith("#EXTINF:"));
  assert.equal(lines.length, DEEP_TOTAL_SECONDS / 2);
});

test("stall counter rebases across seeks and counts one frozen interval", () => {
  const counter = createStallCounter();
  counter.sample({ position: 8.4, paused: false, seeking: false }, 0);
  counter.sample({ position: 0.6, paused: false, seeking: false }, 100);
  counter.sample({ position: 0.8, paused: false, seeking: false }, 250);
  counter.sample({ position: 0.9, paused: false, seeking: false }, 400);
  assert.equal(counter.value(), 0);
  counter.sample({ position: 0.9, paused: false, seeking: false }, 700);
  counter.sample({ position: 0.9, paused: false, seeking: false }, 900);
  assert.equal(counter.value(), 1);
});

test("resume cache fill is not a stall and cannot settle the deep window", () => {
  // WP-26 B1 guard: a commanded deep resume refills its forward cache with a
  // frozen position while paused=false/seeking=false. That fill must neither
  // count as a stall nor let the stall window open; a freeze that persists
  // after the fill (no paused-for-cache) still counts exactly once.
  const filling = createStallCounter();
  filling.sample({ position: 3800, paused: false, seeking: false, pausedForCache: false }, 0);
  filling.sample({ position: 3800, paused: false, seeking: false, pausedForCache: true }, 300);
  filling.sample({ position: 3800, paused: false, seeking: false, pausedForCache: true }, 600);
  filling.sample({ position: 3800, paused: false, seeking: false, pausedForCache: true }, 900);
  assert.equal(filling.value(), 0);
  filling.sample({ position: 3800, paused: false, seeking: false, pausedForCache: false }, 1200);
  assert.equal(filling.value(), 1);

  const settle = createDeepSettle(DEEP_TARGET_SECONDS);
  const at = (position, pausedForCache = false, seeking = false) =>
    settle.sample({ position, pausedForCache, seeking });
  assert.equal(at(100), false); // below threshold, seeds prev
  assert.equal(at(100.3), false); // advancing but below target-450
  assert.equal(at(100.6), false);
  assert.equal(at(3800), false); // seek jump back/forward seeds a new base
  assert.equal(at(3800, true), false); // frozen cache fill resets the streak
  assert.equal(at(3800, true), false);
  assert.equal(at(3800.3), false); // first advance after the fill: streak 1
  assert.equal(at(3800.6), true); // second consecutive advance settles
});
