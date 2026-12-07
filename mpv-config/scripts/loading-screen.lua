-- Cold-launch loader. Geometry is built once; ticks update transforms and text only.
-- Bitmap stickers are re-sent to mpv only when an overlay id's integer state changes.
local mp = require("mp")
local msg = require("mp.msg")
local options = require("mp.options")
local opts = { max_visible = 20, end_file_grace = 1.5, reveal = 0.45, creep = true, max_fps = 60 }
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
-- Last state sent to mpv per sticker overlay id (11..22): { x, y, asset, visible }.
local overlay_state = {}
local sticker_warned = false

-- The canvas sits above the z=1000 OSC. z is a property of the overlay object,
-- so it is set once here; update() never clears or re-uploads the bitmap overlays.
local overlay = mp.create_osd_overlay("ass-events")
pcall(function() overlay.z = 2000 end)
local last_overlay_data, last_res_x, last_res_y
local timer, started, minimum_visible_until, max_visible_deadline
local arm_cold
-- Forward-declared: frame_arrived() runs before the helpers are defined below.
local restore_titlebar
local start_file_seen = false
local visible, cold_armed, tracks_ready, file_loaded = false, false, false, false
local current_frame_ready, playback_restarted, has_video_track = false, false, true
local playback_restart_at
local width, height = 1, 1
local target_progress, shown_progress = 0, 0
local last_time, fade_started = 0, nil
local stickers = {}
local draw_buffer = {}
local live_buffer, active_buffer = {}, {}
local ticking = false
local mouse_x, mouse_y, last_mouse_time = 0, 0, 0
local previous_mouse_x, previous_mouse_y = 0, 0
local mouse_vx, mouse_vy = 0, 0
local mouse_blend = 0
-- Property observers keep the hot tick free of synchronous get_property calls.
local cached_demuxer_duration = 0
local cached_mouse = nil
-- Playback flags mirrored from observers so the readiness poll reads no get_property.
local cached_pause, cached_core_idle = false, nil
local cached_paused_for_cache, cached_seeking = false, false
local reveal_pinned = false
local target_changed_at = 0
local raw_stage_status = ""
-- Stage telemetry lives in the window titlebar instead of an ASS pill.
local last_window_title = nil
local saved_title_template = nil
-- Odometer columns: [1] ones (a spring chasing an integer), [2] tens (derived).
local cols = { { pos = 0, vel = 0 }, { pos = 0, vel = 0 } }
local cache_x, cache_y = 0, 0
local last_spawn_x, last_spawn_y = 0, 0
local img_position, z_index, intro_spawned = 0, 1, 0
local TRAIL_LERP = 0.1
local TRAIL_THRESHOLD = 80
-- The reference motion is tuned at 60 Hz; per-frame constants are normalised
-- against REFERENCE_FPS so the result is identical at any refresh rate.
local REFERENCE_FPS = 60
-- The timer follows the display (display-fps) up to opts.max_fps, which defaults to
-- 60 Hz: each sticker move re-uploads a texture, and the reference choreography is
-- authored at 60 Hz, so extra ticks cost GPU time without adding motion. Raise
-- max_fps in script-opts/loading_screen.conf to tick faster.
local tick_interval = 1 / REFERENCE_FPS
-- Readiness probing reads a handful of properties. Observers cover the transitions
-- (core-idle, paused-for-cache, seeking, demuxer cache), so 12 Hz is enough.
local READY_POLL = 1 / 12
local last_ready_poll = 0
-- Sub-pixel deadband: a settled badge or digit is pinned, and an emitted pixel
-- only changes once the value is more than SETTLE_PX past the rounding edge.
local SETTLE_PX = 0.35
local SETTLE_VEL = SETTLE_PX * REFERENCE_FPS
-- Before file-loaded the GPU is busy with shader and decoder init, so sticker uploads
-- are rationed: a wider snap band, and at most MOVE_BUDGET_INIT position-only uploads
-- per tick (largest displacement first). Both apply only until the first reveal.
local INIT_SNAP_BAND, MOVE_BUDGET_INIT = 2.0, 8
-- The 80 px reference spacing is calibrated for a 760 px viewport; scale it
-- with the window so a small window is not empty and 4K is not overpacked.
local TRAIL_REF_HEIGHT = 760
local TRAIL_MAX_PER_TICK = 4
local TRAIL_LIFETIME = 1.2
-- Badge physics. Entry is one underdamped spring (about 9% overshoot, ~0.8 s
-- settle) so a badge is launched, overshoots a little and lands, with no
-- switch between an ease and a spring. Each badge is born carrying a share of
-- the head's velocity, so a flick throws the trail instead of stamping it.
local ENTER_OMEGA, ENTER_ZETA = 9, 0.6
-- Overshoot scales with travel (9.5% of a 800 px throw is 76 px), so damping
-- rises with distance: short hops stay bouncy, long throws land cleanly.
local ENTER_ZETA_SPAN = 1500
local ENTER_INHERIT, MAX_BIRTH_SPEED = 0.35, 1600
-- Velocity-coupled arc: the inherited velocity is rotated by up to ARC_MAX_RAD,
-- reaching the maximum at ARC_REF_SPEED px/s, so fast flicks sweep curved paths.
local ARC_MAX_RAD, ARC_REF_SPEED = 0.42, 700
-- Deterministic +-8% stiffness spread so the 12 badges do not settle in lockstep.
local ENTER_JITTER = { 1.00, 0.94, 1.06, 0.97, 1.04, 0.92, 1.08, 0.96, 1.03, 0.95, 1.07, 0.99 }
-- Retirement: an expired badge is pulled into the head and vanishes underneath
-- it (older badges sit lower in the stack) instead of popping out of existence.
local RETIRE_OMEGA, RETIRE_NEAR, RETIRE_MAX = 13, 10, 0.6
-- The hand-off from the enter spring to the pull into the head blends over this long.
local RETIRE_BLEND = 0.14
-- Reveal: badges are flung outward from the screen centre, newest first.
-- 14 rad/s clears even a centre-stacked badge well inside REVEAL_TOTAL.
local EXIT_OMEGA, EXIT_STAGGER = 14, 0.008
-- The fling starts at EXIT_SOFT of full stiffness and reaches it over EXIT_RAMP seconds.
local EXIT_SOFT, EXIT_RAMP = 0.35, 0.09
-- The canvas eases in over INTRO_FADE (no black-to-white flash) and badges
-- start once it is mostly opaque.
local INTRO_FADE, INTRO_DELAY = 0.16, 0.10
-- The tracked target blends idle path -> pointer so a hover start never teleports it.
local BLEND_UP, BLEND_DOWN = 0.07, 0.5
-- Velocity-smoothed cursor prediction: filters jitter and projects a short lead.
local POINTER_VEL_TAU, POINTER_LEAD_S, POINTER_LEAD_MAX_PX = 0.045, 0.018, 42
-- Odometer ones column: a crisp ~0.25 s roll per digit with a tiny settle. The
-- tens column is derived from it (CORE.tens_position) so both roll together.
local ODO_ONES = { omega = 22, zeta = 0.9 }
local PROGRESS_SPRINT_GAIN, PROGRESS_SPRINT_MAX = 24, 600
for i = 1, 12 do stickers[i] = { x = 0, y = 0, vx = 0, vy = 0, angle = 0, asset = i } end

local function clamp(v, lo, hi) return math.max(lo, math.min(hi, v)) end
local function rgb_to_ass(hex)
    local r, g, b = hex:match("^#?(%x%x)(%x%x)(%x%x)$")
    return b .. g .. r
end
-- Loader-only surfaces stay local: TOKENS.ass.canvas is dark for other UI,
-- and changing that shared token must never paint the loader black.
-- Reference preloader: #EFF3F3 canvas, #AFB2AF counter squares/digits,
-- #141514 / #B6E548 Paper & Ink micro-stage badge.
local CANVAS_HEX = "#EFF3F3"
local CANVAS_ASS = rgb_to_ass(CANVAS_HEX)
local COUNTER_HEX = "#AFB2AF"
local COUNTER_ASS = rgb_to_ass(COUNTER_HEX)
local COUNTER_FONT = "Goga"
local REFERENCE_STAGGER = 5 / 12
local DIGIT_LIT = COUNTER_ASS
local DIGIT_DARK = "8F928E"
local function set_progress(value)
    local v = math.max(target_progress, clamp(value, 0, 99))
    if v > target_progress then
        target_progress = v
        target_changed_at = mp.get_time()
    end
end
local function reset_progress(initial)
    target_progress, shown_progress = initial or 0, 0
    target_changed_at = mp.get_time()
    for i = 1, 2 do cols[i].pos, cols[i].vel = 0, 0 end
end
local function trace(message)
    msg.info(string.format("enhanced-mpv-loading: t=%.2f %s", mp.get_time(), message))
end
-- Hard ceiling: a stuck demuxer, an unsupported VO or a filter that never
-- presents a frame must not keep the overlay forever. 20 s is long enough for
-- a cold remote start on slow links and short enough not to look hung.
local MAX_VISIBLE_SECONDS = clamp(tonumber(opts.max_visible) or 20, 2, 300)
local END_FILE_GRACE = clamp(tonumber(opts.end_file_grace) or 1.5, 0.1, 10)
-- Reveal: 260 ms curtain lift and a 280 ms cubic alpha dissolve let the canvas,
-- odometer and sticker exit glide together instead of snapping away in 110 ms.
local REVEAL_TOTAL = clamp(tonumber(opts.reveal) or 0.45, 0.15, 2)
local CURTAIN_LIFT = 0.26
local REVEAL_FADE = math.min(REVEAL_TOTAL * 0.66, 0.28)
local CREEP = opts.creep ~= false and opts.creep ~= "no"
local fallback_traced = false
local end_file_timer

-- Sticker overlays: exact pre-rendered BGRA bitmaps, ids 11..22.
-- Sticker rank 1 (newest) gets id 22 (top); rank 12 gets id 11 (bottom).
-- Every overlay-add re-reads the file and re-uploads the texture under
-- vo=gpu-next, so a command is sent only when an id's integer x, y, asset or
-- visibility actually changed. A free id is removed once, on the visible ->
-- hidden transition, never parked off-screen and never re-added unchanged.
local function overlay_put(id, asset_index, x, y)
    local state = overlay_state[id]
    if state and state.visible and state.x == x and state.y == y and state.asset == asset_index then
        return
    end
    local asset = STICKER_ASSETS[asset_index]
    local _, err = mp.command_native({
        name = "overlay-add", id = id, x = x, y = y,
        file = sticker_paths[asset_index], offset = 0, fmt = "bgra",
        w = asset.w, h = asset.h, stride = asset.stride,
    })
    if err and not sticker_warned then
        sticker_warned = true
        msg.warn("enhanced-mpv-loading: overlay-add failed: " .. tostring(err))
    end
    if not state then
        state = {}
        overlay_state[id] = state
    end
    state.x, state.y, state.asset, state.visible = x, y, asset_index, true
end
local function overlay_hide(id)
    local state = overlay_state[id]
    if not state or not state.visible then return end
    mp.command_native({ name = "overlay-remove", id = id })
    state.visible = false
end
-- Position-only changes held back while the demuxer is still starting. These
-- tables are allocated once because the renderer runs every tick.
local queued_id, queued_badge, queued_x, queued_y, queued_cost = {}, {}, {}, {}, {}
-- Sends the MOVE_BUDGET_INIT largest queued moves. The rest keep their last sent
-- pixel (badge.sx/sy is not advanced), so they compete again on the next tick.
local function flush_queued(queued)
    local budget = MOVE_BUDGET_INIT
    if queued < budget then budget = queued end
    for _ = 1, budget do
        local best, best_cost = 0, -1
        for i = 1, queued do
            if queued_cost[i] > best_cost then best, best_cost = i, queued_cost[i] end
        end
        queued_cost[best] = -1
        local badge = queued_badge[best]
        badge.sx, badge.sy = queued_x[best], queued_y[best]
        overlay_put(queued_id[best], badge.asset, queued_x[best], queued_y[best])
    end
end
-- Update order matters. Adds run bottom id first: when the ring shifts (a
-- spawn or a retirement) id k takes the content id k+1 held, so the sticker is
-- briefly drawn twice at the same spot, which is invisible. Top-first would
-- blank one sticker for a rendered frame. Frees run last for the same reason.
-- A changed asset, a first show or a ring shift is never rationed, so an id can
-- never show stale content; only position-only moves wait for the budget.
local function render_sticker_overlays(badges, count)
    local init = not file_loaded and not fade_started
    local band = init and INIT_SNAP_BAND or SETTLE_PX
    local queued = 0
    for id = 23 - count, 22 do
        local badge = badges[23 - id]
        local asset = badge and STICKER_ASSETS[badge.asset]
        if asset and sticker_paths[badge.asset] then
            local x = CORE.snap(badge.x - asset.w / 2, badge.sx, band)
            local y = CORE.snap(badge.y - asset.h / 2, badge.sy, band)
            local state = overlay_state[id]
            if init and state and state.visible and state.asset == badge.asset
                and (state.x ~= x or state.y ~= y) then
                queued = queued + 1
                queued_id[queued], queued_badge[queued] = id, badge
                queued_x[queued], queued_y[queued] = x, y
                queued_cost[queued] = (x - state.x) ^ 2 + (y - state.y) ^ 2
            else
                badge.sx, badge.sy = x, y
                overlay_put(id, badge.asset, x, y)
            end
        else
            overlay_hide(id)
        end
    end
    flush_queued(queued)
    for id = 11, 22 - count do
        overlay_hide(id)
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
    local paused = cached_pause == true
    local restarted = playback_restarted and playback_restart_at ~= nil
        and (mp.get_time() - playback_restart_at) >= 0.12
    if cached_core_idle ~= false then
        -- --pause, prewarm entries and a user pause can leave core-idle true
        -- with a frame already on screen. Only bypass when playback restarted.
        if not (paused and restarted) then return false end
    end
    if cached_paused_for_cache == true and not (paused and restarted) then return false end
    if cached_seeking == true then return false end
    if mp.get_property_native("demuxer-via-network") == true then
        local eof = mp.get_property_native("eof-reached") == true
        local duration = mp.get_property_number("duration", 0) or 0
        local time_pos = mp.get_property_number("time-pos", 0) or 0
        local cache_dur = mp.get_property_number("demuxer-cache-duration", 0) or 0
        -- A live stream (no duration) never fills the VOD buffer: requiring 1.5 s
        -- there held the curtain to the ceiling on a slow edge.
        local min_cache = duration > 0 and 1.5 or 0.5
        if not eof and (duration <= 0 or (duration - time_pos) > 1.5) and cache_dur < min_cache then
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
        restore_titlebar()
    end
end
local function remove_overlay()
    if timer then timer:kill(); timer = nil end
    ticking = false
    for id = 11, 22 do
        mp.command_native({ name = "overlay-remove", id = id })
    end
    for k in pairs(overlay_state) do overlay_state[k] = nil end
    last_overlay_data, last_res_x, last_res_y = nil, nil, nil
    overlay.data = ""
    overlay:remove()
    visible = false
    cold_armed, fade_started = false, nil
end
-- The base name shown before the stage suffix: the launcher's forced title
-- wins, then mpv's own media title, then the product name.
local function resolve_base_title()
    local forced = mp.get_property("force-media-title", "") or ""
    if forced ~= "" then return forced end
    local media = mp.get_property("media-title", "") or ""
    if media ~= "" then return media end
    return "Enhanced MPV"
end

-- While the loader is up the window title reads "<name> · Buffering…", so the
-- stage stays visible even when no video frame can be painted yet.
local function update_titlebar_stage()
    if not visible or fade_started then return end
    if saved_title_template == nil then
        saved_title_template = mp.get_property("title", "") or ""
    end
    local stage = CORE.stage_title(raw_stage_status, file_loaded, tracks_ready)
    local next_title = resolve_base_title() .. " \194\183 " .. stage
    if next_title ~= last_window_title then
        last_window_title = next_title
        mp.set_property("title", next_title)
    end
end

-- Put the title back as the user (or mpv.conf's templated title) had it.
function restore_titlebar()
    if last_window_title == nil then return end
    last_window_title = nil
    if saved_title_template and saved_title_template:find("${", 1, true) then
        mp.set_property("title", saved_title_template)
    else
        mp.set_property("title", resolve_base_title())
    end
    saved_title_template = nil
end

local function cleanup()
    if visible then trace("overlay removed") end
    restore_titlebar()
    if end_file_timer then end_file_timer:kill(); end_file_timer = nil end
    remove_overlay()
    started, last_time, minimum_visible_until, max_visible_deadline = nil, 0, nil, nil
    playback_restart_at, fallback_traced = nil, false
    reset_progress()
    tracks_ready, file_loaded, current_frame_ready = false, false, false
    playback_restarted, has_video_track = false, true
    last_spawn_x, last_spawn_y = 0, 0
    img_position, z_index, intro_spawned = 0, 1, 0
    mouse_vx, mouse_vy, mouse_blend = 0, 0, 0
    cached_demuxer_duration = 0
    reveal_pinned = false
    raw_stage_status = ""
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
                    restore_titlebar()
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
-- Reference tracker: a pointer move beyond the (viewport-scaled) spacing
-- advances the 12-item ring buffer. Interpolated spawns share one head so the
-- newest badge always lands on overlay id 22, above the older trail members.
-- b.x/b.y are badge CENTRES; render_sticker_overlays subtracts half the bitmap.
local function spawn_sticker(born, from_x, from_y, to_x, to_y, vx, vy)
    z_index = z_index + 1
    img_position = img_position < 12 and img_position + 1 or 1
    local b = stickers[img_position]
    b.x, b.y = from_x, from_y
    b.to_x, b.to_y = to_x, to_y
    -- Velocity-coupled arc: the faster the head was moving, the more the inherited
    -- velocity is rotated (sign alternates by asset), so a flick sweeps the trail
    -- along curved paths instead of one straight line. Magnitude is preserved.
    local speed = math.sqrt((vx or 0) ^ 2 + (vy or 0) ^ 2)
    local arc = ARC_MAX_RAD * CORE.smoothstep(speed / ARC_REF_SPEED)
    if b.asset % 2 == 1 then arc = -arc end
    b.vx, b.vy = CORE.rotate(vx or 0, vy or 0, arc)
    local travel = math.sqrt((to_x - from_x) ^ 2 + (to_y - from_y) ^ 2)
    b.zeta = math.min(1, ENTER_ZETA + (1 - ENTER_ZETA) * travel / ENTER_ZETA_SPAN)
    b.born, b.active, b.spawn_order = born, true, z_index
    b.sx, b.sy = nil, nil
    b.exit_at, b.exit_x, b.exit_y = nil, nil, nil
    b.angle = CORE.trail_rotation(b.asset)
    return b
end
local function limit_vector(vx, vy, max_speed)
    local speed = math.sqrt(vx * vx + vy * vy)
    if speed > max_speed and speed > 0 then
        local k = max_speed / speed
        return vx * k, vy * k
    end
    return vx, vy
end
-- Reveal choreography. Bitmap overlays cannot fade, so badges leave by
-- motion: each is flung radially outward from the screen centre, newest first,
-- and is dropped once fully off-screen. Pinned at the first reveal tick.
local function begin_reveal(live, cx, cy, w, h)
    for rank, b in ipairs(live) do
        if not b.exit_at then
            local dx, dy = b.x - cx, b.y - cy
            local len = math.sqrt(dx * dx + dy * dy)
            if len < 24 then
                -- Stacked on the centre: spread by the golden angle.
                local a = b.asset * 2.399963
                dx, dy, len = math.cos(a), math.sin(a), 1
            end
            local asset = STICKER_ASSETS[b.asset]
            local half = asset and math.max(asset.w, asset.h) * 0.5 or 105
            local reach = math.sqrt(w * w + h * h) * 0.5 + half * 2
            b.exit_x, b.exit_y = cx + dx / len * reach, cy + dy / len * reach
            b.exit_at = fade_started + (rank - 1) * EXIT_STAGGER
        end
    end
end
-- ASS alpha: 0 is opaque. The canvas eases in (0.16 s, quadratic) at arm time and
-- dissolves with a 280 ms cubic curtain-lift ease-out during the reveal.
local function canvas_alpha(now)
    local opacity = 1
    if started then
        opacity = CORE.ease_out((now - started) / INTRO_FADE)
    end
    if fade_started then
        opacity = opacity * (1 - CORE.ease_out_cubic((now - fade_started) / REVEAL_FADE))
    end
    return math.floor((1 - opacity) * 255 + 0.5)
end
local function curtain_lift_offset(now, h)
    if not fade_started then return 0 end
    local progress = CORE.smoothstep((now - fade_started) / CURTAIN_LIFT)
    return CORE.round(h * 0.05 * progress)
end
local function digit_event(out, x, y, digit, color, band, fs, alpha_hex)
    out[#out + 1] = string.format(
        "{\\an5\\pos(%d,%d)\\bord0\\shad0\\clip(%d,%d,%d,%d)" ..
        "\\1c&H%s&\\alpha&H%s&\\fn%s\\fs%d}%d",
        x, y, band[1], band[2], band[3], band[4], color, alpha_hex, COUNTER_FONT, fs, digit)
end
local function digit_column(out, pos, x, y, scale, alpha_hex)
    local h = math.floor(165 * scale)
    local w = math.floor(h * 0.76)
    -- pos is the column spring's position in digit units; the spring itself
    -- supplies the roll easing, so the glyph settles with a tiny overshoot.
    local curr, next_d, frac = CORE.column_split(pos)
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
        digit_event(out, CORE.round(x), CORE.round(y - frac * h), curr, color, band, h, alpha_hex)
        if frac > 0.005 then
            digit_event(out, CORE.round(x), CORE.round(y + (1 - frac) * h), next_d, color, band, h, alpha_hex)
        end
    end
end
local function draw_digit(out, scale, alpha_hex, lift_px)
    -- Two individually clipped columns form a rolling 00..99 odometer (no % symbol).
    -- place 0 = ones (rightmost), place 1 = tens (to its left), so 47 reads "47".
    local right, base_y = width - 86 * scale, height - 104 * scale - (lift_px or 0)
    local step_x = 96 * scale
    for place = 1, 0, -1 do
        local x = right - place * step_x
        digit_column(out, cols[place + 1].pos, x, base_y, scale, alpha_hex)
    end
end
-- Pace the timer to the real display refresh (display-fps, clamped 60..144 Hz,
-- 60 Hz when unknown). Writing timeout only changes the next period, so a
-- monitor change never restarts the timer or the animation.
local function apply_refresh_rate()
    local fps = CORE.refresh_rate(mp.get_property_number("display-fps"), opts.max_fps)
    tick_interval = 1 / fps
    if ticking and timer then timer.timeout = tick_interval end
end
-- Steps every badge one frame and returns the live, ordered list in
-- active_buffer. Kept out of tick() to stay under LuaJIT's 60-upvalue limit.
local function step_badges(now, dt, w, h, cx, cy, count, idle)
    -- Badge physics, newest first (so the head is stepped before the badges
    -- that retire into it). Each badge is always in exactly one phase:
    --   enter  : underdamped spring toward its pointer-path point
    --   retire : critically damped pull into the head, removed once hidden
    --   exit   : radial fling off-screen during the reveal
    local live = live_buffer
    for i = #live, 1, -1 do live[i] = nil end
    for i = 1, count do
        if stickers[i].active then live[#live + 1] = stickers[i] end
    end
    table.sort(live, function(a, b) return a.spawn_order > b.spawn_order end)
    if fade_started and not reveal_pinned then
        begin_reveal(live, cx, cy, w, h)
        reveal_pinned = true
    end
    local head
    for _, b in ipairs(live) do
        if now - b.born < TRAIL_LIFETIME then head = b; break end
    end
    local active = active_buffer
    for i = #active, 1, -1 do active[i] = nil end
    for _, b in ipairs(live) do
        local age = now - b.born
        local phase = "enter"
        if b.exit_at and now >= b.exit_at then
            phase = "exit"
        elseif age >= TRAIL_LIFETIME then
            phase = "retire"
        end
        local gx, gy, omega, zeta
        local hx, hy
        if phase == "exit" then
            -- Soft start: stiffness ramps up so the fling accelerates instead of kicking.
            local ramp = CORE.smoothstep((now - b.exit_at) / EXIT_RAMP)
            gx, gy, omega, zeta = b.exit_x, b.exit_y, CORE.lerp(EXIT_OMEGA * EXIT_SOFT, EXIT_OMEGA, ramp), 1
        elseif phase == "retire" then
            gx, gy = head and head.x or cache_x, head and head.y or cache_y
            hx, hy = gx, gy
            -- Hand off from the badge's own enter spring to the pull into the head over
            -- RETIRE_BLEND seconds, so neither the target nor the stiffness jumps.
            local k = CORE.smoothstep((age - TRAIL_LIFETIME) / RETIRE_BLEND)
            gx, gy = CORE.lerp(b.to_x, gx, k), CORE.lerp(b.to_y, gy, k)
            omega = CORE.lerp(ENTER_OMEGA * (ENTER_JITTER[b.asset] or 1), RETIRE_OMEGA, k)
            zeta = CORE.lerp(b.zeta or ENTER_ZETA, 1, k)
        else
            gx, gy = b.to_x, b.to_y
            omega, zeta = ENTER_OMEGA * (ENTER_JITTER[b.asset] or 1), b.zeta or ENTER_ZETA
        end
        b.x, b.vx = CORE.spring_step(b.x, b.vx, gx, dt, omega, zeta)
        b.y, b.vy = CORE.spring_step(b.y, b.vy, gy, dt, omega, zeta)
        if phase == "enter" then
            -- The enter target is fixed, so a spring inside the deadband is
            -- pinned: a stationary badge sits on one pixel instead of ringing.
            b.x, b.vx = CORE.settle(b.x, b.vx, gx, SETTLE_PX, SETTLE_VEL)
            b.y, b.vy = CORE.settle(b.y, b.vy, gy, SETTLE_PX, SETTLE_VEL)
        end
        local done = false
        if phase == "retire" then
            local ddx, ddy = b.x - hx, b.y - hy
            done = ddx * ddx + ddy * ddy < RETIRE_NEAR * RETIRE_NEAR
                or age > TRAIL_LIFETIME + RETIRE_MAX
        elseif phase == "exit" then
            local asset = STICKER_ASSETS[b.asset]
            local margin = asset and math.max(asset.w, asset.h) * 0.5 or 105
            done = b.x < -margin or b.x > w + margin or b.y < -margin or b.y > h + margin
        end
        if done then b.active = false else active[#active + 1] = b end
    end
    if idle and intro_spawned >= count and #active == 0 and z_index ~= 1 then z_index = 1 end
    return active
end

-- Counter milestones, creep, chase and the odometer springs for one frame.
local function update_counter(now, dt, scale)
    -- Real milestones only. Between them the goal creeps asymptotically toward
    -- (never reaching) the next one so a slow link reads as slow, not frozen.
    if file_loaded then set_progress(32) end
    if tracks_ready then set_progress(55) end
    local cache = cached_demuxer_duration
    if file_loaded and cache >= 2 then set_progress(78) end
    if current_frame_ready then
        -- First frame: sprint the counter to 99 while the reveal plays.
        shown_progress = CORE.progress_ease(shown_progress, 99, dt, PROGRESS_SPRINT_GAIN, PROGRESS_SPRINT_MAX)
    else
        local goal = target_progress
        if CREEP then goal = CORE.creep(target_progress, now - target_changed_at) end
        shown_progress = CORE.progress_ease(shown_progress, goal, dt)
    end
    shown_progress = clamp(shown_progress, 0, 99)
    local ones_target = CORE.odometer_target(shown_progress)
    cols[1].pos, cols[1].vel = CORE.spring_step(
        cols[1].pos, cols[1].vel, ones_target, dt, ODO_ONES.omega, ODO_ONES.zeta)
    -- The deadband is 0.35 px expressed in digit units, so the glyph locks onto
    -- its slot exactly instead of leaving a fractional roll behind.
    local digit_px = math.max(1, math.floor(165 * scale))
    cols[1].pos, cols[1].vel = CORE.settle(
        cols[1].pos, cols[1].vel, ones_target, SETTLE_PX / digit_px, SETTLE_VEL / digit_px)
    cols[2].pos = CORE.tens_position(cols[1].pos)
end

-- Pointer target for one frame: the idle figure-8 blended toward the
-- velocity-predicted cursor. Kept out of tick() to stay under LuaJIT's 60-upvalue limit.
local function pointer_target(now, dt, inv_dt, w, h, cx, cy)
    -- The pointer arrives through the mouse-pos observer. mpv reports
    -- hover=false when the pointer leaves the window; with no movement there is
    -- no mousePos delta, so drive the same cursor along the idle path.
    local mouse = cached_mouse
    local hover = mouse and mouse.hover == true
    if mouse and mouse.x and mouse.y then
        mouse_x, mouse_y = mouse.x, mouse.y
        local dx_m, dy_m = mouse_x - previous_mouse_x, mouse_y - previous_mouse_y
        if hover and math.abs(dx_m) + math.abs(dy_m) > 0.7 then last_mouse_time = now end
        mouse_vx, mouse_vy = CORE.smooth_velocity(
            mouse_vx, mouse_vy, dx_m * inv_dt, dy_m * inv_dt, dt, POINTER_VEL_TAU)
        previous_mouse_x, previous_mouse_y = mouse_x, mouse_y
    end
    local idle = not hover or now - last_mouse_time > 0.8
    local tx, ty = CORE.idle_path(now - started, cx, cy, math.min(w, h))
    -- Blend idle path -> velocity-predicted pointer instead of switching: the
    -- target glides to the cursor (fast) and drifts back to the idle path (slow).
    local blend_goal = idle and 0 or 1
    local tau = blend_goal > mouse_blend and BLEND_UP or BLEND_DOWN
    mouse_blend = mouse_blend + (blend_goal - mouse_blend) * (1 - math.exp(-dt / tau))
    tx = tx + (mouse_x - tx) * mouse_blend
    ty = ty + (mouse_y - ty) * mouse_blend
    tx, ty = CORE.predict_target(
        tx, ty, mouse_vx * mouse_blend, mouse_vy * mouse_blend, POINTER_LEAD_S, POINTER_LEAD_MAX_PX)
    return tx, ty, idle
end

local function tick(now)
    if not visible then return end
    if not started then return end
    if now - last_ready_poll >= READY_POLL then
        last_ready_poll = now
        frame_arrived()
    end
    if not fade_started and max_visible_deadline and now >= max_visible_deadline then
        trace("ceiling " .. MAX_VISIBLE_SECONDS .. "s reached without a ready frame")
        fade_started = now
        restore_titlebar()
    end
    local dt = CORE.frame_dt(now, last_time, 0.05)
    last_time = now
    if current_frame_ready and not fade_started and now >= (minimum_visible_until or 0) then
        set_progress(99)
        fade_started = now
        restore_titlebar()
    end
    -- The reference trail is a 12-sticker effect tuned at 60 Hz. Reducing the
    -- count under load collapses the stickers onto one coordinate, so every
    -- sticker stays in the chain; dt-normalised motion keeps it rate-independent.
    if fade_started and now - fade_started >= REVEAL_TOTAL then cleanup(); return end

    -- width/height are pushed by the osd-dimensions observer.
    local w, h = width, height
    local cx, cy, scale = center_and_scale()
    local count = #stickers
    -- The pointer arrives through the mouse-pos observer; pointer_target blends the
    -- idle figure-8 toward the velocity-predicted cursor.
    local inv_dt = dt > 0 and 1 / dt or 0
    local tx, ty, idle = pointer_target(now, dt, inv_dt, w, h, cx, cy)

    -- cacheMousePos: exactly 0.1 of the remaining distance per 60 Hz frame,
    -- normalized by dt so neither a dropped frame nor a 144 Hz tick changes the follow speed.
    local old_cache_x, old_cache_y = cache_x, cache_y
    local factor = CORE.lerp_factor(TRAIL_LERP, dt, REFERENCE_FPS)
    cache_x = cache_x + (tx - cache_x) * factor
    cache_y = cache_y + (ty - cache_y) * factor
    -- Head velocity: new badges are born carrying a share of it.
    local birth_vx, birth_vy = limit_vector(
        (cache_x - old_cache_x) * inv_dt * ENTER_INHERIT,
        (cache_y - old_cache_y) * inv_dt * ENTER_INHERIT, MAX_BIRTH_SPEED)

    -- The 80 px reference spacing is calibrated for a 760 px viewport. Scale
    -- it with the window so a small window is not empty and 4K is not packed.
    local spacing = TRAIL_THRESHOLD * clamp(math.min(w, h) / TRAIL_REF_HEIGHT, 0.75, 1.5)
    -- No new badges once the reveal has started: they would pop in mid-exit.
    if not fade_started then
        if intro_spawned < count and now - started >= INTRO_DELAY + intro_spawned * REFERENCE_STAGGER then
            spawn_sticker(now, cache_x, cache_y, tx, ty, birth_vx, birth_vy)
            intro_spawned = intro_spawned + 1
            last_spawn_x, last_spawn_y = tx, ty
        else
            -- Walk the pointer segment in spacing-sized steps from a fixed origin.
            local origin_x, origin_y = last_spawn_x, last_spawn_y
            local dx, dy = tx - origin_x, ty - origin_y
            local distance = math.sqrt(dx * dx + dy * dy)
            local steps = math.min(TRAIL_MAX_PER_TICK, math.floor(distance / spacing))
            for k = 1, steps do
                local ratio = k / steps
                local px, py = origin_x + dx * ratio, origin_y + dy * ratio
                spawn_sticker(now - (steps - k) / REFERENCE_FPS, cache_x, cache_y, px, py, birth_vx, birth_vy)
                last_spawn_x, last_spawn_y = px, py
            end
        end
    end

    local active = step_badges(now, dt, w, h, cx, cy, count, idle)

    update_counter(now, dt, scale)

    local alpha = canvas_alpha(now)
    if fade_started and alpha >= 255 then
        -- The ASS canvas and odometer are already invisible. Stop rebuilding
        -- their bytes; the sticker overlays are separate ids and keep gliding.
        render_sticker_overlays(active, #active)
        update_titlebar_stage()
        return
    end
    local alpha_hex = string.format("%02X", alpha)
    local lift_px = curtain_lift_offset(now, h)
    local curtain_h = math.max(0, h - lift_px)
    local out = draw_buffer
    for i = #out, 1, -1 do out[i] = nil end
    local back = CANVAS_ASS
    -- ASS alpha is hex: %02X keeps 00 (opaque) while loading so the warm
    -- off-white canvas is actually painted, and dissolves via curtain lift.
    out[#out + 1] = "{\\an7\\pos(0,0)\\bord0\\shad0\\1c&H" .. back ..
        "&\\alpha&H" .. alpha_hex .. "&\\p1}m 0 0 l " .. w .. " 0 l " .. w .. " " .. curtain_h ..
        " l 0 " .. curtain_h .. " l 0 0{\\p0}"
    -- The newest active badge is first, so it keeps overlay id 22 on top.
    render_sticker_overlays(active, #active)
    update_titlebar_stage()
    draw_digit(out, scale, alpha_hex, lift_px)
    -- Skip the update when nothing changed (settled digits, opaque canvas).
    local data = table.concat(out, "\n")
    if data ~= last_overlay_data or w ~= last_res_x or h ~= last_res_y then
        last_overlay_data, last_res_x, last_res_y = data, w, h
        overlay.res_x, overlay.res_y, overlay.data = w, h, data
        overlay:update()
    end
end

local function reset_trail(cx, cy)
    cache_x, cache_y = cx, cy
    last_spawn_x, last_spawn_y = cx, cy
    img_position, z_index, intro_spawned = 0, 1, 0
    mouse_vx, mouse_vy, mouse_blend = 0, 0, 0
    for i = 1, 12 do
        local b = stickers[i]
        b.x, b.y, b.vx, b.vy = cx, cy, 0, 0
        b.to_x, b.to_y = cx, cy
        b.born, b.active, b.spawn_order = 0, false, 0
        b.sx, b.sy = nil, nil
        b.exit_at, b.exit_x, b.exit_y = nil, nil, nil
        b.angle = CORE.trail_rotation(i)
    end
end

arm_cold = function(restart)
    cold_armed = true
    if visible and timer and not restart then return end
    reveal_pinned = false
    if visible and restart then
        -- A failover or replacement while the loader is up. If it had already
        -- begun revealing, bring the whole scene back (badges, counter) rather
        -- than resuming half-way out of the exit.
        local was_revealing = fade_started ~= nil
        file_loaded, tracks_ready, current_frame_ready = false, false, false
        playback_restarted, has_video_track, fade_started = false, true, nil
        playback_restart_at, fallback_traced = nil, false
        minimum_visible_until = mp.get_time() + 0.140
        max_visible_deadline = mp.get_time() + MAX_VISIBLE_SECONDS
        if was_revealing then
            local cx, cy = center_and_scale()
            reset_trail(cx, cy)
            reset_progress(4)
            started = mp.get_time()
            last_window_title = nil
        end
        target_progress = math.max(target_progress, 4)
        return
    end
    cleanup()
    cold_armed, visible = true, true
    minimum_visible_until = mp.get_time() + 0.140
    trace("armed; minimum 140ms")
    reset_progress(restart and 4 or 0)
    dimensions()
    local cx, cy = center_and_scale()
    previous_mouse_x, previous_mouse_y, last_mouse_time = 0, 0, 0
    reset_trail(cx, cy)
    local function first_tick()
        if not visible then return end
        started, last_time = mp.get_time(), mp.get_time()
        last_ready_poll = 0
        max_visible_deadline = started + MAX_VISIBLE_SECONDS
        trace("overlay visible")
        apply_refresh_rate()
        trace(string.format("tick %.1f Hz", 1 / tick_interval))
        timer = mp.add_periodic_timer(tick_interval, function() tick(mp.get_time()) end)
        ticking = true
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
    cached_demuxer_duration = 0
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
    cached_paused_for_cache = value
    if value == false then frame_arrived() end
end)
mp.observe_property("seeking", "bool", function(_, value)
    cached_seeking = value
    if value == false then frame_arrived() end
end)
mp.observe_property("pause", "bool", function(_, value)
    cached_pause = value
end)
mp.observe_property("core-idle", "bool", function(_, value)
    cached_core_idle = value
    if value == false then frame_arrived() end
end)
mp.observe_property("demuxer-cache-duration", "number", function(_, value)
    cached_demuxer_duration = tonumber(value) or 0
    -- is_frame_truly_ready() owns the real floor (1.5 s VOD / 0.5 s live), so a
    -- low threshold here only decides when to re-check, never when to reveal.
    if cached_demuxer_duration >= 0.5 then frame_arrived() end
end)
mp.observe_property("mouse-pos", "native", function(_, value) cached_mouse = value end)
-- The window can resize or move to another monitor mid-load. Neither touches
-- the sticker overlays: positions are recomputed from the new size on the next
-- tick, and unchanged integer state is never re-sent.
mp.observe_property("osd-dimensions", "native", function(_, value)
    if type(value) ~= "table" then return end
    local w, h = tonumber(value.w), tonumber(value.h)
    if w and h and w > 0 and h > 0 then width, height = CORE.round(w), CORE.round(h) end
end)
mp.observe_property("display-fps", "number", function() apply_refresh_rate() end)
mp.register_event("end-file", on_end_file)
mp.register_event("shutdown", cleanup)

-- Hosts may arm early too; start-file is the reliable cold and reuse fallback.
mp.register_script_message("enhanced-mpv-loading", function() arm_cold(true) end)
mp.register_script_message("loading-screen-status", function(status)
    raw_stage_status = tostring(status or "")
    update_titlebar_stage()
end)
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
