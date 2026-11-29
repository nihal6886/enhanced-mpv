-- Pure math shared by the loader and its Lua smoke tests.
-- Motion constants are taken from the reference preloader (GSAP/CSS).
local M = {}

local function clamp01(value)
    return math.max(0, math.min(1, value))
end

-- Trail follow approximates the reference cacheMousePos lerp of 0.1 per 60 Hz
-- frame with a nearly critically damped spring (tau ~= 0.16 s).
function M.spring(position, velocity, target, dt)
    dt = math.max(0, math.min(dt, 0.05))
    velocity = velocity + (160 * (target - position) - 25 * velocity) * dt
    return position + velocity * dt, velocity
end

function M.progress(shown, target, dt)
    target = math.max(shown, target)
    return math.min(target, shown + math.max(0, dt) * 40)
end

-- CSS ease-out used by the reference odometer columns (0.5 s tens, 0.25 s ones).
function M.digit_offset(frac)
    local t = clamp01(frac)
    return 1 - (1 - t) ^ 3
end

-- Reference trail spawn rotation is a random integer in [10, 19] with a random
-- sign; the loader uses a deterministic per-sticker seed instead of math.random.
function M.trail_rotation(vx, seed)
    local index = math.abs(math.floor(seed or 0)) % 10
    local sign = (math.floor(seed or 0) % 2 == 0) and 1 or -1
    local base = (10 + index) * sign
    return math.max(-14, math.min(14, (vx or 0) * 0.025)) + base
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
