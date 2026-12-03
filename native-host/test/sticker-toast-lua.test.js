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

const lua = findLua();

test("sticker-toast.lua parses", { skip: lua ? false : "no Lua interpreter on PATH" }, () => {
  const code = "local chunk, err = loadfile([[" + FILE + "]])\n" +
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

test("quick-subtitle-edit mode colors are named for their mode, not their hue", () => {
  const qse = fs.readFileSync(
    path.join(ROOT, "mpv-config", "scripts", "quick-subtitle-edit.lua"), "utf8");
  assert.match(qse, /local mode_timing = PALETTE\.warning or "49D6F6"/);
  assert.match(qse, /local mode_text\s+= PALETTE\.info or "EFCB56"/);
  assert.match(qse, /state\.mode == "timing" and mode_timing or mode_text/);
  assert.doesNotMatch(qse, /local cyan\b/);
  assert.doesNotMatch(qse, /local yellow\b/);
});
