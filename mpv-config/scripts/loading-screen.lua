-- Cold-launch loader. Geometry is built once; ticks update transforms and text only.
local mp = require("mp")
local msg = require("mp.msg")
local options = require("mp.options")
local opts = { max_visible = 20, end_file_grace = 1.5 }
options.read_options(opts, "loading_screen")

local function add_module_path(pattern)
    if type(pattern) ~= "string" or pattern == "" then return end
    local normalized = pattern:gsub("\\", "/")
    if not package.path:find(normalized, 1, true) then
        package.path = normalized .. ";" .. package.path
    end
end

local ok_expand, expanded = pcall(mp.command_native, { "expand-path", "~~/scripts/script-modules/?.lua" })
if ok_expand and type(expanded) == "string" and expanded ~= "" then
    add_module_path(expanded)
end
local config_dir = mp.get_property("config-dir") or ""
if config_dir ~= "" then
    add_module_path(config_dir .. "/scripts/script-modules/?.lua")
end
if type(mp.get_script_directory) == "function" then
    local script_dir = mp.get_script_directory() or ""
    if script_dir ~= "" then
        add_module_path(script_dir .. "/script-modules/?.lua")
    end
end

local ok_tokens, TOKENS = pcall(require, "design-tokens")
if not ok_tokens then
    msg.error("enhanced-mpv-loading: failed to load design-tokens: " .. tostring(TOKENS))
    return
end
local ok_core, CORE = pcall(require, "loading-screen-core")
if not ok_core then
    msg.error("enhanced-mpv-loading: failed to load loading-screen-core: " .. tostring(CORE))
    return
end
local ok_sticker, STICKER_ASSETS = pcall(require, "sticker-assets")
if not ok_sticker then
    -- The overlay must never block playback when a generated asset is absent.
    msg.warn("enhanced-mpv-loading: sticker assets unavailable: " .. tostring(STICKER_ASSETS))
    STICKER_ASSETS = {}
end
local sticker_paths = {}
for i, asset in ipairs(STICKER_ASSETS) do
    sticker_paths[i] = mp.find_config_file(asset.file)
    if not sticker_paths[i] then
        msg.warn("missing sticker asset: " .. asset.file .. " (re-run scripts/install.ps1)")
    end
end
local overlay_cache = {}

local overlay = mp.create_osd_overlay("ass-events")
pcall(function() overlay.z = 2000 end)
local timer, started, minimum_visible_until, max_visible_deadline
local arm_cold
local start_file_seen = false
local visible, cold_armed, tracks_ready, file_loaded = false, false, false, false
local current_frame_ready, playback_restarted, has_video_track = false, false, true
local playback_restart_at
local width, height = 1, 1
local target_progress, shown_progress = 0, 0
local last_time, fade_started = 0, nil
local stickers = {}
local draw_buffer = {}
local mouse_x, mouse_y, last_mouse_time = 0, 0, 0
local previous_mouse_x, previous_mouse_y = 0, 0
local cache_x, cache_y = 0, 0
local frame, trajectory = 0, {}
local TRAIL_LERP = 0.1
local TRAIL_THRESHOLD = 80
local TRAIL_CADENCE = 1 / 60
local TRAIL_HISTORY = 240
for i = 1, 12 do stickers[i] = {x=0,y=0,vx=0,vy=0,angle=0,asset=i} end

local function clamp(v, lo, hi) return math.max(lo, math.min(hi, v)) end
local function rgb_to_ass(hex)
    local r, g, b = hex:match("^#?(%x%x)(%x%x)(%x%x)$")
    return b .. g .. r
end
-- Loader-only surfaces stay local: TOKENS.ass.canvas is dark for other UI,
-- and changing that shared token must never paint the loader black.
-- Reference preloader: #EFF3F3 canvas, #AFB2AF counter squares/digits.
local CANVAS_HEX = "#EFF3F3"
local CANVAS_ASS = rgb_to_ass(CANVAS_HEX)
local COUNTER_HEX = "#AFB2AF"
local COUNTER_ASS = rgb_to_ass(COUNTER_HEX)
local COUNTER_FONT = "Goga"
local REFERENCE_STAGGER = 5 / 12
local REFERENCE_POP = 0.2
local DIGIT_LIT = COUNTER_ASS
local DIGIT_DARK = "8F928E"
local function set_progress(value)
    target_progress = math.max(target_progress, clamp(value, 0, 99))
end
local function trace(message)
    msg.info(string.format("enhanced-mpv-loading: t=%.2f %s", mp.get_time(), message))
end
-- Hard ceiling: a stuck demuxer, an unsupported VO or a filter that never
-- presents a frame must not keep the overlay forever. 20 s is long enough for
-- a cold remote start on slow links and short enough not to look hung.
local MAX_VISIBLE_SECONDS = clamp(tonumber(opts.max_visible) or 20, 2, 300)
local END_FILE_GRACE = clamp(tonumber(opts.end_file_grace) or 1.5, 0.1, 10)
local fallback_traced = false
local end_file_timer

-- Sticker overlays: exact pre-rendered BGRA bitmaps, ids 11..22.
-- Sticker 1 is leading and gets id 22 (top); sticker 12 gets id 11 (bottom).
local function render_sticker_overlays(badges, count)
    for i = 1, count do
        local id = 10 + (13 - i)
        local badge = badges[i]
        local cached = overlay_cache[id]
        if badge and sticker_paths[badge.asset] then
            local asset = STICKER_ASSETS[badge.asset]
            local x = math.floor(badge.x - asset.w / 2)
            local y = math.floor(badge.y - asset.h / 2)
            if not cached or cached.x ~= x or cached.y ~= y or cached.asset ~= badge.asset then
                mp.command_native({
                    name = "overlay-add", id = id, x = x, y = y,
                    file = sticker_paths[badge.asset], offset = 0, fmt = "bgra",
                    w = asset.w, h = asset.h, stride = asset.stride,
                })
                overlay_cache[id] = { x = x, y = y, asset = badge.asset }
            end
        elseif cached then
            mp.command_native({ name = "overlay-remove", id = id })
            overlay_cache[id] = nil
        end
    end
    for id = 11, 22 - count do
        if overlay_cache[id] then
            mp.command_native({ name = "overlay-remove", id = id })
            overlay_cache[id] = nil
        end
    end
end

local function vo_passes_count()
    local passes = mp.get_property_native("vo-passes")
    if type(passes) ~= "table" then return nil end
    local count = 0
    for _, list in pairs(passes) do
        if type(list) == "table" then count = count + #list end
    end
    -- An empty table means this VO does not report passes at all.
    if count == 0 and next(passes) == nil then return nil end
    return count
end
local function has_rendered_passes()
    local count = vo_passes_count()
    return count ~= nil and count >= 2
end
local function is_frame_truly_ready()
    local paused = mp.get_property_native("pause") == true
    local restarted = playback_restarted and playback_restart_at ~= nil
        and (mp.get_time() - playback_restart_at) >= 0.12
    if mp.get_property_native("core-idle") ~= false then
        -- --pause, prewarm entries and a user pause can leave core-idle true
        -- with a frame already on screen. Only bypass when playback restarted.
        if not (paused and restarted) then return false end
    end
    if mp.get_property_native("paused-for-cache") == true and not (paused and restarted) then return false end
    if mp.get_property_native("seeking") == true then return false end
    if mp.get_property_native("demuxer-via-network") == true then
        local eof = mp.get_property_native("eof-reached") == true
        local duration = mp.get_property_number("duration", 0) or 0
        local time_pos = mp.get_property_number("time-pos", 0) or 0
        local cache_dur = mp.get_property_number("demuxer-cache-duration", 0) or 0
        if not eof and (duration <= 0 or (duration - time_pos) > 1.5) and cache_dur < 1.0 then
            return false
        end
    end
    if file_loaded and tracks_ready and not has_video_track then
        return true
    end
    local w = mp.get_property_number("width", 0) or 0
    local h = mp.get_property_number("height", 0) or 0
    if w <= 0 or h <= 0 then return false end
    local params = mp.get_property_native("video-out-params")
    if type(params) ~= "table" then return false end
    local vf_fps = mp.get_property_number("estimated-vf-fps", 0) or 0
    if vf_fps > 0 then return true end
    local passes = vo_passes_count()
    if passes ~= nil then
        return restarted and has_rendered_passes()
    end
    -- VO does not expose vo-passes and estimated-vf-fps is 0. A settled
    -- playback-restart plus configured video-out-params is the strongest
    -- portable evidence available that the first frame was presented.
    if restarted then
        if not fallback_traced then
            fallback_traced = true
            trace("frame ready via playback-restart fallback (no vo-passes)")
        end
        return true
    end
    return false
end
local function frame_arrived()
    if not cold_armed or current_frame_ready then return end
    if not is_frame_truly_ready() then return end
    local w = mp.get_property_number("width", 0) or 0
    local h = mp.get_property_number("height", 0) or 0
    current_frame_ready = true
    trace("real frame ready " .. w .. "x" .. h)
    if visible and mp.get_time() >= (minimum_visible_until or 0) then
        set_progress(99)
        fade_started = mp.get_time()
    end
end
local function remove_overlay()
    if timer then timer:kill(); timer = nil end
    for id = 11, 22 do
        mp.command_native({ name = "overlay-remove", id = id })
    end
    for k in pairs(overlay_cache) do overlay_cache[k] = nil end
    overlay.data = ""
    overlay:remove()
    visible = false
    cold_armed, fade_started = false, nil
end
local function cleanup()
    if visible then trace("overlay removed") end
    if end_file_timer then end_file_timer:kill(); end_file_timer = nil end
    remove_overlay()
    started, last_time, minimum_visible_until, max_visible_deadline = nil, 0, nil, nil
    playback_restart_at, fallback_traced = nil, false
    target_progress, shown_progress = 0, 0
    tracks_ready, file_loaded, current_frame_ready = false, false, false
    playback_restarted, has_video_track = false, true
end
local function on_end_file(event)
    -- Replacing a paused prewarm item or a fast 403/404 emits end-file during a
    -- launch. Keep the launch overlay armed across those failures; it clears on
    -- the first real frame, so a rapid error never leaves a black window.
    if cold_armed then
        file_loaded, tracks_ready, current_frame_ready = false, false, false
        playback_restarted, has_video_track, playback_restart_at = false, true, nil
        if not visible then arm_cold(false) end
        -- A terminal end-file (eof/error/stop) with no failover must not leave
        -- the loader up. Give the launcher a short grace to start a replacement.
        local reason = type(event) == "table" and event.reason or nil
        if reason == "eof" or reason == "error" or reason == "stop" or reason == "quit" then
            if end_file_timer then end_file_timer:kill() end
            end_file_timer = mp.add_timeout(END_FILE_GRACE, function()
                end_file_timer = nil
                if cold_armed and not fade_started then
                    trace("terminal end-file (" .. tostring(reason) .. ") without failover")
                    fade_started = mp.get_time()
                end
            end)
        end
        return
    end
    cleanup()
end
local function dimensions()
    local w, h = mp.get_osd_size()
    if w and h and w > 0 and h > 0 then width, height = w, h end
    return width, height
end
local function center_and_scale()
    local cx, cy = width * 0.5, height * 0.5
    local scale = math.min(width / 1000, height / 760)
    return cx, cy, math.max(0.45, scale)
end
-- v1.2.0 trail history: the head samples one point per frame into a bounded
-- ring; each follower reads the point (i-1)*4 frames behind the head.
local function push_trajectory(x, y)
    trajectory[#trajectory + 1] = { x = x, y = y, frame = frame }
    if #trajectory > TRAIL_HISTORY then table.remove(trajectory, 1) end
end
local function by_delay(delay)
    local target = frame - delay
    for i = #trajectory, 1, -1 do
        if trajectory[i].frame <= target then return trajectory[i] end
    end
    return trajectory[1]
end
local function digit_event(out, x, y, digit, color, band, fs, alpha_hex)
    out[#out + 1] = string.format(
        "{\\an5\\pos(%d,%d)\\bord0\\shad0\\clip(%d,%d,%d,%d)" ..
        "\\1c&H%s&\\alpha&H%s&\\fn%s\\fs%d}%d",
        x, y, band[1], band[2], band[3], band[4], color, alpha_hex, COUNTER_FONT, fs, digit)
end
local function digit_column(out, value, place, x, y, scale, alpha_hex)
    local h = math.floor(165 * scale)
    local w = math.floor(h * 0.76)
    local curr, next_d, frac = CORE.odometer_roll(value, place)
    frac = CORE.digit_offset(frac)
    local left, top = math.floor(x - w * 0.5), math.floor(y - h * 0.5)
    local right, bottom = left + w, top + h
    local mid = math.floor((top + bottom) * 0.5)
    -- No recessed slot: the two clipped digit bands paint straight onto the canvas.
    local strips = {
        {DIGIT_DARK, {left, top, right, mid}},
        {DIGIT_LIT, {left, mid, right, bottom}},
    }
    for _, strip in ipairs(strips) do
        local color, band = strip[1], strip[2]
        digit_event(out, math.floor(x), math.floor(y - frac * h), curr, color, band, h, alpha_hex)
        if frac > 0.005 then
            digit_event(out, math.floor(x), math.floor(y + (1 - frac) * h), next_d, color, band, h, alpha_hex)
        end
    end
end
local function draw_digit(out, scale, alpha_hex)
    -- Two individually clipped columns form a rolling 00..99 odometer (no % symbol).
    local shown = clamp(shown_progress, 0, 99)
    local right, base_y = width - 86 * scale, height - 104 * scale
    local step_x = 96 * scale
    for place = 1, 0, -1 do
        local x = right - (1 - place) * step_x
        digit_column(out, shown, place, x, base_y, scale, alpha_hex)
    end
end
local function tick(now)
    if not visible then return end
    if not started then return end
    frame_arrived()
    if not fade_started and max_visible_deadline and now >= max_visible_deadline then
        trace("ceiling " .. MAX_VISIBLE_SECONDS .. "s reached without a ready frame")
        fade_started = now
    end
    local dt = clamp(now - last_time, 0, 0.05)
    last_time = now
    if current_frame_ready and not fade_started and now >= (minimum_visible_until or 0) then
        set_progress(99)
        fade_started = now
    end
    -- The reference trail is a 12-sticker, 60 FPS effect. Reducing the count
    -- or cadence under load collapses the stickers onto one coordinate, so the
    -- timer stays at TRAIL_CADENCE and every sticker stays in the chain.
    if fade_started and now - fade_started >= REFERENCE_POP then cleanup(); return end

    local w, h = dimensions()
    local cx, cy, scale = center_and_scale()
    local count = #stickers
    -- Poll the real pointer every frame. v1.2.0 treats the head as idle when
    -- the pointer leaves the window or has not moved for 0.8 s; then it follows
    -- a precessing figure eight instead of the cursor.
    local mouse = mp.get_property_native("mouse-pos")
    local hover = mouse and mouse.hover == true
    if mouse and mouse.x and mouse.y then
        mouse_x, mouse_y = mouse.x, mouse.y
        local mouse_delta = math.abs(mouse_x - previous_mouse_x) + math.abs(mouse_y - previous_mouse_y)
        if hover and mouse_delta > 0.7 then last_mouse_time = now end
        previous_mouse_x, previous_mouse_y = mouse_x, mouse_y
        cache_x = cache_x == 0 and mouse_x or cache_x + (mouse_x - cache_x) * TRAIL_LERP
        cache_y = cache_y == 0 and mouse_y or cache_y + (mouse_y - cache_y) * TRAIL_LERP
    end
    local idle = not hover or now - last_mouse_time > 0.8
    local t = now - started
    local angle = t * 0.58
    local precession = math.sin(t * 0.13) * 0.23
    local tx = cx + math.min(w, h) * 0.34 * math.sin(angle)
    tx = cx + (tx - cx) * math.cos(precession) + math.min(w, h) * 0.042 * math.sin(angle * 0.5)
    local ty = cy + math.min(w, h) * 0.21 * math.sin(angle * 2) +
        math.min(w, h) * 0.026 * math.cos(angle * 0.5)
    if not idle then tx, ty = cache_x, cache_y end

    -- v1.2.0 head integration: accel 0.16, damping 0.72, one step per frame.
    local head = stickers[1]
    local ax, ay = (tx - head.x) * 0.16, (ty - head.y) * 0.16
    head.vx, head.vy = (head.vx + ax) * 0.72, (head.vy + ay) * 0.72
    head.x, head.y = head.x + head.vx, head.y + head.vy
    frame = frame + 1
    push_trajectory(head.x, head.y)

    -- Followers use a delayed history sample; at speed > 8 they walk back
    -- until the sample is 34..54 px (v1.2.0's window) from the previous badge.
    local speed = math.sqrt(head.vx * head.vx + head.vy * head.vy)
    for i = 2, count do
        local delay = (i - 1) * 4
        local point = by_delay(delay)
        if speed > 8 then
            local desired = clamp(speed * 4, TRAIL_THRESHOLD * 0.425, TRAIL_THRESHOLD * 0.675)
            local idx = #trajectory - delay
            local prev = stickers[i - 1]
            while idx > 1 do
                local p = trajectory[idx]
                if math.sqrt((p.x - prev.x)^2 + (p.y - prev.y)^2) >= desired then
                    point = p
                    break
                end
                idx = idx - 1
            end
        end
        local b = stickers[i]
        b.vx, b.vy = (b.vx + (point.x - b.x) * 0.34) * 0.58, (b.vy + (point.y - b.y) * 0.34) * 0.58
        b.x, b.y = b.x + b.vx, b.y + b.vy
    end
    for i = 1, count do stickers[i].angle = CORE.trail_rotation(i) end

    -- Real milestones only; progress eases monotonically and never invents completion.
    if file_loaded then set_progress(32) end
    if tracks_ready then set_progress(55) end
    local cache = mp.get_property_number("demuxer-cache-duration", 0) or 0
    if file_loaded and cache >= 2 then set_progress(78) end
    shown_progress = clamp(CORE.progress(shown_progress, target_progress, dt), 0, 99)
    if current_frame_ready then shown_progress = 99 end

    local alpha = fade_started and math.floor(clamp((now - fade_started) / REFERENCE_POP, 0, 1) * 255) or 0
    local alpha_hex = string.format("%02X", alpha)
    local out = draw_buffer
    for i = #out, 1, -1 do out[i] = nil end
    local back = CANVAS_ASS
    -- ASS alpha is hex: %02X keeps 00 (opaque) while loading so the warm
    -- off-white canvas is actually painted, and fades to FF on first frame.
    out[#out + 1] = "{\\an7\\pos(0,0)\\bord0\\shad0\\1c&H" .. back ..
        "&\\alpha&H" .. alpha_hex .. "&\\p1}m 0 0 l " .. w .. " 0 l " .. w .. " " .. h ..
        " l 0 " .. h .. " l 0 0{\\p0}"
    local staged = math.min(count, math.max(1, math.floor((now - started) / REFERENCE_STAGGER) + 1))
    render_sticker_overlays(stickers, staged)
    draw_digit(out, scale, alpha_hex)
    overlay.res_x, overlay.res_y, overlay.data = w, h, table.concat(out, "\n")
    pcall(function() overlay.z = 2000 end)
    overlay:update()
end

arm_cold = function(restart)
    cold_armed = true
    if visible and timer and not restart then return end
    if visible and restart then
        file_loaded, tracks_ready, current_frame_ready = false, false, false
        playback_restarted, has_video_track, fade_started = false, true, nil
        playback_restart_at, fallback_traced = nil, false
        minimum_visible_until = mp.get_time() + 0.240
        max_visible_deadline = mp.get_time() + MAX_VISIBLE_SECONDS
        target_progress = math.max(target_progress, 4)
        return
    end
    cleanup()
    cold_armed, visible = true, true
    minimum_visible_until = mp.get_time() + 0.240
    trace("armed; minimum 240ms")
    target_progress, shown_progress = restart and 4 or 0, 0
    dimensions()
    local cx, cy = center_and_scale()
    previous_mouse_x, previous_mouse_y, last_mouse_time = 0, 0, 0
    cache_x, cache_y = cx, cy
    -- v1.2.0 starts every badge at the screen centre with a centre-only history.
    frame, trajectory = 0, { { x = cx, y = cy, frame = 0 } }
    for i = 1, 12 do
        local b = stickers[i]
        b.x, b.y, b.vx, b.vy = cx, cy, 0, 0
        b.angle = CORE.trail_rotation(i)
    end
    local function first_tick()
        if not visible then return end
        started, last_time = mp.get_time(), mp.get_time()
        max_visible_deadline = started + MAX_VISIBLE_SECONDS
        trace("overlay visible")
        timer = mp.add_periodic_timer(TRAIL_CADENCE, function() tick(mp.get_time()) end)
        tick(started)
    end
    timer = mp.add_timeout(0.001, first_tick)
end

mp.register_event("start-file", function()
    start_file_seen = true
    if end_file_timer then end_file_timer:kill(); end_file_timer = nil end
    file_loaded, tracks_ready, current_frame_ready = false, false, false
    playback_restarted, has_video_track = false, true
    playback_restart_at, fallback_traced = nil, false
    -- start-file fires before mpv waits for network data or a --start seek.
    -- Arm here so a fresh CLI launch and an IPC replacement both draw while
    -- the window is visible but no video frame exists yet.
    arm_cold(true)
end)
mp.register_event("file-loaded", function()
    file_loaded = true
    set_progress(32)
end)
mp.observe_property("track-list", "native", function(_, value)
    if type(value) == "table" and #value > 0 then
        local video_found = false
        for _, tr in ipairs(value) do
            if type(tr) == "table" and tr.type == "video" then
                video_found = true
                break
            end
        end
        has_video_track = video_found
        tracks_ready = true
        set_progress(55)
    end
end)
mp.register_event("playback-restart", function()
    playback_restarted = true
    playback_restart_at = mp.get_time()
    frame_arrived()
end)
mp.observe_property("vo-configured", "bool", function(_, value)
    -- A first VO configure after an error can arrive without playback-restart.
    if value then frame_arrived() end
end)
mp.observe_property("paused-for-cache", "bool", function(_, value)
    if value == false then frame_arrived() end
end)
mp.observe_property("seeking", "bool", function(_, value)
    if value == false then frame_arrived() end
end)
mp.observe_property("demuxer-cache-duration", "number", function(_, value)
    if (tonumber(value) or 0) >= 1.0 then frame_arrived() end
end)
mp.register_event("end-file", on_end_file)
mp.register_event("shutdown", cleanup)

-- Hosts may arm early too; start-file is the reliable cold and reuse fallback.
mp.register_script_message("enhanced-mpv-loading", function() arm_cold(true) end)
mp.register_script_message("enhanced-mpv-focus", function() end)

-- A thin-host cold launch passes --force-window=immediate, so the window exists
-- before start-file or any frame. Arm here too so idle and fast-failing launches
-- paint the warm canvas instead of showing a black window.
local forced_window = (mp.get_property("force-window", "") or "") == "immediate"
local init_width = mp.get_property_number("width", 0) or 0
if forced_window or init_width <= 0 then
    arm_cold(false)
    if not forced_window then
        -- Idle mpv with no file never emits start-file; stop the animation then.
        mp.add_timeout(5, function()
            if not start_file_seen then cleanup() end
        end)
    end
end
