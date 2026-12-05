"use strict";

// sticker-toast.lua runs inside mpv, which the unit suite must not start.
// The opt-in parse check compiles the file with a real Lua interpreter when one
// exists (LUA_BIN, `lua` on PATH, or the winget DEVCOM.Lua install).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const ROOT = path.join(__dirname, "..", "..");
const FILE = path.join(ROOT, "mpv-config", "scripts", "script-modules", "sticker-toast.lua");
const source = fs.readFileSync(FILE, "utf8");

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

const lua = findLua();

test("sticker-toast.lua parses", { skip: lua ? false : "no Lua interpreter on PATH" }, () => {
  // A Windows path can contain "]]", so the chunk name uses a level-1 long
  // bracket instead of the level-0 pair.
  const code = "local chunk, err = loadfile([=[" + FILE + "]=])\n" +
    "if not chunk then error(err) end";
  const run = spawnSync(lua, ["-e", code], { encoding: "utf8" });
  assert.equal(run.status, 0, "sticker-toast.lua failed to parse:\n" + (run.stderr || ""));
});

test("toast card clears the hairline, clamps long text, and keeps the trim budget", () => {
  assert.match(source, /local y = 28/);
  assert.match(source, /local msg_text = trim_text\(text, 64\)/);
  assert.match(source, /local text_budget = 820 - pad_x \* 2 - pill_w - 12/);
  assert.match(source, /local text_w = math\.min\(math\.max\(90, #msg_text \* 10\.2\), text_budget\)/);
  assert.match(source, /local card_w = math\.min\(820, pad_x \+ pill_w \+ 12 \+ text_w \+ pad_x\)/);
  assert.match(source, /low:find\("retimed", 1, true\)/);
});

test("fallback canvas stays #EFF3F3 in BGR and the card keeps z=1500", () => {
  // #EFF3F3 is R=EF,G=F3,B=F3 -> F3F3EF. "F3EFF3" would be #F3EFF3; the
  // literal below is correct and must not be "fixed".
  assert.match(source, /canvas = "F3F3EF"/);
  assert.doesNotMatch(source, /canvas = "F3EFF3"/);
  assert.match(source, /state\.overlay\.z = 1500/);
});

const RUNTIME = `
package.path = arg[1] .. "/?.lua;" .. package.path
local overlays, timers = {}, {}
local function new_timer(fn, extra)
  local t = { fn = fn, killed = false }
  for k, v in pairs(extra or {}) do t[k] = v end
  t.kill = function() t.killed = true end
  timers[#timers + 1] = t
  return t
end
package.preload["mp"] = function()
  return {
    create_osd_overlay = function(mode)
      local o = { mode = mode, data = "", updates = 0 }
      o.update = function() o.updates = o.updates + 1 end
      o.remove = function() o.removed = true end
      overlays[#overlays + 1] = o
      return o
    end,
    add_timeout = function(dur, fn) return new_timer(fn, { seconds = dur }) end,
    add_periodic_timer = function(iv, fn) return new_timer(fn, { interval = iv, periodic = true }) end,
    command_native = function() error("no mp") end,
    register_script_message = function() end,
  }
end
local toast = require("sticker-toast")
local failed = 0
local function check(name, cond)
  if not cond then
    io.stderr:write("FAIL " .. name .. "\\n")
    failed = failed + 1
  else
    print("ok " .. name)
  end
end
local function count_plain(haystack, needle)
  local n, at = 0, 1
  while true do
    local i = haystack:find(needle, at, true)
    if not i then break end
    n = n + 1
    at = i + 1
  end
  return n
end

toast.show("testing", "Testing stream 1/3", 2.4)
local o = overlays[#overlays]
check("card created at z=1500", o ~= nil and o.z == 1500)
check("every line group carries the fade", count_plain(o.data, "\\\\fad(120,220)") == 5)
check("testing pill paints cyan", o.data:find("&HEFCB56&", 1, true) ~= nil)
check("paper canvas stays F3F3EF", o.data:find("&HF3F3EF&", 1, true) ~= nil)

local anim
for _, t in ipairs(timers) do
  if t.periodic then anim = t end
end
check("testing pulses at 10 Hz", anim ~= nil and math.abs(anim.interval - 0.1) < 1e-9)
check("testing pulse shares one overlay", #overlays == 1)
if anim then
  for _ = 1, 4 do anim.fn() end
  check("label still renders TEST", o.data:find("TEST", 1, true) ~= nil)
  for _ = 1, 8 do anim.fn() end
  check("pulse stops after 12 frames", anim.killed == true)
end

toast.show("testing", "Testing stream 2/3", 2.4)
local anim2
for _, t in ipairs(timers) do
  if t.periodic and not t.killed then anim2 = t end
end
check("each testing card gets a fresh pulse", anim2 ~= nil)
toast.hide()
check("hide kills the pulse timer", anim2 ~= nil and anim2.killed == true)
check("hide removes the overlay", overlays[#overlays].removed == true)

if failed > 0 then os.exit(1) end
print("all sticker-toast checks passed")
`;

test("testing card fades, pulses and cleans up in a real Lua interpreter",
  { skip: lua ? false : "no Lua interpreter on PATH" }, () => {
    const dir = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "empv-lua-"));
    const file = path.join(dir, "sticker_toast_test.lua");
    fs.writeFileSync(file, RUNTIME, "utf8");
    const run = spawnSync(lua, [file, path.dirname(FILE)], { encoding: "utf8" });
    assert.equal(run.status, 0, "lua sticker-toast test failed:\n" + (run.stdout || "") + (run.stderr || ""));
    assert.match(run.stdout, /all sticker-toast checks passed/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

test("quick-subtitle-edit mode colors are named for their mode, not their hue", () => {
  const qse = fs.readFileSync(
    path.join(ROOT, "mpv-config", "scripts", "quick-subtitle-edit.lua"), "utf8");
  assert.match(qse, /local mode_timing = PALETTE\.warning or "49D6F6"/);
  assert.match(qse, /local mode_text\s+= PALETTE\.info or "EFCB56"/);
  assert.match(qse, /state\.mode == "timing" and mode_timing or mode_text/);
  assert.doesNotMatch(qse, /local cyan\b/);
  assert.doesNotMatch(qse, /local yellow\b/);
});
