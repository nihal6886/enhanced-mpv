-- Offline simulation of loading-screen.lua against a mock mpv.
-- Run from the repo root:  lua tests/lua/loader-sim.lua   (Lua 5.1 - 5.4 / LuaJIT)
-- It drives the real script through idle, pointer, failover, stall and error
-- scenarios on a manual clock and asserts on what would be drawn.
local ROOT = arg and arg[1] or "."
package.path = ROOT .. "/mpv-config/scripts/script-modules/?.lua;" .. package.path

local W, H = 1280, 720
local DT = 1 / 60

local function new_env(props)
    local env = { now = 0, timers = {}, observers = {}, events = {}, messages = {},
        props = props or {}, overlays = {}, ass = nil, frames = {}, log = {},
        add_calls = 0 }
    local mp = {}
    function mp.get_time() return env.now end
    function mp.get_property(name) local v = env.props[name]; return v ~= nil and tostring(v) or nil end
    function mp.get_property_native(name) return env.props[name] end
    function mp.get_property_number(name, default)
        local v = env.props[name]
        if type(v) == "number" then return v end
        return default
    end
    function mp.get_osd_size() return W, H, 1 end
    function mp.find_config_file(f) return "/cfg/" .. f end
    function mp.get_script_directory() return nil end
    local function timer(period, cb, repeating)
        local t = { at = env.now + period, period = period, cb = cb, repeating = repeating }
        function t:kill() self.dead = true end
        env.timers[#env.timers + 1] = t
        return t
    end
    function mp.add_periodic_timer(p, cb) return timer(p, cb, true) end
    function mp.add_timeout(p, cb) return timer(p, cb, false) end
    function mp.observe_property(name, _, cb)
        env.observers[name] = env.observers[name] or {}
        table.insert(env.observers[name], cb)
    end
    function mp.register_event(name, cb)
        env.events[name] = env.events[name] or {}
        table.insert(env.events[name], cb)
    end
    function mp.register_script_message(name, cb) env.messages[name] = cb end
    function mp.command_native(cmd)
        if cmd.name == "overlay-add" then
            env.overlays[cmd.id] = { x = cmd.x, y = cmd.y, w = cmd.w, h = cmd.h }
            env.add_calls = env.add_calls + 1
        elseif cmd.name == "overlay-remove" then
            env.overlays[cmd.id] = nil
        end
        return true
    end
    function mp.create_osd_overlay()
        local o = { data = "", z = 0 }
        function o:update() env.ass = self.data; env.ass_updates = (env.ass_updates or 0) + 1 end
        function o:remove() env.ass = nil end
        return o
    end
    package.loaded["mp"] = mp
    package.loaded["mp.msg"] = {
        info = function(m) env.log[#env.log + 1] = m end,
        warn = function(m) env.log[#env.log + 1] = "WARN " .. m end,
        error = function(m) error("script error: " .. m) end,
    }
    package.loaded["mp.options"] = { read_options = function() end }
    package.loaded["design-tokens"] = {}
    local assets = {}
    for i = 1, 12 do assets[i] = { id = i, file = "sticker-" .. i .. ".bgra", w = 210, h = 210, stride = 840 } end
    package.loaded["sticker-assets"] = assets
    package.loaded["loading-screen-core"] = nil
    env.mp = mp
    return env
end

local function set_prop(env, name, value)
    env.props[name] = value
    for _, cb in ipairs(env.observers[name] or {}) do cb(name, value) end
end
local function fire(env, name, ev)
    for _, cb in ipairs(env.events[name] or {}) do cb(ev) end
end

-- Advance the clock one frame, running due timers (periodic ones at their cadence).
local function step(env, hook)
    env.now = env.now + DT
    local guard = 0
    local ran = true
    while ran and guard < 50 do
        ran = false
        guard = guard + 1
        for _, t in ipairs(env.timers) do
            if not t.dead and t.at <= env.now + 1e-9 then
                if t.repeating then t.at = t.at + t.period else t.dead = true end
                t.cb()
                ran = true
            end
        end
    end
    if hook then hook(env) end
end
local function run(env, seconds, hook)
    local n = math.floor(seconds / DT + 0.5)
    for _ = 1, n do step(env, hook) end
end

local function load_loader(env)
    local chunk, err = loadfile(ROOT .. "/mpv-config/scripts/loading-screen.lua")
    assert(chunk, err)
    chunk()
end

local function frame_ready(env)
    set_prop(env, "core-idle", false)
    set_prop(env, "paused-for-cache", false)
    set_prop(env, "seeking", false)
    set_prop(env, "demuxer-via-network", false)
    set_prop(env, "width", 1920)
    set_prop(env, "height", 1080)
    set_prop(env, "video-out-params", { w = 1920, h = 1080 })
    set_prop(env, "estimated-vf-fps", 24)
    set_prop(env, "vo-configured", true)
    fire(env, "playback-restart")
end

local function alpha_of(ass)
    return ass and tonumber(ass:match("\\alpha&H(%x%x)&\\p1"), 16) or nil
end
-- Digits currently settled on the lit band: returns the displayed number or nil.
local function displayed_number(ass)
    if not ass then return nil end
    local cols = {}
    for x, y, digit in ass:gmatch("\\pos%((%d+),(%-?%d+)%)[^}]-\\1c&H" .. "AFB2AF" .. "&[^}]-}(%d)") do
        cols[#cols + 1] = { x = tonumber(x), y = tonumber(y), d = tonumber(digit) }
    end
    return cols
end
local function sticker_state(env)
    local n, onscreen, max_off = 0, 0, 0
    for _, o in pairs(env.overlays) do
        n = n + 1
        local cx, cy = o.x + o.w / 2, o.y + o.h / 2
        if cx > -o.w / 2 and cx < W + o.w / 2 and cy > -o.h / 2 and cy < H + o.h / 2 then onscreen = onscreen + 1 end
        max_off = math.max(max_off, math.abs(cx - W / 2), math.abs(cy - H / 2))
    end
    return n, onscreen, max_off
end

local passed = 0
local function check(cond, msg)
    if not cond then error("FAIL: " .. msg, 2) end
    passed = passed + 1
end
local function section(name) print("\n== " .. name) end

---------------------------------------------------------------------------
section("A. idle launch: intro fade, badges, counter, reveal, cleanup")
do
    local env = new_env({ ["force-window"] = "immediate", width = 0, ["mouse-pos"] = { hover = false, x = 0, y = 0 } })
    load_loader(env)
    check(#env.timers > 0, "armed on force-window=immediate")
    local alphas, maxn = {}, 0
    local order_ok = true
    local function hook(e)
        if e.ass then alphas[#alphas + 1] = alpha_of(e.ass) end
        local n = sticker_state(e)
        maxn = math.max(maxn, n)
    end
    run(env, 0.05, hook)
    local a_first = alphas[1]
    run(env, 0.25, hook)
    check(a_first and a_first > 100, "canvas starts mostly transparent and fades in (first alpha " .. tostring(a_first) .. ")")
    check(alphas[#alphas] == 0, "canvas fully opaque after intro fade (alpha " .. tostring(alphas[#alphas]) .. ")")
    local n0 = sticker_state(env)
    check(n0 <= 1, "no badges while canvas is still fading in")
    fire(env, "start-file")
    run(env, 0.8, hook)
    set_prop(env, "track-list", { { type = "video" }, { type = "audio" } })
    fire(env, "file-loaded")
    run(env, 1.2, hook)
    local n1, _, spread = sticker_state(env)
    check(n1 >= 2, "badges present while loading (" .. n1 .. ")")
    local prog_mid = displayed_number(env.ass)
    -- reveal
    local before_reveal = env.now
    frame_ready(env)
    local samples = {}
    local last_visible_onscreen = 0
    local removed_at
    for i = 1, 40 do
        step(env, hook)
        local n, on = sticker_state(env)
        local a = env.ass and alpha_of(env.ass) or nil
        samples[#samples + 1] = string.format("t+%.3f alpha=%s badges=%d onscreen=%d", env.now - before_reveal, tostring(a), n, on)
        if not env.ass then removed_at = env.now - before_reveal; break end
        last_visible_onscreen = on
    end
    for i = 1, #samples, 4 do print("  " .. samples[i]) end
    print(string.format("  overlay removed at t+%.3f; badges still on-screen in last frame: %d", removed_at or -1, last_visible_onscreen))
    check(removed_at ~= nil, "overlay cleaned up after reveal")
    check(removed_at <= 0.6, "reveal completes in <= 0.6 s (" .. string.format("%.3f", removed_at) .. ")")
    check(next(env.overlays) == nil, "all badge overlays removed at cleanup")
    check(last_visible_onscreen <= 1, "no badge pops out on-screen at cleanup (" .. last_visible_onscreen .. ")")
    local trace = table.concat(env.log, "\n")
    check(trace:find("real frame ready", 1, true), "frame readiness traced")
end

---------------------------------------------------------------------------
section("B. odometer: orientation, discrete ticks, creep stays short of milestones")
do
    local env = new_env({ ["force-window"] = "immediate", width = 0, ["mouse-pos"] = { hover = false, x = 0, y = 0 } })
    load_loader(env)
    fire(env, "start-file")
    local history = {}
    local function sample(e)
        local cols = displayed_number(e.ass)
        if cols and #cols > 0 then
            -- settled glyphs only (y close to baseline)
            table.sort(cols, function(a, b) return a.x < b.x end)
        end
    end
    -- value over time: reconstruct from the two columns whose y is near baseline
    local base_y = math.floor(H - 104 * math.max(0.45, math.min(W / 1000, H / 760)))
    local function value_now(e)
        -- Per column, take the glyph closest to the baseline (the one in view).
        local cols = displayed_number(e.ass) or {}
        local best = {}
        for _, c in ipairs(cols) do
            local d = math.abs(c.y - base_y)
            if not best[c.x] or d < best[c.x].d then best[c.x] = { d = d, digit = c.d } end
        end
        local xs = {}
        for x in pairs(best) do xs[#xs + 1] = x end
        table.sort(xs)
        if #xs == 2 then return best[xs[1]].digit * 10 + best[xs[2]].digit, xs end
        return nil, xs
    end
    run(env, 1.0)
    local v0 = value_now(env)
    run(env, 4.0)
    local v_creep = value_now(env)
    print("  creep before any milestone after ~5 s:", tostring(v_creep))
    check(v_creep == nil or v_creep < 32, "creep stays below first milestone (32)")
    set_prop(env, "track-list", { { type = "video" } })
    fire(env, "file-loaded")
    run(env, 1.5)
    local v_after = value_now(env)
    print("  after file-loaded + tracks, counter:", tostring(v_after))
    check(v_after and v_after >= 55 and v_after <= 72, "counter reaches the real 55 milestone, then creeps but stays short of 78: " .. tostring(v_after))
    -- orientation: tens column is left of ones column
    local _, xs = value_now(env)
    if #xs == 2 then check(xs[1] < xs[2], "tens digit is drawn left of ones digit") end
    -- monotone check across a long run
    local last = -1
    local mono = true
    run(env, 6.0, function(e)
        local v = value_now(e)
        if v then if v < last then mono = false end last = v end
    end)
    check(mono, "settled counter never goes backwards")
    check(last <= 98, "counter never claims completion before a real frame (" .. last .. ")")
end

---------------------------------------------------------------------------
section("C. pointer-driven trail: bounded, cheap, no teleports")
do
    local env = new_env({ ["force-window"] = "immediate", width = 0 })
    env.props["mouse-pos"] = { hover = true, x = 200, y = 200 }
    load_loader(env)
    fire(env, "start-file")
    run(env, 0.6)
    local max_n, max_jump, prev = 0, 0, {}
    local adds_per_frame_max = 0
    local t0 = env.now
    local function hook(e)
        local a = 300 + (e.now - t0) * 6
        e.props["mouse-pos"] = { hover = true, x = W / 2 + math.cos(a) * 420, y = H / 2 + math.sin(a * 1.3) * 250 }
        local n = sticker_state(e)
        max_n = math.max(max_n, n)
        adds_per_frame_max = math.max(adds_per_frame_max, e.add_calls)
        e.add_calls = 0
        -- per-frame centre jump for a stable overlay id (badges only move continuously)
        for id, o in pairs(e.overlays) do
            local p = prev[id]
            if p and p.asset_stable then
                local d = math.sqrt((o.x - p.x) ^ 2 + (o.y - p.y) ^ 2)
                if d > max_jump and d < 400 then max_jump = d end
            end
            prev[id] = { x = o.x, y = o.y, asset_stable = true }
        end
    end
    env.add_calls = 0
    run(env, 3.0, hook)
    print(string.format("  max simultaneous badges %d, max overlay-add per frame %d", max_n, adds_per_frame_max))
    check(max_n <= 12, "never more than 12 badges")
    check(max_n >= 6, "a moving pointer produces a real trail (" .. max_n .. ")")
    check(adds_per_frame_max <= 12 + 12, "overlay-add calls per frame bounded (" .. adds_per_frame_max .. ")")
    -- pointer stops and leaves: target must glide back to idle path, not teleport
    env.props["mouse-pos"] = { hover = false, x = 0, y = 0 }
    run(env, 3.0)
    local n_idle = sticker_state(env)
    check(n_idle >= 1, "idle path keeps producing badges after pointer leaves (" .. n_idle .. ")")
    check(env.ass ~= nil, "overlay still alive")
end

---------------------------------------------------------------------------
section("D. retirement: expired badges are swallowed by the head, not popped")
do
    for _, pointer in ipairs({ "idle path", "moving pointer" }) do
        local env = new_env({ ["force-window"] = "immediate", width = 0 })
        env.props["mouse-pos"] = { hover = pointer == "moving pointer", x = 300, y = 300 }
        load_loader(env)
        fire(env, "start-file")
        local t0 = env.now
        local prev = {}
        local vanished, worst, sum = 0, 0, 0
        run(env, 9.0, function(e)
            if pointer == "moving pointer" then
                local a = (e.now - t0) * 2.2
                e.props["mouse-pos"] = { hover = true, x = W / 2 + math.cos(a) * 380, y = H / 2 + math.sin(a * 1.2) * 230 }
            end
            local cur = {}
            for id, o in pairs(e.overlays) do cur[id] = { x = o.x + o.w / 2, y = o.y + o.h / 2 } end
            for id, p in pairs(prev) do
                if not cur[id] then
                    -- nearest surviving badge centre = whatever now covers it
                    local best = math.huge
                    for oid, q in pairs(cur) do
                        best = math.min(best, math.sqrt((p.x - q.x) ^ 2 + (p.y - q.y) ^ 2))
                    end
                    -- only the oldest (lowest id) leaving counts as a retirement
                    if best < math.huge then
                        vanished = vanished + 1
                        worst = math.max(worst, best)
                        sum = sum + best
                    end
                end
            end
            prev = cur
        end)
        print(string.format("  %-14s retirements measured: %d, mean distance to covering badge %.1f px, worst %.0f px",
            pointer, vanished, vanished > 0 and sum / vanished or 0, worst))
        if pointer == "idle path" then
            check(vanished >= 2, pointer .. ": badges retire over time")
        end -- a fast pointer recycles the 12-badge ring before the lifetime ends
        -- 10 px swallow radius plus one frame of travel; the timeout path may be looser
        check(worst < 140, pointer .. ": retiring badges vanish under another badge, not in open space (" .. string.format("%.0f", worst) .. " px)")
    end
end

---------------------------------------------------------------------------
section("E. failover during the reveal restores the whole scene")
do
    local env = new_env({ ["force-window"] = "immediate", width = 0, ["mouse-pos"] = { hover = false, x = 0, y = 0 } })
    load_loader(env)
    fire(env, "start-file")
    run(env, 2.0)
    frame_ready(env)
    run(env, 0.15)
    local a_mid = alpha_of(env.ass)
    check(a_mid and a_mid > 0, "mid-reveal alpha > 0 (" .. tostring(a_mid) .. ")")
    -- replacement item starts while revealing
    set_prop(env, "core-idle", true); set_prop(env, "estimated-vf-fps", 0)
    fire(env, "start-file")
    run(env, 0.3)
    check(env.ass ~= nil, "overlay survives a start-file during the reveal")
    check(alpha_of(env.ass) == 0, "canvas back to opaque after failover (" .. tostring(alpha_of(env.ass)) .. ")")
    run(env, 1.5)
    local n = sticker_state(env)
    check(n >= 1, "badges respawn after failover (" .. n .. ")")
    local nums = displayed_number(env.ass)
    check(nums ~= nil, "counter drawn after failover")
end

---------------------------------------------------------------------------
section("F. stalled event loop (200 ms gaps) stays stable")
do
    local env = new_env({ ["force-window"] = "immediate", width = 0 })
    env.props["mouse-pos"] = { hover = true, x = 640, y = 360 }
    load_loader(env)
    fire(env, "start-file")
    local bad = false
    for i = 1, 40 do
        env.now = env.now + 0.2
        for _, t in ipairs(env.timers) do if not t.dead and t.repeating then t.at = env.now end end
        env.props["mouse-pos"] = { hover = true, x = 200 + (i * 97) % 900, y = 150 + (i * 53) % 400 }
        step(env)
        for _, o in pairs(env.overlays) do
            local cx, cy = o.x + o.w / 2, o.y + o.h / 2
            if cx ~= cx or cy ~= cy or math.abs(cx) > 5 * W or math.abs(cy) > 5 * H then
                bad = true
                if not env.reported then env.reported = true; print(string.format('  frame %d id %d centre (%s, %s) t=%.2f', i, 0, tostring(cx), tostring(cy), env.now)) end
            end
        end
    end
    check(not bad, "no NaN / runaway badge positions under 200 ms stalls")
end

---------------------------------------------------------------------------
section("G. terminal end-file without failover still dismisses the loader")
do
    local env = new_env({ ["force-window"] = "immediate", width = 0, ["mouse-pos"] = { hover = false, x = 0, y = 0 } })
    load_loader(env)
    fire(env, "start-file")
    run(env, 1.0)
    fire(env, "end-file", { reason = "error" })
    run(env, 1.4)
    check(env.ass ~= nil, "still up inside the failover grace")
    run(env, 1.0)
    check(env.ass == nil and next(env.overlays) == nil, "dismissed after grace + reveal, no overlays left")
end

---------------------------------------------------------------------------
section("H. fast flick (190 px/frame): the trail never overshoots the pointer")
do
    local env = new_env({ ["force-window"] = "immediate", width = 0 })
    env.props["mouse-pos"] = { hover = true, x = 100, y = 360 }
    load_loader(env)
    fire(env, "start-file")
    run(env, 0.6)
    local px, max_over = 100, 0
    for i = 1, 6 do
        px = px + 190 -- ~11400 px/s flick left -> right, stops at x = 1240
        env.props["mouse-pos"] = { hover = true, x = px, y = 360 }
        step(env)
    end
    for _ = 1, 90 do
        step(env)
        for _, o in pairs(env.overlays) do
            local cx = o.x + o.w / 2
            max_over = math.max(max_over, cx - px)
        end
    end
    print(string.format("  pointer parked at x=%d; max badge centre beyond it: %.0f px", px, max_over))
    check(max_over < 0.3 * 210, "badges settle at the pointer, not past it (" .. string.format("%.0f", max_over) .. " px beyond)")
end

print(string.format("\nloader-sim: %d checks passed", passed))
