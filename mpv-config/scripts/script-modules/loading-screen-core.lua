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

-- Reference tracker: cacheMousePos moves 0.1 of the remaining distance per
-- 60 Hz frame. Normalize by dt so a dropped frame does not slow the follower.
function M.lerp_factor(per_frame, dt, fps)
    local step = per_frame
    local rate = tonumber(fps) or 60
    if rate > 0 and dt then
        step = 1 - (1 - per_frame) ^ math.max(0, math.min(4, dt * rate))
    end
    return math.max(0, math.min(1, step))
end

-- GSAP power1.inOut drives the reference entry tween (cache -> mouse in 0.8 s).
function M.ease_power1_in_out(t)
    local x = math.max(0, math.min(1, t or 0))
    return x < 0.5 and 2 * x * x or 1 - 2 * (1 - x) * (1 - x)
end

-- GSAP power3.out drives the overlapping exit tween (opacity/scale from 0.4 s).
function M.ease_power3_out(t)
    local x = math.max(0, math.min(1, t or 0))
    return 1 - (1 - x) ^ 3
end

-- Closed four-arc ellipse in ASS drawing space. Three concentric alpha passes
-- of this path form the soft contact shadow beneath a sticker.
function M.shadow_path(cx, cy, rx, ry)
    local k = 0.5522847498
    local x, y = math.floor(cx), math.floor(cy)
    local a, b = math.max(1, math.floor(rx)), math.max(1, math.floor(ry))
    local h, v = math.floor(a * k), math.floor(b * k)
    return string.format(
        "m %d %d b %d %d %d %d %d %d b %d %d %d %d %d %d " ..
        "b %d %d %d %d %d %d b %d %d %d %d %d %d",
        x - a, y, x - a, y - v, x - h, y - b, x, y - b,
        x + h, y - b, x + a, y - v, x + a, y,
        x + a, y + v, x + h, y + b, x, y + b,
        x - h, y + b, x - a, y + v, x - a, y)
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
function M.trail_rotation(i)
    local index = math.floor(math.abs(i)) % 10
    local sign = 1 - 2 * (math.abs(i) % 2)
    local base = (10 + index) * sign
    return base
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
