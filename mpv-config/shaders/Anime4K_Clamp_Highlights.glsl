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

//!DESC Anime4K-v4.0-Clamp-Highlights (Lightweight)
//!HOOK MAIN
//!BIND HOOKED

float get_luma(vec4 c) {
    return dot(c.rgb, vec3(0.299, 0.587, 0.114));
}

vec4 hook() {
    vec4 center = HOOKED_texOff(vec2(0.0, 0.0));
    float l_center = get_luma(center);

    float l_n = get_luma(HOOKED_texOff(vec2(0.0, -1.0)));
    float l_s = get_luma(HOOKED_texOff(vec2(0.0,  1.0)));
    float l_w = get_luma(HOOKED_texOff(vec2(-1.0, 0.0)));
    float l_e = get_luma(HOOKED_texOff(vec2( 1.0, 0.0)));

    float local_max = max(max(l_n, l_s), max(l_w, l_e));
    float local_min = min(min(l_n, l_s), min(l_w, l_e));

    // Gently clamp isolated bright ringing overshoots to neighborhood range.
    float overshoot = max(0.0, l_center - local_max);
    if (overshoot > 0.03) {
        float target_l = mix(l_center, clamp(l_center, local_min, local_max), 0.75);
        float scale = target_l / max(l_center, 1e-4);
        return vec4(clamp(center.rgb * scale, 0.0, 1.0), center.a);
    }
    return center;
}
