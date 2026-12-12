-- Display-aware synchronization and a conservative rolling frame-cost governor.
local mp = require("mp")
local utils = require("mp.utils")
local script_options = { sync_mode = "audio" }
require("mp.options").read_options(script_options, "performance_governor")
local core = dofile(mp.command_native({ "expand-path", "~~/scripts/performance-governor-core.lua" }))

local state = { tier = 0, bad_windows = 0, clean_seconds = 0 }
local current_tier = 0
local last_counters
local loaded = false
local hwdec_reinitialized = false
-- Set the ladder default before snapshotting settings. Restoring "auto"
-- on file-loaded would initialize a second, copy-back decoder on Windows.
if os.getenv("ENHANCED_MPV_LADDER") == "1" and mp.get_property("platform") == "windows"
    and mp.get_property("hwdec") == "auto" then
  mp.set_property("hwdec", "d3d11va,nvdec,dxva2")
end
local base = {}
local setting_names = {
  "scale", "cscale", "dscale", "deband", "interpolation", "tscale", "video-sync",
  "hwdec", "hwdec-fallback", "vd-lavc-threads", "vd-lavc-fast", "vd-lavc-skiploopfilter", "framedrop",
}
for _, name in ipairs(setting_names) do base[name] = mp.get_property(name) end
local update_sync

local function expanded(path)
  return mp.command_native({ "expand-path", path })
end

local function user_config()
  local file = io.open(expanded("~/.enhanced-mpv/config.json"), "rb")
  if not file then return nil end
  local raw = file:read("*a")
  file:close()
  local cfg = utils.parse_json(raw)
  if type(cfg) ~= "table" then return nil end
  return cfg
end

local function config_override()
  local cfg = user_config()
  local value = cfg and cfg.performanceGovernorTier
  if type(value) == "number" and value >= 0 and value <= 3 then return value end
  return nil
end

-- Card O5-2: the launcher may start a file with a low demuxer-readahead-secs
-- so playback begins on the first keyframe. Raise it back to the steady value
-- on the first playback-restart, or at once if the demuxer reports a stall.
local STEADY_READAHEAD_SECS = 10
local DEFAULT_PLAY_READAHEAD_SECS = 15
local ramp_armed = false

local function positive_number(value)
  local number = tonumber(value)
  if number and number > 0 then return number end
  return nil
end

local function arm_readahead_ramp()
  if ramp_armed then return end
  local current = mp.get_property_number("demuxer-readahead-secs", 0)
  -- Only a value the launcher lowered below the mpv.conf steady 10 s counts as
  -- an opt-in; a normal launch at 10 s is never touched.
  if current > 0 and current < STEADY_READAHEAD_SECS then ramp_armed = true end
end

local function ramp_readahead()
  if not ramp_armed then return end
  ramp_armed = false
  local cfg = user_config()
  local target = positive_number(cfg and cfg.playReadaheadSecs) or DEFAULT_PLAY_READAHEAD_SECS
  local cache_secs = mp.get_property_number("cache-secs", 0)
  if cache_secs > 0 and target > cache_secs then target = cache_secs end
  local current = mp.get_property_number("demuxer-readahead-secs", 0)
  if target <= current then return end
  mp.set_property_number("demuxer-readahead-secs", target)
end

local function log_tier(tier, reason)
  local file = io.open(expanded("~/.enhanced-mpv/mpv-runtime.log"), "ab")
  if file then
    file:write(os.date("[%Y-%m-%dT%H:%M:%S] "), "performance tier ", tostring(tier), " (", reason, ")\n")
    file:close()
  end
end

local function publish_tier(tier)
  local ok = pcall(mp.set_property_native, "user-data/enhanced-mpv/tier", tier)
  if not ok then mp.commandv("script-message", "enhanced-mpv-performance-tier", tostring(tier)) end
end

local function apply_tier(tier, reason)
  if current_tier == tier then return end
  current_tier = tier
  for name, value in pairs(base) do if value ~= nil then pcall(mp.set_property, name, value) end end
  if tier == 1 then
    mp.set_property("scale", "bilinear")
    mp.set_property("cscale", "bilinear")
    mp.set_property("dscale", "bilinear")
    mp.set_property("deband", "no")
  else
    mp.commandv("apply-profile", "fast")
  end
  publish_tier(tier)
  log_tier(tier, reason)
  if update_sync then update_sync() end
end

update_sync = function()
  if not loaded then return end
  if script_options.sync_mode ~= "display" then
    mp.set_property("video-sync", "audio")
    mp.set_property("interpolation", "no")
    return
  end
  local display = mp.get_property_number("display-fps", 0)
  local video = mp.get_property_number("container-fps", 0)
  if video <= 0 then
    local params = mp.get_property_native("video-out-params") or {}
    video = tonumber(params.fps) or 0
  end
  if display <= 0 or video <= 0 then return end
  local ratio = display / video
  local nearest = math.floor(ratio + 0.5)
  local near_integer = nearest >= 1 and math.abs(ratio - nearest) <= 0.02
  if current_tier >= 2 then
    mp.set_property("video-sync", "audio")
    mp.set_property("interpolation", "no")
  elseif near_integer then
    mp.set_property("video-sync", "display-resample")
    mp.set_property("interpolation", "no")
  elseif current_tier <= 1 then
    mp.set_property("video-sync", "audio")
    mp.set_property("interpolation", "no")
  else
    mp.set_property("video-sync", "audio")
    mp.set_property("interpolation", "no")
  end
end

local function counter(name)
  return mp.get_property_number(name, 0)
end

local function sample_window()
  if not loaded or mp.get_property_native("pause") then return end
  local now = mp.get_time()
  local values = {
    time = now,
    dropped = counter("frame-drop-count"),
    delayed = counter("vo-delayed-frame-count"),
    mistimed = counter("mistimed-frame-count"),
    decoder = counter("decoder-frame-drop-count"),
  }
  if last_counters then
    local seconds = math.max(0.1, now - last_counters.time)
    local expected = math.max(1, mp.get_property_number("container-fps", 24) * seconds)
    local dropped = math.max(0, values.dropped - last_counters.dropped)
    local delayed = math.max(0, values.delayed - last_counters.delayed)
    local mistimed = math.max(0, values.mistimed - last_counters.mistimed)
    local decoder = math.max(0, values.decoder - last_counters.decoder)
    local bad = (dropped + delayed + mistimed) / expected > 0.01
    state = core.step(state, bad, config_override())
    if decoder > 0 and current_tier < 3 and not hwdec_reinitialized then
      mp.set_property("hwdec", "auto-copy")
      hwdec_reinitialized = true
    end
    apply_tier(state.tier, bad and "frame-cost" or "stable")
  end
  last_counters = values
end

local function file_loaded()
  loaded = true
  hwdec_reinitialized = false
  last_counters = nil
  arm_readahead_ramp()
  if current_tier == 0 then
    for name, value in pairs(base) do if value ~= nil then mp.set_property(name, value) end end
  end
  update_sync()
end

mp.register_event("start-file", function() ramp_armed = false; arm_readahead_ramp() end)
mp.register_event("playback-restart", ramp_readahead)
mp.observe_property("paused-for-cache", "bool", function(_, active)
  if active then ramp_readahead() end
end)
mp.register_event("file-loaded", file_loaded)
if script_options.sync_mode == "display" then
  mp.observe_property("display-fps", "number", update_sync)
end
mp.register_event("end-file", function() loaded = false; last_counters = nil end)
mp.add_periodic_timer(2, sample_window)
publish_tier(0)
