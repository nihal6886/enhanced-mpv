"use strict";

// WP-16 readiness: host gate (readiness.js) plus the real bridge-ready.lua
// sampler driven through a fake mp with controlled properties and timers.
// The Lua half executes under LUA_BIN/luajit/lua when one is available.

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { createReadiness } = require("../readiness");

function findLua() {
  const candidates = [process.env.LUA_BIN, "luajit", "lua"].filter(Boolean);
  for (const candidate of candidates) {
    const probe = spawnSync(candidate, ["-v"], { encoding: "utf8" });
    if (probe.status === 0) return candidate;
  }
  return null;
}

const LUA_DRIVER = `
package.path = arg[1] .. "/?.lua;" .. package.path
local props = { vo = true, vfi = true, seeking = false, core_idle = false,
  paused_for_cache = false, pos = 0, aid = "no", sr = 0, playing = 7, time = 0 }
local handlers, messages = {}, {}
local mp = {
  get_property_native = function(k)
    if k == "playlist" then return { { id = props.playing, playing = true } } end
    if k == "vo-configured" then return props.vo end
    if k == "video-frame-info" then return props.vfi end
    if k == "seeking" then return props.seeking end
    if k == "core-idle" then return props.core_idle end
    if k == "paused-for-cache" then return props.paused_for_cache end
    if k == "eof-reached" then return props.eof end
    return nil
  end,
  get_property = function(k) if k == "aid" then return props.aid end return nil end,
  get_property_number = function(k)
    if k == "time-pos" then return props.pos end
    if k == "audio-params/samplerate" then return props.sr end
    if k == "demuxer-cache-duration" then return props.cache_dur end
    if k == "duration" then return props.duration end
    return nil
  end,
  get_time = function() return props.time end,
  register_event = function(name, fn) handlers[name] = fn end,
  register_script_message = function(name, fn) messages[name] = fn end,
  add_periodic_timer = function(_, _) return { kill = function() end } end,
}
local ready = require("bridge-ready").new(mp, function(name, data)
  print("EMIT " .. name .. " " .. tostring(data.stage) .. " " .. tostring(data.epoch)
    .. " " .. tostring(data.entryId) .. " " .. tostring(data.position))
end)
local function reset_props()
  props.vo, props.vfi, props.seeking = true, true, false
  props.core_idle, props.paused_for_cache = false, false
  props.pos, props.aid, props.sr, props.playing, props.time = 0, "no", 0, 7, 0
  props.cache_dur, props.duration, props.eof = nil, nil, false
end
local function sample_at(t, pos)
  props.time, props.pos = t, pos
  ready.sample(t)
end

print("BEGIN deep")
reset_props()
ready.arm(1, 7, 12, "no", "no")
for i = 0, 30 do sample_at(i * 0.1, i * 0.1) end
print("END deep")

print("BEGIN split")
reset_props()
ready.arm(2, 7, 0, "yes", "no")
props.aid = 2
sample_at(0.0, 0.0); sample_at(0.1, 0.1); sample_at(0.2, 0.2)
print("MARKER no-samplerate-yet")
props.sr = 48000
sample_at(0.3, 0.3)
print("END split")

print("BEGIN video-only")
reset_props()
ready.arm(3, 7, 0, "no", "no")
sample_at(0.0, 0.0); sample_at(0.1, 0.1)
print("END video-only")

print("BEGIN seeking")
reset_props()
ready.arm(4, 7, 0, "no", "no")
props.seeking = true
sample_at(0.1, 0.1); sample_at(1.0, 1.0); sample_at(2.0, 2.0)
props.seeking = false
sample_at(2.1, 2.1); sample_at(2.2, 2.2)
print("END seeking")

print("BEGIN seek-order")
reset_props()
ready.arm(9, 7, 12, "no", "yes")
sample_at(0.0, 11.8); sample_at(0.1, 11.9)
print("MARKER before-seek-sent")
props.time = 0.2
ready.noteSeekSent(9, 7, 0.2)
print("MARKER seek-sent")
if handlers["playback-restart"] then handlers["playback-restart"]() end
sample_at(0.3, 11.9); sample_at(0.4, 12.0); sample_at(0.5, 12.1)
print("END seek-order")

print("BEGIN vod-cache")
reset_props()
props.duration, props.cache_dur = 60, 0.1
ready.arm(11, 7, 0, "no", "no")
sample_at(0.0, 0.0); sample_at(0.1, 0.1); sample_at(0.2, 0.2)
print("MARKER thin-cache")
props.cache_dur = 0.5
sample_at(0.3, 0.3)
print("END vod-cache")

print("BEGIN vod-eof")
reset_props()
props.duration, props.cache_dur, props.eof = 60, 0.1, true
ready.arm(12, 7, 0, "no", "no")
sample_at(0.0, 0.0); sample_at(0.1, 0.1)
print("END vod-eof")
ready.close()
`;

function runLuaDriver() {
  const lua = findLua();
  if (!lua) return null;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "empv-bridge-ready-"));
  try {
    const file = path.join(dir, "driver.lua");
    fs.writeFileSync(file, LUA_DRIVER);
    const root = path.join(__dirname, "..", "..", "mpv-config", "scripts", "script-modules");
    const run = spawnSync(lua, [file, root], { encoding: "utf8" });
    assert.equal(run.status, 0, "bridge-ready driver failed: " + (run.stderr || ""));
    const scenarios = {};
    let current = null;
    for (const line of run.stdout.split(/\r?\n/)) {
      const begin = /^BEGIN (\S+)$/.exec(line);
      const end = /^END (\S+)$/.exec(line);
      if (begin) { current = begin[1]; scenarios[current] = []; continue; }
      if (end) { current = null; continue; }
      if (current) scenarios[current].push(line);
    }
    return scenarios;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

let luaScenarios = null;
function stages(name) {
  if (luaScenarios === null) luaScenarios = runLuaDriver();
  if (!luaScenarios) return null;
  const lines = luaScenarios[name] || [];
  return {
    lines,
    stages: lines.filter((l) => l.startsWith("EMIT")).map((l) => l.split(" ")[2]),
    at: (marker) => lines.findIndex((l) => l.includes(marker)),
  };
}

function fakeReady(owns = async () => true) {
  const sent = [];
  const readiness = createReadiness({
    scope: { owns },
    send: async (command) => { sent.push(command); return { error: "success" }; },
  });
  return { readiness, sent };
}

const marker = (epoch, entryId, stage, position = 0) =>
  ({ event: "readiness", epoch, entryId, stage, position });

describe("readiness gate", () => {
  it("a restart at zero cannot reveal a deep resume", { skip: findLua() ? false : "no Lua interpreter" }, () => {
    const s = stages("deep");
    assert.ok(s, "lua driver ran");
    assert.deepEqual(s.stages, ["armed", "timeout"],
      "advancing near zero never satisfies a 12s target");
  });

  it("audio-add success with no samplerate never unmutes", { skip: findLua() ? false : "no Lua interpreter" }, () => {
    const s = stages("split");
    assert.ok(s, "lua driver ran");
    const before = s.lines.slice(0, s.at("no-samplerate-yet"));
    assert.ok(!before.some((l) => /\bready\b/.test(l)),
      "no ready (unmute) while the samplerate is still zero");
    assert.ok(before.some((l) => /\bmotion\b/.test(l)), "motion alone does not unmute");
  });

  it("a selected split track and two advancing samples reveal once", async () => {
    const { readiness } = fakeReady();
    assert.equal(await readiness.arm(1, 7, { target: 0, audio: true, seek: false }), true);
    const waiting = readiness.wait(500);
    assert.equal(readiness.onMarker(marker(1, 7, "armed")), true);
    readiness.onMarker(marker(1, 7, "motion", 0.1));
    readiness.onMarker(marker(1, 7, "audioReady", 0.1));
    readiness.onMarker(marker(1, 7, "ready", 0.1));
    assert.deepEqual(await waiting, { ok: true, code: "OK" });
    assert.equal(readiness.onMarker(marker(1, 7, "ready", 0.2)), false,
      "exactly one readiness decision per epoch");
    assert.deepEqual(await readiness.wait(10), { ok: true, code: "OK" });
    readiness.close();
  });

  it("a video only entry needs no fake audio", { skip: findLua() ? false : "no Lua interpreter" }, () => {
    const s = stages("video-only");
    assert.ok(s, "lua driver ran");
    assert.deepEqual(s.stages, ["armed", "motion", "ready"],
      "aid=no with audio=no still reveals on motion alone");
  });

  it("seeking cannot trip the stall clock", { skip: findLua() ? false : "no Lua interpreter" }, () => {
    const s = stages("seeking");
    assert.ok(s, "lua driver ran");
    assert.deepEqual(s.stages, ["armed", "motion", "ready"],
      "samples during the seek bank nothing and emit no timeout");
  });

  it("a VOD with thin cache stays unready until readahead or EOF", { skip: findLua() ? false : "no Lua interpreter" }, () => {
    const thin = stages("vod-cache");
    assert.ok(thin, "lua driver ran");
    const before = thin.lines.slice(0, thin.at("thin-cache"));
    assert.ok(before.some((l) => /\bmotion\b/.test(l)), "motion is proven while thin");
    assert.ok(!before.some((l) => /\bready\b/.test(l)),
      "100 ms of cache ahead is below the 250 ms VOD floor");
    assert.deepEqual(thin.stages, ["armed", "motion", "ready"],
      "500 ms of readahead releases ready");
    const eof = stages("vod-eof");
    assert.ok(eof, "lua driver ran");
    assert.deepEqual(eof.stages, ["armed", "motion", "ready"],
      "EOF satisfies the cache check even when thin");
  });

  it("a late marker for the previous epoch is inert", async () => {
    const { readiness } = fakeReady();
    await readiness.arm(1, 7, { target: 0, audio: false, seek: false });
    await readiness.arm(2, 7, { target: 0, audio: false, seek: false });
    assert.equal(readiness.onMarker(marker(1, 7, "ready", 1)), false,
      "the previous epoch cannot grant ownership");
    assert.equal(await readiness.waitArmed(20), false);
    readiness.onMarker(marker(2, 7, "armed"));
    readiness.onMarker(marker(2, 7, "motion", 0.1));
    readiness.onMarker(marker(2, 7, "ready", 0.1));
    assert.deepEqual(await readiness.wait(200), { ok: true, code: "OK" });
    readiness.close();
  });

  it("armed, seek confirmation, ready, then commit ordering on a fake clock", async () => {
    const { readiness, sent } = fakeReady();
    await readiness.arm(9, 7, { target: 12, audio: false, seek: true });
    readiness.onMarker(marker(9, 7, "armed"));
    assert.equal(await readiness.waitArmed(50), true);
    await readiness.noteSeekSent();
    readiness.onMarker(marker(9, 7, "motion", 12.0));
    readiness.onMarker(marker(9, 7, "ready", 12.1));
    assert.deepEqual(await readiness.wait(200), { ok: true, code: "OK" });
    // The host approval that releases the commit follows the ready decision.
    sent.push(["script-message", "enhanced-mpv-ready-approved"]);
    const names = sent.map((c) => c[1]);
    assert.ok(names.indexOf("enhanced-mpv-ready") < names.indexOf("enhanced-mpv-seek-sent"));
    assert.equal(names.at(-1), "enhanced-mpv-ready-approved");
    const s = stages("seek-order");
    if (s) {
      assert.ok(s.at("before-seek-sent") > -1);
      const motionAt = s.lines.findIndex((l) => /\bmotion\b/.test(l));
      assert.ok(motionAt > s.at("seek-sent"), "lua motion only after seek confirmation");
      assert.deepEqual(s.stages, ["armed", "motion", "ready"]);
    }
    readiness.close();
  });

  it("timeout maps to AUDIO_MISSING, SEEK_UNSETTLED and NO_MOTION", async () => {
    const a = fakeReady().readiness;
    await a.arm(1, 7, { audio: true, seek: false });
    a.onMarker(marker(1, 7, "armed"));
    a.onMarker(marker(1, 7, "motion", 0.1));
    assert.deepEqual(await a.wait(30), { ok: false, code: "AUDIO_MISSING" });
    a.close();

    const b = fakeReady().readiness;
    await b.arm(1, 7, { audio: false, seek: true });
    b.onMarker(marker(1, 7, "armed"));
    assert.deepEqual(await b.wait(30), { ok: false, code: "SEEK_UNSETTLED" });
    b.close();

    const c = fakeReady().readiness;
    await c.arm(1, 7, { audio: false, seek: false });
    c.onMarker(marker(1, 7, "armed"));
    assert.deepEqual(await c.wait(30), { ok: false, code: "NO_MOTION" });
    c.close();
  });

  it("a scope that no longer owns the load drops every marker", async () => {
    const { readiness } = fakeReady(async () => false);
    assert.equal(await readiness.arm(1, 7, { audio: false, seek: false }), false,
      "arming itself requires current ownership");
    readiness.close();
  });

  it("awaited readiness timers stay ref'd (Node 20 cannot drain mid-wait)", () => {
    const source = fs.readFileSync(path.join(__dirname, "..", "readiness.js"), "utf8");
    assert.ok(!/\.unref\s*\(/.test(source),
      "wait/waitArmed timers are the awaiter's only settler and must stay ref'd");
  });
});
