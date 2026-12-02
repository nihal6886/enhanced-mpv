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

//!DESC Anime4K-v4.0-Denoise-Bilateral-Mode (Lightweight)
//!HOOK MAIN
//!BIND HOOKED

#define INTENSITY_SIGMA 0.08
#define SPATIAL_SIGMA 1.25

vec4 hook() {
    vec4 center = HOOKED_texOff(vec2(0.0, 0.0));
    vec3 sum = vec3(0.0);
    float w_sum = 0.0;

    float inv_int = -0.5 / (INTENSITY_SIGMA * INTENSITY_SIGMA);
    float inv_spa = -0.5 / (SPATIAL_SIGMA * SPATIAL_SIGMA);

    for (int y = -1; y <= 1; y++) {
        for (int x = -1; x <= 1; x++) {
            vec3 sample_rgb = HOOKED_texOff(vec2(float(x), float(y))).rgb;
            vec3 diff = sample_rgb - center.rgb;
            float dist2 = float(x * x + y * y);
            float w = exp(dot(diff, diff) * inv_int + dist2 * inv_spa);
            sum += sample_rgb * w;
            w_sum += w;
        }
    }

    return vec4(clamp(sum / max(w_sum, 1e-4), 0.0, 1.0), center.a);
}
