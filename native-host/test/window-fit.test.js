"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

test("window fitting preserves backing scale, defers maximized windows and yields to later manual resizes", (t) => {
  const lua = [process.env.LUA_BIN, "luajit", "lua"].filter(Boolean)
    .find((bin) => spawnSync(bin, ["-v"], { timeout: 1000 }).status === 0);
  if (!lua) return t.skip("Lua interpreter unavailable");
  const script = path.resolve(__dirname, "../../mpv-config/scripts/window-fit.lua");
  const result = spawnSync(lua, ["-", script], { encoding: "utf8", timeout: 3000, input: `
local observers, state, writes = {}, {}, {}
package.loaded.mp = {
  observe_property = function(key, _, fn) observers[key] = fn end,
  get_property_native = function(key) return state[key] end,
  get_property_number = function(key) return state[key] end,
  set_property_number = function(_, value) table.insert(writes, value) end,
  add_timeout = function(_, fn) fn() end,
}
dofile(arg[1])
for i, dpi in ipairs({1, 1.25, 2}) do
  observers["video-out-params"](nil, nil)
  state["window-maximized"] = true
  state["osd-dimensions"] = { w = 1000*dpi, h = 600*dpi, ml = 100*dpi, mr = 100*dpi }
  state["current-window-scale"] = ((1000/800) + (600/600)) * dpi/2
  observers["video-out-params"](nil, {dw=800, dh=600})
  assert(#writes == i-1)
  state["window-maximized"] = false
  observers["window-maximized"]()
  assert(math.abs(writes[i] - dpi) < 0.00001)
  observers["osd-dimensions"]()
  assert(#writes == i)
end` });
  assert.equal(result.status, 0, result.stderr);
});
