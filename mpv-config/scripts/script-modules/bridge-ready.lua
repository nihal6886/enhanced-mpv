-- WP-16 readiness sampler. The host arms one epoch after file-loaded and
-- before any deferred seek; this module then samples every 16 ms while
-- arming only. Motion needs two increasing time-pos values at least 16 ms
-- apart on the armed entry, outside a seek, with a configured VO and a
-- decoded frame. A positive target must settle within 450 ms of it (a
-- feeder keeps its moving alignment); a zero target takes the first
-- increasing pair. Required audio needs the selected aid plus a positive
-- samplerate. A stale epoch or entry can never emit, and exactly one
-- ready/timeout decision is emitted per arm.

local M = {}

local function is_yes(value)
  return value == "yes" or value == true or value == 1 or value == "1"
end

function M.new(mp, emit)
  local epoch, entry_id, target = nil, nil, 0
  local audio_required, seek_required = false, false
  local armed, decided = false, false
  local motion_seen, audio_seen = false, false
  local seek_sent, seek_sent_at, restart_seen = false, nil, false
  local in_target_count = 0
  local prev_pos, prev_at = nil, nil
  local arm_at = nil
  local timer = nil
  local feeder = os.getenv("ENHANCED_MPV_HANDOFF_FEEDER") == "1"

  local function emit_stage(stage, position)
    emit("readiness", {
      epoch = epoch, entryId = entry_id, stage = stage,
      position = position or 0,
    })
  end

  local function playing_id()
    local playlist = mp.get_property_native("playlist") or {}
    for _, item in ipairs(playlist) do
      if item.playing then return item.id end
    end
    return nil
  end

  local function clear_samples()
    prev_pos, prev_at, in_target_count = nil, nil, 0
  end

  local api = {}

  function api.reset(ep)
    epoch = tonumber(ep)
    armed, decided = false, false
    motion_seen, audio_seen = false, false
    seek_sent, seek_sent_at, restart_seen = false, nil, false
    arm_at = nil
    clear_samples()
  end

  function api.arm(ep, entry, target_value, audio, seek)
    local ep_num, entry_num = tonumber(ep), tonumber(entry)
    if not ep_num or not entry_num then return false end
    epoch, entry_id = ep_num, entry_num
    target = math.max(0, tonumber(target_value) or 0)
    audio_required = is_yes(audio)
    seek_required = is_yes(seek)
    armed, decided = true, false
    motion_seen, audio_seen = false, false
    seek_sent, seek_sent_at, restart_seen = false, nil, false
    arm_at = mp.get_time()
    clear_samples()
    emit_stage("armed", mp.get_property_number("time-pos") or 0)
    return true
  end

  function api.noteSeekSent(ep, entry, at)
    if not armed or decided then return false end
    if tonumber(ep) ~= epoch or tonumber(entry) ~= entry_id then return false end
    seek_sent = true
    seek_sent_at = tonumber(at) or mp.get_time()
    return true
  end

  function api.sample(now_value)
    if not armed or decided or epoch == nil then return end
    local now = tonumber(now_value) or mp.get_time()
    local deadline = (arm_at or now) + 3.0
    if seek_sent_at then deadline = math.max(deadline, seek_sent_at + 1.5) end
    if now >= deadline then
      decided = true
      emit_stage("timeout", prev_pos or 0)
      return
    end
    -- A seek in flight is not motion and must not bank or trip any clock.
    if mp.get_property_native("seeking") then
      prev_pos, prev_at = nil, nil
      return
    end
    if playing_id() ~= entry_id then return end
    if not mp.get_property_native("vo-configured") then return end
    if not mp.get_property_native("video-frame-info") then return end
    if mp.get_property_native("core-idle") then return end
    if mp.get_property_native("paused-for-cache") then return end
    local pos = mp.get_property_number("time-pos")
    if not pos then return end
    local advancing = prev_pos ~= nil and pos > prev_pos and prev_at ~= nil
      and (now - prev_at) >= 0.016
    local in_target = target <= 0 or math.abs(pos - target) <= 0.45
    if seek_required then
      if seek_sent and in_target and not restart_seen then
        in_target_count = in_target_count + 1
      elseif not in_target then
        in_target_count = 0
      end
      if not restart_seen and in_target_count < 2 then
        prev_pos, prev_at = pos, now
        return
      end
    end
    local position_ok = false
    if advancing then
      if target > 0 then
        position_ok = in_target or feeder
      else
        position_ok = true
      end
    end
    prev_pos, prev_at = pos, now
    if position_ok and not motion_seen then
      motion_seen = true
      emit_stage("motion", pos)
    end
    local audio_ok = not audio_required
    if audio_required then
      local aid = mp.get_property("aid")
      local samplerate = mp.get_property_number("audio-params/samplerate") or 0
      audio_ok = aid ~= nil and tostring(aid) ~= "no" and samplerate > 0
      if audio_ok and not audio_seen then
        audio_seen = true
        emit_stage("audioReady", pos)
      end
    end
    -- VOD readahead (SPEC §4 step 3): with a known cache duration the
    -- playhead needs >= 250 ms buffered ahead, or EOF, before ready.
    -- Unknown duration/cache (live or unreported) skips the check.
    local cache_ok = true
    local cache_dur = mp.get_property_number("demuxer-cache-duration")
    local known_duration = mp.get_property_number("duration")
    if cache_dur and cache_dur > 0 and known_duration and known_duration > 0 then
      cache_ok = cache_dur >= 0.25 or mp.get_property_native("eof-reached") == true
    end
    if position_ok and audio_ok and cache_ok then
      decided = true
      emit_stage("ready", pos)
    end
  end

  function api.close()
    armed = false
    if timer then timer:kill() end
    timer = nil
  end

  -- A new start-file resets the samples; a playback-restart after the host
  -- confirmed its seek settles the seek without samples from before it.
  if mp.register_event then
    mp.register_event("start-file", function() clear_samples() end)
    mp.register_event("playback-restart", function()
      if seek_sent then restart_seen = true end
      clear_samples()
    end)
  end
  if mp.register_script_message then
    mp.register_script_message("enhanced-mpv-ready", function(...)
      api.arm(...)
    end)
    mp.register_script_message("enhanced-mpv-seek-sent", function(...)
      api.noteSeekSent(...)
    end)
  end
  if mp.add_periodic_timer then
    timer = mp.add_periodic_timer(0.016, function() api.sample() end)
  end

  return api
end

return M
