--[[
  quick-subtitle-edit.lua
  Live in-player quick subtitle editor (Alt+E) for external .srt and .vtt cues.
]]

local mp = require("mp")
local msg = require("mp.msg")
local utils = require("mp.utils")
local options = require("mp.options")

local opts = {
  nudge_ms = 100,
  pause_on_open = true,
  backup_on_save = true,
  max_text_len = 400,
}
options.read_options(opts, "quick_subtitle_edit")

local function load_script_module(name)
  local ok, mod = pcall(require, name)
  if ok and mod then return mod end
  local ok_exp, expanded = pcall(mp.command_native, {
    "expand-path", "~~/scripts/script-modules/?.lua",
  })
  if ok_exp and type(expanded) == "string" and expanded ~= "" then
    if not package.path:find(expanded, 1, true) then
      package.path = package.path .. ";" .. expanded
    end
    local ok_req, req = pcall(require, name)
    if ok_req and req then return req end
  end
  return nil
end

local sticker_toast = load_script_module("sticker-toast")
local tokens_mod = load_script_module("design-tokens")
local PALETTE = (tokens_mod and tokens_mod.ass) or {
  canvas = "F3F3EF",
  surfaceCard = "FFFFFF",
  surfaceRow = "E6E7E3",
  inkPrimary = "141514",
  textSecondary = "565955",
  stickerLime = "48E5B6",
  info = "EFCB56",
  warning = "49D6F6",
}

local function notify(kind, text, seconds)
  if sticker_toast then
    sticker_toast.show(kind, text, seconds or 2.4)
  else
    mp.osd_message(text, seconds or 2.4)
  end
end

local state = {
  open = false,
  overlay = nil,
  was_paused = false,
  track_id = nil,
  file_path = nil,
  fmt = nil,
  bom = "",
  eol = "\n",
  lines = {},
  cues = {},
  cue_idx = 1,
  orig_start_ms = 0,
  orig_end_ms = 0,
  start_ms = 0,
  end_ms = 0,
  text = "",
  cursor = 0,
  mode = "text",
  backed_up = {},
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

local function utf8_prev_pos(s, pos)
  if pos <= 0 then return 0 end
  local i = pos
  while i > 1 and string.byte(s, i) >= 128 and string.byte(s, i) < 192 do
    i = i - 1
  end
  return i - 1
end

local function utf8_next_pos(s, pos)
  local len = #s
  if pos >= len then return len end
  local i = pos + 1
  local b = string.byte(s, i)
  if b < 128 then return i end
  if b >= 240 then return math.min(len, pos + 4) end
  if b >= 224 then return math.min(len, pos + 3) end
  if b >= 192 then return math.min(len, pos + 2) end
  return i
end

local function parse_timestamp(ts)
  local h, m, s, ms = ts:match("^(%d+):(%d+):(%d+)[%.,](%d+)$")
  local has_hours = true
  if not h then
    m, s, ms = ts:match("^(%d+):(%d+)[%.,](%d+)$")
    h = "0"
    has_hours = false
  end
  if not m then return nil, false end
  local total = ((tonumber(h) * 3600) + (tonumber(m) * 60) + tonumber(s)) * 1000 + tonumber(ms)
  return total, has_hours
end

local function format_timestamp(ms, fmt, has_hours)
  local clamped = math.max(0, math.floor(ms + 0.5))
  local rem = clamped % 1000
  local total_s = math.floor(clamped / 1000)
  local s = total_s % 60
  local total_m = math.floor(total_s / 60)
  local m = total_m % 60
  local h = math.floor(total_m / 60)
  local sep = (fmt == "srt") and "," or "."
  if fmt == "vtt" and not has_hours and h == 0 then
    return string.format("%02d:%02d%s%03d", m, s, sep, rem)
  end
  return string.format("%02d:%02d:%02d%s%03d", h, m, s, sep, rem)
end

local function split_lines(raw)
  local bom = ""
  if raw:sub(1, 3) == "\xEF\xBB\xBF" then
    bom = "\xEF\xBB\xBF"
    raw = raw:sub(4)
  end
  local eol = raw:find("\r\n", 1, true) and "\r\n" or "\n"
  local normalized = raw:gsub("\r\n", "\n"):gsub("\r", "\n")
  local lines = {}
  local start_i = 1
  while true do
    local nl = normalized:find("\n", start_i, true)
    if not nl then
      lines[#lines + 1] = normalized:sub(start_i)
      break
    end
    lines[#lines + 1] = normalized:sub(start_i, nl - 1)
    start_i = nl + 1
  end
  return bom, eol, lines
end

local function parse_cues(lines, fmt)
  local cues = {}
  local i = 1
  local count = #lines
  while i <= count do
    local line = lines[i]
    local lhs, rhs, tail = line:match("^%s*([%d:%.,]+)%s+%-%->%s+([%d:%.,]+)(.*)$")
    if lhs and rhs then
      local s_ms, s_hrs = parse_timestamp(lhs)
      local e_ms, e_hrs = parse_timestamp(rhs)
      if s_ms and e_ms then
        local text_start = i + 1
        local j = text_start
        while j <= count and lines[j]:match("^%s*$") == nil do
          j = j + 1
        end
        local text_end = j - 1
        local cue_lines = {}
        for k = text_start, text_end do
          cue_lines[#cue_lines + 1] = lines[k]
        end
        cues[#cues + 1] = {
          time_line = i,
          text_start = text_start,
          text_end = text_end,
          start_ms = s_ms,
          end_ms = e_ms,
          has_hours = s_hrs or e_hrs or fmt == "srt",
          tail = tail or "",
          text = table.concat(cue_lines, "\n"),
        }
        i = j
      end
    end
    i = i + 1
  end
  return cues
end

local function find_cue_for_time(cues, target_ms)
  if #cues == 0 then return nil end
  for idx, cue in ipairs(cues) do
    if target_ms >= cue.start_ms and target_ms <= cue.end_ms then
      return idx
    end
  end
  local best_idx = 1
  local best_dist = math.huge
  for idx, cue in ipairs(cues) do
    local d = 0
    if target_ms < cue.start_ms then
      d = cue.start_ms - target_ms
    elseif target_ms > cue.end_ms then
      d = target_ms - cue.end_ms
    end
    if d < best_dist then
      best_dist = d
      best_idx = idx
    end
  end
  return best_idx
end

local function active_external_sub()
  local tracks = mp.get_property_native("track-list") or {}
  for _, t in ipairs(tracks) do
    if t.type == "sub" and t.selected == true and t.external == true then
      local path = t["external-filename"]
      if type(path) == "string" and path ~= "" then
        local low = path:lower()
        local fmt = low:match("%.srt$") and "srt" or (low:match("%.vtt$") and "vtt" or nil)
        if fmt and utils.file_info(path) then
          return t.id, path, fmt
        end
      end
    end
  end
  return nil, nil, nil
end

local function select_cue(idx)
  local cue = state.cues[idx]
  if not cue then return end
  state.cue_idx = idx
  state.orig_start_ms = cue.start_ms
  state.orig_end_ms = cue.end_ms
  state.start_ms = cue.start_ms
  state.end_ms = cue.end_ms
  state.text = cue.text
  state.cursor = #cue.text
end

local function render()
  if not state.open then return end
  if not state.overlay then
    state.overlay = mp.create_osd_overlay("ass-events")
    state.overlay.res_x = 1280
    state.overlay.res_y = 720
    state.overlay.z = 1600
  end

  local ink = PALETTE.inkPrimary or "141514"
  local bg = PALETTE.canvas or "F3F3EF"
  local card = PALETTE.surfaceCard or "FFFFFF"
  local lime = PALETTE.stickerLime or "48E5B6"
  local mode_timing = PALETTE.warning or "49D6F6"   -- ASS-BGR #F6D649 yellow
  local mode_text   = PALETTE.info or "EFCB56"      -- ASS-BGR #56CBEF cyan
  local muted = PALETTE.textSecondary or "565955"

  local x = 180
  local y = 160
  local w = 920
  local h = 340

  local cue = state.cues[state.cue_idx]
  local has_hrs = cue and cue.has_hours or true
  local t_str = string.format(
    "%s  -->  %s",
    format_timestamp(state.start_ms, state.fmt, has_hrs),
    format_timestamp(state.end_ms, state.fmt, has_hrs)
  )
  local delta = state.start_ms - state.orig_start_ms
  local delta_str = delta == 0 and "0ms" or string.format("%+dms", delta)

  local before = state.text:sub(1, state.cursor)
  local after = state.text:sub(state.cursor + 1)
  local display_text = escape_ass(before) .. "{\\1c&H" .. lime .. "&}|{\\1c&H" .. ink .. "&}" .. escape_ass(after)

  local mode_bg = state.mode == "timing" and mode_timing or mode_text
  local mode_label = state.mode == "timing" and "TIMING MODE" or "TEXT MODE"

  local ass = {
    string.format(
      "{\\an7\\pos(0,0)\\bord0\\shad0\\1c&H%s&\\1a&H00&\\p1}%s{\\p0}",
      ink, rounded_rect(x + 6, y + 6, x + w + 6, y + h + 6, 14)
    ),
    string.format(
      "{\\an7\\pos(0,0)\\bord2.5\\shad0\\1c&H%s&\\3c&H%s&\\1a&H00&\\3a&H00&\\p1}%s{\\p0}",
      bg, ink, rounded_rect(x, y, x + w, y + h, 14)
    ),
    string.format(
      "{\\an7\\pos(0,0)\\bord2\\shad0\\1c&H%s&\\3c&H%s&\\1a&H00&\\3a&H00&\\p1}%s{\\p0}",
      lime, ink, rounded_rect(x + 22, y + 18, x + 210, y + 48, 8)
    ),
    string.format(
      "{\\an5\\pos(%.1f,%.1f)\\fnArial\\fs15\\b1\\bord0\\shad0\\1c&H%s&}SUBTITLE EDITOR",
      x + 116, y + 33, ink
    ),
    string.format(
      "{\\an7\\pos(0,0)\\bord2\\shad0\\1c&H%s&\\3c&H%s&\\1a&H00&\\3a&H00&\\p1}%s{\\p0}",
      mode_bg, ink, rounded_rect(x + 224, y + 18, x + 362, y + 48, 8)
    ),
    string.format(
      "{\\an5\\pos(%.1f,%.1f)\\fnArial\\fs14\\b1\\bord0\\shad0\\1c&H%s&}%s",
      x + 293, y + 33, ink, mode_label
    ),
    string.format(
      "{\\an6\\pos(%.1f,%.1f)\\fnArial\\fs15\\b1\\bord0\\shad0\\1c&H%s&}Cue %d/%d",
      x + w - 24, y + 33, muted, state.cue_idx, #state.cues
    ),
    string.format(
      "{\\an7\\pos(0,0)\\bord2\\shad0\\1c&H%s&\\3c&H%s&\\1a&H00&\\3a&H00&\\p1}%s{\\p0}",
      card, ink, rounded_rect(x + 22, y + 64, x + w - 22, y + 102, 8)
    ),
    string.format(
      "{\\an4\\pos(%.1f,%.1f)\\fnConsolas\\fs18\\b1\\bord0\\shad0\\1c&H%s&}%s",
      x + 36, y + 83, ink, escape_ass(t_str)
    ),
    string.format(
      "{\\an6\\pos(%.1f,%.1f)\\fnConsolas\\fs16\\b1\\bord0\\shad0\\1c&H%s&}Shift: %s",
      x + w - 36, y + 83, muted, escape_ass(delta_str)
    ),
    string.format(
      "{\\an7\\pos(0,0)\\bord2\\shad0\\1c&H%s&\\3c&H%s&\\1a&H00&\\3a&H00&\\p1}%s{\\p0}",
      card, ink, rounded_rect(x + 22, y + 116, x + w - 22, y + 276, 10)
    ),
    string.format(
      "{\\an7\\pos(%.1f,%.1f)\\fnArial\\fs22\\b0\\bord0\\shad0\\1c&H%s&}%s",
      x + 38, y + 132, ink, display_text
    ),
    string.format(
      "{\\an4\\pos(%.1f,%.1f)\\fnArial\\fs14\\b1\\bord0\\shad0\\1c&H%s&}%s",
      x + 24, y + 308, muted,
      "[Enter/Ctrl+S] Save  [Esc] Cancel  [Tab] Mode  [Alt+Left/Right] -/+100ms  [Shift+Enter] Newline"
    ),
  }

  state.overlay.data = table.concat(ass, "\n")
  state.overlay:update()
end

local KEYS = {
  "ESC", "ENTER", "KP_ENTER", "Ctrl+s", "Ctrl+S", "Shift+ENTER",
  "TAB", "BS", "DEL", "LEFT", "RIGHT", "UP", "DOWN", "HOME", "END",
  "Alt+LEFT", "Alt+RIGHT", "Ctrl+LEFT", "Ctrl+RIGHT", "Ctrl+u", "Ctrl+U",
  "SPACE", "any_unicode",
}

local function close_editor()
  if not state.open then return end
  state.open = false
  for idx = 1, #KEYS do
    mp.remove_key_binding("qse_bind_" .. idx)
  end
  if state.overlay then
    state.overlay:remove()
  end
  if opts.pause_on_open and not state.was_paused then
    mp.set_property_bool("pause", false)
  end
end

local function nudge(delta_ms)
  local next_start = math.max(0, state.start_ms + delta_ms)
  local dur = math.max(100, state.end_ms - state.start_ms)
  state.start_ms = next_start
  state.end_ms = next_start + dur
  render()
end

local function save_and_reload()
  local cue = state.cues[state.cue_idx]
  if not cue or not state.file_path then
    close_editor()
    return
  end

  local f_in = io.open(state.file_path, "rb")
  if not f_in then
    notify("error", "Cannot open subtitle file for writing", 3)
    close_editor()
    return
  end
  local raw = f_in:read("*a")
  f_in:close()

  if opts.backup_on_save and not state.backed_up[state.file_path] then
    local bak = io.open(state.file_path .. ".bak", "wb")
    if bak then
      bak:write(raw)
      bak:close()
      state.backed_up[state.file_path] = true
    end
  end

  local out_lines = {}
  for i = 1, #state.lines do
    if i == cue.time_line then
      out_lines[#out_lines + 1] = string.format(
        "%s --> %s%s",
        format_timestamp(state.start_ms, state.fmt, cue.has_hours),
        format_timestamp(state.end_ms, state.fmt, cue.has_hours),
        cue.tail or ""
      )
    elseif i == cue.text_start then
      local edited = state.text:gsub("\r\n", "\n"):gsub("\r", "\n")
      for part in (edited .. "\n"):gmatch("([^\n]*)\n") do
        out_lines[#out_lines + 1] = part
      end
    elseif i < cue.text_start or i > cue.text_end then
      out_lines[#out_lines + 1] = state.lines[i]
    end
  end

  local payload = state.bom .. table.concat(out_lines, state.eol)
  local f_out, err = io.open(state.file_path, "wb")
  if not f_out then
    msg.error("quick-subtitle-edit: write failed: " .. tostring(err))
    notify("error", "Failed to save subtitle file", 3)
    close_editor()
    return
  end
  f_out:write(payload)
  f_out:close()

  mp.commandv("sub-reload")
  close_editor()
  notify("success", "OK: Saved subtitle cue", 2.2)
end

local function insert_text(ch)
  if state.mode ~= "text" then return end
  if not ch or ch == "" then return end
  if #state.text + #ch > (tonumber(opts.max_text_len) or 400) then return end
  state.text = state.text:sub(1, state.cursor) .. ch .. state.text:sub(state.cursor + 1)
  state.cursor = state.cursor + #ch
  render()
end

local function handle_key(key, info)
  if info and info.event == "up" then return end
  if key == "ESC" then
    close_editor()
    return
  elseif key == "ENTER" or key == "KP_ENTER" or key == "Ctrl+s" or key == "Ctrl+S" then
    save_and_reload()
    return
  elseif key == "Shift+ENTER" then
    insert_text("\n")
    return
  elseif key == "TAB" then
    state.mode = (state.mode == "text") and "timing" or "text"
    render()
    return
  elseif key == "Alt+LEFT" or key == "Ctrl+LEFT" then
    nudge(-(tonumber(opts.nudge_ms) or 100))
    return
  elseif key == "Alt+RIGHT" or key == "Ctrl+RIGHT" then
    nudge(tonumber(opts.nudge_ms) or 100)
    return
  elseif key == "UP" then
    if state.cue_idx > 1 then
      select_cue(state.cue_idx - 1)
      render()
    end
    return
  elseif key == "DOWN" then
    if state.cue_idx < #state.cues then
      select_cue(state.cue_idx + 1)
      render()
    end
    return
  elseif key == "LEFT" then
    if state.mode == "timing" then
      nudge(-(tonumber(opts.nudge_ms) or 100))
    else
      state.cursor = utf8_prev_pos(state.text, state.cursor)
      render()
    end
    return
  elseif key == "RIGHT" then
    if state.mode == "timing" then
      nudge(tonumber(opts.nudge_ms) or 100)
    else
      state.cursor = utf8_next_pos(state.text, state.cursor)
      render()
    end
    return
  elseif key == "HOME" then
    state.cursor = 0
    render()
    return
  elseif key == "END" then
    state.cursor = #state.text
    render()
    return
  elseif key == "Ctrl+u" or key == "Ctrl+U" then
    state.text = ""
    state.cursor = 0
    render()
    return
  elseif key == "BS" then
    if state.mode == "text" and state.cursor > 0 then
      local prev = utf8_prev_pos(state.text, state.cursor)
      state.text = state.text:sub(1, prev) .. state.text:sub(state.cursor + 1)
      state.cursor = prev
      render()
    end
    return
  elseif key == "DEL" then
    if state.mode == "text" and state.cursor < #state.text then
      local nxt = utf8_next_pos(state.text, state.cursor)
      state.text = state.text:sub(1, state.cursor) .. state.text:sub(nxt + 1)
      render()
    end
    return
  elseif key == "SPACE" then
    insert_text(" ")
    return
  elseif key == "any_unicode" and info and info.key_text and info.key_text ~= "" then
    local b = string.byte(info.key_text, 1)
    if b >= 32 and b ~= 127 then
      insert_text(info.key_text)
    end
  end
end

local function open_editor()
  if state.open then
    close_editor()
    return
  end

  local tid, path, fmt = active_external_sub()
  if not path then
    notify("warning", "Select a local .srt or .vtt subtitle track to edit", 2.8)
    return
  end

  local f = io.open(path, "rb")
  if not f then
    notify("error", "Cannot read subtitle file", 2.8)
    return
  end
  local raw = f:read("*a")
  f:close()

  local bom, eol, lines = split_lines(raw)
  local cues = parse_cues(lines, fmt)
  if #cues == 0 then
    notify("warning", "No editable subtitle cues found", 2.5)
    return
  end

  local pos_s = mp.get_property_number("time-pos") or 0
  local delay_s = mp.get_property_number("sub-delay") or 0
  local target_ms = math.max(0, (pos_s - delay_s) * 1000)
  local idx = find_cue_for_time(cues, target_ms)

  state.was_paused = mp.get_property_native("pause") == true
  if opts.pause_on_open then
    mp.set_property_bool("pause", true)
  end

  state.open = true
  state.track_id = tid
  state.file_path = path
  state.fmt = fmt
  state.bom = bom
  state.eol = eol
  state.lines = lines
  state.cues = cues
  state.mode = "text"
  select_cue(idx)

  for k_idx, key in ipairs(KEYS) do
    mp.add_forced_key_binding(key, "qse_bind_" .. k_idx, function(info)
      handle_key(key, info)
    end, { repeatable = true, complex = true })
  end

  render()
end

mp.add_key_binding("alt+e", "toggle", open_editor)
