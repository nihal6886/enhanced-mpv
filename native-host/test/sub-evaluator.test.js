"use strict";

// Runs the pure subtitle evaluator in a real Lua interpreter when one is
// available (LUA_BIN, `lua` on PATH, or the winget DEVCOM.Lua install). The
// suite skips with a clear reason when no interpreter exists.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const MODULE_DIR = path.join(__dirname, "..", "..", "mpv-config", "scripts", "script-modules");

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
local ev = require("sub-evaluator")
local failed = 0
local function check(name, cond)
  if not cond then
    io.stderr:write("FAIL " .. name .. "\\n")
    failed = failed + 1
  else
    print("ok " .. name)
  end
end

local function near(a, b)
  return math.abs((a or 0) - (b or 0)) < 0.001
end

-- Pre-attach gate: storyboard assets are rejected, plain subtitle urls are not.
check("storyboard url rejected",
  ev.rejects("https://i.ytimg.com/sb/abc/storyboard3_L0/M0.jpg", nil) == true)
check("thumb url rejected",
  ev.rejects("https://cdn.example/sub-thumb.vtt", nil) == true)
check("sprite label rejected",
  ev.rejects("https://cdn.example/track.vtt", "Sprite sheet") == true)
check("clean subtitle url kept",
  ev.rejects("https://cdn.example/video.en.vtt", "English") == false)
check("clean hostname kept",
  ev.rejects("https://cdn.example/video.en.vtt", nil) == false)

-- Sprite coordinates leak into cue text; dialogue does not.
check("xywh cue detected", ev.is_sprite_text("https://i.ytimg.com/x.jpg#xywh=0,0,160,90") == true)
check("dialogue is not sprite text", ev.is_sprite_text("Where were you last night?") == false)
check("empty text is not sprite text", ev.is_sprite_text(nil) == false)

-- Score: a leaked #xywh= cue costs exactly 100 points.
local dialogue = { coverage = 0.9, chars_per_sec = 12, sprite_hits = 0 }
local sprite = { coverage = 0.9, chars_per_sec = 12, sprite_hits = 2 }
local en = { lang = "en" }
-- coverage 0.9 -> 36 (capped at 40), 12 chars/s -> 20 (capped at 20), lang +25.
check("dialogue scores on merit", near(ev.score(en, dialogue, { "eng", "en" }), 81))
local base = ev.score(en, dialogue, {}, nil)
local penalised = ev.score(en, sprite, {}, nil)
check("sprite hits cost 100", near(base - penalised, 100))

-- Language preference ranks the wanted track above another language.
local es = { lang = "es" }
local stats = { coverage = 0.5, chars_per_sec = 6, sprite_hits = 0 }
check("english beats spanish when wanted",
  ev.score(en, stats, { "eng", "en" }, nil) > ev.score(es, stats, { "eng", "en" }, nil))

-- Deterministic tie-break: only a strict ">" replaces the incumbent, so the
-- earlier track in track order wins an exact tie.
local function pick(tracks, wanted, audio)
  local best, best_score
  for i, t in ipairs(tracks) do
    local s = ev.score(t, stats, wanted, audio)
    if best == nil or s > best_score then best, best_score = i, s end
  end
  return best
end
check("tie keeps the earlier track",
  pick({ { lang = "fr" }, { lang = "fr" } }, { "eng" }, nil) == 1)
check("tie-break is order independent", pick({ { lang = "de" }, { lang = "de" } }, {}, nil) == 1)
check("better track still wins",
  pick({ { lang = "fr" }, { lang = "en" } }, { "eng", "en" }, nil) == 2)

-- The dual-dialogue bonus compares languages case-insensitively: mpv reports
-- track langs as "en"/"eng" while the audio language can be "EN".
local bonus = ev.score({ lang = "en" }, stats, {}, "EN") - ev.score({ lang = "en" }, stats, {}, nil)
check("dual-dialogue bonus matches EN against en", near(bonus, 10))
local no_bonus = ev.score({ lang = "en" }, stats, {}, "fr") - ev.score({ lang = "en" }, stats, {}, nil)
check("dual-dialogue bonus needs the same language", near(no_bonus, 0))
check("dual-dialogue bonus tolerates a missing lang",
  near(ev.score({}, stats, {}, "en") - ev.score({}, stats, {}, nil), 0))

if failed > 0 then os.exit(1) end
print("all sub-evaluator checks passed")
`;

test("sub-evaluator rejects sprites and ranks dialogue in a real Lua interpreter", (t) => {
  const lua = findLua();
  if (!lua) {
    t.skip("no Lua interpreter found (set LUA_BIN to run this test)");
    return;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "empv-lua-"));
  const file = path.join(dir, "sub_evaluator_test.lua");
  fs.writeFileSync(file, HARNESS, "utf8");
  const run = spawnSync(lua, [file, MODULE_DIR], { encoding: "utf8" });
  assert.equal(run.status, 0, "lua sub-evaluator test failed:\n" + (run.stdout || "") + (run.stderr || ""));
  assert.match(run.stdout, /all sub-evaluator checks passed/);
  fs.rmSync(dir, { recursive: true, force: true });
});
