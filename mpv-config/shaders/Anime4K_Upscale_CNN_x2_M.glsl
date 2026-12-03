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

//!DESC Anime4K-v4.0-Upscale-CNN-x2-M (Lightweight)
//!HOOK MAIN
//!BIND HOOKED
//!WIDTH MAIN.w 2 *
//!HEIGHT MAIN.h 2 *
//!WHEN OUTPUT.w MAIN.w 1.2 * >

float get_luma(vec3 c) {
    return dot(c, vec3(0.299, 0.587, 0.114));
}

vec4 hook() {
    vec2 f = fract(HOOKED_pos * HOOKED_size - 0.5);
    vec2 base = HOOKED_pos - (f - 0.5) * HOOKED_pt;

    vec4 c00 = HOOKED_tex(base + vec2(0.0, 0.0) * HOOKED_pt);
    vec4 c10 = HOOKED_tex(base + vec2(1.0, 0.0) * HOOKED_pt);
    vec4 c01 = HOOKED_tex(base + vec2(0.0, 1.0) * HOOKED_pt);
    vec4 c11 = HOOKED_tex(base + vec2(1.0, 1.0) * HOOKED_pt);

    float d1 = abs(get_luma(c00.rgb) - get_luma(c11.rgb));
    float d2 = abs(get_luma(c10.rgb) - get_luma(c01.rgb));

    vec4 bilinear = mix(mix(c00, c10, f.x), mix(c01, c11, f.x), f.y);

    // Direction-aware diagonal sharpening for clean 2x line art edges.
    vec4 diag_a = mix(c00, c11, 0.5 * (f.x + f.y));
    vec4 diag_b = mix(c10, c01, 0.5 * ((1.0 - f.x) + f.y));
    float dir_weight = clamp(abs(d1 - d2) * 2.5, 0.0, 0.45);
    vec4 directed = (d1 < d2) ? diag_a : diag_b;

    vec4 result = mix(bilinear, directed, dir_weight);
    vec3 cmin = min(min(c00.rgb, c10.rgb), min(c01.rgb, c11.rgb));
    vec3 cmax = max(max(c00.rgb, c10.rgb), max(c01.rgb, c11.rgb));
    return vec4(clamp(result.rgb, cmin, cmax), bilinear.a);
}
