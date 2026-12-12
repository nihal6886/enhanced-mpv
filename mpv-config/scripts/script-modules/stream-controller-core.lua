-- stream-controller-core: the ladder state machine, with no mpv dependency.
--
-- The host builds the ladder as an mpv playlist; mpv reports end-file reasons
-- and playlist_entry_id, and this module turns those into at most one failover
-- event per entry plus one first-frame event per launch. Nothing here reads
-- mpv properties, so the rules are testable without a player.
--
-- Rules kept deliberately strict:
--   * playlist_entry_id is the only entry identity (mpv ids are 1-based);
--     the caller's ladder index is id - 1.
--   * Only end-file reason "error" is a failed rung. eof/stop/quit/redirect
--     are normal endings, so a stream that ends early is never reported as a
--     failover and a short position is never treated as a failure.
--   * A rung reports at most one failover, even if mpv fires end-file twice.

local M = {}

M.END = {
  eof = "eof",
  quit = "quit",
  error = "error",
  host_lost = "host-lost",
}

local function to_number(value)
  local n = tonumber(value)
  if not n or n ~= n then return nil end
  return n
end

-- A rung that has not reached file-loaded inside this window is treated as a
-- dead manifest open: libavformat's own timeout plus reconnect can block far
-- longer than the 2.5 s post-load stall rule would ever allow.
local PRE_LOAD_STALL_SECONDS = 4.5

-- One failover per rung, never from the last entry: the same rule the end-file
-- path follows, shared by the video and the audio supervision.
local function fail_rung(self, t, reason)
  local from = self.entry_id and (self.entry_id - 1) or nil
  if not from or from < 0 or self.failed_from[from] then return nil end
  local count = to_number(t.playlist_count) or 0
  if from + 1 >= count then return nil end
  self.failed_from[from] = true
  return { event = "failover", from = from, to = from + 1,
           reason = reason, position = self.position or 0 }
end

-- A rung that should carry sound but has no decodable audio track is silent
-- video. mpv reports aid "no" (no audio track at all) or a samplerate of zero
-- (track present, nothing decoding); neither ever produces an end-file.
local function audio_missing(t)
  if tostring(t.aid or "") == "no" then return true end
  return (to_number(t.audio_samplerate) or 0) <= 0
end

function M.create()
  local self = {
    -- 1-based id of the entry mpv is playing, or nil before the first file.
    entry_id = nil,
    -- Playback position to restore on the next rung after a failure.
    resume_at = 0,
    position = 0,
    first_frame = false,
    -- Last real end-file reason seen ("eof", "quit", ...).
    end_reason = nil,
    failed_from = {},
    -- Closed-loop AV watch: BOOT -> VIDEO_WAIT -> AV_VERIFY -> STEADY, with
    -- AUDIO_REPAIR while a silent rung is being repaired.
    av_state = "BOOT",
    -- True once the caller has nothing left to verify on this rung, so a
    -- periodic health tick can stop polling.
    watch_done = false,
    audio_repair_sent = false,
    -- Set by start-file and cleared by file-loaded: a rung whose manifest never
    -- opens never reaches file-loaded, so the stall clock must start earlier.
    loading_started_at = nil,
    file_loaded = false,
  }

  -- start-file: the rung has begun opening, so a manifest that never completes
  -- can be failed over after PRE_LOAD_STALL_SECONDS instead of waiting for the
  -- host's no-frame ceiling. entry_id is optional so a caller without
  -- playlist-pos can still arm the clock.
  function self.on_start_file(now, entry_id)
    local id = to_number(entry_id)
    if id and id > 0 then
      self.entry_id = id
    end
    self._last_position = nil
    self.file_loaded = false
    self.first_frame = false
    self._stall_since = nil
    self._silent_since = nil
    self.loading_started_at = to_number(now) or 0
  end

  -- time-pos only feeds the resume position and first-frame reporting.
  function self.on_position(value)
    local n = to_number(value)
    if n and n > 0 then
      self.position = n
      self.resume_at = n
    end
  end

  -- start-file has no entry id of its own; file-loaded does (mpv >= 0.38).
  -- Returns the position the caller should seek to, or nil.
  function self.on_file_loaded(entry_id)
    local id = to_number(entry_id)
    if id and id > 0 then
      self.entry_id = id
    end
    self.file_loaded = true
    self.loading_started_at = nil
    self.position = 0
    self.first_frame = false
    self.av_state = "VIDEO_WAIT"
    self.watch_done = false
    self.audio_repair_sent = false
    -- Stall and silence time belong to one rung: carrying them into the next
    -- entry made a freshly started rung fail over on its first health tick.
    self._stall_since = nil
    self._silent_since = nil
    local resume = self.resume_at
    self.resume_at = 0
    if resume and resume > 0 then
      return resume
    end
    return nil
  end

  -- Returns a failover event table, or nil when this end-file is not a rung
  -- failure (normal eof, quit, or the last entry).
  function self.on_end_file(reason, playlist_count)
    reason = reason or {}
    local name = tostring(reason.reason or "")
    self.end_reason = name == "" and nil or name

    local id = to_number(reason.playlist_entry_id)
    if id and id > 0 then
      self.entry_id = id
    end
    local from = self.entry_id and (self.entry_id - 1) or nil
    if not from or from < 0 then return nil end

    if name ~= "error" then return nil end
    if self.failed_from[from] then return nil end

    local count = to_number(playlist_count) or 0
    if from + 1 >= count then return nil end

    self.failed_from[from] = true
    local detail = reason.error or reason.file_error
    return {
      event = "failover",
      from = from,
      to = from + 1,
      reason = tostring(detail or "error"),
      position = self.position or 0,
    }
  end

  -- Returns the first-frame event once a frame with real dimensions appears.
  function self.on_playback_restart(width)
    if self.first_frame then return nil end
    local w = to_number(width) or 0
    if w <= 0 then return nil end
    self.first_frame = true
    self.av_state = "AV_VERIFY"
    return {
      event = "first-frame",
      position = self.position or 0,
    }
  end

  -- Cause for the ended event the host reports when the player exits.
  function self.ended_cause(exit_code, host_lost, quit_sent)
    if host_lost then return "host-lost" end
    if quit_sent then return "quit" end
    if self.end_reason == "quit" then return "quit" end
    if self.end_reason == "eof" then return "eof" end
    local code = to_number(exit_code)
    if code == nil or code ~= 0 then return "error" end
    return "eof"
  end

  -- Audio watch: the video is up, so silence is the only thing left to verify.
  -- Returns (event, watch_done): a repair-audio request once, then a failover
  -- when the rung is still silent 1.5 s after that repair.
  local function audio_watch(ctl, t, now)
    if not ctl.first_frame then return nil, false end
    if not t.audio_expected then
      ctl._silent_since = nil
      ctl.av_state = "STEADY"
      return nil, true
    end
    -- A paused player decodes no audio by definition; that is user intent, not
    -- silence, and it must neither start nor bank the clock.
    if t.paused then
      ctl._silent_since = nil
      return nil, false
    end
    if not audio_missing(t) then
      ctl._silent_since = nil
      ctl.av_state = "STEADY"
      return nil, true
    end
    ctl._silent_since = ctl._silent_since or now
    local silent_for = now - ctl._silent_since
    if silent_for < 1.5 then
      ctl.av_state = "AV_VERIFY"
      return nil, false
    end
    if not ctl.audio_repair_sent and t.audio_repair_available then
      ctl.audio_repair_sent = true
      ctl.av_state = "AUDIO_REPAIR"
      local from = ctl.entry_id and (ctl.entry_id - 1) or 0
      return { event = "repair-audio", from = from, to = from, reason = "no-audio",
               position = ctl.position or 0 }, false
    end
    if silent_for < 3.0 then
      ctl.av_state = "AV_VERIFY"
      return nil, false
    end
    local event = fail_rung(ctl, t, "no-audio")
    -- With nowhere left to fail over to, stop watching instead of polling a
    -- silent last rung forever.
    ctl.av_state = event and "AUDIO_REPAIR" or "STEADY"
    return event, event == nil
  end

  -- Health rules mirror the end-file rules: one failover per rung, never after
  -- a normal eof, never on the last entry.
  function self.on_health_tick(t, now)
    t = t or {}
    local at = to_number(now) or 0
    -- Before file-loaded there is no width, picture or cache yet: only the
    -- open itself can be judged, and the post-load rules must stay silent so a
    -- 5 s manifest open does not look like a 2.5 s stall or a silent rung.
    if not self.file_loaded and self.loading_started_at ~= nil then
      -- start-file carries no entry id; a clockwise first rung is entry 1.
      if not self.entry_id then self.entry_id = 1 end
      if at - self.loading_started_at >= PRE_LOAD_STALL_SECONDS then
        local event = fail_rung(self, t, "pre-load-stall")
        if event then
          self.loading_started_at = nil
          self.watch_done = false
          return event
        end
      end
      return nil
    end
    -- Once a frame is displayed the video side is settled for this rung; a
    -- paused rung has no decoded frames by definition, which is user intent and
    -- must neither start nor accumulate a stall. An active seek has no decoded
    -- frame until the target segment arrives, so it must pause the clock too.
    local video_settled = self.first_frame and (t.decoded_vf or 0) > 0
    -- A frozen last decoded picture still has width. Require an actual
    -- underrun or idle decoder and no progress before abandoning the rung.
    local frozen = (t.cache_idle or t.starved) and self._last_position == self.position
    self._last_position = self.position
    if (video_settled and not frozen) or t.paused or t.seeking then
      self._stall_since = nil
    else
      local bad = (t.video_expected and ((t.width or 0) <= 0 or (t.decoded_vf or 0) == 0))
        or t.cache_idle or frozen
      if bad then
        self._stall_since = self._stall_since or at
        if at - self._stall_since >= 2.5 then
          local event = fail_rung(self, t, "health")
          if event then
            self.watch_done = false
            return event
          end
        end
      else
        self._stall_since = nil
      end
    end
    if self.watch_done then return nil end
    local event, done = audio_watch(self, t, at)
    self.watch_done = done and true or false
    return event
  end

  return self
end

return M
