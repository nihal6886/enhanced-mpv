-- Ask the VO for its native scale so rotation, pixel aspect and backing DPI
-- are accounted for exactly once. Resize once per change of video dimensions.
local mp = require("mp")
local signature
local pending = false

local function fit()
    if not pending or mp.get_property_native("fullscreen") or mp.get_property_native("window-maximized")
        or mp.get_property_native("window-minimized") then return end
    local box = mp.get_property_native("osd-dimensions")
    local scale = mp.get_property_number("current-window-scale")
    if not box or not scale or scale <= 0 or box.w <= 0 or box.h <= 0 then return end
    local width = box.w - (box.ml or 0) - (box.mr or 0)
    local height = box.h - (box.mt or 0) - (box.mb or 0)
    if width <= 0 or height <= 0 then return end
    pending = false
    if width >= box.w and height >= box.h then return end
    -- mpv reports the mean of its horizontal and vertical scale. Recover
    -- the fitted picture scale from the two measured viewport ratios.
    mp.set_property_number("current-window-scale", 2 * scale / (box.w / width + box.h / height))
end

mp.observe_property("video-out-params", "native", function(_, p)
    if not p or not p.dw or not p.dh or p.dw <= 0 or p.dh <= 0 then
        signature, pending = nil, false
        return
    end
    local key = string.format("%d/%d/%d", p.dw, p.dh, p.rotate or 0)
    if key ~= signature then
        signature, pending = key, true
        mp.add_timeout(0, fit)
    end
end)
for _, property in ipairs({"osd-dimensions", "fullscreen", "window-maximized", "window-minimized"}) do
    mp.observe_property(property, "native", function() mp.add_timeout(0, fit) end)
end
