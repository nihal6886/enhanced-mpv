"use strict";

// stream-controller.lua runs inside mpv, which the unit suite must not start,
// and no Lua interpreter is assumed on the build machine. These assertions pin
// the Step 4 contract structurally: the ladder rules live in one pure module,
// they are driven by playlist_entry_id and real end-file reasons, and neither
// the old file-loaded counter nor the pos<1 heuristic survives anywhere.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..", "..");
const script = fs.readFileSync(path.join(ROOT, "mpv-config", "scripts", "stream-controller.lua"), "utf8");
const corePath = path.join(ROOT, "mpv-config", "scripts", "script-modules", "stream-controller-core.lua");
const core = fs.existsSync(corePath) ? fs.readFileSync(corePath, "utf8") : "";
const host = fs.readFileSync(path.join(ROOT, "native-host", "index.js"), "utf8");

test("the ladder rules live in the shipped core module", () => {
  assert.ok(core, "script-modules/stream-controller-core.lua must exist");
  assert.match(core, /function M\.create\(\)/, "the core must expose a factory");
  for (const name of ["on_position", "on_file_loaded", "on_end_file", "on_playback_restart", "ended_cause"]) {
    assert.match(core, new RegExp("function self\\." + name + "\\b"), "core is missing " + name);
  }
  assert.match(script, /require, "stream-controller-core"/,
    "stream-controller.lua must load the shared core instead of its own copy");
});

test("failover is driven by playlist_entry_id and end-file reason=error only", () => {
  assert.match(core, /reason\.playlist_entry_id/, "entry identity must come from playlist_entry_id");
  assert.match(core, /if name ~= "error" then return nil end/,
    "only a real end-file error may fail a rung");
  // The old heuristics are gone from both files.
  assert.equal(script.includes("ladder.pos < 1"), false, "pos<1 heuristic must not survive");
  assert.equal(script.includes("ladder.entry = ladder.entry + 1"),
    false, "the file-loaded entry counter must not survive");
  assert.equal(core.includes("pos < 1"), false, "core must not treat a short position as failure");
});

test("the host no longer infers failover from a playlist-pos poll", () => {
  assert.equal(host.includes('get_property", "playlist-pos'), false,
    "playlist-pos must not be polled; end-file markers own failover");
  assert.equal(host.includes("lastPlaylistPos"), false, "the poll's bookkeeping must be gone");
});

test("ended events carry an explicit cause", () => {
  for (const cause of ["eof", "quit", "error", "host-lost"]) {
    assert.ok(core.includes('"' + cause + '"'), "core must know the " + cause + " cause");
  }
  assert.match(host, /send\("ended", \{ code: .*cause: endedCause/,
    "the planned player must report a cause with its exit code");
  assert.match(host, /send\("ended", \{ cause: "quit", thin: true \}\)/,
    "a detached fallback is a quit, labelled as a thin retry");
});

test("a health failover marker has the shape the host parser expects", () => {
  assert.match(core, /function self\.on_health_tick\(t, now\)/, "core must expose on_health_tick");
  assert.match(core, /fail_rung\(self, t, "health"\)/, "health failovers must be labelled");
  assert.match(core, /reason = reason, position = self\.position/, "the label reaches the marker");
  assert.match(script, /core\.on_health_tick\(/, "stream-controller must drive health ticks");
  assert.match(script, /emit_host_event\(ev\.event, ev\)/, "health events must use the shared marker writer");
  assert.match(script, /io\.stdout:write\("ENHANCED_EVENT " \.\. json/, "markers use the stdout prefix");
  assert.match(host, /const PLAN_EVENT_PREFIX = "ENHANCED_EVENT "/);
  assert.match(host, /marker\.event === "failover"/);
  assert.match(host, /emitFailover\(marker\.from, marker\.to, marker\.reason, marker\.position\)/,
    "the host must consume from/to/reason/position");
  for (const key of ["from", "to", "reason", "position"]) {
    assert.ok(core.includes(key + " = "), "failover marker must carry " + key);
  }
});

test("health ticks read properties mpv actually has", () => {
  // mpv 0.42 has no decoded-video-frames or cache-idle property. Reading them
  // returns nil, which made decoded_vf look like a permanent zero and failed
  // over healthy rungs; guard the real property names.
  assert.equal(script.includes('"decoded-video-frames"'), false,
    "decoded-video-frames does not exist in mpv 0.42");
  assert.equal(script.includes('"cache-idle"'), false, "cache-idle does not exist in mpv 0.42");
  assert.match(script, /video-frame-info\/picture-type/, "a displayed frame must be detected");
  assert.match(script, /paused-for-cache/, "cache underrun must use the real property");
  assert.match(script, /video_expected = true/,
    "every ladder rung is a video rung, even when track-list is empty");
  assert.match(script, /stop_health_timer\(\)/,
    "the health timer must stop once a real frame is displayed");
});

test("the healthy toast names the rung that was under test", () => {
  // ladder launches do not update state.current_idx, so the success toast must
  // use the index remembered by notify_testing().
  assert.match(script, /local testing_index = nil/, "the tested rung must be tracked");
  assert.match(script, /testing_index = index/, "notify_testing must remember its rung");
  assert.match(script, /local idx = testing_index or state\.current_idx/,
    "the success toast must prefer the tested rung");
  assert.match(script, /"Stream " \.\. tostring\(idx\) \.\. " healthy"/,
    "the success toast must print the tested rung");
});

test("a health failover moves mpv to the next rung", () => {
  // on_health_tick only emits a marker; without a playlist jump mpv stayed on
  // the stalled rung while the host advanced its own index.
  assert.match(script, /mp\.set_property_number, "playlist-pos", ev\.to/,
    "the health path must set playlist-pos to the failover target");
  assert.match(script, /mp\.commandv\("playlist-next", "force"\)/,
    "an mpv that refuses playlist-pos still gets playlist-next");
  const health = script.slice(script.indexOf("local function health_tick()"), script.indexOf("local function start_health_timer()"));
  assert.ok(health.indexOf("playlist-pos") > health.indexOf("core.on_health_tick("),
    "the jump belongs after the health event, not before it");
});

test("the non-ladder handlers are not registered in ladder mode", () => {
  const guard = script.indexOf("if not ladder_mode then");
  assert.ok(guard > 0, "the non-ladder block must be guarded by ladder_mode");
  const block = script.slice(guard, script.indexOf("-- Handle IPC messages from mpv-launcher.js"));
  for (const hook of ['mp.register_event("file-loaded"', 'mp.observe_property("video-out-params"',
    'mp.register_event("playback-restart", mark_stream_ready)', 'mp.observe_property("time-pos"',
    'mp.register_event("end-file"']) {
    assert.ok(block.includes(hook), "the guarded block must own " + hook);
  }
});
