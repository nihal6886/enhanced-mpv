-- Cold-launch loader. Geometry is built once; ticks update transforms and text only.
local mp = require("mp")
local msg = require("mp.msg")
local module_pattern
local ok, expanded = pcall(mp.command_native, { "expand-path", "~~/scripts/script-modules/?.lua" })
if ok and type(expanded) == "string" and expanded ~= "" then
    module_pattern = expanded:gsub("\\", "/")
else
    local config_dir = mp.get_property("config-dir") or ""
    module_pattern = config_dir:gsub("\\", "/") .. "/scripts/script-modules/?.lua"
end
package.path = module_pattern .. ";" .. package.path
local TOKENS = require("design-tokens")
local CORE = require("loading-screen-core")

local overlay = mp.create_osd_overlay("ass-events")
local timer, started, minimum_visible_until
local arm_cold
local start_file_seen = false
local visible, cold_armed, tracks_ready, file_loaded = false, false, false, false
local current_frame_ready, width, height = false, 1, 1
local tier, target_progress, shown_progress = 0, 0, 0
local last_time, avg_tick, slow_since, fade_started = 0, 0, nil, nil
local stickers, trail = {}, {}
local trail_index, trail_count = 0, 0
local draw_buffer = {}
local mouse_x, mouse_y, mouse_active, last_mouse_time = 0, 0, false, 0
local previous_mouse_x, previous_mouse_y = 0, 0
local badge_count, cadence = 12, 1 / 60
local TAU = math.pi * 2
for i = 1, 12 do stickers[i] = {x=0,y=0,vx=0,vy=0,angle=0} end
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
local function ellipse(cx, cy, rx, ry)
    local points = {}
    for n = 0, 23 do
        local angle = n * TAU / 24
        points[#points + 1] = {cx + math.floor(math.cos(angle) * rx), cy + math.floor(math.sin(angle) * ry)}
    end
    return path(points, true)
end
local function burst(ro, ri, count, phase)
    local pts = {}
    for n = 0, count * 2 - 1 do
        local a, r = n * math.pi / count + (phase or 0), n % 2 == 0 and ro or ri
        pts[#pts + 1] = { math.floor(math.cos(a) * r), math.floor(math.sin(a) * r) }
    end
    return path(pts, true)
end
local function dot_layers(points, color)
    local shapes = {}
    for _, point in ipairs(points) do
        shapes[#shapes + 1] = {color, circle(point[1], point[2], point[3] or 1)}
    end
    return shapes
end
local function dot_grid(x, y, columns, rows, dx, dy, radius, color)
    local points = {}
    for row = 0, rows - 1 do
        for column = 0, columns - 1 do
            points[#points + 1] = {x + column * dx, y + row * dy, radius}
        end
    end
    return dot_layers(points, color)
end

local function sticker_shape(i)
    if i == 1 then
        -- Lime eye sticker.
        local shapes = {{"#A3E635",circle(0,0,37)}, {"#111318",circle(0,0,27)},
            {"#A3E635",circle(0,0,23)}, {"#111318",circle(8,0,12)}, {"#A3E635",circle(11,-4,5)},
            {"#111318",path({{14,-24},{20,-15},{23,-5},{24,7},{21,18},{15,26}},false)}}
        local dots = {}
        for y = -17, 18, 5 do
            for x = 16, 26, 5 do dots[#dots + 1] = {x, y, 1} end
        end
        for _, shape in ipairs(dot_layers(dots, "#111318")) do shapes[#shapes + 1] = shape end
        return shapes
    elseif i == 2 then
        -- Cyan pixel-art card.
        local shapes = {{"#67E8F9",path({{-31,-38},{31,-38},{31,38},{-31,38}},true)},
            {"#111318",path({{-20,-3},{-14,-9},{-8,-3},{-14,3}},true)},
            {"#111318",path({{-12,7},{-6,1},{0,7},{-6,13}},true)},
            {"#2563EB",path({{0,-6},{6,-12},{12,-6},{6,0}},true)},
            {"#2563EB",path({{10,6},{16,0},{22,6},{16,12}},true)},
            {"#2563EB",path({{12,21},{19,21},{19,28},{12,28}},true)},
            {"#2563EB",path({{21,14},{28,14},{28,21},{21,21}},true)}}
        for _, shape in ipairs(dot_grid(10, 12, 4, 3, 3, 3, 1, "#111318")) do shapes[#shapes + 1] = shape end
        return shapes
    elseif i == 3 then
        -- Lime headphones with a starburst accent.
        local shapes = {{"#FDE047",burst(39,31,12,math.pi / 12)}, {"#A3E635",circle(0,0,25)},
            {"#111318",path({{-23,1},{-20,-15},{-10,-27},{4,-30},{18,-22},{26,-7},{25,7}},false)},
            {"#111318",path({{-25,-2},{-34,-6},{-37,2},{-34,14},{-25,17}},true)},
            {"#111318",path({{24,-2},{33,-6},{37,2},{34,14},{25,17}},true)},
            {"#111318",circle(-7,0,3)}, {"#111318",circle(9,0,3)},
            {"#111318",path({{-8,13},{0,17},{8,12}},false)}}
        for _, shape in ipairs(dot_grid(18, 8, 3, 4, 3, 3, 1, "#111318")) do shapes[#shapes + 1] = shape end
        return shapes
    elseif i == 4 then
        -- Blue toy brick.
        return {{"#2563EB",path({{-31,-14},{0,-34},{31,-14},{31,20},{0,38},{-31,20}},true)},
            {"#60A5FA",path({{-31,-14},{0,-34},{0,0},{-31,20}},true)},
            {"#1D4ED8",path({{0,-34},{31,-14},{0,0}},true)},
            {"#111318",path({{-19,0},{0,10},{19,0},{19,13},{0,24},{-19,13}},true)},
            {"#60A5FA",circle(-18,-19,7)}, {"#60A5FA",circle(-6,-27,7)},
            {"#60A5FA",circle(8,-27,7)}, {"#60A5FA",circle(20,-19,7)}}
    elseif i == 5 then
        -- Orange bird over sun rays.
        local shapes = {{"#F97316",burst(40,31,18)}, {"#111318",circle(0,1,19)},
            {"#F97316",circle(-3,-4,12)}, {"#111318",path({{7,-10},{27,-20},{18,-2},{28,7},{10,5}},true)},
            {"#111318",path({{-4,-17},{1,-29},{7,-15}},true)},
            {"#FDE047",path({{13,0},{25,3},{13,7}},true)},
            {"#111318",circle(-8,-7,2)}, {"#F97316",circle(-7,8,3)}}
        for _, shape in ipairs(dot_grid(2, 4, 3, 3, 3, 3, 1, "#111318")) do shapes[#shapes + 1] = shape end
        return shapes
    elseif i == 6 then
        -- Yellow taco with a scalloped shell and filling.
        return {{"#FDE047",path({{-34,20},{-29,2},{-18,-15},{0,-26},{18,-15},{29,2},{34,20}},true)},
            {"#111318",path({{-31,15},{-25,0},{-15,-12},{0,-20},{15,-12},{25,0},{31,15}},false)},
            {"#65A30D",circle(-16,-1,5)}, {"#65A30D",circle(-3,-9,5)},
            {"#65A30D",circle(11,-7,5)}, {"#EF4444",circle(1,3,4)},
            {"#111318",path({{-24,19},{-12,24},{0,26},{12,24},{24,19}},false)},
            {"#111318",circle(23,9,1)}, {"#111318",circle(28,13,1)}, {"#111318",circle(18,14,1)}}
    elseif i == 7 then
        -- Gold money oval.
        local shapes = {{"#FDE047",path({{-38,0},{-32,-23},{-14,-33},{14,-33},{32,-23},{38,0},
            {32,23},{14,33},{-14,33},{-32,23}},true)},
            {"#111318",path({{-29,0},{-25,-17},{-10,-25},{10,-25},{25,-17},{29,0},
            {25,17},{10,25},{-10,25},{-25,17}},false)},
            {"#111318",path({{-20,-13},{-17,13},{-11,-13},{-8,13},{-2,-13},{1,13},
            {7,-13},{10,13},{16,-13},{19,13}},false)}}
        for _, shape in ipairs(dot_grid(20, 12, 4, 3, 3, 3, 1, "#111318")) do shapes[#shapes + 1] = shape end
        return shapes
    elseif i == 8 then
        -- Red football badge.
        local shapes = {{"#EF4444",circle(0,0,38)}, {"#111318",circle(0,0,25)},
            {"#EF4444",circle(0,0,21)}, {"#111318",path({{-9,-5},{0,-13},{9,-5},{6,7},{0,13},{-6,7}},true)},
            {"#111318",path({{-9,-5},{-20,-10},{-18,5},{-6,7}},true)},
            {"#111318",path({{9,-5},{20,-10},{18,5},{6,7}},true)},
            {"#111318",path({{-8,-6},{-6,-20},{6,-20},{8,-6}},true)},
            {"#111318",path({{-6,8},{-8,20},{8,20},{6,8}},true)}}
        for _, shape in ipairs(dot_grid(10, 8, 3, 3, 3, 3, 1, "#111318")) do shapes[#shapes + 1] = shape end
        return shapes
    elseif i == 9 then
        -- Green monkey face.
        local shapes = {{"#22C55E",path({{-17,-26},{-15,-43},{-4,-31},{3,-44},{12,-27}},true)},
            {"#22C55E",circle(-25,-13,17)}, {"#22C55E",circle(25,-13,17)},
            {"#111318",circle(0,0,34)}, {"#22C55E",circle(0,0,27)},
            {"#111318",path({{-19,-10},{-11,-2}},false)}, {"#111318",path({{-11,-10},{-19,-2}},false)},
            {"#111318",path({{19,-10},{11,-2}},false)}, {"#111318",path({{11,-10},{19,-2}},false)},
            {"#111318",path({{-17,9},{-9,5},{0,10},{9,5},{17,9},{14,21},{0,26},{-14,21}},true)},
            {"#22C55E",path({{-6,12},{0,15},{6,12},{4,20},{0,22},{-4,20}},true)}}
        for _, shape in ipairs(dot_grid(-8, 19, 5, 2, 4, 3, 1, "#111318")) do shapes[#shapes + 1] = shape end
        return shapes
    elseif i == 10 then
        -- Pink smiley with small star glints.
        local shapes = {{"#F472B6",circle(0,0,36)}, {"#111318",ellipse(-12,-8,4,10)},
            {"#111318",ellipse(12,-8,4,10)},
            {"#111318",path({{-19,6},{-14,16},{-6,21},{2,22},{11,18},{18,8},
            {16,16},{9,23},{0,26},{-10,23},{-17,16}},true)},
            {"#FFFFFF",burst(10,4,4)}, {"#FFFFFF",circle(-27,-21,3)}}
        for _, shape in ipairs(dot_grid(20, -3, 3, 7, 3, 4, 1, "#111318")) do shapes[#shapes + 1] = shape end
        return shapes
    elseif i == 11 then
        -- Purple six-petal flower.
        local p = {}
        for n = 0, 5 do
            local a = n * TAU / 6
            p[#p + 1] = {"#7C3AED", circle(math.floor(math.cos(a) * 21),
                math.floor(math.sin(a) * 21), 15)}
        end
        p[#p+1]={"#4C1D95",circle(0,0,10)}
        for _, shape in ipairs(dot_grid(-4, -3, 3, 3, 4, 3, 1, "#111318")) do p[#p + 1] = shape end
        return p
    end
    -- Cyan PIXEL card with a lime headset sticker.
    return {{"#67E8F9",path({{-34,-36},{34,-36},{34,36},{-34,36}},true)},
        {"#A3E635",circle(0,0,25)}, {"#111318",path({{-23,2},{-20,-14},{-10,-26},{5,-28},{19,-18},{25,-3}},false)},
        {"#111318",path({{-23,0},{-33,-5},{-36,5},{-32,17},{-23,18}},true)},
        {"#111318",path({{22,0},{32,-5},{36,5},{32,17},{23,18}},true)},
        {"#111318",path({{-13,23},{-5,17},{5,19},{13,23}},false)}}
end

local function sticker_silhouette(i)
    if i == 2 or i == 12 then
        return {path({{-34,-40},{34,-40},{40,-34},{40,34},{34,40},{-34,40},{-40,34},{-40,-34}},true)}
    elseif i == 3 then
        return {burst(43,36,12,math.pi / 12)}
    elseif i == 4 then
        return {path({{-33,-17},{0,-39},{33,-17},{39,18},{0,41},{-39,18}},true)}
    elseif i == 5 then
        return {burst(43,34,18)}
    elseif i == 6 then
        return {path({{-39,24},{-36,6},{-28,-14},{-13,-31},{0,-35},{13,-31},{28,-14},{36,6},
            {39,24},{23,34},{-23,34}},true)}
    elseif i == 7 then
        return {path({{-42,0},{-37,-23},{-22,-36},{0,-40},{22,-36},{37,-23},{42,0},
            {37,23},{22,36},{0,40},{-22,36},{-37,23}},true)}
    elseif i == 9 then
        return {circle(-25,-13,19),circle(25,-13,19),circle(0,1,39)}
    elseif i == 11 then
        local petals = {}
        for n = 0, 5 do
            local a = n * TAU / 6
            petals[#petals + 1] = circle(math.floor(math.cos(a) * 23),
                math.floor(math.sin(a) * 23), 18)
        end
        return petals
    end
    return {circle(0,0,41)}
end

-- Cache all vector drawing strings and ASS color tags at module load.
local GEOMETRY = {}
for i = 1, 12 do
    local parts = {}
    local silhouettes = sticker_silhouette(i)
    for _, drawing in ipairs(silhouettes) do
        parts[#parts + 1] = {"#FFFFFF", drawing, "background"}
    end
    for _, shape in ipairs(sticker_shape(i)) do parts[#parts + 1] = {shape[1], shape[2], "fill"} end
    for _, drawing in ipairs(silhouettes) do
        parts[#parts + 1] = {"#FFFFFF", drawing, "stroke"}
    end
    local cached = {}
    for n, shape in ipairs(parts) do
        cached[n] = { color = rgb_to_ass(shape[1]), drawing = shape[2], kind = shape[3] }
    end
    GEOMETRY[i] = cached
end
local STICKER_LABELS = {
    [2] = {{"PIXEL", 0, -24, 18, false}, {"Pe", 6, 25, 24, true}},
    [4] = {{"C", -20, 7, 15, false, -25}, {"L", 20, 7, 15, false, 25}},
    [6] = {{"Yummy", 0, 25, 16, true}},
    [7] = {{"MONEY", 0, 0, 16, false}},
    [8] = {{"YOU'LL NEVER", 0, -28, 8, false}, {"WALK ALONE", 0, 28, 8, false, 180}},
    [12] = {{"PIXEL", 8, -26, 16, false}, {"fect", 16, 29, 18, true}},
}
local DIGITS = {}
for n = 0, 19 do DIGITS[n + 1] = tostring(n % 10) end
local DIGITS_TEXT = table.concat(DIGITS, "\\N")

local function set_progress(value)
    target_progress = math.max(target_progress, clamp(value, 0, 100))
end
local function trace(message)
    msg.info("enhanced-mpv-loading: " .. message)
end
local function frame_arrived()
    if not cold_armed or current_frame_ready then return end
    local w = mp.get_property_number("width", 0) or 0
    local h = mp.get_property_number("height", 0) or 0
    if w <= 0 or h <= 0 or mp.get_property_native("core-idle") ~= false then return end
    current_frame_ready = true
    trace("real frame ready " .. w .. "x" .. h)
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
    if visible then trace("overlay removed") end
    remove_overlay()
    started, last_time, minimum_visible_until = nil, 0, nil
    target_progress, shown_progress = 0, 0
    tracks_ready, file_loaded, current_frame_ready = false, false, false
    trail_index, trail_count = 0, 0
    for i = 1, #trail do trail[i].x, trail[i].y = 0, 0 end
end
local function on_end_file()
    -- Replacing a paused prewarm item or a fast 403/404 emits end-file during a
    -- launch. Keep the launch overlay armed across those failures; it clears on
    -- the first real frame, so a rapid error never leaves a black window.
    if cold_armed then
        if not visible then arm_cold(false) end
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
    local exit_delay = (12 - index) * 0.012
    local exit = fade_started and clamp(1 - (time - fade_started - exit_delay) / 0.12, 0, 1) or 1
    local size = math.floor(100 * scale * pop * exit)
    local angle = badge.angle + math.sin(time * 4 - index) * 1.5
    local x, y = math.floor(badge.x), math.floor(badge.y)
    local transform = string.format("\\frz%.1f\\fscx%d\\fscy%d", angle, size, size)
    for _, shape in ipairs(GEOMETRY[index]) do
        local tags = "\\an7\\pos(" .. x .. "," .. y .. ")\\shad0\\alpha&H" .. alpha .. "&" .. transform
        if shape.kind == "background" then
            tags = tags .. "\\bord0\\1c&H" .. shape.color .. "&\\p1"
        elseif shape.kind == "stroke" then
            -- Transparent fill keeps the die-cut border from painting over art.
            tags = tags .. "\\bord4\\1a&HFF&\\3a&H00&\\3c&H" .. shape.color .. "&\\p1"
        else
            tags = tags .. "\\bord1\\1c&H" .. shape.color .. "&\\3c&H" .. rgb_to_ass("#111318") .. "&\\p1"
        end
        out[#out + 1] = "{" .. tags .. "}" .. shape.drawing .. "{\\p0}"
    end
    for _, label in ipairs(STICKER_LABELS[index] or {}) do
        local label_y = y + label[3] * scale
        local label_x = math.floor(x + label[2] * scale)
        local label_tags = "{\\fn" .. TOKENS.font.ass .. "\\an5\\pos(" .. label_x .. "," .. math.floor(label_y) ..
            ")\\frz" .. string.format("%.1f", angle + (label[6] or 0)) .. "\\fscx" .. size .. "\\fscy" .. size ..
            "\\fs" .. label[4] .. "\\bord0\\shad0\\1c&H" .. rgb_to_ass("#111318") .. "&\\alpha&H" .. alpha .. "&\\b1" ..
            (label[5] and "\\i1" or "") .. "}"
        out[#out + 1] = label_tags .. label[1]
    end
end

local function tick(now)
    if not visible then return end
    if not started then return end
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
    if fade_started and now - fade_started >= 0.15 then cleanup(); return end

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
    -- ASS alpha is hex: %02X keeps 00 (opaque) while loading so the warm
    -- off-white canvas is actually painted, and fades to FF on first frame.
    out[#out + 1] = "{\\an7\\pos(0,0)\\bord0\\shad0\\1c&H" .. back ..
        "&\\alpha&H" .. string.format("%02X", alpha) .. "&\\p1}m 0 0 l " .. w .. " 0 l " .. w .. " " .. h ..
        " l 0 " .. h .. " l 0 0{\\p0}"
    for i = count, 1, -1 do draw_sticker(out, stickers[i] or head, i, scale, alpha, now) end
    draw_digit(out, scale, alpha)
    -- The reference layout is canvas + sticker trail + counter only; surface a
    -- message just when loading is genuinely slow.
    if now - started >= 8 then
        local color = "#" .. TOKENS.rgb.textSecondary
        out[#out + 1] = text_event(math.floor(cx), math.floor(cy + h * 0.27), 2,
            math.floor((cheap and 17 or 14) * scale), color, alpha, "Taking longer than usual", "")
    end
    overlay.res_x, overlay.res_y, overlay.data = w, h, table.concat(out, "\n")
    overlay:update()
end

arm_cold = function(restart)
    cold_armed = true
    if visible and timer and not restart then return end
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
    local cx, cy = center_and_scale()
    previous_mouse_x, previous_mouse_y = 0, 0
    for i = 1, 12 do
        local b = stickers[i]
        b.x, b.y, b.vx, b.vy, b.angle = cx, cy, 0, 0, 0
    end
    local function first_tick()
        if not visible then return end
        started, last_time = mp.get_time(), mp.get_time()
        trace("overlay visible")
        timer = mp.add_periodic_timer(cadence, function() tick(mp.get_time()) end)
        tick(started)
    end
    timer = mp.add_timeout(0.016, first_tick)
end

mp.register_event("start-file", function()
    start_file_seen = true
    file_loaded, tracks_ready, current_frame_ready = false, false, false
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
    if type(value) == "table" and #value > 0 then tracks_ready = true; set_progress(55) end
end)
mp.register_event("playback-restart", frame_arrived)
mp.observe_property("vo-configured", "bool", function(_, value)
    -- A first VO configure after an error can arrive without playback-restart.
    if value then frame_arrived() end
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
