-- Enabled only for a fresh, muted process owned by one native launch port.
local M = {}

function M.start(mp, emit)
  local entry, loaded, active = nil, false, true
  local function current()
    local playlist = mp.get_property_native("playlist") or {}
    return active and loaded and playlist[1] and playlist[1].playing and playlist[1].id == entry
  end
  local generation = 0
  local function sample(epoch, previous, remaining)
    if epoch ~= generation or not current() then return end
    local pts = mp.get_property_number("time-pos")
    local frames = mp.get_property_number("estimated-vf-fps", 0)
    local ready = mp.get_property_native("vo-configured") and mp.get_property_native("video-frame-info")
      and not mp.get_property_native("seeking") and not mp.get_property_native("core-idle")
      and not mp.get_property_native("pause") and frames > 0
    if ready and pts and previous and pts > previous then
      emit("handoff", { stage = "position", position = pts, advancing = true })
    elseif remaining > 0 then
      mp.add_timeout(0.04, function() sample(epoch, ready and pts or nil, remaining - 1) end)
    end
  end
  mp.register_event("file-loaded", function()
    local item = (mp.get_property_native("playlist") or {})[1]
    if not entry and item and item.playing then entry, loaded = item.id, true end
  end)
  mp.register_event("end-file", function()
    loaded = false
    if active then emit("handoff", { stage = "cancelled" }) end
  end)
  mp.register_event("playback-restart", function()
    generation = generation + 1
    sample(generation, nil, 200)
  end)
  mp.register_script_message("enhanced-mpv-handoff", function(op, value, mute, volume)
    local target = tonumber(value)
    if not current() or not target or target < 0 then return end
    if op == "align" then
      generation = generation + 1
      mp.commandv("seek", tostring(target), "absolute+exact")
    elseif op == "commit" then
      local pts = mp.get_property_number("time-pos")
      if mp.get_property_native("seeking") or not pts or math.abs(pts - target) > 0.45 then
        emit("handoff", { stage = "cancelled" })
        return
      end
      active = false
      mp.set_property_number("volume", (mp.get_property_number("volume") or 100) * (tonumber(volume) or 1))
      mp.set_property_native("mute", mute == "yes")
      mp.set_property_native("window-minimized", false)
      mp.commandv("script-message", "handoff-reveal")
      emit("handoff", { stage = "committed" })
    end
  end)
end

return M
