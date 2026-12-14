--[[
  stream-controller.lua

  Unified Lua state machine for candidate failover, quality/source switching,
  and loading-screen state updates. Replaces split/racing failover timers
  between mpv-launcher.js and player-menus.lua.

  Responsibilities:
  - Candidate failover (1.8s timeout if width == 0 or end-file error)
  - Quality tiers (q) and All Working Links (Shift+Q) switching with exact time-pos preservation
  - Emits state updates to loading-screen.lua and dev-tools.lua
  - Single source of truth for current stream state
  - Consumes unified PipelineState from daemon (SNIFFING -> PROBING -> PREWARMING
    -> SHADOW_READY -> LAUNCHING -> PLAYING | FAILOVER)
]]

local mp = require("mp")
local msg = require("mp.msg")
local utils = require("mp.utils")

-- Card S4a: the host asks for ladder lifecycle markers only on planned
-- launches (--script-opts=stream-controller-ladder=1). Everything below keeps
-- the legacy candidate state machine out of that path.
local ladder_mode = os.getenv("ENHANCED_MPV_LADDER") == "1" or
  mp.get_opt("ladder") == "1" or mp.get_opt("ladder") == "yes"

local advance_candidate, build_header_fields, get_stream_type

local function expand_script_modules_path()
  local expanded = nil
  local ok_expand, value = pcall(mp.command_native, {
    "expand-path", "~~/scripts/script-modules/?.lua",
  })
  if ok_expand and type(value) == "string" and value ~= "" then
    expanded = value
  end
  if not expanded then
    local ok_dir, dir = pcall(mp.command_native, { "expand-path", "~~/scripts" })
    if ok_dir and type(dir) == "string" and dir ~= "" then
      expanded = dir .. "/script-modules/?.lua"
    end
  end
  if expanded and not package.path:find(expanded, 1, true) then
    package.path = package.path .. ";" .. expanded
  end
  return expanded
end

local function load_sticker_toast()
  local ok, mod = pcall(require, "sticker-toast")
  if ok and mod then return mod end
  if not expand_script_modules_path() then return nil end
  local ok_req, required = pcall(require, "sticker-toast")
  if ok_req and required then return required end
  return nil
end

local sticker_toast = load_sticker_toast()
if sticker_toast then
  sticker_toast.register_listener()
end

local function notify_toast(kind, text, seconds)
  if sticker_toast then
    sticker_toast.show(kind, text, seconds or 2.2)
  end
end

-- True between a "Testing stream N/M" card and the "Stream N healthy" card,
-- so a rung that proves out always closes the pair.
local testing_active = false
local testing_index = nil

local function notify_testing(index, count)
  testing_active = true
  testing_index = index
  notify_toast("testing", "Testing stream " .. tostring(index) .. "/" .. tostring(count) .. "\226\128\166", 2.4)
end

-- Pipeline stages from daemon
local PipelineStage = {
  IDLE = "IDLE",
  SNIFFING = "SNIFFING",
  PROBING = "PROBING",
  PREWARMING = "PREWARMING",
  SHADOW_READY = "SHADOW_READY",
  LAUNCHING = "LAUNCHING",
  PLAYING = "PLAYING",
  FAILOVER = "FAILOVER",
}

local state = {
  candidates = {},
  current_idx = 1,
  failed_urls = {},
  current_url = "",
  current_title = "",
  stream_type = "UNKNOWN",
  verified = false,
  failover_timer = nil,
  failover_armed = false,
  loading_state = "IDLE",
  last_time_pos = 0,
  last_duration = 0,
  video_width = 0,
  video_height = 0,
  bridge_connected = false,
  bridge_candidate_count = 0,
  sniffer_state = "IDLE", -- mirrors daemon PipelineStage
  zero_wait_ready = false,
  relay_stats = {},
  prewarm_ms = 0,
  launch_ms = 0,
  pending_audio_url = nil,
  -- Split audio the host announced for this launch; kept across rungs so a
  -- failover to another video-only rung can still repair its sound.
  planned_audio_url = nil,
}

local function send_state_update(event, data)
  data = data or {}
  data.event = event
  data.timestamp = mp.get_time()
  data.bridge_connected = state.bridge_connected
  data.bridge_candidate_count = state.bridge_candidate_count
  data.sniffer_state = state.sniffer_state
  data.zero_wait_ready = state.zero_wait_ready
  data.relay_stats = state.relay_stats
  data.prewarm_ms = state.prewarm_ms
  data.launch_ms = state.launch_ms
  local json = utils.format_json(data)
  mp.commandv("script-message", "stream-controller-state", json)
end

local function update_loading_screen(status)
  state.loading_state = status
  mp.commandv("script-message", "loading-screen-status", status)
  -- Also send sniffer state update
  send_state_update("sniffer_state_change", { state = state.sniffer_state, loading = status })
end

local function is_idle_or_dummy_source(path)
  local source = (path or mp.get_property("path") or ""):lower()
  return source == "" or source:find("lavfi", 1, true) ~= nil or
    mp.get_property_native("idle-active") == true
end

local function arm_failover()
  if ladder_mode then
    state.failover_armed = false
    return false
  end
  if state.failover_timer then
    state.failover_timer:kill()
    state.failover_timer = nil
  end
  if is_idle_or_dummy_source() then
    state.failover_armed = false
    return false
  end
  -- A verified shadow preload is deliberately paused while it waits for a
  -- click. It is standby work, not a failed foreground launch.
  if mp.get_property_native("pause") == true then
    state.failover_armed = false
    return false
  end
  state.failover_armed = true
  state.sniffer_state = PipelineStage.FAILOVER
  update_loading_screen("FAILOVER: SEARCHING NEXT STREAM...")
  state.failover_timer = mp.add_timeout(1.8, function()
    if state.failover_armed then
      msg.warn("stream-controller: failover timeout triggered (1.8s), advancing to next candidate")
      advance_candidate()
    end
  end)
end

local function disarm_failover()
  state.failover_armed = false
  if state.failover_timer then
    state.failover_timer:kill()
    state.failover_timer = nil
  end
  if state.sniffer_state == PipelineStage.FAILOVER then
    state.sniffer_state = PipelineStage.PLAYING
  end
end

local function parse_sources_json()
  local p = mp.command_native({ "expand-path", "~/.enhanced-mpv/sources.json" })
  if not p or p == "" then return nil end
  local f = io.open(p, "r")
  if not f then return nil end
  local content = f:read("*a")
  f:close()
  local ok, parsed = pcall(utils.parse_json, content)
  if not ok or type(parsed) ~= "table" then return nil end
  return parsed
end

local function load_candidates()
  local src = parse_sources_json()
  if src and src.candidates and #src.candidates > 0 then
    state.candidates = src.candidates
    state.current_idx = 1
    state.current_title = src.title or ""
    msg.info("stream-controller: loaded " .. #state.candidates .. " candidates")
    send_state_update("candidates_loaded", { count = #state.candidates, title = state.current_title })
    return true
  end
  state.candidates = {}
  state.current_idx = 1
  return false
end



local function find_verified_candidate()
  for i, c in ipairs(state.candidates) do
    if c.verified and c.url and c.url ~= "" and not state.failed_urls[c.url] then
      return i, c
    end
  end
  return nil, nil
end

local function switch_to_candidate(idx, preserve_time)
  if idx < 1 or idx > #state.candidates then return false end

  local cand = state.candidates[idx]
  if not cand or not cand.url or cand.url == "" then return false end

  local pos = preserve_time and (state.last_time_pos or 0) or 0
  local opts = {
    ytdl = "no",
    ["resume-playback"] = "no",
    ["demuxer-lavf-analyzeduration"] = "0.25",
    ["demuxer-lavf-probesize"] = "131072",
    ["cache"] = "yes",
    ["cache-secs"] = "15",
    ["demuxer-readahead-secs"] = "8",
    ["cache-pause-initial"] = "no",
    ["cache-pause-wait"] = "0.1",
    ["vd-lavc-threads"] = "0",
    ["hls-bitrate"] = "max",
    start = (pos > 1) and string.format("%.3f", pos) or "none",
  }

  local hdrs = build_header_fields(cand.headers or {})
  if hdrs ~= "" then
    opts["http-header-fields"] = hdrs
  end

  -- Per-file audio-files options do not reliably initialise the nested HLS
  -- demuxer in mpv 0.42 (the host removed the same path). Keep the list clear
  -- and let the file-loaded handler attach the sibling with audio-add.
  mp.commandv("change-list", "audio-files", "clr", "")
  if cand.audioUrl and cand.audioUrl ~= "" then
    mp.commandv("change-list", "demuxer-lavf-o", "append", "allowed_extensions=ALL")
    state.pending_audio_url = cand.audioUrl
  else
    state.pending_audio_url = nil
  end

  state.current_idx = idx
  state.current_url = cand.url
  state.verified = cand.verified or false
  state.stream_type = get_stream_type(cand.url)
  state.sniffer_state = PipelineStage.PROBING
  state.zero_wait_ready = false

  update_loading_screen("PROBING STREAM " .. idx .. "/" .. #state.candidates .. "...")
  send_state_update("switching", { index = idx, total = #state.candidates, url = cand.url })

  mp.command_native({ "loadfile", cand.url, "replace", -1, opts })
  mp.set_property_bool("pause", false)

  -- Arm failover for new stream
  arm_failover()

  return true
end

advance_candidate = function()
  if state.current_url and state.current_url ~= "" then
    state.failed_urls[state.current_url] = true
  end
  if #state.candidates <= 1 then
    msg.warn("stream-controller: no fallback candidates available")
    update_loading_screen("NO FALLBACK STREAMS")
    notify_toast("error", "No backup source. Refresh the browser page and launch again.", 4)
    send_state_update("failover_exhausted", {})
    return false
  end

  local next_idx = nil
  for offset = 1, #state.candidates do
    local idx = ((state.current_idx + offset - 1) % #state.candidates) + 1
    local candidate = state.candidates[idx]
    if candidate and candidate.url and not state.failed_urls[candidate.url] then
      next_idx = idx
      break
    end
  end
  if not next_idx then
    msg.warn("stream-controller: all candidates failed")
    update_loading_screen("NO WORKING STREAMS")
    notify_toast("error", "Every source failed. Play the video in the browser and launch again.", 4)
    send_state_update("failover_exhausted", {})
    return false
  end

  msg.info("stream-controller: failover to candidate " .. next_idx .. "/" .. #state.candidates)
  notify_testing(next_idx, #state.candidates)
  return switch_to_candidate(next_idx, true)
end

get_stream_type = function(url)
  if not url or url == "" then return "UNKNOWN" end
  local u = url:lower()
  if u:match("ytdlp") or u:match("youtube%.com") or u:match("youtu%.be") or u:match("googlevideo%.com") then
    return "YTDLP"
  elseif u:match("%.m3u8") or u:match("%.m3u") then
    return "HLS"
  elseif u:match("%.mpd") then
    return "DASH"
  elseif u:match("%.mp4") or u:match("%.mkv") or u:match("%.webm") then
    return "DIRECT"
  elseif u:match("127%.0%.0%.1") or u:match("localhost") then
    return "RELAY"
  end
  return "OTHER"
end

build_header_fields = function(headers)
  if type(headers) ~= "table" then return "" end
  local parts = {}
  for k, v in pairs(headers) do
    if v and tostring(v) ~= "" then
      local escaped = tostring(v):gsub("\\", "\\\\"):gsub(",", "\\,")
      table.insert(parts, tostring(k) .. ": " .. escaped)
    end
  end
  return table.concat(parts, ",")
end

-- Apply PipelineState from daemon
local function apply_pipeline_state(ps)
  if not ps or not ps.stage then return end

  local prevStage = state.sniffer_state
  state.sniffer_state = ps.stage
  state.relay_stats = ps.relayStats or {}
  state.prewarm_ms = ps.prewarmMs or 0
  state.launch_ms = ps.launchMs or 0

  -- Update candidates if provided
  if ps.candidates and #ps.candidates > 0 then
    state.candidates = ps.candidates
    state.bridge_candidate_count = #ps.candidates
    if state.current_idx > #state.candidates then
      state.current_idx = 1
    end
  end
  if ps.candidate then
    state.current_title = ps.candidate.title or state.current_title
  end

  -- React to stage transitions
  if ps.stage == PipelineStage.SHADOW_READY then
    state.zero_wait_ready = true
    update_loading_screen("SHADOW READY - INSTANT LAUNCH")
    send_state_update("shadow_ready", { candidate = ps.candidate, prewarmMs = ps.prewarmMs })
  elseif ps.stage == PipelineStage.LAUNCHING then
    update_loading_screen("LAUNCHING...")
  elseif ps.stage == PipelineStage.PLAYING then
    state.zero_wait_ready = true
    disarm_failover()
    update_loading_screen("PLAYING")
  elseif ps.stage == PipelineStage.FAILOVER then
    state.zero_wait_ready = false
    -- Failover handled by arm_failover/disarm_failover
  elseif ps.stage == PipelineStage.PREWARMING then
    update_loading_screen("PREWARMING: " .. (ps.candidate and ps.candidate.title or "stream").. "...")
  elseif ps.stage == PipelineStage.PROBING then
    update_loading_screen("PROBING...")
  elseif ps.stage == PipelineStage.SNIFFING then
    update_loading_screen("SNIFFING...")
  elseif ps.stage == PipelineStage.IDLE then
    state.zero_wait_ready = false
    update_loading_screen("IDLE")
  end

  send_state_update("pipeline_state_applied", {
    stage = ps.stage,
    prevStage = prevStage,
    candidate = ps.candidate,
    relayStats = state.relay_stats,
    prewarmMs = state.prewarm_ms,
    launchMs = state.launch_ms,
  })
end

-- Non-ladder handlers only. In ladder mode the host owns the playlist and
-- the ladder block below owns file-loaded/playback-restart/end-file; keeping
-- these registered too let them mutate state and the loading screen twice.
if not ladder_mode then
  mp.register_event("file-loaded", function()
    local loadedPath = mp.get_property("path") or ""
    if is_idle_or_dummy_source(loadedPath) then
      state.pending_audio_url = nil
      disarm_failover()
      state.current_url = ""
      state.video_width, state.video_height = 0, 0
      state.sniffer_state = PipelineStage.IDLE
      state.zero_wait_ready = false
      update_loading_screen("IDLE")
      send_state_update("standby_idle", { url = loadedPath })
      return
    end
    if loadedPath ~= state.current_url then
      state.failed_urls = {}
    end
    state.last_time_pos = 0
    state.last_duration = mp.get_property_number("duration") or 0
    state.video_width = mp.get_property_number("width") or 0
    state.video_height = mp.get_property_number("height") or 0

    local path = loadedPath
    if path ~= state.current_url and #state.candidates > 0 then
      -- New file loaded via external means (e.g., mpv-launcher.js)
      -- Find matching candidate
      for i, c in ipairs(state.candidates) do
        if c.url == path or (c.playUrl and c.playUrl == path) then
          state.current_idx = i
          state.current_url = path
          state.verified = c.verified or false
          state.stream_type = get_stream_type(path)
          break
        end
      end
    end

    disarm_failover()
    arm_failover()
    update_loading_screen("BUFFERING...")
    send_state_update("file_loaded", { url = path, index = state.current_idx, total = #state.candidates })

    -- Split audio is attached after the video file is loaded. Passing it as a
    -- per-file audio-files option did not reliably initialise the nested HLS
    -- demuxer in mpv 0.42, so use audio-add once and never let a bad audio
    -- playlist disturb the video rung.
    local pending_audio = state.pending_audio_url
    state.pending_audio_url = nil
    if pending_audio and pending_audio ~= "" then
      mp.add_timeout(0, function()
        local ok, err = pcall(mp.commandv, "audio-add", pending_audio, "select")
        if not ok then
          msg.warn("stream-controller: audio-add failed: " .. tostring(err))
        end
      end)
    end
  end)

  -- Track video-out-params to disarm failover when real frame arrives
  local function mark_stream_ready()
    if is_idle_or_dummy_source() or mp.get_property_native("core-idle") == true then return end
    local w = mp.get_property_number("width") or 0
    local h = mp.get_property_number("height") or 0
    if w <= 0 or h <= 0 then return end
    state.video_width, state.video_height = w, h
    if state.failover_armed then
      disarm_failover()
      update_loading_screen("READY")
      send_state_update("stream_ready", { width = w, height = h })
    end
    state.sniffer_state = PipelineStage.PLAYING
    state.zero_wait_ready = true
    if testing_active then
      testing_active = false
      local idx = testing_index or state.current_idx
      testing_index = nil
      notify_toast("success", "Stream " .. tostring(idx) .. " healthy", 1.6)
    end
    send_state_update("sniffer_state_change", { state = PipelineStage.PLAYING, zero_wait_ready = true })
  end

  mp.observe_property("video-out-params", "native", function(_, value)
    if is_idle_or_dummy_source() then return end
    if value and value.w and value.h and value.w > 0 and value.h > 0 then
      state.video_width = value.w
      state.video_height = value.h
      mark_stream_ready()
    end
  end)

  -- file-loaded may observe dimensions before the VO reports video-out-params;
  -- playback-restart is the reliable point to cancel the failover timer.
  mp.register_event("playback-restart", mark_stream_ready)

  -- Track playback position for seamless switching
  mp.observe_property("time-pos", "number", function(_, val)
    if val and val > 0 then
      state.last_time_pos = val
    end
  end)

  -- Handle end-file for failover
  mp.register_event("end-file", function(reason)
    if reason and reason.error and state.failover_armed then
      msg.warn("stream-controller: end-file error during failover window: " .. (reason.error or "unknown"))
      mp.add_timeout(0.1, function()
        if state.failover_armed then
          advance_candidate()
        end
      end)
    else
      disarm_failover()
    end
  end)
end

-- Handle IPC messages from mpv-launcher.js / player-menus.lua / WebSocket bridge
mp.register_script_message("stream-controller-load", function(json)
  local ok, data = pcall(utils.parse_json, json)
  if ok and data and data.candidates then
    local had_candidates = #state.candidates > 0
    state.candidates = data.candidates
    state.current_idx = data.current_index or 1
    state.current_title = data.title or ""
    state.current_url = data.current_url or ""
    state.verified = data.verified or false
    state.bridge_candidate_count = #data.candidates
    msg.info("stream-controller: loaded " .. #state.candidates .. " candidates via IPC")
    send_state_update("candidates_loaded", { count = #state.candidates })

    -- If we were probing/failover and now have verified candidates, switch immediately
    if state.failover_armed or state.loading_state == "PROBING" or state.loading_state == "FAILOVER" then
      local verified_idx = find_verified_candidate()
      if verified_idx and verified_idx ~= state.current_idx then
        msg.info("stream-controller: verified candidate discovered during failover, switching to " .. verified_idx)
        switch_to_candidate(verified_idx, true)
      end
    end

    if not had_candidates then
      arm_failover()
    end
  end
end)

-- Handle real-time candidate updates from WebSocket bridge (sniffer -> player)
mp.register_script_message("enhanced-mpv-sources", function(json)
  local ok, data = pcall(utils.parse_json, json)
  if ok and data and data.candidates then
    local old_count = #state.candidates
    local had_candidates = old_count > 0

    state.candidates = data.candidates
    state.bridge_candidate_count = #data.candidates

    -- Update current index if it was valid
    if state.current_idx > #state.candidates then
      state.current_idx = 1
    end

    if #state.candidates > 0 then
      state.current_title = data.title or state.current_title
      state.current_url = data.current_url or state.current_url
      state.verified = data.verified or false
    end

    msg.info("stream-controller: hot-reloaded " .. #state.candidates .. " candidates from WebSocket bridge")
    send_state_update("candidates_hot_reloaded", {
      count = #state.candidates,
      old_count = old_count,
      title = state.current_title
    })

    -- Hot-reload quality/source menus by notifying player-menus.lua
    mp.commandv("script-message", "player-menus-refresh", utils.format_json({
      candidates = state.candidates,
      current_index = state.current_idx
    }))

    -- If we were probing/failover and now have verified candidates, switch immediately
    if state.failover_armed or state.loading_state == "PROBING" or state.loading_state == "FAILOVER" then
      local verified_idx = find_verified_candidate()
      if verified_idx and verified_idx ~= state.current_idx then
        msg.info("stream-controller: verified candidate discovered during failover, switching to " .. verified_idx)
        switch_to_candidate(verified_idx, true)
      elseif #state.candidates > 0 and state.current_idx == 1 and not had_candidates then
        -- First candidates ever loaded while probing - start playing the first one
        msg.info("stream-controller: first candidates loaded during probing, starting stream 1")
        switch_to_candidate(1, false)
      end
    end

    if not had_candidates and #state.candidates > 0 then
      arm_failover()
    end
  end
end)

-- Consume unified PipelineState from daemon (single source of truth)
mp.register_script_message("pipeline:state", function(json)
  local ok, data = pcall(utils.parse_json, json)
  if ok and data and data.payload then
    apply_pipeline_state(data.payload)
  end
end)

mp.register_script_message("stream-controller-switch", function(idx_str)
  local idx = tonumber(idx_str)
  if idx then
    local preserve = (idx ~= state.current_idx)
    switch_to_candidate(idx, preserve)
  end
end)

mp.register_script_message("stream-controller-advance", function()
  advance_candidate()
end)

mp.register_script_message("stream-controller-get-state", function()
  send_state_update("state_response", {
    candidates = state.candidates,
    current_index = state.current_idx,
    current_url = state.current_url,
    title = state.current_title,
    verified = state.verified,
    stream_type = state.stream_type,
    loading_state = state.loading_state,
    video_width = state.video_width,
    video_height = state.video_height,
    bridge_connected = state.bridge_connected,
    bridge_candidate_count = state.bridge_candidate_count,
    sniffer_state = state.sniffer_state,
    zero_wait_ready = state.zero_wait_ready,
    relay_stats = state.relay_stats,
    prewarm_ms = state.prewarm_ms,
    launch_ms = state.launch_ms,
  })
end)

-- Bridge status updates sent via script-message
mp.register_script_message("bridge-status", function(json)
  local ok, data = pcall(utils.parse_json, json)
  if ok and data then
    state.bridge_connected = data.connected or false
    msg.info("stream-controller: WebSocket bridge " .. (state.bridge_connected and "connected" or "disconnected"))
    send_state_update("bridge_status", { connected = state.bridge_connected })
  end
end)

-- Load candidates from sources.json on startup (never in ladder mode: the
-- host owns the playlist there).
if not ladder_mode then
  load_candidates()
end

-- Initial state broadcast
send_state_update("initialized", {
  candidates = state.candidates,
  current_index = state.current_idx,
  bridge_connected = state.bridge_connected,
  bridge_candidate_count = state.bridge_candidate_count
})

-- Card S4a: ladder lifecycle markers. The host spawns mpv with the ladder as
-- a playlist; mpv advances to the next entry when one fails, and this block
-- restores the last position on the new entry and reports the events.
if ladder_mode then
  local function emit_host_event(name, data)
    data = data or {}
    data.event = name
    local ok, json = pcall(utils.format_json, data)
    if not ok or not json then return end
    io.stdout:write("ENHANCED_EVENT " .. json .. "\n")
    io.stdout:flush()
  end

  -- The ladder rules live in one pure module (script-modules), so the same
  -- state machine is used here and can be exercised without mpv.
  local function load_core()
    local ok, mod = pcall(require, "stream-controller-core")
    if ok and mod then return mod end
    if not expand_script_modules_path() then return nil end
    local ok_req, required = pcall(require, "stream-controller-core")
    if ok_req and required then return required end
    return nil
  end
  local core_module = load_core()
  if not core_module then
    msg.error("stream-controller: script-modules/stream-controller-core.lua missing; ladder events disabled")
  else
    local core = core_module.create()
    if os.getenv("ENHANCED_MPV_HANDOFF") == "1" then
      require("playback-handoff").start(mp, emit_host_event)
    end
    -- WP-16: the readiness sampler answers the host's enhanced-mpv-ready
    -- arm. A missing module simply never arms, and the host cancels the cut.
    if os.getenv("ENHANCED_MPV_READY_V2") == "1" then
      local ok_ready, ready_module = pcall(require, "bridge-ready")
      if ok_ready and ready_module then
        ready_module.new(mp, emit_host_event)
      else
        msg.error("stream-controller: script-modules/bridge-ready.lua missing")
      end
    end
    -- WP-17: accept the host's prime arm exactly once while idle with an
    -- empty playlist. Held state applies before the first start-file, the
    -- ack goes out as prime-armed, and no startup UI or reveal fires.
    if os.getenv("ENHANCED_MPV_PRIME") == "1" then
      local prime_armed = false
      mp.register_script_message("enhanced-mpv-arm", function(json)
        if prime_armed then return end
        if (mp.get_property_number("playlist-count") or 0) > 0 then return end
        local ok, data = pcall(utils.parse_json, json)
        if not ok or type(data) ~= "table" or data.held ~= true then return end
        prime_armed = true
        local rate = tonumber(data.rate)
        if rate and rate > 0 and rate <= 16 then
          mp.set_property_number("speed", rate)
        end
        emit_host_event("prime-armed", { epoch = tonumber(data.epoch) or 1 })
      end)
    end

    mp.observe_property("time-pos", "number", function(_, value)
      core.on_position(value)
    end)

    -- Health ticks catch a rung that loads but is broken in flight (no decoded
    -- video, or an idle cache while not paused). Those never emit end-file, so
    -- the end-file path alone would stall on a dead rung forever.
    local health_timer = nil
    -- One-shot early tick armed by start_health_timer; it is tracked so an
    -- end-file, a failover or a quit cancels it instead of letting it land on
    -- a rung that is already gone.
    local early_health_tick = nil

    local function stop_health_timer()
      if health_timer then
        health_timer:kill()
        health_timer = nil
      end
      if early_health_tick then
        early_health_tick:kill()
        early_health_tick = nil
      end
    end

    -- mpv 0.42 has no decoded-video-frames or cache-idle property; reading an
    -- unknown property only logs an error and returns nil. picture-type is the
    -- real "a frame is on screen" signal, and paused-for-cache is the real
    -- demuxer/network underrun state.
    local function audio_watch_url()
      local url = state.pending_audio_url
      if not url or url == "" then url = state.planned_audio_url end
      return url
    end

    local function health_input()
      local width = mp.get_property_number("width") or 0
      local picture = mp.get_property("video-frame-info/picture-type")
      local decoded = (width > 0 and picture ~= nil and picture ~= "") and 1 or 0
      local audio_url = audio_watch_url()
      return {
        -- buildPlan never promotes an audio-only playlist, so every ladder rung
        -- is expected to carry video even while track-list is still empty.
        video_expected = true,
        width = width,
        decoded_vf = decoded,
        cache_idle = mp.get_property_bool("paused-for-cache") or false,
        starved = mp.get_property_bool("core-idle") and not mp.get_property_bool("eof-reached"),
        paused = mp.get_property_bool("pause") or false,
        seeking = mp.get_property_bool("seeking") or false,
        playlist_count = mp.get_property_number("playlist-count") or 0,
        -- Silence is only a fault when this rung was supposed to carry sound.
        aid = mp.get_property("aid"),
        audio_samplerate = mp.get_property_number("audio-params/samplerate") or 0,
        audio_expected = audio_url ~= nil and audio_url ~= "",
        audio_repair_available = audio_url ~= nil and audio_url ~= "",
      }
    end

    -- Set once a repair has been issued, so the pairing is toast(info) ->
    -- toast(success) only when the samplerate really appears.
    local repair_toast_pending = false
    -- WP-16: while the host's own split-audio add is pending (announced by
    -- planned-audio), Lua repair stays suppressed until the samplerate
    -- readback proves the track or 2500 ms pass, so audio is never added twice.
    local host_audio_suppress_until = nil

    -- Live streams report no duration, so a lagging reader silently falls
    -- further behind the edge. A tiny speed-up catches up without an audible
    -- pitch change, and the 5.0 s / 2.5 s band keeps it from oscillating.
    local live_edge_timer = nil
    local live_catching_up = false

    local function stop_live_edge_timer()
      if live_edge_timer then
        live_edge_timer:kill()
        live_edge_timer = nil
      end
      if live_catching_up and mp.get_property_number("speed") == 1.025 then
        pcall(mp.set_property_number, "speed", 1.0)
      end
      live_catching_up = false
    end

    local function live_edge_tick()
      if mp.get_property_bool("pause") then return end
      local duration = mp.get_property_number("duration") or 0
      if duration > 0 or not mp.get_property_bool("demuxer-via-network") then
        stop_live_edge_timer()
        return
      end
      local speed = mp.get_property_number("speed", 1)
      if speed ~= (live_catching_up and 1.025 or 1) then
        live_catching_up = false
        return
      end
      local cache_dur = mp.get_property_number("demuxer-cache-duration") or 0
      if cache_dur > 5.0 and not live_catching_up then
        live_catching_up = true
        pcall(mp.set_property_number, "speed", 1.025)
      elseif cache_dur <= 2.5 and live_catching_up then
        live_catching_up = false
        pcall(mp.set_property_number, "speed", 1.0)
      end
    end

    local function start_live_edge_timer()
      stop_live_edge_timer()
      local duration = mp.get_property_number("duration") or 0
      if os.getenv("ENHANCED_MPV_HANDOFF") == "1" then return end
      if duration <= 0 and mp.get_property_bool("demuxer-via-network") then
        live_edge_timer = mp.add_periodic_timer(1.0, live_edge_tick)
      end
    end

    -- Ground truth for the host: one compact marker per rung once the first
    -- frame is on screen and the audio side has settled (or 2.5 s passed when
    -- this rung was never expected to carry a separate audio playlist).
    local telemetry = { sent = false, timer = nil, loaded_at = nil, frame_at = nil }

    local function stop_telemetry_timer()
      if telemetry.timer then
        telemetry.timer:kill()
        telemetry.timer = nil
      end
    end

    local function reset_telemetry()
      stop_telemetry_timer()
      telemetry.sent = false
      telemetry.frame_at = nil
      telemetry.loaded_at = mp.get_time()
    end

    local function emit_telemetry()
      if telemetry.sent then return end
      telemetry.sent = true
      stop_telemetry_timer()
      local input = health_input()
      local first_frame_ms = 0
      if telemetry.frame_at and telemetry.loaded_at then
        first_frame_ms = math.max(0, math.floor((telemetry.frame_at - telemetry.loaded_at) * 1000))
      end
      emit_host_event("telemetry", {
        aid = tostring(input.aid or "no"),
        samplerate = input.audio_samplerate or 0,
        width = input.width or 0,
        height = mp.get_property_number("height") or 0,
        firstFrameMs = first_frame_ms,
      })
    end

    local function health_tick()
      local input = health_input()
      if (input.audio_samplerate or 0) > 0 then host_audio_suppress_until = nil end
      if repair_toast_pending and (input.audio_samplerate or 0) > 0 then
        repair_toast_pending = false
        notify_toast("success", "Audio attached", 1.6)
      end
      -- Telemetry runs before the early return below: a healthy rung stops the
      -- health timer as soon as the frame is up, so this is the last chance.
      if core.first_frame and input.decoded_vf > 0 and not telemetry.sent then
        telemetry.frame_at = telemetry.frame_at or mp.get_time()
        local audio_ok = input.aid ~= nil and tostring(input.aid) ~= "no" and
          (input.audio_samplerate or 0) > 0
        if audio_ok or not input.audio_expected then
          emit_telemetry()
        elseif not telemetry.timer then
          telemetry.timer = mp.add_timeout(2.5, function()
            telemetry.timer = nil
            emit_telemetry()
          end)
        end
      end
      -- Keep monitoring a playing rung while there is a backup to try.
      if core.first_frame and input.decoded_vf > 0 and core.watch_done
          and (core.entry_id or 1) >= input.playlist_count then
        stop_health_timer()
        return
      end
      local ev = core.on_health_tick(input, mp.get_time())
      local suppress_repair = ev and ev.event == "repair-audio"
        and host_audio_suppress_until ~= nil
        and mp.get_time() < host_audio_suppress_until
        and (input.audio_samplerate or 0) <= 0
      if ev and ev.event == "repair-audio" and not suppress_repair then
        local audio_url = audio_watch_url()
        if audio_url and audio_url ~= "" then
          local ok = pcall(mp.commandv, "audio-add", audio_url, "select")
          msg.info("stream-controller: repairing missing audio on this rung")
          notify_toast("info", "Repairing audio\226\128\166", 1.8)
          repair_toast_pending = ok
        else
          msg.warn("stream-controller: no paired audio URL to repair with")
        end
      elseif ev and not suppress_repair then
        emit_host_event(ev.event, ev)
        update_loading_screen("TRYING BACKUP SOURCE")
        notify_testing(ev.to + 1, input.playlist_count)
        -- A health failover produces no end-file, so mpv would sit on the dead
        -- rung while the host advanced its own index. Jump the playlist here;
        -- the new file-loaded restarts the health timer for that rung.
        stop_health_timer()
        local moved = pcall(mp.set_property_number, "playlist-pos", ev.to)
        if not moved then mp.commandv("playlist-next", "force") end
      end
    end

    local function start_health_timer()
      stop_health_timer()
      health_timer = mp.add_periodic_timer(0.5, health_tick)
      -- A split-audio rung whose file is already open must not wait out the
      -- first 0.5 s period to learn that its audio track is missing. One early
      -- tick 50 ms after file-loaded starts the supervisor's silence clock (and
      -- catches an already-displayed failover rung) without changing the
      -- steady-state cadence.
      local armed = audio_watch_url()
      -- Pre-load ticks only judge the manifest open, so the early tick (which
      -- exists to start the silence clock) waits for a really loaded file.
      if armed and armed ~= "" and core.file_loaded then
        early_health_tick = mp.add_timeout(0.05, function()
          early_health_tick = nil
          health_tick()
        end)
      end
    end

    -- The host knows from the launch plan that this rung carries a separate
    -- audio playlist before mpv can report anything about it. That expectation
    -- is what turns silence into a repair or a failover instead of a "healthy"
    -- rung with no sound.
    mp.register_script_message("planned-audio", function(url)
      local announced = tostring(url or "")
      if announced == "" then return end
      state.planned_audio_url = announced
      host_audio_suppress_until = mp.get_time() + 2.5
      if not health_timer and core.first_frame and not core.watch_done then
        start_health_timer()
      end
    end)

    -- start-file fires before the manifest is open, so a rung that stalls
    -- during the open never reaches file-loaded and would never arm the health
    -- timer. Arm it here too: the core fails the rung after 5.5 s.
    mp.register_event("start-file", function()
      -- A pending repair toast from the previous rung must not fire on this one.
      repair_toast_pending = false
      local position = mp.get_property_number("playlist-pos")
      core.on_start_file(mp.get_time(), position and position + 1 or nil)
      start_health_timer()
    end)

    mp.register_event("file-loaded", function(event)
      local entry_id = event and event.playlist_entry_id or nil
      local position = mp.get_property_number("playlist-pos")
      if not entry_id and position and position >= 0 then entry_id = position + 1 end
      local seek_to = core.on_file_loaded(entry_id)
      if seek_to then
        mp.commandv("seek", string.format("%.3f", seek_to), "absolute+exact")
      end
      reset_telemetry()
      start_health_timer()
      start_live_edge_timer()
    end)

    mp.register_event("end-file", function(reason)
      -- A rung that ends before its telemetry marker still reports what it had:
      -- zero height/samplerate is honest ground truth for the host's outcome.
      repair_toast_pending = false
      emit_telemetry()
      stop_health_timer()
      stop_live_edge_timer()
      local event = core.on_end_file(reason, mp.get_property_number("playlist-count") or 0)
      if event then emit_host_event(event.event, event) end
    end)

    mp.register_event("playback-restart", function()
      local event = core.on_playback_restart(mp.get_property_number("width"))
      if event then emit_host_event(event.event, event) end
    end)

    msg.info("stream-controller: ladder events enabled")
  end
end

msg.info("stream-controller.lua loaded")
