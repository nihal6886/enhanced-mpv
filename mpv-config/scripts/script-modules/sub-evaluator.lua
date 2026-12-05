local M = {}

local SPRITE_PATTERNS = { "%-thumb", "sprite", "storyboard", "preview", "sb%d" }

local function lang_ok(lang, wanted_langs)
  local l = tostring(lang or ""):lower()
  if l == "" then return false end
  for _, w in ipairs(wanted_langs or {}) do
    if l == tostring(w):lower() then return true end
  end
  return false
end

-- Pre-attach gate: true when the url/label looks like a thumbnail or storyboard track.
function M.rejects(url, label)
  local s = (tostring(url or "") .. " " .. tostring(label or "")):lower()
  for _, p in ipairs(SPRITE_PATTERNS) do
    if s:find(p) then return true end
  end
  return false
end

-- Cue text that leaked sprite coordinates.
function M.is_sprite_text(text)
  return tostring(text or ""):find("#xywh=", 1, true) ~= nil
end

-- stats = { coverage = 0..1, chars_per_sec = number, sprite_hits = integer }
function M.score(track, stats, wanted_langs, audio_lang)
  local s = 0
  s = s + math.min((stats.coverage or 0) * 40, 40)          -- share of time with dialogue
  s = s + math.min((stats.chars_per_sec or 0) * 2, 20)       -- real words, not coordinates
  if stats.sprite_hits and stats.sprite_hits > 0 then s = s - 100 end -- #xywh= leaked in
  if lang_ok(track.lang, wanted_langs) then s = s + 25 end
  if audio_lang and tostring(track.lang or ""):lower() == tostring(audio_lang):lower() then
    s = s + 10 -- dual-dialogue bonus
  end
  return s
end

return M