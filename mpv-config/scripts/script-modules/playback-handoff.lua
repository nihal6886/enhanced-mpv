-- Enabled only for a fresh, muted process owned by one native launch port.
local M = {}

function M.start(mp, emit)
  local entry, loaded, active = nil, false, true
  local returning, was_paused, requested = false, false, false
  local was_muted, was_volume = nil, nil
  local permitted, offered = nil, false
  local function playing_item()
    local playlist = mp.get_property_native("playlist") or {}
    if not permitted and #playlist > 0 then
      permitted = {}
      for index in (os.getenv("ENHANCED_MPV_HANDOFF_RUNGS") or "0"):gmatch("%d+") do
        local item = playlist[tonumber(index) + 1]
        if item and item.id then permitted[item.id] = true end
      end
    end
    for _, item in ipairs(playlist) do
      if item.playing then return item end
    end
  end
  local function same_entry()
    local item = playing_item()
    return loaded and item and item.id == entry
  end
  local feeder = os.getenv("ENHANCED_MPV_HANDOFF_FEEDER") == "1"
  -- WP-16: with readiness V2 the position/unlocked offer (and the reveal
  -- itself) waits for the host's approval after bridge-ready reports ready.
  -- The loader deadline and time-pos alone never override that gate.
  local ready_v2 = os.getenv("ENHANCED_MPV_READY_V2") == "1"
  local ready_approved, pending_offer = false, nil
  local function emit_offer(data)
    if ready_v2 and not ready_approved then pending_offer = data; return end
    emit("handoff", data)
  end
  mp.register_script_message("enhanced-mpv-ready-approved", function()
    ready_approved = true
    if pending_offer then
      local offer = pending_offer
      pending_offer = nil
      emit("handoff", offer)
    end
  end)
  local loader = os.getenv("ENHANCED_MPV_HANDOFF_LOADER") == "1"
  -- The page answered the pause before the spawn, so no live position is coming.
  -- Offer the first ready frame instead of waiting for an advancing time-pos.
  local held = os.getenv("ENHANCED_MPV_HANDOFF_PAUSED") == "1"
  local generation, pacing = 0, false
  local sample_timer, request_timer, pace_timer, return_timer
  local function cancel_timers()
    for _, timer in pairs({ sample_timer, request_timer, pace_timer, return_timer }) do
      if timer then timer:kill() end
    end
    sample_timer, request_timer, pace_timer, return_timer = nil, nil, nil, nil
  end
  mp.register_event("shutdown", cancel_timers)
  -- Check inside one 60 Hz refresh interval. Use a time budget so a
  -- throttled player never spends seconds counting delayed timer ticks.
  local function sample(epoch, previous, deadline)
    if not active or pacing or epoch ~= generation or not same_entry() then return end
    local pts = mp.get_property_number("time-pos")
    local ready = mp.get_property_native("vo-configured") and mp.get_property_native("video-frame-info")
      and not mp.get_property_native("seeking") and not mp.get_property_native("core-idle")
      and not mp.get_property_native("pause")
    if loader or (held and ready) or mp.get_time() >= deadline then
      offered = true
      emit_offer({ stage = "unlocked" })
    elseif ready and pts and previous and pts > previous then
      offered = true
      emit_offer({ stage = "position", position = pts, advancing = true })
    else
      sample_timer = mp.add_timeout(0.008, function() sample(epoch, ready and pts or nil, deadline) end)
    end
  end
  mp.register_event("start-file", function()
    if active then playing_item() end
  end)
  mp.register_event("file-loaded", function()
    local item = playing_item()
    -- After commit only an originally permitted rendition inherits return.
    if not active then
      if item and permitted and permitted[item.id] then entry, loaded = item.id, true end
      return
    end
    if item and permitted[item.id] and not offered then
      entry, loaded = item.id, true
    else
      emit("handoff", { stage = "cancelled" })
    end
  end)
  mp.register_event("end-file", function()
    generation = generation + 1
    cancel_timers()
    loaded, requested, returning = false, false, false
    if active and offered then emit("handoff", { stage = "cancelled" }) end
  end)
  mp.register_event("playback-restart", function()
    generation = generation + 1
    if sample_timer then sample_timer:kill() end
    sample(generation, nil, mp.get_time() + 0.5)
  end)
  mp.register_script_message("enhanced-mpv-browser-return", function()
    if active or requested or returning or not same_entry() then return end
    requested = true
    emit("handoff", { stage = "return-request" })
    request_timer = mp.add_timeout(2, function()
      if requested then requested = false; mp.osd_message("Browser playback unavailable", 2) end
    end)
  end)
  mp.register_script_message("enhanced-mpv-handoff", function(op, value, mute, volume)
    if requested and op == "beginReturn" and same_entry() then
      requested = false
      request_timer:kill()
      request_timer = nil
      local pts = mp.get_property_number("time-pos")
      -- WP-22: reject an actively seeking entry before capturing or pausing.
      if not pts or pts < 0 or mp.get_property_native("seeking") then return end
      -- Capture the reversible state atomically, then pause exactly once.
      returning, was_paused = true, mp.get_property_native("pause")
      was_muted = mp.get_property_native("mute")
      was_volume = mp.get_property_number("volume")
      local rate = mp.get_property_number("speed", 1)
      mp.set_property_native("pause", true)
      if return_timer then return_timer:kill() end
      return_timer = mp.add_timeout(5, function()
        if returning and same_entry() then
          returning = false
          return_timer = nil
          if was_muted ~= nil then mp.set_property_native("mute", was_muted) end
          if was_volume ~= nil then mp.set_property_number("volume", was_volume) end
          mp.set_property_native("pause", was_paused)
          mp.osd_message("Browser playback unavailable", 2)
        end
      end)
      emit("handoff", { stage = "return", position = pts, rate = rate, paused = was_paused })
      return
    end
    if returning and same_entry() then
      if op == "returned" then
        returning = false
        if return_timer then return_timer:kill(); return_timer = nil end
        mp.commandv("quit")
      elseif op == "returnAccepted" then
        -- WP-22: verify the exact entry stayed paused, report, then quit.
        if mp.get_property_native("pause") then
          returning = false
          if return_timer then return_timer:kill(); return_timer = nil end
          emit("return-accepted", { epoch = generation, entryId = entry })
          mp.commandv("quit")
        end
      elseif op == "returnFailed" then
        returning = false
        if return_timer then return_timer:kill(); return_timer = nil end
        if was_muted ~= nil then mp.set_property_native("mute", was_muted) end
        if was_volume ~= nil then mp.set_property_number("volume", was_volume) end
        mp.set_property_native("pause", was_paused)
        mp.osd_message("Browser playback unavailable", 2)
      end
      return
    end
    local target = tonumber(value)
    if not active or not same_entry() or not target or target < 0 then return end
    if op == "align" then
      generation = generation + 1
      if not feeder then
        mp.commandv("seek", tostring(target), "absolute+exact")
        return
      end
      -- A live append-only relay cannot seek. Let the browser catch up to a
      -- buffered keyframe, or consume buffered native video at double speed.
      local rate = mp.get_property_number("speed", 1)
      local delta = ((mp.get_property_number("time-pos") or target) - target) / rate
      if math.abs(delta) > 8 then emit("handoff", { stage = "unlocked" }); return end
      pacing = true
      if delta > 0 then mp.set_property_native("pause", true) else mp.set_property_number("speed", 2 * rate) end
      pace_timer = mp.add_timeout(math.abs(delta), function()
        if not active or not same_entry() then return end
        pacing = false
        mp.set_property_number("speed", rate)
        mp.set_property_native("pause", false)
        generation = generation + 1
        sample(generation, nil, mp.get_time() + 0.5)
      end)
    elseif op == "commit" or op == "loader" then
      local pts = mp.get_property_number("time-pos")
      if op == "commit" and (mp.get_property_native("seeking") or mp.get_property_native("core-idle")
        or mp.get_property_native("pause") or not pts or math.abs(pts - target) > 0.45) then
        emit_offer({ stage = "unlocked" })
        return
      end
      if ready_v2 and not ready_approved then
        emit_offer({ stage = "unlocked" })
        return
      end
      if op == "loader" and not loader then mp.commandv("script-message", "handoff-loader") end
      cancel_timers()
      active = false
      -- WP-17: a claimed prime only gains a window at reveal.
      if os.getenv("ENHANCED_MPV_PRIME") == "1" then
        mp.set_property("force-window", "yes")
      end
      mp.set_property_number("volume", (mp.get_property_number("volume") or 100) * (tonumber(volume) or 1))
      mp.set_property_native("mute", mute == "yes")
      mp.set_property_native("window-minimized", false)
      mp.commandv("script-message", "handoff-reveal")
      emit("handoff", { stage = "committed" })
    end
  end)
end

return M
