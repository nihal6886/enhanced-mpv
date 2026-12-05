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
  const candidates = [process.env.LUA_BIN, "lua"].filter(Boolean);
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
