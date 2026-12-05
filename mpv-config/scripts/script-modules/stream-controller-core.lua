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
  }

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
    self.position = 0
    self.first_frame = false
    -- Stall time belongs to one rung: carrying it into the next entry made a
    -- freshly started rung fail over on its first health tick.
    self._stall_since = nil
    local resume = self.resume_at
    self.resume_at = 0
    if resume and resume > 1 then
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

  -- Health rules mirror the end-file rules: one failover per rung, never after
  -- a normal eof, never on the last entry.
  function self.on_health_tick(t, now)
    if self.first_frame and (t.decoded_vf or 0) > 0 then self._stall_since = nil; return nil end
    -- A paused rung has no decoded frames by definition; that is user intent,
    -- not a dead stream, and must neither start nor accumulate a stall.
    if t.paused then self._stall_since = nil; return nil end
    local bad = (t.video_expected and ((t.width or 0) <= 0 or (t.decoded_vf or 0) == 0))
      or t.cache_idle
    if not bad then self._stall_since = nil; return nil end
    self._stall_since = self._stall_since or now
    if now - self._stall_since < 2.5 then return nil end
    local from = self.entry_id and (self.entry_id - 1) or nil
    if not from or self.failed_from[from] then return nil end
    if from + 1 >= (t.playlist_count or 0) then return nil end
    self.failed_from[from] = true
    return { event = "failover", from = from, to = from + 1,
             reason = "health", position = self.position or 0 }
  end

  return self
end

return M
