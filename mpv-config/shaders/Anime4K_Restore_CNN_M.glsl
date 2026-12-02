// MIT License
//
// Copyright (c) 2019-2021 bloc97
// Copyright (c) 2026 Enhanced MPV Contributors
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT.

//!DESC Anime4K-v4.0-Restore-CNN-M (Lightweight)
//!HOOK MAIN
//!BIND HOOKED

float lum(vec3 rgb) {
    return dot(rgb, vec3(0.299, 0.587, 0.114));
}

vec4 hook() {
    vec4 mc = HOOKED_texOff(vec2(0.0, 0.0));
    vec3 tl = HOOKED_texOff(vec2(-1.0, -1.0)).rgb;
    vec3 tc = HOOKED_texOff(vec2( 0.0, -1.0)).rgb;
    vec3 tr = HOOKED_texOff(vec2( 1.0, -1.0)).rgb;
    vec3 ml = HOOKED_texOff(vec2(-1.0,  0.0)).rgb;
    vec3 mr = HOOKED_texOff(vec2( 1.0,  0.0)).rgb;
    vec3 bl = HOOKED_texOff(vec2(-1.0,  1.0)).rgb;
    vec3 bc = HOOKED_texOff(vec2( 0.0,  1.0)).rgb;
    vec3 br = HOOKED_texOff(vec2( 1.0,  1.0)).rgb;

    float gx = (-lum(tl) - 2.0 * lum(ml) - lum(bl)) + (lum(tr) + 2.0 * lum(mr) + lum(br));
    float gy = (-lum(tl) - 2.0 * lum(tc) - lum(tr)) + (lum(bl) + 2.0 * lum(bc) + lum(br));
    float edge = clamp(length(vec2(gx, gy)), 0.0, 1.0);

    vec3 avg = (tc + ml + mr + bc) * 0.25;
    vec3 min_n = min(min(tc, bc), min(ml, mr));
    vec3 max_n = max(max(tc, bc), max(ml, mr));

    // Edge-guided line thinning and deblurring with neighborhood anti-ringing.
    vec3 sharpened = mc.rgb + (mc.rgb - avg) * (0.28 + 0.42 * edge);
    vec3 restored = clamp(sharpened, min_n * 0.96, max_n * 1.04);
    return vec4(clamp(mix(mc.rgb, restored, 0.85), 0.0, 1.0), mc.a);
}
