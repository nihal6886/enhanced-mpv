"use strict";

// Runs the pure ladder core in a real Lua interpreter when one is available
// (LUA_BIN, `lua` on PATH, or the winget DEVCOM.Lua install). The suite skips
// with a clear reason when no interpreter exists, so CI without Lua still runs.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const CORE_DIR = path.join(__dirname, "..", "..", "mpv-config", "scripts", "script-modules");

function findLua() {
  const candidates = [process.env.LUA_BIN, "luajit", "lua"].filter(Boolean);
  try {
    const local = path.join(process.env.LOCALAPPDATA || "", "Microsoft", "WinGet", "Packages");
    for (const dir of fs.readdirSync(local)) {
      if (!/Lua/i.test(dir)) continue;
      candidates.push(path.join(local, dir, "bin", "lua.exe"));
    }
  } catch { /* not Windows, or winget absent */ }
  for (const candidate of candidates) {
    const probe = spawnSync(candidate, ["-v"], { encoding: "utf8" });
    if (probe.status === 0) return candidate;
  }
  return null;
}

const HARNESS = `
package.path = arg[1] .. "/?.lua;" .. package.path
local core = require("stream-controller-core")
local failed = 0
local function check(name, cond)
  if not cond then
    io.stderr:write("FAIL " .. name .. "\\n")
    failed = failed + 1
  else
    print("ok " .. name)
  end
end

-- A normal end of file is never a failed rung.
local a = core.create()
a.on_position(120)
check("eof is not failover", a.on_end_file({ reason = "eof", playlist_entry_id = 1 }, 3) == nil)
check("quit is not failover", a.on_end_file({ reason = "quit", playlist_entry_id = 1 }, 3) == nil)

-- A real mpv load error advances to the next entry, once, with the position.
local b = core.create()
b.on_position(42)
local ev = b.on_end_file({ reason = "error", file_error = "loading failed", playlist_entry_id = 1 }, 2)
check("error fails over", ev ~= nil and ev.event == "failover" and ev.from == 0 and ev.to == 1)
check("failover keeps the mpv reason", ev ~= nil and ev.reason == "loading failed")
check("failover keeps the resume position", ev ~= nil and math.abs(ev.position - 42) < 0.001)
check("one failover per rung", b.on_end_file({ reason = "error", playlist_entry_id = 1 }, 2) == nil)
check("resume returned on next load", b.on_file_loaded(2) == 42)
check("resume cleared", b.on_file_loaded(3) == nil)

-- An error on the last entry has nowhere to go.
local c = core.create()
check("last rung error is not failover", c.on_end_file({ reason = "error", playlist_entry_id = 2 }, 2) == nil)
check("missing entry id is not failover", core.create().on_end_file({ reason = "error" }, 2) == nil)

-- First frame needs real dimensions and is reported once.
local d = core.create()
check("no frame without width", d.on_playback_restart(0) == nil)
local ff = d.on_playback_restart(1920)
check("first frame emitted", ff ~= nil and ff.event == "first-frame")
check("first frame emitted once", d.on_playback_restart(1920) == nil)

-- Ended causes.
check("quit cause", d.ended_cause(0, false, true) == "quit")
check("error cause", d.ended_cause(2, false, false) == "error")
check("eof cause", d.ended_cause(0, false, false) == "eof")
check("host-lost cause overrides exit code", d.ended_cause(0, true, false) == "host-lost")

-- Health ticks: a rung that loads but never decodes video fails after 2.5 s, once.
local h = core.create()
h.on_file_loaded(1)
local stalled = { video_expected = true, width = 1280, decoded_vf = 0, cache_idle = false, paused = false,
  playlist_count = 3 }
check("health: under 2.5 s returns nil", h.on_health_tick(stalled, 10.0) == nil)
check("health: still under 2.5 s", h.on_health_tick(stalled, 12.0) == nil)
local hev = h.on_health_tick(stalled, 12.5)
check("health: 2.5 s emits one failover", hev ~= nil and hev.event == "failover" and hev.reason == "health"
  and hev.from == 0 and hev.to == 1)
check("health: second tick on the same rung is nil", h.on_health_tick(stalled, 13.0) == nil)

-- Healthy decoded-frame growth clears the stall clock; the next stall restarts it.
local m = core.create()
m.on_file_loaded(1)
m.on_health_tick({ video_expected = true, width = 0, decoded_vf = 0, playlist_count = 3 }, 0)
check("health: growth clears stall", m.on_health_tick({ video_expected = true, width = 1920, decoded_vf = 30,
  playlist_count = 3 }, 1.0) == nil)
check("health: cleared stall needs another 2.5 s", m.on_health_tick({ video_expected = true, width = 0,
  decoded_vf = 0, playlist_count = 3 }, 1.5) == nil)
local mev = m.on_health_tick({ video_expected = true, width = 0, decoded_vf = 0, playlist_count = 3 }, 4.0)
check("health: stall after growth fails over", mev ~= nil and mev.reason == "health")

-- The last entry has nowhere to go; a paused cache-idle rung is not a stall.
local l = core.create()
l.on_file_loaded(3)
check("health: last entry returns nil", l.on_health_tick({ video_expected = true, decoded_vf = 0,
  playlist_count = 3 }, 3.0) == nil)
local ci = core.create()
ci.on_file_loaded(1)
check("health: cache idle while paused is fine", ci.on_health_tick({ cache_idle = true, paused = true,
  playlist_count = 3 }, 0) == nil)

-- Cache underrun while playing is a stall; 2.5 s of it fails the rung once.
local cu = core.create()
cu.on_file_loaded(1)
check("health: cache underrun starts the clock", cu.on_health_tick({ cache_idle = true, paused = false,
  playlist_count = 3 }, 0) == nil)
local cuev = cu.on_health_tick({ cache_idle = true, paused = false, playlist_count = 3 }, 2.5)
check("health: cache underrun fails over", cuev ~= nil and cuev.reason == "health")
check("health: cache underrun fails over once", cu.on_health_tick({ cache_idle = true, paused = false,
  playlist_count = 3 }, 5.0) == nil)

-- A new file clears the stall clock: a fresh rung must get its full 2.5 s.
local fl = core.create()
fl.on_file_loaded(1)
fl.on_health_tick({ video_expected = true, width = 0, decoded_vf = 0, paused = false, playlist_count = 3 }, 0)
fl.on_file_loaded(2)
check("health: file-loaded clears the stall clock", fl.on_health_tick({ video_expected = true, width = 0,
  decoded_vf = 0, paused = false, playlist_count = 3 }, 2.0) == nil)
local flex = fl.on_health_tick({ video_expected = true, width = 0, decoded_vf = 0, paused = false,
  playlist_count = 3 }, 4.5)
check("health: the new rung fails only after its own 2.5 s", flex ~= nil and flex.from == 1 and flex.to == 2)

-- Pausing before the first frame is user intent, not a dead rung.
local pz = core.create()
pz.on_file_loaded(1)
check("health: paused rung starts no clock", pz.on_health_tick({ video_expected = true, width = 1280,
  decoded_vf = 0, cache_idle = true, paused = true, playlist_count = 3 }, 0) == nil)
check("health: 5 s paused is still not a stall", pz.on_health_tick({ video_expected = true, width = 1280,
  decoded_vf = 0, cache_idle = true, paused = true, playlist_count = 3 }, 5) == nil)
local pzev = pz.on_health_tick({ video_expected = true, width = 1280, decoded_vf = 0, cache_idle = true,
  paused = true, playlist_count = 3 }, 9)
check("health: a paused rung never fails over", pzev == nil)

-- A pause in the middle of a stall resets it instead of banking the time.
local pr = core.create()
pr.on_file_loaded(1)
pr.on_health_tick({ video_expected = true, width = 0, decoded_vf = 0, paused = false, playlist_count = 3 }, 0)
check("health: pause clears a running stall", pr.on_health_tick({ video_expected = true, width = 0, decoded_vf = 0,
  cache_idle = true, paused = true, playlist_count = 3 }, 10) == nil)
check("health: resumed rung gets a fresh 2.5 s", pr.on_health_tick({ video_expected = true, width = 0,
  decoded_vf = 0, paused = false, playlist_count = 3 }, 10.5) == nil)

-- Audio supervision: a rung that expected split audio is repaired once after
-- 1.5 s of silence and failed over after another 1.5 s.
local silent = { video_expected = true, width = 1920, decoded_vf = 1, audio_expected = true,
  aid = "no", audio_samplerate = 0, audio_repair_available = true, playlist_count = 3 }
local av = core.create()
av.on_file_loaded(1)
check("audio: nothing to watch before the first frame", av.on_health_tick(silent, 0) == nil)
av.on_playback_restart(1920)
check("audio: silence under 1.5 s is only verified", av.on_health_tick(silent, 1.0) == nil
  and av.av_state == "AV_VERIFY")
local rep = av.on_health_tick(silent, 2.5)
check("audio: 1.5 s of silence requests one repair", rep ~= nil and rep.event == "repair-audio")
check("audio: repair state is AUDIO_REPAIR", av.av_state == "AUDIO_REPAIR")
check("audio: the repair is not repeated", av.on_health_tick(silent, 3.0) == nil)
local aev = av.on_health_tick(silent, 4.0)
check("audio: still silent 1.5 s after the repair fails over",
  aev ~= nil and aev.reason == "no-audio" and aev.from == 0 and aev.to == 1)
check("audio: one audio failover per rung", av.on_health_tick(silent, 5.5) == nil)

-- A track that starts decoding audio ends the watch for good.
local okstream = core.create()
okstream.on_file_loaded(1)
okstream.on_playback_restart(1920)
check("audio: a silent rung keeps watching",
  okstream.on_health_tick(silent, 0.5) == nil and okstream.watch_done == false)
check("audio: sound settles the watch", okstream.on_health_tick({ video_expected = true, width = 1920,
  decoded_vf = 1, audio_expected = true, aid = 1, audio_samplerate = 48000, playlist_count = 3 }, 1.0) == nil
  and okstream.av_state == "STEADY" and okstream.watch_done == true)

-- No expected audio at all: a video-only rung is healthy, not silent.
local noexp = core.create()
noexp.on_file_loaded(1)
noexp.on_playback_restart(1920)
check("audio: no expectation settles on the next tick", noexp.on_health_tick({ video_expected = true,
  width = 1920, decoded_vf = 1, aid = "no", playlist_count = 3 }, 5.0) == nil
  and noexp.av_state == "STEADY" and noexp.watch_done == true)

-- Paused silence is user intent, not a dead rung: hold mid-verify at 3 s+.
local pz2 = core.create()
pz2.on_file_loaded(1)
pz2.on_playback_restart(1920)
local paused_silent = { video_expected = true, width = 1920, decoded_vf = 1, paused = true,
  audio_expected = true, aid = "no", audio_samplerate = 0, audio_repair_available = true, playlist_count = 3 }
check("audio: a paused silent rung never repairs", pz2.on_health_tick(paused_silent, 9) == nil)
check("audio: a paused silent rung never fails over", pz2.on_health_tick(paused_silent, 20) == nil)

-- Silence on the last rung has nowhere to fail over to: stop watching rather
-- than poll a silent rung forever.
local lastrung = core.create()
lastrung.on_file_loaded(2)
lastrung.on_playback_restart(1920)
local last_silent = { video_expected = true, width = 1920, decoded_vf = 1, audio_expected = true,
  aid = "no", audio_repair_available = true, playlist_count = 2 }
lastrung.on_health_tick(last_silent, 0)
local lev = lastrung.on_health_tick(last_silent, 2.5)
check("audio: the last rung still attempts one repair", lev ~= nil and lev.event == "repair-audio")
check("audio: the last rung never fails over", lastrung.on_health_tick(last_silent, 4.0) == nil)
check("audio: the last rung stops watching", lastrung.watch_done == true)

-- An active seek decodes nothing until the target segment arrives, so it must
-- pause the 2.5 s post-load stall clock instead of killing a healthy rung.
local seek = core.create()
seek.on_file_loaded(1)
check("seeking pauses the 2.5 s post-load stall clock",
  seek.on_health_tick({ video_expected = true, decoded_vf = 0, seeking = true, playlist_count = 2 }, 1.0) == nil and
  seek.on_health_tick({ video_expected = true, decoded_vf = 0, seeking = true, playlist_count = 2 }, 5.0) == nil)

-- Pre-load stalls: a rung whose manifest never opens is failed over after
-- 4.5 s even though file-loaded (and therefore every post-load rule) never ran.
local pre = core.create()
pre.on_start_file(0)
check("pre-load: under 4.5 s returns nil", pre.on_health_tick({ playlist_count = 2 }, 4.4) == nil)
local pev = pre.on_health_tick({ playlist_count = 2 }, 4.6)
check("pre-load: 4.5 s fails over to the next rung", pev ~= nil and pev.event == "failover"
  and pev.from == 0 and pev.to == 1 and pev.reason == "pre-load-stall")
check("pre-load: one failover per rung", pre.on_health_tick({ playlist_count = 2 }, 9.0) == nil)
local pre_single = core.create()
pre_single.on_start_file(0)
check("pre-load: the single rung never fails over",
  pre_single.on_health_tick({ playlist_count = 1 }, 30) == nil)
local pre_loaded = core.create()
pre_loaded.on_start_file(0)
pre_loaded.on_file_loaded(1)
check("pre-load: file-loaded clears the open clock", pre_loaded.loading_started_at == nil)
check("pre-load: a loaded rung uses the 2.5 s stall rule",
  pre_loaded.on_health_tick({ video_expected = true, width = 0, decoded_vf = 0, playlist_count = 2 }, 6.0) == nil)
check("pre-load: 30 s open on a loaded rung is not pre-load-stall",
  pre_loaded.on_health_tick({ video_expected = true, width = 0, decoded_vf = 0, playlist_count = 2 }, 9.0).reason == "health")

-- The last decoded frame can remain present throughout a network outage.
for i = 1, 24 do
  local stream = core.create()
  stream.on_file_loaded(1)
  stream.on_playback_restart(1280)
  local input = { video_expected = true, width = 1280, decoded_vf = 1, playlist_count = 2 }
  local pts = i / 8
  stream.on_position(pts)
  stream.on_health_tick(input, 0)
  input.cache_idle, input.starved = i % 2 == 0, i % 2 ~= 0
  stream.on_health_tick(input, 1)
  input.seeking, input.paused = i % 3 == 0, i % 3 ~= 0
  check("steady pause or seek resets stall", stream.on_health_tick(input, 10) == nil)
  input.seeking, input.paused = false, false
  check("fresh stall", stream.on_health_tick(input, 11) == nil)
  check("no early advance", stream.on_health_tick(input, 13.49) == nil)
  local failure = stream.on_health_tick(input, 13.5)
  check("one failover after starvation", failure and failure.position == pts)
  check("no duplicate end", stream.on_end_file({ reason = "error", playlist_entry_id = 1 }, 2) == nil)
  stream.on_start_file(14, 2)
  check("preserves subsecond timestamps", stream.on_file_loaded(2) == pts)
end

if failed > 0 then os.exit(1) end
print("all core checks passed")
`;

test("stream-controller core rules run in a real Lua interpreter", (t) => {
  const lua = findLua();
  if (!lua) {
    t.skip("no Lua interpreter found (set LUA_BIN to run this test)");
    return;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "empv-lua-"));
  const file = path.join(dir, "core_test.lua");
  fs.writeFileSync(file, HARNESS, "utf8");
  const run = spawnSync(lua, [file, CORE_DIR], { encoding: "utf8" });
  assert.equal(run.status, 0, "lua core test failed:\n" + (run.stdout || "") + (run.stderr || ""));
  assert.match(run.stdout, /all core checks passed/);
  fs.rmSync(dir, { recursive: true, force: true });
});
