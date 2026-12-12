const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

test("an open menu repaginates on Page Down, retains selection on resize and releases its keys", (t) => {
  const lua = [process.env.LUA_BIN, "luajit", "lua"].filter(Boolean).find((bin) =>
    spawnSync(bin, ["-v"], { timeout: 2000 }).status === 0);
  if (!lua) return t.skip("set LUA_BIN to run Lua menu navigation");
  const scriptDir = path.resolve(__dirname, "../../mpv-config/scripts");
  const input = `
local messages, keys, observers = {}, {}, {}
local noop = function() end
local dims = { w = 1080, h = 1920 }
local overlay = { update = noop, remove = noop }
local items = {}
for i = 1, 24 do items[i] = {title = "Track " .. i, value = {"select", i}, keep_open = true} end
local selected
package.loaded.mp = {
  create_osd_overlay = function() return overlay end,
  command_native = function(cmd)
    if cmd[2]:find("script%-modules") then return arg[1] .. "/script-modules/?.lua" end
  end,
  get_property_native = function() return dims end,
  register_event = noop, add_key_binding = noop,
  add_forced_key_binding = function(_, name, fn) keys[name] = fn end,
  remove_key_binding = function(name) keys[name] = nil end,
  register_script_message = function(name, fn) messages[name] = fn end,
  observe_property = function(name, _, fn) observers[name] = fn end,
  commandv = function(_, i) selected = i end,
}
package.loaded["mp.msg"] = {info = noop}
package.loaded["mp.utils"] = {parse_json = function() return {title = "Tracks", items = items} end}
dofile(arg[1] .. "/player-menus.lua")
messages["open-menu"]("fixture")
assert(overlay.res_x == 608 and overlay.res_y == 1080)
keys["empv-menu-pgdn"]()
keys["empv-menu-enter"]()
assert(selected == 19)
dims = { w = 2560, h = 1080 }
observers["osd-dimensions"]()
assert(overlay.res_x == 2560)
keys["empv-menu-enter"]()
assert(selected == 19)
keys["empv-menu-pgdn"]()
keys["empv-menu-enter"]()
assert(selected == 24)
keys["empv-menu-pgup"]()
keys["empv-menu-enter"]()
assert(selected == 6)
keys["empv-menu-esc"]()
assert(next(keys) == nil)
`;
  const result = spawnSync(lua, ["-", scriptDir], { input, encoding: "utf8", timeout: 5000 });
  assert.equal(result.status, 0, result.stderr);
});
