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
local tier, target_progress, shown_progress = 0, 0, 0
local last_time, avg_tick, slow_since, fade_started = 0, 0, nil, nil
local stickers = {}
local draw_buffer = {}
local mouse_x, mouse_y, mouse_active, last_mouse_time = 0, 0, false, 0
local previous_mouse_x, previous_mouse_y = 0, 0
local cache_x, cache_y, spawn_x, spawn_y, spawn_cursor = 0, 0, 0, 0, 1
local TRAIL_LERP = 0.1
local TRAIL_THRESHOLD = 80
local badge_count, cadence = 12, 1 / 60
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
local SLOT_FILL = "969996"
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
local function slot_rect(out, x, y, w, h, color, alpha_hex)
    out[#out + 1] = string.format(
        "{\\an7\\pos(%d,%d)\\bord0\\shad0\\1c&H%s&\\alpha&H%s&\\p1}" ..
        "m 0 0 l %d 0 l %d %d l 0 %d l 0 0{\\p0}",
        x, y, color, alpha_hex, w, w, h, h)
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
    slot_rect(out, left, top, w, h, SLOT_FILL, alpha_hex)
    slot_rect(out, left, top, w, 1, DIGIT_DARK, alpha_hex)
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
    avg_tick = avg_tick == 0 and dt or avg_tick * 0.9 + dt * 0.1
    if now - started >= 8 and tier < 2 then
        tier, badge_count, cadence = 2, 4, 0.03
        if timer then timer:kill(); timer = mp.add_periodic_timer(cadence, function() tick(mp.get_time()) end) end
    end
    if tier < 3 and avg_tick > 0.028 then
        slow_since = slow_since or now
        if now - slow_since >= 0.5 and cadence ~= 0.03 then
            badge_count, cadence = math.min(badge_count, 4), 0.03
            if timer then timer:kill(); timer = mp.add_periodic_timer(cadence, function() tick(mp.get_time()) end) end
        end
    elseif tier < 3 and slow_since and now - slow_since > 5 then
        badge_count, cadence, slow_since = tier >= 2 and 4 or 12, tier >= 2 and 0.03 or 1 / 60, nil
        if timer then timer:kill(); timer = mp.add_periodic_timer(cadence, function() tick(mp.get_time()) end) end
    end
    if fade_started and now - fade_started >= REFERENCE_POP then cleanup(); return end

    local w, h = dimensions()
    local cx, cy, scale = center_and_scale()
    local cheap = tier >= 2 or now - started >= 8
    local count = tier >= 3 and 1 or (cheap and math.min(4, badge_count) or badge_count)
    -- At the lowest animation budget, keep one cursor-following sticker alive.
    local mouse = (not cheap or tier >= 3) and mp.get_property_native("mouse-pos") or nil
    local hover = mouse and mouse.hover == true
    if mouse and mouse.x and mouse.y then
        mouse_x, mouse_y = mouse.x, mouse.y
        local mouse_delta = math.abs(mouse_x - previous_mouse_x) + math.abs(mouse_y - previous_mouse_y)
        if mouse_delta > 1 then last_mouse_time = now end
        previous_mouse_x, previous_mouse_y = mouse_x, mouse_y
        -- Reference trail: cacheMousePos interpolates 0.1 toward the pointer
        -- every frame, and a new sticker spawns after 80 px of pointer travel.
        local blend = 1 - (1 - TRAIL_LERP) ^ (dt * 60)
        cache_x = cache_x == 0 and mouse_x or cache_x + (mouse_x - cache_x) * blend
        cache_y = cache_y == 0 and mouse_y or cache_y + (mouse_y - cache_y) * blend
        local dx, dy = mouse_x - spawn_x, mouse_y - spawn_y
        if math.sqrt(dx * dx + dy * dy) > TRAIL_THRESHOLD * scale then
            spawn_cursor = spawn_cursor % 12 + 1
            local next_badge = stickers[spawn_cursor]
            next_badge.x, next_badge.y = cache_x, cache_y
            next_badge.vx, next_badge.vy = 0, 0
            next_badge.angle = CORE.trail_rotation(spawn_cursor)
            spawn_x, spawn_y = mouse_x, mouse_y
        end
    end
    mouse_active = hover == true and now - last_mouse_time < 0.8
    local t = now - started
    local angle = t * 0.85 + 0.5
    local tx, ty
    if mouse_active then
        tx, ty = cache_x, cache_y
    else
        tx = cx + math.min(w, h) * 0.34 * math.sin(angle)
        ty = cy + math.min(w, h) * 0.14 * math.sin(angle * 2)
    end
    local head = stickers[1]
    -- Semi-implicit spring integration: stable under a clamped 50 ms time step.
    head.x, head.vx = CORE.spring(head.x, head.vx, tx, dt)
    head.y, head.vy = CORE.spring(head.y, head.vy, ty, dt)
    head.angle = CORE.trail_rotation(1)
    local gap = 27 * scale
    for i = 2, count do
        local prev = stickers[i - 1]
        local b = stickers[i]
        local dx, dy = b.x - prev.x, b.y - prev.y
        local dist = math.sqrt(dx * dx + dy * dy)
        local gx = dist > 0.001 and (prev.x + (dx / dist) * gap) or (prev.x - gap)
        local gy = dist > 0.001 and (prev.y + (dy / dist) * gap) or prev.y
        b.x, b.vx = CORE.spring(b.x, b.vx, gx, dt)
        b.y, b.vy = CORE.spring(b.y, b.vy, gy, dt)
        b.angle = CORE.trail_rotation(i)
    end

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
    tier = clamp(math.floor(mp.get_property_number("user-data/enhanced-mpv/tier", 0) or 0), 0, 3)
    badge_count, cadence = tier >= 3 and 1 or (tier >= 2 and 4 or 12),
        tier >= 3 and 0.1 or (tier >= 2 and 0.03 or 1 / 60)
    avg_tick, slow_since = 0, nil
    target_progress, shown_progress = restart and 4 or 0, 0
    dimensions()
    local cx, cy, scale = center_and_scale()
    local gap = 27 * scale
    previous_mouse_x, previous_mouse_y = 0, 0
    cache_x, cache_y, spawn_x, spawn_y, spawn_cursor = cx, cy, cx, cy, 1
    for i = 1, 12 do
        local b = stickers[i]
        b.x = cx + (6 - i) * gap
        b.y = cy + math.sin(i * 0.45) * 26 * scale
        b.vx, b.vy, b.angle = 0, 0, CORE.trail_rotation(i)
    end
    local function first_tick()
        if not visible then return end
        started, last_time = mp.get_time(), mp.get_time()
        max_visible_deadline = started + MAX_VISIBLE_SECONDS
        trace("overlay visible")
        timer = mp.add_periodic_timer(cadence, function() tick(mp.get_time()) end)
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
local function set_tier(value)
    local next_tier = clamp(math.floor(tonumber(value) or 0), 0, 3)
    if tier == next_tier then return end
    tier = next_tier
    badge_count, cadence = tier >= 3 and 1 or (tier >= 2 and 4 or 12),
        tier >= 3 and 0.1 or (tier >= 2 and 0.03 or 1 / 60)
    if visible and timer then
        timer:kill()
        timer = mp.add_periodic_timer(cadence, function() tick(mp.get_time()) end)
    end
end
mp.observe_property("user-data/enhanced-mpv/tier", "number", function(_, value) set_tier(value) end)
mp.register_script_message("enhanced-mpv-performance-tier", set_tier)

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
