-- Cold-launch loader. Geometry is built once; ticks update transforms and text only.
local mp = require("mp")
local config_dir = mp.get_property("config-dir") or ""
package.path = config_dir:gsub("\\", "/") .. "/scripts/script-modules/?.lua;" .. package.path
local TOKENS = require("design-tokens")
local CORE = require("loading-screen-core")

local overlay = mp.create_osd_overlay("ass-events")
local timer, started, minimum_visible_until
local visible, cold_armed, tracks_ready, file_loaded = false, false, false, false
local current_frame_ready, width, height = false, 1, 1
local tier, target_progress, shown_progress = 0, 0, 0
local last_time, avg_tick, slow_since, fade_started = 0, 0, nil, nil
local stickers, trail = {}, {}
local trail_index, trail_count = 0, 0
local draw_buffer = {}
local mouse_x, mouse_y, mouse_active, last_mouse_time = 0, 0, false, 0
local previous_mouse_x, previous_mouse_y = 0, 0
local badge_count, cadence = 8, 1 / 60
local TAU = math.pi * 2
for i = 1, 8 do stickers[i] = {x=0,y=0,vx=0,vy=0,angle=0} end
for i = 1, 24 do trail[i] = {x=0,y=0} end

local function clamp(v, lo, hi) return math.max(lo, math.min(hi, v)) end
local function rgb_to_ass(hex)
    local r, g, b = hex:match("^#?(%x%x)(%x%x)(%x%x)$")
    return b .. g .. r
end
local function text_event(x, y, align, size, color, alpha, value, extra)
    return "{\\fn" .. TOKENS.font.ass .. "\\an" .. align .. "\\pos(" .. x .. "," .. y .. ")\\fs" .. size ..
        "\\bord0\\shad0\\1c&H" .. rgb_to_ass(color) .. "&\\alpha&H" .. alpha .. "&" ..
        (extra or "") .. "}" .. value
end
local function path(points, close)
    local parts = {"m " .. points[1][1] .. " " .. points[1][2]}
    for i = 2, #points do parts[#parts + 1] = " l " .. points[i][1] .. " " .. points[i][2] end
    if close then parts[#parts + 1] = " l " .. points[1][1] .. " " .. points[1][2] end
    return table.concat(parts)
end
local function circle(cx, cy, r)
    local k = math.floor(r * 0.5523)
    return string.format("m %d %d b %d %d %d %d %d %d %d %d %d %d %d %d %d %d %d %d %d %d %d %d %d %d c",
        cx+r,cy, cx+r,cy+k,cx+k,cy+r,cx,cy+r, cx-k,cy+r,cx-r,cy+k,cx-r,cy,
        cx-r,cy-k,cx-k,cy-r,cx,cy-r,cx+k,cy-r,cx+r,cy-k,cx+r,cy)
end
local function burst(ro, ri, count)
    local pts = {}
    for n = 0, count * 2 - 1 do
        local a, r = n * math.pi / count, n % 2 == 0 and ro or ri
        pts[#pts + 1] = { math.floor(math.cos(a) * r), math.floor(math.sin(a) * r) }
    end
    return path(pts, true)
end

local function sticker_shape(i)
    if i == 1 then
        return {{"#A3E635",circle(0,0,38)}, {"#FFFFFF",circle(-13,-3,11)}, {"#FFFFFF",circle(13,-3,11)},
            {"#111318",circle(-13,-3,4)}, {"#111318",circle(13,-3,4)},
            {"#111318",path({{-17,15},{-12,19},{-5,22},{0,23},{5,22},{12,19},{17,15},
                {16,20},{10,24},{0,26},{-10,24},{-16,20}},true)}}
    elseif i == 2 then
        local p = {}
        for n = 0, 5 do
            local a = n * TAU / 6
            p[#p + 1] = {"#A855F7", circle(math.floor(math.cos(a) * 21),
                math.floor(math.sin(a) * 21), 13)}
        end
        p[#p+1]={"#FEF08A",circle(0,0,9)}; return p
    elseif i == 3 then
        return {{"#F472B6",circle(0,0,37)}, {"#FFFFFF",circle(-12,-8,5)}, {"#FFFFFF",circle(12,-8,5)},
            {"#111318",path({{-18,7},{-12,15},{-6,19},{0,20},{6,19},{12,15},{18,7},
                {16,15},{10,21},{0,24},{-10,21},{-16,15}},true)}}
    elseif i == 4 then
        return {{"#EF4444",circle(0,0,38)}, {"#FDE047",circle(0,0,28)},
            {"#EF4444",circle(0,0,18)}, {"#FDE047",circle(0,0,8)}}
    elseif i == 5 then
        return {{"#FB923C",burst(39,28,16)}, {"#FEF08A",burst(28,19,16)}, {"#FB923C",circle(0,0,12)}}
    elseif i == 6 then
        return {{"#3B82F6",path({{0,-35},{31,-18},{31,18},{0,36},{-31,18},{-31,-18}},true)},
            {"#60A5FA",path({{0,-35},{0,0},{-31,-18}},true)}, {"#3B82F6",path({{0,-35},{31,-18},{0,0}},true)},
            {"#2563EB",path({{-31,-18},{0,0},{0,36},{-31,18}},true)}}
    elseif i == 7 then
        return {{"#67E8F9",path({{-34,-20},{24,-28},{34,18},{-24,27}},true)}, {"#BEF264",circle(-22,-8,4)}}
    end
    return {{"#A3E635",burst(37,25,12)}, {"#FFFFFF",circle(0,0,12)}, {"#F472B6",circle(0,0,5)}}
end

-- Cache all vector drawing strings and ASS color tags at module load.
local GEOMETRY = {}
for i = 1, 8 do
    local parts = {{"#" .. TOKENS.rgb.text, circle(0,0,40), true}}
    for _, shape in ipairs(sticker_shape(i)) do parts[#parts + 1] = {shape[1], shape[2], false} end
    parts[#parts + 1] = {"#" .. TOKENS.rgb.outline, circle(0,0,40), true}
    local cached = {}
    for n, shape in ipairs(parts) do
        cached[n] = { color = rgb_to_ass(shape[1]), drawing = shape[2], outline = shape[3] }
    end
    GEOMETRY[i] = cached
end
local DIGITS = {}
for n = 0, 19 do DIGITS[n + 1] = tostring(n % 10) end
local DIGITS_TEXT = table.concat(DIGITS, "\\N")

local function set_progress(value)
    target_progress = math.max(target_progress, clamp(value, 0, 100))
end
local function frame_arrived()
    if not cold_armed or current_frame_ready then return end
    local w = mp.get_property_number("width", 0) or 0
    local h = mp.get_property_number("height", 0) or 0
    if w <= 0 or h <= 0 or mp.get_property_native("core-idle") ~= false then return end
    current_frame_ready = true
    if visible and mp.get_time() >= (minimum_visible_until or 0) then
        set_progress(100)
        fade_started = mp.get_time()
    end
end
local function remove_overlay()
    if timer then timer:kill(); timer = nil end
    overlay.data = ""
    overlay:remove()
    visible = false
    cold_armed, fade_started = false, nil
end
local function cleanup()
    remove_overlay()
    started, last_time, minimum_visible_until = nil, 0, nil
    target_progress, shown_progress = 0, 0
    tracks_ready, file_loaded, current_frame_ready = false, false, false
    trail_index, trail_count = 0, 0
    for i = 1, #trail do trail[i].x, trail[i].y = 0, 0 end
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
local function digit_column(value, place, x, y, scale, alpha)
    local h = math.floor(66 * scale)
    local _, offset = CORE.digit_offset(value, place, h)
    offset = math.floor(offset)
    local column = DIGITS_TEXT
    local left, top = math.floor(x - h * 0.24), math.floor(y - h * 0.45)
    local right, bottom = math.floor(x + h * 0.34), math.floor(y + h * 0.55)
    return "{\\an5\\pos(" .. math.floor(x) .. "," .. math.floor(y - offset) .. ")\\clip(" ..
        left .. "," .. top .. "," .. right .. "," .. bottom .. ")\\fs" .. h ..
        "\\fn" .. TOKENS.font.ass .. "\\bord0\\shad0\\1c&H" .. TOKENS.ass.accent ..
        "&\\alpha&H" .. alpha .. "&\\b1}" .. column
end
local function draw_digit(out, scale, alpha)
    -- Three individually clipped columns form a rolling 000..100 odometer.
    local shown = shown_progress
    local right, base_y = width - 34 * scale, height - 46 * scale
    for place = 2, 0, -1 do
        local x = right - (2 - place) * 38 * scale
        out[#out + 1] = digit_column(shown, place, x, base_y, scale, alpha)
    end
    out[#out + 1] = text_event(math.floor(right + 8 * scale), math.floor(base_y), 3,
        math.floor(17 * scale), "#" .. TOKENS.rgb.muted, alpha, "%", "\\b1")
end
local function draw_sticker(out, badge, index, scale, alpha, time)
    local pop_t = clamp((time - started - (index - 1) * 0.035) / 0.18, 0, 1)
    local pop = pop_t < 0.65 and pop_t / 0.65 * 1.15 or 1.15 - (pop_t - 0.65) / 0.35 * 0.15
    local exit_delay = (8 - index) * 0.012
    local exit = fade_started and clamp(1 - (time - fade_started - exit_delay) / 0.12, 0, 1) or 1
    local size = math.floor(100 * scale * pop * exit)
    local angle = badge.angle + math.sin(time * 4 - index) * 1.5
    local x, y = math.floor(badge.x), math.floor(badge.y)
    local transform = string.format("\\frz%.1f\\fscx%d\\fscy%d", angle, size, size)
    for _, shape in ipairs(GEOMETRY[index]) do
        local tags = "\\an7\\pos(" .. x .. "," .. y .. ")\\bord" .. (shape.outline and "2" or "1") ..
            "\\shad0\\1c&H" .. shape.color .. "&\\alpha&H" .. alpha .. "&" .. transform .. "\\p1"
        out[#out + 1] = "{" .. tags .. "}" .. shape.drawing .. "{\\p0}"
    end
end

local function tick(now)
    if not visible then return end
    if not started then return end
    if now - started >= 30 then cleanup(); return end
    frame_arrived()
    local dt = clamp(now - last_time, 0, 0.05)
    last_time = now
    if current_frame_ready and not fade_started and now >= (minimum_visible_until or 0) then
        set_progress(100)
        fade_started = now
    end
    avg_tick = avg_tick == 0 and dt or avg_tick * 0.9 + dt * 0.1
    if now - started >= 8 and tier < 2 then
        tier, badge_count, cadence = 2, 4, 0.03
        if timer then timer:kill(); timer = mp.add_periodic_timer(cadence, function() tick(mp.get_time()) end) end
    end
    if avg_tick > 0.028 then
        slow_since = slow_since or now
        if now - slow_since >= 0.5 and cadence ~= 0.03 then
            badge_count, cadence = math.min(badge_count, 4), 0.03
            if timer then timer:kill(); timer = mp.add_periodic_timer(cadence, function() tick(mp.get_time()) end) end
        end
    elseif slow_since and now - slow_since > 5 then
        badge_count, cadence, slow_since = tier >= 2 and 4 or 8, tier >= 2 and 0.03 or 1 / 60, nil
        if timer then timer:kill(); timer = mp.add_periodic_timer(cadence, function() tick(mp.get_time()) end) end
    end
    if tier >= 3 then cleanup(); return end
    if fade_started and now - fade_started >= 0.15 then cleanup(); return end

    local w, h = dimensions()
    local cx, cy, scale = center_and_scale()
    local cheap = tier >= 2 or now - started >= 8
    local count = cheap and math.min(4, badge_count) or badge_count
    local mouse = not cheap and mp.get_property_native("mouse-pos") or nil
    local hover = mouse and mouse.hover == true
    if mouse and mouse.x and mouse.y then
        mouse_x, mouse_y = mouse.x, mouse.y
        local mouse_delta = math.abs(mouse_x - previous_mouse_x) + math.abs(mouse_y - previous_mouse_y)
        if mouse_delta > 1 then last_mouse_time = now end
        previous_mouse_x, previous_mouse_y = mouse_x, mouse_y
    end
    mouse_active = hover == true and now - last_mouse_time < 0.8
    local t = now - started
    local angle = t * 0.58
    local tx, ty
    if mouse_active then
        tx, ty = mouse_x, mouse_y
    else
        tx = cx + math.min(w, h) * 0.30 * math.sin(angle)
        ty = cy + math.min(w, h) * 0.22 * math.sin(angle * 2)
    end
    local head = stickers[1]
    -- Semi-implicit spring integration: stable under a clamped 50 ms time step.
    head.x, head.vx = CORE.spring(head.x, head.vx, tx, dt)
    head.y, head.vy = CORE.spring(head.y, head.vy, ty, dt)
    trail_index = trail_index % 24 + 1
    local trail_point = trail[trail_index] or {}
    trail_point.x, trail_point.y = head.x, head.y
    trail[trail_index] = trail_point
    trail_count = math.min(trail_count + 1, 24)
    local spread = mouse_active and 42 or 28
    for i = 2, count do
        local lag = ((trail_index - (i - 1) * 2 - 1) % 24) + 1
        local target = trail_count > (i - 1) * 2 and trail[lag] or head
        local b = stickers[i]
        b.x, b.vx = CORE.spring(b.x, b.vx, target.x, dt)
        b.y, b.vy = CORE.spring(b.y, b.vy, target.y, dt)
        b.angle = math.deg(math.atan(b.vy, b.vx))
        b.x = b.x + math.cos(angle + i) * spread * dt
    end
    head.angle = math.deg(math.atan(head.vy, head.vx))

    -- Real milestones only; progress eases monotonically and never invents completion.
    if file_loaded then set_progress(32) end
    if tracks_ready then set_progress(55) end
    local cache = mp.get_property_number("demuxer-cache-duration", 0) or 0
    if file_loaded and cache >= 2 then set_progress(78) end
    shown_progress = CORE.progress(shown_progress, target_progress, dt)
    if current_frame_ready then shown_progress = 100 end

    local alpha = fade_started and math.floor(clamp((now - fade_started) / 0.15, 0, 1) * 255) or 0
    local out = draw_buffer
    for i = #out, 1, -1 do out[i] = nil end
    local back = TOKENS.ass.canvas
    out[#out + 1] = "{\\an7\\pos(0,0)\\bord0\\shad0\\1c&H" .. back ..
        "&\\alpha&HFF&\\p1}m 0 0 l " .. w .. " 0 l " .. w .. " " .. h ..
        " l 0 " .. h .. " l 0 0{\\p0}"
    for i = count, 1, -1 do draw_sticker(out, stickers[i] or head, i, scale, alpha, now) end
    draw_digit(out, scale, alpha)
    local label = now - started >= 8 and "Taking longer than usual" or "Preparing video"
    out[#out + 1] = text_event(math.floor(cx), math.floor(cy + h * 0.27), 2,
        math.floor((cheap and 17 or 14) * scale), "#" .. TOKENS.rgb.textSecondary, alpha, label, "")
    overlay.res_x, overlay.res_y, overlay.data = w, h, table.concat(out, "\\N")
    overlay:update()
end

local function arm_cold(restart)
    minimum_visible_until = mp.get_time() + 0.240
    cold_armed = true
    if visible and timer and not restart then return end
    cleanup()
    cold_armed, visible = true, true
    tier = clamp(math.floor(mp.get_property_number("user-data/enhanced-mpv/tier", 0) or 0), 0, 3)
    badge_count, cadence = tier >= 2 and 4 or 8, tier >= 2 and 0.03 or 1 / 60
    avg_tick, slow_since = 0, nil
    target_progress, shown_progress = restart and 4 or 0, 0
    dimensions()
    local cx, cy = center_and_scale()
    previous_mouse_x, previous_mouse_y = 0, 0
    for i = 1, 8 do
        local b = stickers[i]
        b.x, b.y, b.vx, b.vy, b.angle = cx, cy, 0, 0, 0
    end
    local function first_tick()
        if not visible then return end
        started, last_time = mp.get_time(), mp.get_time()
        timer = mp.add_periodic_timer(cadence, function() tick(mp.get_time()) end)
        tick(started)
    end
    timer = mp.add_timeout(0.016, first_tick)
end

mp.register_event("start-file", function()
    file_loaded, tracks_ready, current_frame_ready = false, false, false
    if cold_armed then
        arm_cold(true)
    else
        cleanup()
    end
end)
mp.register_event("file-loaded", function()
    file_loaded = true
    set_progress(32)
end)
mp.observe_property("track-list", "native", function(_, value)
    if type(value) == "table" and #value > 0 then tracks_ready = true; set_progress(55) end
end)
mp.register_event("playback-restart", frame_arrived)
mp.register_event("end-file", cleanup)
mp.register_event("shutdown", cleanup)

-- Only cold launch explicitly arms the loader; the hot focus message is a no-op.
mp.register_script_message("enhanced-mpv-loading", function() arm_cold(true) end)
mp.register_script_message("enhanced-mpv-focus", function() end)
local function set_tier(value)
    local next_tier = clamp(math.floor(tonumber(value) or 0), 0, 3)
    if tier == next_tier then return end
    tier = next_tier
    badge_count, cadence = tier >= 2 and 4 or 8, tier >= 2 and 0.03 or 1 / 60
    if visible and timer then
        timer:kill()
        timer = mp.add_periodic_timer(cadence, function() tick(mp.get_time()) end)
    end
    if visible and tier >= 3 then cleanup() end
end
mp.observe_property("user-data/enhanced-mpv/tier", "number", function(_, value) set_tier(value) end)
mp.register_script_message("enhanced-mpv-performance-tier", set_tier)
