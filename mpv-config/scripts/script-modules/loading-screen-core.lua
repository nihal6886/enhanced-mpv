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

function M.digit_offset(value, place, height)
  local scaled = value / (10 ^ place)
  local position = scaled % 10
  return math.floor(position) % 10, position * height
end

return M
