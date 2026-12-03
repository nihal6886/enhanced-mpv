--[[
  sticker-toast.lua
  Unified Paper & Ink sticker OSD toast renderer via mp.create_osd_overlay.
]]

local mp = require("mp")

local M = {}

local function load_tokens()
  local ok, tokens = pcall(require, "design-tokens")
  if ok and type(tokens) == "table" and tokens.ass then
    return tokens
  end
  local ok_exp, mod_dir = pcall(mp.command_native, {
    "expand-path", "~~/scripts/script-modules/?.lua",
  })
  if ok_exp and type(mod_dir) == "string" and mod_dir ~= "" then
    if not package.path:find(mod_dir, 1, true) then
      package.path = package.path .. ";" .. mod_dir
    end
    local ok2, tokens2 = pcall(require, "design-tokens")
    if ok2 and type(tokens2) == "table" and tokens2.ass then
      return tokens2
    end
  end
  return {
    ass = {
      canvas = "F3F3EF",
      inkPrimary = "141514",
      info = "EFCB56",
      stickerLime = "48E5B6",
      warning = "49D6F6",
      danger = "424CEB",
    },
    font = { ass = "Arial" },
  }
end

local TOKENS = load_tokens()
local PALETTE = TOKENS.ass or {}
local FONT = (TOKENS.font and TOKENS.font.ass) or "Arial"

local KINDS = {
  info = { label = "INFO", color = PALETTE.info or "EFCB56" },
  success = { label = "OK", color = PALETTE.stickerLime or "48E5B6" },
  warning = { label = "WARN", color = PALETTE.warning or "49D6F6" },
  error = { label = "ERR", color = PALETTE.danger or "424CEB" },
  testing = { label = "TEST", color = PALETTE.info or "EFCB56" },
}

-- Testing card pulse: 10 Hz for at most 1.2 s, then the label settles.
local ANIM_FRAMES = 12
local ANIM_INTERVAL = 0.1
-- Widest animated label is "TEST ...\u{25b8}" (9 display cells); the pill is
-- sized for it once so it never grows or shifts while the dots advance.
local TESTING_PILL_CELLS = 9

local function testing_label(frame)
  local dots = (frame - 1) % 4
  return "TEST " .. string.rep("\194\183", dots) .. (dots == 3 and "\226\150\184" or "")
end

local state = {
  overlay = nil,
  timer = nil,
  anim_timer = nil,
}

local function escape_ass(text)
  local s = tostring(text or "")
  s = s:gsub("\\", "\\\\")
  s = s:gsub("{", "\\{"):gsub("}", "\\}")
  s = s:gsub("\r\n", "\n"):gsub("\r", "\n"):gsub("\n", "\\N")
  return s
end

local function rounded_rect(x1, y1, x2, y2, r)
  local cr = math.min(r or 8, (x2 - x1) / 2, (y2 - y1) / 2)
  local c = cr * 0.55228475
  return string.format(
    "m %.1f %.1f l %.1f %.1f b %.1f %.1f %.1f %.1f %.1f %.1f " ..
    "l %.1f %.1f b %.1f %.1f %.1f %.1f %.1f %.1f " ..
    "l %.1f %.1f b %.1f %.1f %.1f %.1f %.1f %.1f " ..
    "l %.1f %.1f b %.1f %.1f %.1f %.1f %.1f %.1f",
    x1 + cr, y1,
    x2 - cr, y1, x2 - cr + c, y1, x2, y1 + cr - c, x2, y1 + cr,
    x2, y2 - cr, x2, y2 - cr + c, x2 - cr + c, y2, x2 - cr, y2,
    x1 + cr, y2, x1 + cr - c, y2, x1, y2 - cr + c, x1, y2 - cr,
    x1, y1 + cr, x1, y1 + cr - c, x1 + cr - c, y1, x1 + cr, y1
  )
end

local function trim_text(text, max_chars)
  local s = tostring(text or ""):gsub("%s+", " "):gsub("^%s+", ""):gsub("%s+$", "")
  if #s > max_chars then
    s = s:sub(1, max_chars - 3) .. "..."
  end
  return s
end

function M.classify(text)
  local low = tostring(text or ""):lower()
  if low:find("fail", 1, true) or low:find("error", 1, true) then
    return "error"
  end
  if low:find("no match", 1, true) or low:find("disabled", 1, true) or
     low:find("not installed", 1, true) or low:find("needs a local", 1, true) or
     low:find("load an external", 1, true) or low:find("warning", 1, true) then
    return "warning"
  end
  if low:find("loaded", 1, true) or low:find("re%-timed") or
     low:find("retimed", 1, true) or
     low:find("saved", 1, true) or low:find("attached", 1, true) or
     low:find("ok:", 1, true) or low:find("ready", 1, true) then
    return "success"
  end
  return "info"
end

function M.hide()
  if state.timer then
    state.timer:kill()
    state.timer = nil
  end
  if state.anim_timer then
    state.anim_timer:kill()
    state.anim_timer = nil
  end
  if state.overlay then
    state.overlay:remove()
  end
end

-- Renders one card frame into the existing overlay. Called again on each
-- animation tick, so the overlay data swap carries the same fade.
local function render(kind, msg_text, label)
  local spec = KINDS[kind] or KINDS.info
  local shown = label or spec.label
  local ink = PALETTE.inkPrimary or "141514"
  local card_bg = PALETTE.canvas or "F3F3EF"

  local x = 24
  local y = 28
  local pad_x = 14
  local pill_w = (kind == "testing" and TESTING_PILL_CELLS or #spec.label) * 10 + 18
  local pill_h = 26
  local text_budget = 820 - pad_x * 2 - pill_w - 12
  local text_w = math.min(math.max(90, #msg_text * 10.2), text_budget)
  local card_w = math.min(820, pad_x + pill_w + 12 + text_w + pad_x)
  local card_h = 46

  local px1 = x + pad_x
  local py1 = y + (card_h - pill_h) / 2
  local px2 = px1 + pill_w
  local py2 = py1 + pill_h
  local tx = px2 + 12
  local ty = y + card_h / 2

  local shadow_path = rounded_rect(x + 3, y + 3, x + card_w + 3, y + card_h + 3, 10)
  local card_path = rounded_rect(x, y, x + card_w, y + card_h, 10)
  local pill_path = rounded_rect(px1, py1, px2, py2, 6)

  local lines = {
    string.format(
      "{\\fad(120,220)\\an7\\pos(0,0)\\bord0\\shad0\\1c&H%s&\\1a&H00&\\p1}%s{\\p0}",
      ink, shadow_path
    ),
    string.format(
      "{\\fad(120,220)\\an7\\pos(0,0)\\bord2\\shad0\\1c&H%s&\\3c&H%s&\\1a&H00&\\3a&H00&\\p1}%s{\\p0}",
      card_bg, ink, card_path
    ),
    string.format(
      "{\\fad(120,220)\\an7\\pos(0,0)\\bord1.5\\shad0\\1c&H%s&\\3c&H%s&\\1a&H00&\\3a&H00&\\p1}%s{\\p0}",
      spec.color, ink, pill_path
    ),
    string.format(
      "{\\fad(120,220)\\an5\\pos(%.1f,%.1f)\\fn%s\\fs14\\b1\\bord0\\shad0\\1c&H%s&}%s",
      (px1 + px2) / 2, (py1 + py2) / 2, FONT, ink, shown
    ),
    string.format(
      "{\\fad(120,220)\\an4\\pos(%.1f,%.1f)\\fn%s\\fs19\\b1\\bord0\\shad0\\1c&H%s&}%s",
      tx, ty, FONT, ink, escape_ass(msg_text)
    ),
  }

  state.overlay.data = table.concat(lines, "\n")
  state.overlay:update()
end

function M.show(kind, text, seconds)
  local msg_text = trim_text(text, 64)
  if msg_text == "" then return end
  kind = tostring(kind or ""):lower()

  if not state.overlay then
    state.overlay = mp.create_osd_overlay("ass-events")
    state.overlay.res_x = 1280
    state.overlay.res_y = 720
    state.overlay.z = 1500
  end

  if state.timer then
    state.timer:kill()
    state.timer = nil
  end
  if state.anim_timer then
    state.anim_timer:kill()
    state.anim_timer = nil
  end

  render(kind, msg_text)

  if kind == "testing" then
    local frame = 0
    state.anim_timer = mp.add_periodic_timer(ANIM_INTERVAL, function()
      frame = frame + 1
      render(kind, msg_text, testing_label(frame))
      if frame >= ANIM_FRAMES and state.anim_timer then
        state.anim_timer:kill()
        state.anim_timer = nil
      end
    end)
  end

  local dur = tonumber(seconds) or 2.2
  if dur > 0 then
    state.timer = mp.add_timeout(dur, M.hide)
  end
end

function M.toast(text, seconds, kind)
  local resolved = kind or M.classify(text)
  M.show(resolved, text, seconds)
end

function M.register_listener()
  mp.register_script_message("sticker-toast", function(kind, text, seconds)
    if not text or text == "" then
      M.toast(kind, tonumber(seconds) or 2.2)
    else
      M.show(kind, text, tonumber(seconds) or 2.2)
    end
  end)
end

return M
