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
local badge_count, cadence = 12, 1 / 60
local TAU = math.pi * 2
for i = 1, 12 do stickers[i] = {x=0,y=0,vx=0,vy=0,angle=0} end

local function clamp(v, lo, hi) return math.max(lo, math.min(hi, v)) end
local function rgb_to_ass(hex)
    local r, g, b = hex:match("^#?(%x%x)(%x%x)(%x%x)$")
    return b .. g .. r
end
-- Loader-only surfaces stay local: TOKENS.ass.canvas is dark for other UI,
-- and changing that shared token must never paint the loader black.
local CANVAS_HEX = "#F2F2F0"
local CANVAS_ASS = rgb_to_ass(CANVAS_HEX)
local COUNTER_HEX = "#A3A3A3"
local COUNTER_ASS = rgb_to_ass(COUNTER_HEX)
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
local function burst_at(cx, cy, ro, ri, count, phase)
    local pts = {}
    for n = 0, count * 2 - 1 do
        local a, r = n * math.pi / count + (phase or 0), n % 2 == 0 and ro or ri
        pts[#pts + 1] = { cx + math.floor(math.cos(a) * r), cy + math.floor(math.sin(a) * r) }
    end
    return path(pts, true)
end

-- Exact reference cascade order (1 = leading edge on top, 12 = trailing edge).
local function sticker_shape(i)
    if i == 1 then
        -- Wide lime-green double-eye badge at the leading edge.
        local shapes = {
            {"#B5F038", circle(-16, -2, 31)}, {"#B5F038", circle(16, 4, 31)},
            {"#111318", ellipse(-15, -2, 17, 23)}, {"#B5F038", ellipse(-15, -2, 14, 20)},
            {"#111318", circle(-9, 3, 7)}, {"#B5F038", circle(-6, 0, 3)},
        }
        for _, s in ipairs(dot_grid(-22, 5, 4, 4, 3, 3, 1, "#111318")) do shapes[#shapes + 1] = s end
        shapes[#shapes + 1] = {"#111318", ellipse(16, 4, 17, 23)}
        shapes[#shapes + 1] = {"#B5F038", ellipse(16, 4, 14, 20)}
        for _, s in ipairs(dot_grid(9, 11, 4, 4, 3, 3, 1, "#111318")) do shapes[#shapes + 1] = s end
        shapes[#shapes + 1] = {"#111318", circle(22, 9, 7)}
        shapes[#shapes + 1] = {"#B5F038", circle(25, 6, 3)}
        return shapes
    elseif i == 2 then
        -- Purple six-petal flower.
        local p = {}
        for n = 0, 5 do
            local a = n * TAU / 6
            p[#p + 1] = {"#76629E", circle(math.floor(math.cos(a) * 20),
                math.floor(math.sin(a) * 20), 16)}
        end
        p[#p + 1] = {"#55447B", circle(0, 0, 11)}
        for _, shape in ipairs(dot_grid(-4, -3, 3, 3, 4, 3, 1, "#111318")) do p[#p + 1] = shape end
        return p
    elseif i == 3 then
        -- Pink scalloped smiley with star glints.
        local shapes = {{"#F47EC9", burst(39, 35, 14)}, {"#111318", circle(0, 0, 31)},
            {"#F47EC9", circle(0, 0, 29)},
            {"#111318", ellipse(-10, -7, 4, 10)}, {"#111318", ellipse(10, -7, 4, 10)},
            {"#111318", path({{-18, 6}, {-13, 15}, {-5, 20}, {3, 20}, {12, 16}, {18, 7},
                {16, 15}, {9, 22}, {0, 25}, {-10, 22}, {-16, 15}}, true)},
            {"#111318", burst_at(-22, -19, 10, 3, 4)}, {"#F47EC9", burst_at(-22, -19, 7, 2, 4)},
            {"#111318", burst_at(20, 18, 9, 3, 4)}, {"#F47EC9", burst_at(20, 18, 6, 2, 4)}}
        for _, shape in ipairs(dot_grid(17, -4, 3, 6, 3, 3, 1, "#111318")) do shapes[#shapes + 1] = shape end
        return shapes
    elseif i == 4 then
        -- Green monkey face.
        local shapes = {{"#22C55E", path({{-17, -26}, {-15, -43}, {-4, -31}, {3, -44}, {12, -27}}, true)},
            {"#22C55E", circle(-25, -13, 17)}, {"#22C55E", circle(25, -13, 17)},
            {"#111318", circle(0, 0, 34)}, {"#22C55E", circle(0, 0, 29)},
            {"#111318", path({{-19, -9}, {-17, -11}, {-10, -3}, {-12, -1}}, true)},
            {"#111318", path({{-12, -11}, {-10, -9}, {-17, -1}, {-19, -3}}, true)},
            {"#111318", path({{10, -9}, {12, -11}, {19, -3}, {17, -1}}, true)},
            {"#111318", path({{17, -11}, {19, -9}, {12, -1}, {10, -3}}, true)},
            {"#111318", path({{-17, 9}, {-9, 5}, {0, 10}, {9, 5}, {17, 9}, {14, 21}, {0, 26}, {-14, 21}}, true)},
            {"#22C55E", path({{-6, 12}, {0, 15}, {6, 12}, {4, 20}, {0, 22}, {-4, 20}}, true)}}
        for _, shape in ipairs(dot_grid(-8, 19, 5, 2, 4, 3, 1, "#111318")) do shapes[#shapes + 1] = shape end
        return shapes
    elseif i == 5 then
        -- Red YOU'LL NEVER WALK ALONE football badge.
        local shapes = {{"#EF4444", circle(0, 0, 38)}, {"#111318", circle(0, 0, 24)},
            {"#EF4444", circle(0, 0, 22)},
            {"#111318", path({{-9, -5}, {0, -13}, {9, -5}, {6, 7}, {0, 13}, {-6, 7}}, true)},
            {"#111318", path({{-9, -5}, {-20, -10}, {-18, 5}, {-6, 7}}, true)},
            {"#111318", path({{9, -5}, {20, -10}, {18, 5}, {6, 7}}, true)},
            {"#111318", path({{-8, -6}, {-6, -20}, {6, -20}, {8, -6}}, true)},
            {"#111318", path({{-6, 8}, {-8, 20}, {8, 20}, {6, 8}}, true)}}
        for _, shape in ipairs(dot_grid(10, 8, 3, 3, 3, 3, 1, "#111318")) do shapes[#shapes + 1] = shape end
        return shapes
    elseif i == 6 then
        -- Yellow MONEY oval.
        local shapes = {{"#EAB308", ellipse(0, 0, 38, 31)}, {"#111318", ellipse(0, 0, 31, 24)},
            {"#EAB308", ellipse(0, 0, 29, 22)}}
        for _, shape in ipairs(dot_grid(14, 10, 4, 3, 3, 3, 1, "#111318")) do shapes[#shapes + 1] = shape end
        return shapes
    elseif i == 7 then
        -- Yellow Yummy taco badge.
        local shapes = {{"#F3E7B3", burst(39, 35, 16)},
            {"#111318", path({{-28, 12}, {-23, -4}, {-13, -17}, {0, -23}, {13, -17}, {23, -4}, {28, 12}}, true)},
            {"#F3E7B3", path({{-25, 10}, {-20, -3}, {-11, -14}, {0, -20}, {11, -14}, {20, -3}, {25, 10}}, true)},
            {"#111318", path({{-23, 8}, {-13, 3}, {-3, 9}, {7, 3}, {17, 9}, {24, 5},
                {24, 8}, {17, 12}, {7, 6}, {-3, 12}, {-13, 6}, {-23, 11}}, true)},
            {"#65A30D", circle(-14, -2, 4)}, {"#65A30D", circle(-2, -9, 4)},
            {"#65A30D", circle(11, -5, 4)}, {"#EF4444", circle(1, 2, 3)}}
        for _, shape in ipairs(dot_grid(14, 4, 3, 3, 3, 3, 1, "#111318")) do shapes[#shapes + 1] = shape end
        return shapes
    elseif i == 8 then
        -- Orange sunburst bird.
        local shapes = {{"#F97316", burst(40, 30, 18)}, {"#111318", circle(0, 1, 19)},
            {"#F97316", circle(-3, -4, 12)},
            {"#111318", path({{7, -10}, {27, -20}, {18, -2}, {28, 7}, {10, 5}}, true)},
            {"#111318", path({{-4, -17}, {1, -29}, {7, -15}}, true)},
            {"#FDE047", path({{13, 0}, {25, 3}, {13, 7}}, true)},
            {"#111318", circle(-8, -7, 2)}, {"#F97316", circle(-7, 8, 3)}}
        for _, shape in ipairs(dot_grid(2, 4, 3, 3, 3, 3, 1, "#111318")) do shapes[#shapes + 1] = shape end
        return shapes
    elseif i == 9 then
        -- Blue C/L toy brick.
        return {{"#2563EB", path({{-31, -14}, {0, -34}, {31, -14}, {31, 20}, {0, 38}, {-31, 20}}, true)},
            {"#60A5FA", path({{-31, -14}, {0, -34}, {0, 0}, {-31, 20}}, true)},
            {"#1D4ED8", path({{0, -34}, {31, -14}, {0, 0}}, true)},
            {"#111318", path({{-19, 0}, {0, 10}, {19, 0}, {19, 13}, {0, 24}, {-19, 13}}, true)},
            {"#60A5FA", circle(-18, -19, 7)}, {"#60A5FA", circle(-6, -27, 7)},
            {"#60A5FA", circle(8, -27, 7)}, {"#60A5FA", circle(20, -19, 7)}}
    elseif i == 10 then
        -- Lime headphones with a starburst accent.
        local shapes = {{"#FDE047", burst(39, 31, 12, math.pi / 12)}, {"#A3E635", circle(0, 0, 26)},
            {"#111318", path({{-24, 2}, {-21, -15}, {-10, -28}, {4, -31}, {18, -23}, {26, -7}, {25, 7},
                {21, 7}, {22, -6}, {15, -19}, {4, -27}, {-8, -24}, {-17, -13}, {-20, 2}}, true)},
            {"#111318", path({{-25, -2}, {-34, -6}, {-37, 2}, {-34, 14}, {-25, 17}}, true)},
            {"#111318", path({{24, -2}, {33, -6}, {37, 2}, {34, 14}, {25, 17}}, true)},
            {"#111318", circle(-7, 0, 3)}, {"#111318", circle(9, 0, 3)},
            {"#111318", path({{-9, 13}, {0, 17}, {9, 12}, {8, 15}, {0, 20}, {-8, 16}}, true)}}
        for _, shape in ipairs(dot_grid(18, 8, 3, 4, 3, 3, 1, "#111318")) do shapes[#shapes + 1] = shape end
        return shapes
    elseif i == 11 then
        -- Cyan PIXEL Pe card.
        local shapes = {{"#7EE8FA", path({{-31, -38}, {31, -38}, {31, 38}, {-31, 38}}, true)},
            {"#111318", path({{-20, -3}, {-14, -9}, {-8, -3}, {-14, 3}}, true)},
            {"#111318", path({{-12, 7}, {-6, 1}, {0, 7}, {-6, 13}}, true)},
            {"#2563EB", path({{0, -6}, {6, -12}, {12, -6}, {6, 0}}, true)},
            {"#2563EB", path({{10, 6}, {16, 0}, {22, 6}, {16, 12}}, true)},
            {"#2563EB", path({{12, 21}, {19, 21}, {19, 28}, {12, 28}}, true)},
            {"#2563EB", path({{21, 14}, {28, 14}, {28, 21}, {21, 21}}, true)}}
        for _, shape in ipairs(dot_grid(10, 12, 4, 3, 3, 3, 1, "#111318")) do shapes[#shapes + 1] = shape end
        return shapes
    end
    -- Lime single-eye circle at the trailing edge.
    local shapes = {{"#B5F038", circle(0, 0, 37)}, {"#111318", circle(0, 0, 27)},
        {"#B5F038", circle(0, 0, 23)}, {"#111318", circle(8, 0, 12)}, {"#B5F038", circle(11, -4, 5)},
        {"#111318", path({{14, -24}, {20, -15}, {23, -5}, {24, 7}, {21, 18}, {15, 26},
            {12, 24}, {18, 16}, {20, 6}, {20, -5}, {17, -14}, {12, -22}}, true)}}
    local dots = {}
    for y = -17, 18, 5 do
        for x = 16, 26, 5 do dots[#dots + 1] = {x, y, 1} end
    end
    for _, shape in ipairs(dot_layers(dots, "#111318")) do shapes[#shapes + 1] = shape end
    return shapes
end

local function sticker_silhouette(i)
    if i == 1 then
        return {circle(-15, -2, 33), circle(0, 1, 29), circle(15, 3, 33)}, "#B5F038"
    elseif i == 2 then
        local petals = {}
        for n = 0, 5 do
            local a = n * TAU / 6
            petals[#petals + 1] = circle(math.floor(math.cos(a) * 20),
                math.floor(math.sin(a) * 20), 17)
        end
        return petals, "#76629E"
    elseif i == 3 then
        return {burst(40, 35, 14)}, "#F47EC9"
    elseif i == 4 then
        return {circle(-25, -13, 19), circle(25, -13, 19), circle(0, 1, 37)}, "#22C55E"
    elseif i == 5 then
        return {circle(0, 0, 39)}, "#EF4444"
    elseif i == 6 then
        return {ellipse(0, 0, 39, 32)}, "#EAB308"
    elseif i == 7 then
        return {burst(40, 36, 16)}, "#F3E7B3"
    elseif i == 8 then
        return {burst(41, 31, 18)}, "#F97316"
    elseif i == 9 then
        return {path({{-32, -15}, {0, -36}, {32, -15}, {32, 21}, {0, 40}, {-32, 21}}, true)}, "#2563EB"
    elseif i == 10 then
        return {burst(40, 32, 12, math.pi / 12)}, "#FDE047"
    elseif i == 11 then
        return {path({{-32, -39}, {32, -39}, {32, 39}, {-32, 39}}, true)}, "#7EE8FA"
    end
    return {circle(0, 0, 38)}, "#B5F038"
end

-- Cache all vector drawing strings and ASS color tags at module load.
local GEOMETRY = {}
for i = 1, 12 do
    local parts = {}
    local silhouettes, rim_color = sticker_silhouette(i)
    for _, drawing in ipairs(silhouettes) do
        parts[#parts + 1] = {rim_color, drawing, "background"}
    end
    for _, shape in ipairs(sticker_shape(i)) do parts[#parts + 1] = {shape[1], shape[2], "fill"} end
    local cached = {}
    for n, shape in ipairs(parts) do
        cached[n] = { color = rgb_to_ass(shape[1]), drawing = shape[2], kind = shape[3] }
    end
    GEOMETRY[i] = cached
end
local STICKER_LABELS = {
    [5] = {{"YOU'LL NEVER", 0, -27, 7, false}, {"WALK ALONE", 0, 27, 7, false, 180}},
    [6] = {{"MONEY", 0, 0, 15, false}},
    [7] = {{"Yummy", 0, 23, 15, true}},
    [9] = {{"C", -20, 7, 15, false, -25}, {"L", 20, 7, 15, false, 25}},
    [11] = {{"PIXEL", 0, -24, 14, false}, {"Pe", 6, 25, 20, true}},
}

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
local function digit_column(out, value, place, x, y, scale, alpha_hex)
    local h = math.floor(165 * scale)
    local clip_h = h * 1.05
    local curr, next_d, frac = CORE.odometer_roll(value, place)
    local left, top = math.floor(x - h * 0.38), math.floor(y - clip_h * 0.5)
    local right, bottom = math.floor(x + h * 0.38), math.floor(y + clip_h * 0.5)
    local common = "\\an5\\clip(" .. left .. "," .. top .. "," .. right .. "," .. bottom ..
        ")\\fs" .. h .. "\\fn" .. TOKENS.font.ass .. "\\bord0\\shad0\\1c&H" .. COUNTER_ASS ..
        "&\\alpha&H" .. alpha_hex .. "&\\b1}"
    out[#out + 1] = "{\\pos(" .. math.floor(x) .. "," .. math.floor(y - frac * h) .. ")" .. common .. curr
    if frac > 0.005 then
        out[#out + 1] = "{\\pos(" .. math.floor(x) .. "," .. math.floor(y + (1 - frac) * h) .. ")" .. common .. next_d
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
local function draw_sticker(out, badge, index, scale, alpha_hex, time)
    local pop_t = clamp((time - started - (index - 1) * 0.035) / 0.18, 0, 1)
    local pop = pop_t < 0.65 and pop_t / 0.65 * 1.15 or 1.15 - (pop_t - 0.65) / 0.35 * 0.15
    local exit_delay = (12 - index) * 0.012
    local exit = fade_started and clamp(1 - (time - fade_started - exit_delay) / 0.12, 0, 1) or 1
    local size = math.floor(100 * scale * pop * exit)
    local angle = badge.angle + math.sin(time * 4 - index) * 1.5
    local x, y = math.floor(badge.x), math.floor(badge.y)
    local transform = string.format("\\frz%.1f\\fscx%d\\fscy%d", angle, size, size)
    for _, shape in ipairs(GEOMETRY[index]) do
        local tags = "\\an7\\pos(" .. x .. "," .. y .. ")\\bord0\\shad0\\alpha&H" .. alpha_hex ..
            "&" .. transform .. "\\1c&H" .. shape.color .. "&\\p1"
        out[#out + 1] = "{" .. tags .. "}" .. shape.drawing .. "{\\p0}"
    end
    local rad = math.rad(-angle)
    local cos_a, sin_a = math.cos(rad), math.sin(rad)
    local factor = scale * pop * exit
    for _, label in ipairs(STICKER_LABELS[index] or {}) do
        local lx = (label[2] * cos_a - label[3] * sin_a) * factor
        local ly = (label[2] * sin_a + label[3] * cos_a) * factor
        local label_x = math.floor(x + lx)
        local label_y = math.floor(y + ly)
        local label_tags = "{\\fn" .. TOKENS.font.ass .. "\\an5\\pos(" .. label_x .. "," .. label_y ..
            ")\\frz" .. string.format("%.1f", angle + (label[6] or 0)) .. "\\fscx" .. size .. "\\fscy" .. size ..
            "\\fs" .. label[4] .. "\\bord0\\shad0\\1c&H" .. rgb_to_ass("#111318") .. "&\\alpha&H" .. alpha_hex ..
            "&\\b1" .. (label[5] and "\\i1" or "") .. "}"
        out[#out + 1] = label_tags .. label[1]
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
    local angle = t * 0.85 + 0.5
    local tx, ty
    if mouse_active then
        tx, ty = mouse_x, mouse_y
    else
        tx = cx + math.min(w, h) * 0.34 * math.sin(angle)
        ty = cy + math.min(w, h) * 0.14 * math.sin(angle * 2)
    end
    local head = stickers[1]
    -- Semi-implicit spring integration: stable under a clamped 50 ms time step.
    head.x, head.vx = CORE.spring(head.x, head.vx, tx, dt)
    head.y, head.vy = CORE.spring(head.y, head.vy, ty, dt)
    head.angle = clamp(head.vx * 0.025, -14, 14) - 8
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
        b.angle = clamp(b.vx * 0.025, -14, 14) + ((i == 6 or i == 11) and -12 or 0)
    end

    -- Real milestones only; progress eases monotonically and never invents completion.
    if file_loaded then set_progress(32) end
    if tracks_ready then set_progress(55) end
    local cache = mp.get_property_number("demuxer-cache-duration", 0) or 0
    if file_loaded and cache >= 2 then set_progress(78) end
    shown_progress = clamp(CORE.progress(shown_progress, target_progress, dt), 0, 99)
    if current_frame_ready then shown_progress = 99 end

    local alpha = fade_started and math.floor(clamp((now - fade_started) / 0.15, 0, 1) * 255) or 0
    local alpha_hex = string.format("%02X", alpha)
    local out = draw_buffer
    for i = #out, 1, -1 do out[i] = nil end
    local back = CANVAS_ASS
    -- ASS alpha is hex: %02X keeps 00 (opaque) while loading so the warm
    -- off-white canvas is actually painted, and fades to FF on first frame.
    out[#out + 1] = "{\\an7\\pos(0,0)\\bord0\\shad0\\1c&H" .. back ..
        "&\\alpha&H" .. alpha_hex .. "&\\p1}m 0 0 l " .. w .. " 0 l " .. w .. " " .. h ..
        " l 0 " .. h .. " l 0 0{\\p0}"
    for i = count, 1, -1 do draw_sticker(out, stickers[i] or head, i, scale, alpha_hex, now) end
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
    for i = 1, 12 do
        local b = stickers[i]
        b.x = cx + (6 - i) * gap
        b.y = cy + math.sin(i * 0.45) * 26 * scale
        b.vx, b.vy, b.angle = 0, 0, -8 + (i % 3 - 1) * 4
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
