-- sub-evaluator: pure subtitle track scoring, with no mpv dependency.
--
-- Every rule here is lexical or structural, so a track can be judged in a few
-- milliseconds from a handful of cues: storyboard/sprite assets are rejected
-- outright, promotional slates are penalised by hit ratio, and real dialogue
-- wins on coverage, reading speed, character-class entropy and language match.

local M = {}

local SPRITE_PATTERNS = { "%-thumb", "sprite", "storyboard", "preview", "sb%d" }

-- Ad-slate fingerprints: release-group cards, URL spam and social plugs that
-- ship as "subtitles" but carry no dialogue.
local AD_PATTERNS = {
  "opensubtitles", "addic7ed", "subscene", "podnapisi", "yify",
  "subtitles by", "subtitle by", "translated by", "translation by",
  "synced by", "sync by", "corrected by", "resync", "ripped by",
  "www%.", "https?://", "%.com", "%.net", "%.org",
  "subscribe", "telegram", "discord%.gg", "patreon",
}

-- ISO-639-2/B and 639-2/T codes folded onto the 639-1 form, so "eng" and "en"
-- are the same language. Anything unknown keeps its own code.
local ISO639 = {
  eng = "en", spa = "es", fre = "fr", fra = "fr", ger = "de", deu = "de",
  ita = "it", por = "pt", rus = "ru", jpn = "ja", chi = "zh", zho = "zh",
  kor = "ko", ara = "ar", hin = "hi", ben = "bn", nld = "nl", dut = "nl",
  pol = "pl", tur = "tr", swe = "sv", nor = "no", nob = "no", dan = "da",
  fin = "fi", ell = "el", gre = "el", heb = "he", tha = "th", vie = "vi",
  ind = "id", ukr = "uk", ces = "cs", cze = "cs", ron = "ro", rum = "ro",
  hun = "hu", bul = "bg", hrv = "hr", srp = "sr", slk = "sk", slo = "sk",
  cat = "ca", eus = "eu", baq = "eu", glg = "gl", msa = "ms", may = "ms",
  fil = "tl", tgl = "tl", kan = "kn", tam = "ta", tel = "te", mal = "ml",
}

-- A track tag reduced to a bare language code: "en-US" -> "en", "eng" -> "en",
-- "zh-Hans-CN" -> "zh". An empty or missing tag never matches anything.
local function lang_code(lang)
  local raw = tostring(lang or ""):lower():gsub("_", "-"):gsub("%s+", "")
  local primary = raw:match("^([%a]+)") or ""
  if primary == "" then return "" end
  return ISO639[primary] or primary
end

local function lang_matches(lang, wanted)
  local have = lang_code(lang)
  if have == "" then return false end
  for _, w in ipairs(wanted or {}) do
    if lang_code(w) == have then return true end
  end
  return false
end

local function squash(text)
  return tostring(text or ""):lower()
end

-- Pre-attach gate: true when the url/label looks like a thumbnail or storyboard track.
function M.rejects(url, label)
  local s = squash(tostring(url or "") .. " " .. tostring(label or ""))
  for _, p in ipairs(SPRITE_PATTERNS) do
    if s:find(p) then return true end
  end
  return false
end

-- Cue text that leaked sprite coordinates.
function M.is_sprite_text(text)
  return tostring(text or ""):find("#xywh=", 1, true) ~= nil
end

function M.lang_matches(lang, wanted)
  return lang_matches(lang, wanted)
end

-- Normalized Shannon entropy over four character classes in [0, 1]:
-- {letter, digit, space, punctuation}. Dialogue sits around 0.6-0.9; a hex id,
-- a coordinate dump or a URL collapses onto one or two classes instead.
function M.char_entropy(text)
  local s = tostring(text or "")
  local counts = { 0, 0, 0, 0 }
  local total = 0
  for i = 1, #s do
    local c = s:sub(i, i)
    local cls
    if c:match("%a") then cls = 1
    elseif c:match("%d") then cls = 2
    elseif c:match("%s") then cls = 3
    else cls = 4 end
    counts[cls] = counts[cls] + 1
    total = total + 1
  end
  if total == 0 then return 0 end
  local h = 0
  for cls = 1, 4 do
    local p = counts[cls] / total
    if p > 0 then h = h - p * (math.log(p) / math.log(2)) end
  end
  return h / 2 -- log2(4)
end

-- Share of characters that are digits. Ids, timestamps and coordinate dumps
-- are digit-heavy; prose is not.
function M.digit_ratio(text)
  local s = tostring(text or "")
  if s == "" then return 0 end
  local digits = 0
  for i = 1, #s do
    if s:sub(i, i):match("%d") then digits = digits + 1 end
  end
  return digits / #s
end

-- Share of lines that carry a promotional fingerprint, in [0, 1]. A single URL
-- in two minutes of dialogue must barely cost anything, which a boolean cannot
-- express.
function M.ad_ratio(text)
  local lines, hits = 0, 0
  for line in (tostring(text or "") .. "\n"):gmatch("([^\r\n]*)\n") do
    local t = line:gsub("^%s+", ""):gsub("%s+$", "")
    if t ~= "" and not t:match("^%d+$") and not t:find("-->", 1, true) then
      lines = lines + 1
      local low = t:lower()
      for _, p in ipairs(AD_PATTERNS) do
        if low:find(p) then hits = hits + 1; break end
      end
    end
  end
  if lines == 0 then return 0 end
  return hits / lines
end

-- Storyboard/sprite files emit cues on a fixed grid: identical durations and
-- evenly spaced starts. Real dialogue never does. cues is a list of
-- { start = seconds, stop/end = seconds }.
function M.is_uniform_cadence(cues)
  if type(cues) ~= "table" or #cues < 8 then return false end
  local dur_min, dur_max = math.huge, -math.huge
  local gap_min, gap_max = math.huge, -math.huge
  local previous
  for _, cue in ipairs(cues) do
    local start_at = tonumber(cue.start)
    local end_at = tonumber(cue.stop or cue["end"])
    if not start_at or not end_at then return false end
    local dur = end_at - start_at
    if dur < dur_min then dur_min = dur end
    if dur > dur_max then dur_max = dur end
    if previous then
      local gap = start_at - previous
      if gap < gap_min then gap_min = gap end
      if gap > gap_max then gap_max = gap end
    end
    previous = start_at
  end
  if dur_max - dur_min > 0.05 then return false end
  return gap_max - gap_min <= 0.05
end

-- stats = { coverage, chars_per_sec, sprite_hits, entropy, ad_ratio, text,
--           uniform }
-- 35 coverage + 20 reading speed + 20 entropy + 25 language + 10 audio
-- language, minus 60 * ad ratio, minus 100 for a sprite/storyboard track.
-- A digit-heavy file is an id or coordinate dump, so it earns no entropy credit
-- however evenly its character classes happen to be spread.
function M.score(track, stats, wanted_langs, audio_lang)
  stats = stats or {}
  track = track or {}
  local text = stats.text
  local s = math.min((stats.coverage or 0) * 35, 35)
  s = s + math.min((stats.chars_per_sec or 0) / 15, 1) * 20
  local entropy = tonumber(stats.entropy)
  if not entropy and text then entropy = M.char_entropy(text) end
  if not entropy then entropy = 0.6 end -- unknown text: assume normal dialogue
  if text and M.digit_ratio(text) > 0.35 then entropy = 0 end
  s = s + math.max(0, math.min(1, entropy)) * 20
  if lang_matches(track.lang, wanted_langs) then s = s + 25 end
  if audio_lang and lang_matches(track.lang, { audio_lang }) then s = s + 10 end
  local ad = tonumber(stats.ad_ratio)
  if not ad and text then ad = M.ad_ratio(text) end
  if ad and ad > 0 then s = s - 60 * math.min(1, ad) end
  if (stats.sprite_hits or 0) > 0 or stats.uniform then s = s - 100 end
  return s
end

return M
