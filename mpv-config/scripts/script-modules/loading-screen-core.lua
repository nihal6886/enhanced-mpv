-- Pure math shared by the loader and its Lua smoke tests.
local M = {}

function M.spring(position, velocity, target, dt)
  dt = math.max(0, math.min(dt, 0.05))
  velocity = velocity + (280 * (target - position) - 22 * velocity) * dt
  return position + velocity * dt, velocity
end

function M.progress(shown, target, dt)
  target = math.max(shown, target)
  return math.min(target, shown + math.max(0, dt) * 40)
end

-- Two-digit odometer roll: ones roll continuously; tens roll across x9 -> (x+1)0.
function M.odometer_roll(value, place)
  local clamped = math.max(0, math.min(99.999, value))
  if place == 0 then
    local pos = clamped % 10
    local curr = math.floor(pos) % 10
    return curr, (curr + 1) % 10, pos - math.floor(pos)
  end
  local tens = math.floor(clamped / 10) % 10
  local ones = clamped % 10
  local frac = ones >= 9 and (ones - 9) or 0
  return tens, (tens + 1) % 10, frac
end

return M
