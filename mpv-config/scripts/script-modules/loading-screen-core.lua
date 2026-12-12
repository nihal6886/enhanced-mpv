-- Pure math shared by the loader and its Lua smoke tests.
-- Motion constants are taken from the reference preloader (GSAP/CSS).
local M = {}

local function clamp01(value)
    return math.max(0, math.min(1, value))
end

local function clamp(value, lo, hi)
    return math.max(lo, math.min(hi, value))
end

-- Closed-form damped spring (underdamped, critical and overdamped branches).
-- Exact for any dt, so a stalled timer tick can never inject energy the way an
-- explicit Euler step does, and the result does not depend on the frame rate.
-- omega is the natural frequency in rad/s; zeta < 1 overshoots, 1 does not.
function M.spring_step(position, velocity, target, dt, omega, zeta)
    dt = clamp(dt or 0, 0, 0.1)
    if dt == 0 then return position, velocity end
    omega = math.max(omega or 1, 1e-3)
    zeta = math.max(zeta or 1, 0)
    local x0 = position - target
    local v0 = velocity
    local x, v
    if zeta < 1 - 1e-4 then
        local a = zeta * omega
        local wd = omega * math.sqrt(1 - zeta * zeta)
        local e = math.exp(-a * dt)
        local c, s = math.cos(wd * dt), math.sin(wd * dt)
        local b = (v0 + a * x0) / wd
        x = e * (x0 * c + b * s)
        v = e * ((b * wd - a * x0) * c - (x0 * wd + a * b) * s)
    elseif zeta <= 1 + 1e-4 then
        local e = math.exp(-omega * dt)
        local k = v0 + omega * x0
        x = e * (x0 + k * dt)
        v = e * (v0 - omega * k * dt)
    else
        local root = omega * math.sqrt(zeta * zeta - 1)
        local r1, r2 = -omega * zeta + root, -omega * zeta - root
        local c1 = (v0 - r2 * x0) / (r1 - r2)
        local c2 = x0 - c1
        local e1, e2 = math.exp(r1 * dt), math.exp(r2 * dt)
        x = c1 * e1 + c2 * e2
        v = c1 * r1 * e1 + c2 * r2 * e2
    end
    return target + x, v
end

-- Trail follow approximates the reference cacheMousePos lerp of 0.1 per 60 Hz
-- frame with a critically damped spring (tau ~= 0.16 s). Kept for callers that
-- only need the follower; the loader itself uses spring_step directly.
function M.spring(position, velocity, target, dt)
    dt = math.max(0, math.min(dt, 0.05))
    return M.spring_step(position, velocity, target, dt, math.sqrt(160), 1)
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

-- Velocity-smoothed cursor prediction: filters raw pointer velocity with an
-- exponential moving average (tau) and projects a bounded lead distance so
-- fast pointer flicks glide smoothly across 60..144 Hz refresh rates.
function M.smooth_velocity(vx, vy, raw_vx, raw_vy, dt, tau)
    local alpha = 1 - math.exp(-clamp(dt or 0, 0, 0.05) / math.max(tau or 0.045, 1e-3))
    return vx + (raw_vx - vx) * alpha, vy + (raw_vy - vy) * alpha
end

function M.predict_target(x, y, vx, vy, lead_s, max_lead_px)
    local dx = (vx or 0) * (lead_s or 0.018)
    local dy = (vy or 0) * (lead_s or 0.018)
    local limit = max_lead_px or 42
    local dist = math.sqrt(dx * dx + dy * dy)
    if dist > limit and dist > 0 then
        local scale = limit / dist
        dx, dy = dx * scale, dy * scale
    end
    return x + dx, y + dy
end

-- GSAP power1.inOut drives the reference entry tween (cache -> mouse in 0.8 s).
function M.ease_power1_in_out(t)
    local x = math.max(0, math.min(1, t or 0))
    return x < 0.5 and 2 * x * x or 1 - 2 * (1 - x) * (1 - x)
end

function M.progress(shown, target, dt)
    target = math.max(shown, target)
    return math.min(target, shown + math.max(0, dt) * 40)
end

-- Cubic ease-out: the reference odometer columns and the reveal fade use it.
function M.ease_out_cubic(t)
    local x = clamp01(t or 0)
    return 1 - (1 - x) ^ 3
end

-- CSS ease-out used by the reference odometer columns (0.5 s tens, 0.25 s ones).
function M.digit_offset(frac)
    return M.ease_out_cubic(frac)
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

-- Plain ease-out (CSS ease-out-ish): fast start, soft landing. Used for the
-- canvas fade-in and the reveal so the video appears quickly.
function M.ease_out(t)
    local x = clamp01(t or 0)
    return 1 - (1 - x) * (1 - x)
end

-- Real load milestones the loader reports. The counter may creep between them
-- so it never looks frozen, but it can never reach the next one on its own.
local MILESTONES = { 0, 32, 55, 95, 99 }

function M.next_milestone(value)
    for _, m in ipairs(MILESTONES) do
        if m > value then return m end
    end
    return 99
end

-- Asymptotic creep: after `waited` seconds at `target` the displayed goal
-- drifts toward, but stays 3+ points short of, the next real milestone.
-- At most 18 points of headroom, so a long stall reads as "slow", not "done".
function M.creep(target, waited, max_points)
    target = clamp(target or 0, 0, 99)
    local room = clamp(M.next_milestone(target) - target - 3, 0, 18)
    if max_points then room = math.min(room, math.max(0, max_points)) end
    local t = math.max(0, waited or 0)
    return target + room * 0.9 * (1 - math.exp(-t / 5))
end

-- A short network buffer is safe once playback has restarted and the VO shows
-- frame output. Keep the deeper fallback for slow starts and the live floor.
function M.frame_advancing(restarted, vf_fps, rendered_passes)
    local fps = tonumber(vf_fps) or 0
    if fps ~= fps then fps = 0 end
    return restarted == true and (fps > 0 or rendered_passes == true)
end

function M.network_buffer_ready(cache_seconds, duration, remaining, eof, advancing, target)
    local cache = tonumber(cache_seconds) or 0
    if cache ~= cache then cache = 0 end
    if eof == true then return true end
    local media_duration = tonumber(duration) or 0
    local time_remaining = tonumber(remaining) or 0
    if media_duration <= 0 then return cache >= 0.5 end
    if time_remaining <= 1.5 then return true end
    local minimum = advancing and (tonumber(target) or 0.30) or 1.5
    return cache >= minimum
end

-- Maps measured demuxer cache and renderer state onto the 55..95% interval.
-- The odometer eases toward this target; only a ready frame can advance to 99.
function M.buffer_progress(cache_seconds, target_seconds, video_configured, restarted, rendered_passes)
    local cache = tonumber(cache_seconds) or 0
    if cache ~= cache or cache < 0 then cache = 0 end
    local target = tonumber(target_seconds) or 0.30
    if target <= 0 then target = 0.30 end
    local fraction = clamp(cache / target, 0, 1)
    local progress = 55 + fraction * 30
    if video_configured == true then progress = progress + 3 end
    if restarted == true then progress = progress + 4 end
    if rendered_passes == true then progress = progress + 3 end
    return clamp(progress, 55, 95)
end

-- Counter chase: speed grows with the gap (big jumps catch up fast) but never
-- drops below `floor` points/s, so the last stretch still visibly ticks.
-- Never moves backwards and never overshoots the goal.
function M.progress_ease(shown, goal, dt, gain, max_speed)
    goal = math.max(shown, goal)
    local gap = goal - shown
    if gap <= 0 then return shown end
    local speed = clamp(gap * (gain or 2.4), 3, max_speed or 70)
    return math.min(goal, shown + speed * math.max(0, dt or 0))
end

-- Discrete odometer target: the ones column chases an integer, so a change is
-- one crisp roll that settles on the glyph instead of a continuous smear.
function M.odometer_target(value)
    return math.floor(clamp(value or 0, 0, 99) + 1e-6)
end

-- Tens column derived from the ones column's own spring position. The tens
-- carry during the final 9 -> 0 step of the ones roll, like a mechanical
-- odometer, so the display can never read "40" on the way from 49 to 50.
function M.tens_position(ones_pos)
    local base = math.floor(ones_pos / 10)
    return base + clamp01(ones_pos - base * 10 - 9)
end

-- Split a column's continuous position into the digit in view, the digit
-- rolling in behind it, and how far through the roll it is (may exceed
-- [0, 1) only by spring overshoot, which wraps into the next digit).
function M.column_split(pos)
    local base = math.floor(pos)
    return base % 10, (base + 1) % 10, pos - base
end

-- Display pacing. display-fps is nil/0 before the window exists and on some
-- VOs, and can be NaN; the loader paces its timer to the real refresh rate
-- but never outside 60..144 Hz so a 240 Hz panel does not flood overlay-add.
M.MIN_FPS, M.MAX_FPS, M.FALLBACK_FPS = 60, 144, 60
function M.refresh_rate(raw, max_fps)
    local fps = tonumber(raw)
    if not fps or fps ~= fps or fps <= 0 or fps == math.huge then return M.FALLBACK_FPS end
    local ceiling = clamp(tonumber(max_fps) or M.MAX_FPS, M.MIN_FPS, M.MAX_FPS)
    return clamp(fps, M.MIN_FPS, ceiling)
end

-- Wall-clock frame delta: never negative, never larger than max_dt, so a
-- stalled tick cannot launch a spring or skip an odometer roll.
function M.frame_dt(now, last, max_dt)
    return clamp((now or 0) - (last or 0), 0, max_dt or 0.05)
end

-- Half-up rounding to a whole pixel.
function M.round(value)
    return math.floor(value + 0.5)
end

-- Pixel snap with hysteresis. Plain rounding flips +-1 px whenever a value
-- hovers near a .5 boundary; here the emitted pixel only changes once the
-- value is more than `band` beyond the boundary, so a nearly-still badge
-- stays on one pixel instead of shimmering.
function M.snap(value, last, band)
    local px = M.round(value)
    if last ~= nil and px ~= last and math.abs(value - last) < 0.5 + (band or 0) then
        return last
    end
    return px
end

-- Deadband settle for a spring. Inside both bands the spring is pinned to its
-- target with zero velocity, so it stops exactly and never creeps or rings
-- by a sub-pixel amount. Returns position, velocity, settled.
function M.settle(position, velocity, target, pos_band, vel_band)
    if math.abs(position - target) <= pos_band and math.abs(velocity) <= vel_band then
        return target, 0, true
    end
    return position, velocity, false
end

-- Idle pointer path: precessing figure-8 with gentle asymmetric harmonic drift.
-- `span` is the short side of the window and t is seconds since the loader started.
function M.idle_path(t, cx, cy, span)
    local angle = t * 0.58
    local precession = math.sin(t * 0.13) * 0.23
    local tx = cx + span * 0.34 * math.sin(angle)
    tx = cx + (tx - cx) * math.cos(precession) + span * 0.042 * math.sin(angle * 0.5)
    local ty = cy + span * 0.21 * math.sin(angle * 2) + span * 0.026 * math.cos(angle * 0.5)
    return tx, ty
end

-- Maps raw loading-screen-status messages and mpv load flags to one of the
-- three Paper & Ink micro-stage labels: PROBING -> SYNTHESIZING -> BUFFERING.
function M.stage_label(raw_status, file_loaded, tracks_ready)
    local s = string.upper(tostring(raw_status or ""))
    if s:find("SYNTH", 1, true) or s:find("MASTER", 1, true) or s:find("PREWARM", 1, true) then
        return "SYNTHESIZING"
    end
    if s:find("BUFFER", 1, true) or s:find("CACHE", 1, true)
        or s:find("PLAY", 1, true) or s:find("READY", 1, true) then
        return "BUFFERING"
    end
    if s:find("PROB", 1, true) or s:find("SNIFF", 1, true)
        or s:find("FAILOVER", 1, true) or s:find("SEARCH", 1, true) then
        return "PROBING"
    end
    if file_loaded or tracks_ready then
        return "BUFFERING"
    end
    return "PROBING"
end

-- Same three stages, phrased for the window titlebar (UTF-8 ellipsis). The
-- loader no longer paints a canvas pill, so the progress text lives in the
-- title where it survives a black or missing first frame.
local STAGE_TITLES = {
    PROBING = "Probing\226\128\166",
    SYNTHESIZING = "Synthesizing\226\128\166",
    BUFFERING = "Buffering\226\128\166",
}

function M.stage_title(raw_status, file_loaded, tracks_ready)
    if raw_status == "TRYING BACKUP SOURCE" then return "Trying another source..." end
    if raw_status == "NO FALLBACK STREAMS" or raw_status == "NO WORKING STREAMS" then return "Return to browser" end
    local label = M.stage_label(raw_status, file_loaded, tracks_ready)
    return STAGE_TITLES[label] or "Probing\226\128\166"
end

return M
