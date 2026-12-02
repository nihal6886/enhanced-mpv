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
