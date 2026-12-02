-- Property probe for the throttled remote loader live check.
-- Load alongside mpv-config/scripts/loading-screen.lua. Logs one line per
-- 250 ms with the gates used by is_frame_truly_ready().
local mp = require("mp")
local msg = require("mp.msg")

local started = mp.get_time()
local function snap(tag)
  local vop = mp.get_property_native("video-out-params")
  local vp = mp.get_property_native("vo-passes")
  local vp_count = 0
  if type(vp) == "table" then
    for _, list in pairs(vp) do
      if type(list) == "table" then vp_count = vp_count + #list end
    end
  end
  msg.info(string.format(
    "PROBE t=%.2f %s core_idle=%s paused=%s pfc=%s seek=%s net=%s cache=%.3f fps=%.2f w=%s h=%s vop=%s vp=%d",
    mp.get_time() - started, tag,
    tostring(mp.get_property_native("core-idle")),
    tostring(mp.get_property_native("pause")),
    tostring(mp.get_property_native("paused-for-cache")),
    tostring(mp.get_property_native("seeking")),
    tostring(mp.get_property_native("demuxer-via-network")),
    mp.get_property_number("demuxer-cache-duration", -1) or -1,
    mp.get_property_number("estimated-vf-fps", -1) or -1,
    tostring(mp.get_property_number("width", 0)),
    tostring(mp.get_property_number("height", 0)),
    tostring(type(vop) == "table"),
    vp_count
  ))
end

mp.register_event("start-file", function() snap("start-file") end)
mp.register_event("file-loaded", function() snap("file-loaded") end)
mp.register_event("playback-restart", function() snap("playback-restart") end)
mp.observe_property("vo-configured", "bool", function(_, v) snap("vo-configured=" .. tostring(v)) end)
mp.add_periodic_timer(0.25, function() snap("tick") end)
