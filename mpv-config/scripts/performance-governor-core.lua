-- Pure tier state transition logic, split out so mpv can test it without mocks.
local M = {}

function M.step(state, is_bad, override)
  local tier = state.tier or 0
  if type(override) == "number" then
    tier = math.max(0, math.min(3, math.floor(override)))
    return { tier = tier, bad_windows = 0, clean_seconds = 0 }
  end

  local bad_windows = state.bad_windows or 0
  local clean_seconds = state.clean_seconds or 0
  if is_bad then
    bad_windows = bad_windows + 1
    clean_seconds = 0
    if bad_windows >= 2 then
      tier = math.min(3, tier + 1)
      bad_windows = 0
    end
  else
    bad_windows = 0
    clean_seconds = clean_seconds + 2
    if clean_seconds >= 30 then
      tier = math.max(0, tier - 1)
      clean_seconds = clean_seconds - 30
    end
  end
  return { tier = tier, bad_windows = bad_windows, clean_seconds = clean_seconds }
end

return M
