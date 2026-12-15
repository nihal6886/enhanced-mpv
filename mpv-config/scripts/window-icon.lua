--[[
  window-icon.lua

  Gives the Enhanced MPV window, titlebar and taskbar button the custom emerald
  icon (assets/enhanced-mpv.ico, copied next to this config by the installer) and
  the clean "Enhanced MPV" title the moment playback starts.

  Native mpv owns the window directly; this script applies the custom icon and
  reinforces the Enhanced MPV title on startup and when the media title changes.
  On Windows 11, applies DWM alabaster paper titlebar (#EFF3F3) with ink text
  (#141514) and a 1px black outer window rim (#000000) via DwmSetWindowAttribute.

  Windows only. On macOS / Linux, or on any Lua build without LuaJIT FFI, the
  script returns immediately and has zero effect. Every native call is wrapped in
  pcall and all work happens on timers, so it can never block or break playback.
]]

local mp = require("mp")

-- Design tokens live beside the script in script-modules. Load them with a
-- fallback so a plain mpv launch without the generated module still applies the
-- native icon/titlebar; the separator is only drawn when the token module is
-- available and never falls back to a raw hex literal.
local function load_tokens()
  local ok, tokens = pcall(require, "design-tokens")
  if ok and type(tokens) == "table" and tokens.ass then return tokens end
  local ok_exp, mod_dir = pcall(mp.command_native, {
    "expand-path", "~~/scripts/script-modules/?.lua",
  })
  if ok_exp and type(mod_dir) == "string" and mod_dir ~= "" then
    if not package.path:find(mod_dir, 1, true) then
      package.path = package.path .. ";" .. mod_dir
    end
    local ok2, tokens2 = pcall(require, "design-tokens")
    if ok2 and type(tokens2) == "table" and tokens2.ass then return tokens2 end
  end
  return nil
end

local TOKENS = load_tokens()

local function separator_color()
  local ass = TOKENS and TOKENS.ass or nil
  local color = ass and ass.chromeSeparator or nil
  if type(color) ~= "string" or color == "" then return nil end
  return color
end

local function separator_thickness()
  local stroke = TOKENS and TOKENS.stroke or nil
  local value = stroke and tonumber(stroke.chromeSeparator) or nil
  if not value or value <= 0 then return nil end
  return value
end

-- Crisp 1-device-pixel separator directly beneath the window chrome.
-- Pure OSD overlay (no FFI): z=500 sits under loading-screen (z=2000),
-- quick-subtitle-edit (z=1600), sticker-toast (z=1500) and uosc; hidden in
-- fullscreen.
local hairline = nil
local hairline_fs = nil
local hairline_w = nil
local hairline_scale = nil

local function hairline_update()
  local fs = mp.get_property_bool("fullscreen", false)
  local w = mp.get_property_number("osd-width") or 0
  local scale = mp.get_property_number("display-hidpi-scale", 1)
  if not scale or scale <= 0 then scale = 1 end
  if hairline and fs == hairline_fs and w == hairline_w and scale == hairline_scale then return end
  hairline_fs = fs
  hairline_w = w
  hairline_scale = scale
  if fs then
    if hairline then
      hairline.data = ""
      hairline:update()
    end
    return
  end
  if not hairline then
    hairline = mp.create_osd_overlay("ass-events")
    hairline.z = 500
  end
  local color = separator_color()
  if w <= 0 or not color or not separator_thickness() then return end
  -- ASS drawing coords are osd-width x osd-height space. Divide the token
  -- thickness by display-hidpi-scale so the line stays exactly one physical
  -- device pixel at 100%, 125% and 150% scaling.
  local thickness = separator_thickness() / scale
  hairline.data = string.format(
    "{\\an7\\pos(0,0)\\bord0\\shad0\\1c&H%s&\\1a&H00&\\p1}" ..
    "m 0 0 l %.1f 0 l %.1f %.4f l 0 %.4f{\\p0}",
    color, w, w, thickness, thickness)
  hairline:update()
end

mp.observe_property("osd-width", "number", hairline_update)
mp.observe_property("fullscreen", "bool", hairline_update)
mp.observe_property("display-hidpi-scale", "number", hairline_update)
mp.add_timeout(0, hairline_update)

-- No FFI (plain Lua / Lua 5.2+) or not Windows: do nothing at all.
local has_ffi, ffi = pcall(require, "ffi")
if not has_ffi or not ffi then return end
if not (jit and jit.os == "Windows") then return end

local WM_SETICON = 0x0080
local ICON_SMALL = 0
local ICON_BIG = 1
local IMAGE_ICON = 1
local LR_LOADFROMFILE = 0x00000010

-- Window show/restore/foreground constants
local SW_SHOW = 5
local SW_SHOWNORMAL = 1
local SW_RESTORE = 9
local HWND_TOPMOST = -1
local HWND_NOTOPMOST = -2
local SWP_NOSIZE = 0x0001
local SWP_NOMOVE = 0x0002
local SWP_SHOWWINDOW = 0x0040

-- DWM Window Attributes for Windows 11 alabaster paper titlebar + ink border
-- DWMWA_USE_IMMERSIVE_DARK_MODE = 20 (0 = light mode caption glyphs)
-- DWMWA_BORDER_COLOR = 34 (1px window border color, COLORREF 0x00BBGGRR)
-- DWMWA_CAPTION_COLOR = 35 (titlebar background color, COLORREF 0x00BBGGRR)
-- DWMWA_TEXT_COLOR = 36 (titlebar text color, COLORREF 0x00BBGGRR)
local DWMWA_USE_IMMERSIVE_DARK_MODE = 20
local DWMWA_BORDER_COLOR = 34
local DWMWA_CAPTION_COLOR = 35
local DWMWA_TEXT_COLOR = 36

local declared = pcall(function()
  ffi.cdef([[
    void* LoadImageW(void* hInst, const void* name, unsigned int type,
                     int cx, int cy, unsigned int fuLoad);
    long long SendMessageW(void* hWnd, unsigned int msg,
                           unsigned long long wParam, void* lParam);
    int SetWindowTextW(void* hWnd, const void* lpString);
    void* GetForegroundWindow(void);
    void* GetActiveWindow(void);
    void* FindWindowW(const void* lpClassName, const void* lpWindowName);
    int ShowWindow(void* hWnd, int nCmdShow);
    int SetWindowPos(void* hWnd, void* hWndInsertAfter, int X, int Y,
                     int cx, int cy, unsigned int uFlags);
    int BringWindowToTop(void* hWnd);
    int SetForegroundWindow(void* hWnd);
    unsigned int GetCurrentProcessId(void);
    unsigned int GetCurrentThreadId(void);
    unsigned long GetWindowThreadProcessId(void* hWnd, void* lpdwProcessId);
    int EnumWindows(void* lpEnumFunc, void* lParam);
    int IsWindowVisible(void* hWnd);
    int IsIconic(void* hWnd);
    int AttachThreadInput(unsigned int idAttach, unsigned int idAttachTo, int fAttach);
    // DWM API for Windows 11 window chrome theming
    long DwmSetWindowAttribute(void* hwnd, unsigned int attr,
                               const void* pvAttribute, unsigned int cbAttribute);
  ]])
end)
if not declared then return end

local loaded_user32, user32 = pcall(ffi.load, "user32")
if not loaded_user32 then return end

local loaded_kernel32, kernel32 = pcall(ffi.load, "kernel32")
if not loaded_kernel32 then return end

local loaded_dwmapi, dwmapi = pcall(ffi.load, "dwmapi")

local self_pid = tonumber(kernel32.GetCurrentProcessId())
local self_tid = tonumber(kernel32.GetCurrentThreadId())
local cached_icon_small = nil
local cached_icon_big = nil
local cached_icon_path = nil
local dwm_applied = false
local revealed_hwnd = 0

-- UTF-8 path -> NUL-terminated UTF-16LE buffer so non-ASCII user names are
-- handled correctly by the *W APIs (surrogate pairs included).
local function wide(str)
  local out = {}
  local i, n = 1, #str
  while i <= n do
    local c = str:byte(i)
    local cp, len
    if c < 0x80 then cp, len = c, 1
    elseif c >= 0xF0 then cp, len = c % 0x08, 4
    elseif c >= 0xE0 then cp, len = c % 0x10, 3
    elseif c >= 0xC0 then cp, len = c % 0x20, 2
    else cp, len = 0xFFFD, 1 end
    for k = 1, len - 1 do
      local cc = str:byte(i + k)
      if not cc or cc < 0x80 or cc >= 0xC0 then
        cp, len = 0xFFFD, k
        break
      end
      cp = cp * 0x40 + (cc % 0x40)
    end
    i = i + len
    if cp > 0xFFFF then
      local v = cp - 0x10000
      local hi = 0xD800 + math.floor(v / 0x400)
      local lo = 0xDC00 + (v % 0x400)
      out[#out + 1] = string.char(hi % 256, math.floor(hi / 256))
      out[#out + 1] = string.char(lo % 256, math.floor(lo / 256))
    else
      out[#out + 1] = string.char(cp % 256, math.floor(cp / 256))
    end
  end
  out[#out + 1] = "\0\0"
  return table.concat(out)
end

local function pid_of(hwnd)
  local buf = ffi.new("unsigned long[1]")
  user32.GetWindowThreadProcessId(ffi.cast("void*", hwnd), buf)
  return tonumber(buf[0])
end

-- Kept at module scope: EnumWindows holds a raw pointer to the callback, so the
-- cdata must outlive the call.
local enum_hit = 0
local enum_cb = ffi.cast("int (*)(void*, void*)", function(hwnd, _)
  if enum_hit == 0 and pid_of(hwnd) == self_pid and user32.IsWindowVisible(hwnd) ~= 0 then
    enum_hit = tonumber(ffi.cast("intptr_t", hwnd))
    return 0 -- stop enumerating
  end
  return 1
end)

-- Find the player window: ask mpv first, then FindWindowW(L"mpv", NULL), then
-- the foreground / active window of this process, then enumerate every top-level
-- window owned by this process.
local function find_window()
  -- 1. Ask mpv for its window ID (most reliable)
  local wid = mp.get_property_number("window-id")
  if wid and wid ~= 0 then return wid end

  -- 2. Use FindWindowW with the mpv window class name (fast, no enumeration)
  local hwnd = user32.FindWindowW(wide("mpv"), nil)
  if hwnd and hwnd ~= nil then
    local h = tonumber(ffi.cast("intptr_t", hwnd))
    if pid_of(h) == self_pid then return h end
  end

  -- 3. Fallback: foreground/active window of this process
  for _, getter in ipairs({ user32.GetForegroundWindow, user32.GetActiveWindow }) do
    local h = getter()
    if h ~= nil and pid_of(h) == self_pid then
      return tonumber(ffi.cast("intptr_t", h))
    end
  end

  -- 4. Last resort: enumerate all windows owned by this process
  enum_hit = 0
  pcall(function() user32.EnumWindows(enum_cb, nil) end)
  if enum_hit ~= 0 then return enum_hit end
  return 0
end

local function icon_path()
  local candidates = {
    mp.command_native({ "expand-path", "~~/enhanced-mpv.ico" }),
    (os.getenv("USERPROFILE") or "") .. "\\.enhanced-mpv\\enhanced-mpv.ico",
    (os.getenv("LOCALAPPDATA") or "") .. "\\Programs\\Enhanced MPV\\mpv\\enhanced-mpv.ico",
  }
  -- Also check the mpv executable directory
  local mpv_bin = mp.get_property("mpv-bin")
  if mpv_bin and mpv_bin ~= "" then
    local dir = mpv_bin:match("(.+)[\\/][^\\/]+$")
    if dir then table.insert(candidates, dir .. "\\enhanced-mpv.ico") end
  end
  for _, p in ipairs(candidates) do
    if p and p ~= "" then
      local f = io.open(p, "rb")
      if f then
        f:close()
        return p
      end
    end
  end
  return nil
end

local function title_text()
  local media = mp.get_property("media-title")
  if media and media ~= "" then return media .. " - Enhanced MPV" end
  local filename = mp.get_property("filename")
  if filename and filename ~= "" then return filename .. " - Enhanced MPV" end
  return "Enhanced MPV"
end

local function apply_icon(hwnd, path)
  if path ~= cached_icon_path then
    cached_icon_small = user32.LoadImageW(nil, wide(path), IMAGE_ICON, 16, 16, LR_LOADFROMFILE)
    cached_icon_big = user32.LoadImageW(nil, wide(path), IMAGE_ICON, 32, 32, LR_LOADFROMFILE)
    cached_icon_path = path
  end
  local h = ffi.cast("void*", hwnd)
  if cached_icon_big ~= nil then
    user32.SendMessageW(h, WM_SETICON, ICON_BIG, cached_icon_big)
  end
  if cached_icon_small ~= nil then
    user32.SendMessageW(h, WM_SETICON, ICON_SMALL, cached_icon_small)
  end
end

-- Apply DWM alabaster paper titlebar (#EFF3F3), ink text (#141514) and the
-- 1px black outer window rim (#000000) that matches the OSD hairline.
local function apply_dwm_theme(hwnd)
  if dwm_applied or not loaded_dwmapi then return end
  local h = ffi.cast("void*", hwnd)
  -- Light mode for titlebar glyphs (Windows 10 1809+ / Windows 11)
  local dark = ffi.new("int[1]", 0)
  pcall(function()
    dwmapi.DwmSetWindowAttribute(h, DWMWA_USE_IMMERSIVE_DARK_MODE, dark, 4)
  end)
  -- Titlebar background color: #EFF3F3 (alabaster paper) -> 0x00F3F3EF in COLORREF
  local caption_color = ffi.new("unsigned int[1]", 0x00F3F3EF)
  pcall(function()
    dwmapi.DwmSetWindowAttribute(h, DWMWA_CAPTION_COLOR, caption_color, 4)
  end)
  -- Titlebar text color: #141514 (ink) -> 0x00141514 in COLORREF
  local text_color = ffi.new("unsigned int[1]", 0x00141514)
  pcall(function()
    dwmapi.DwmSetWindowAttribute(h, DWMWA_TEXT_COLOR, text_color, 4)
  end)
  -- 1px outer window rim: #000000 -> 0x00000000 in COLORREF. This matches the
  -- black OSD hairline so all four window edges read as one uniform border.
  local border_color = ffi.new("unsigned int[1]", 0x00000000)
  pcall(function()
    dwmapi.DwmSetWindowAttribute(h, DWMWA_BORDER_COLOR, border_color, 4)
  end)
  dwm_applied = true
end

-- Raise window without permanent --ontop: restore if minimized, then cycle
-- HWND_TOPMOST -> HWND_NOTOPMOST (works without foreground rights), and ask
-- Windows for foreground focus when permitted.
local function force_foreground(hwnd)
  local h = ffi.cast("void*", hwnd)
  pcall(function()
    local win_tid = tonumber(user32.GetWindowThreadProcessId(h, nil))
    local fg_hwnd = user32.GetForegroundWindow()
    local fg_tid = (fg_hwnd ~= nil) and tonumber(user32.GetWindowThreadProcessId(fg_hwnd, nil)) or 0
    local attach_tid = (win_tid ~= 0) and win_tid or self_tid
    local attached = false
    if fg_tid ~= 0 and attach_tid ~= 0 and fg_tid ~= attach_tid then
      attached = user32.AttachThreadInput(attach_tid, fg_tid, 1) ~= 0
    end
    if user32.IsIconic(h) ~= 0 then
      user32.ShowWindow(h, SW_RESTORE)
    elseif user32.IsWindowVisible(h) == 0 then
      user32.ShowWindow(h, SW_SHOW)
    end
    user32.SetWindowPos(h, ffi.cast("void*", HWND_TOPMOST), 0, 0, 0, 0,
      SWP_NOSIZE + SWP_NOMOVE + SWP_SHOWWINDOW)
    user32.SetWindowPos(h, ffi.cast("void*", HWND_NOTOPMOST), 0, 0, 0, 0,
      SWP_NOSIZE + SWP_NOMOVE + SWP_SHOWWINDOW)
    user32.BringWindowToTop(h)
    user32.SetForegroundWindow(h)
    if attached then
      user32.AttachThreadInput(attach_tid, fg_tid, 0)
    end
  end)
end

-- Reveal window to foreground immediately: ShowWindow + SetWindowPos + SetForegroundWindow
local handoff_hidden = os.getenv("ENHANCED_MPV_HANDOFF") == "1" or
  os.getenv("ENHANCED_MPV_PRIME") == "1"
local function reveal_window(hwnd)
  if handoff_hidden or revealed_hwnd == hwnd then return end
  local h = ffi.cast("void*", hwnd)
  if user32.IsWindowVisible(h) == 0 then
    user32.ShowWindow(h, SW_SHOWNORMAL)
  end
  force_foreground(hwnd)
  revealed_hwnd = hwnd
end

local function do_apply()
  local hwnd = find_window()
  if not hwnd or hwnd == 0 then return end
  local path = icon_path()
  if path then pcall(apply_icon, hwnd, path) end
  pcall(function()
    user32.SetWindowTextW(ffi.cast("void*", hwnd), wide(title_text()))
  end)
  -- A recreated window is a new HWND: the one-shot DWM flag from the old
  -- window must not skip the caption/border repaint.
  if revealed_hwnd ~= hwnd then dwm_applied = false end
  -- Apply DWM theme (fails silently on older Windows)
  pcall(apply_dwm_theme, hwnd)
  -- Repaint the titlebar hairline after a window re-creation.
  pcall(hairline_update)
  if revealed_hwnd ~= hwnd then
    reveal_window(hwnd)
  end
end

local function reapply()
  pcall(do_apply)
end

mp.register_script_message("handoff-reveal", function()
  handoff_hidden = false
  pcall(do_apply)
end)

-- Handle script-message bring-to-front from host (a reused window
-- must surface again even after it was revealed once).
mp.register_script_message("bring-to-front", function()
  revealed_hwnd = 0
  pcall(do_apply)
  local hwnd = find_window()
  if hwnd and hwnd ~= 0 then reveal_window(hwnd) end
end)

-- Handle enhanced-mpv-focus message for instant foreground focus on loadfile
mp.register_script_message("enhanced-mpv-focus", function()
  revealed_hwnd = 0
  pcall(do_apply)
  local hwnd = find_window()
  if hwnd and hwnd ~= 0 then reveal_window(hwnd) end
end)

mp.add_timeout(0, reapply)

mp.register_event("file-loaded", reapply)
mp.register_event("video-reconfig", reapply)
mp.register_event("start-file", reapply)
mp.register_event("vo-configured", reapply)
mp.observe_property("media-title", "string", reapply)
mp.observe_property("window-id", "number", function()
  dwm_applied = false
  reapply()
end)
mp.observe_property("fullscreen", "bool", function()
  dwm_applied = false
  reapply()
end)
mp.observe_property("idle-active", "bool", reapply)

-- Apply after native mpv has created its window and media title.
for _, delay in ipairs({ 0.05, 0.15, 0.5, 1.2, 2.5 }) do
  mp.add_timeout(delay, reapply)
end
