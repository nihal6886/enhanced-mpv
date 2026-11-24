local mp = require("mp")
local config_dir = mp.get_property("config-dir") or ""
package.path = config_dir:gsub("\\", "/") .. "/scripts/script-modules/?.lua;" .. package.path
local core = require("loading-screen-core")

local x, v = core.spring(0, 0, 100, 1)
assert(x == 70 and v == 1400, "spring dt must clamp to 50 ms")
local x2, v2 = core.spring(x, v, 100, 0.016)
assert(x2 > x and v2 > 0, "spring must approach its target")
assert(core.progress(10, 15, 1) == 15, "progress must stop at its milestone")
assert(core.progress(10, 5, 0.1) == 10, "progress must not move backwards")
local digit, offset = core.digit_offset(9.5, 0, 20)
assert(digit == 9 and offset == 190, "ones column must approach the next digit")
digit, offset = core.digit_offset(10, 0, 20)
assert(digit == 0 and offset == 0, "wrapped digit column must reset at ten")
digit, offset = core.digit_offset(99.5, 1, 20)
assert(digit == 9 and offset == 199, "tens column must roll smoothly")
print("LOADING_SCREEN_CORE_TESTS_PASSED")
mp.commandv("quit")
