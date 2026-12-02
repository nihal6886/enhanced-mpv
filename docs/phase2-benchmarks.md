# Phase 2: frame pacing and governor

## Device and method

VERIFIED on 2026-11-24: Windows host, NVIDIA GeForce RTX 3060 Ti (driver 32.0.16.2124), AMD Ryzen 5 5600G (6 cores/12 logical processors), 16 GiB RAM, 1920x1080 display at 143 Hz in WMI. mpv reports `display-fps=143.997`, version `v0.42.0-38-gbcde6b93c`. `mpv.exe --hwdec=help` lists `d3d11va`, `vulkan`, `nvdec`, `vaapi`, `d3d11va-copy`, and `auto`/`auto-copy` policies.

Created 65-second synthetic 1280x720 H.264 testsrc2 clips at 24, 30 and 60 fps with ffmpeg under `%TEMP%\empv-phase2`. Full config path: `mpv-config`. Final runs used a fresh copy/path per run to avoid `resume-playback` and watch-later state. Measurement command: `node scripts/mpv-frame-sample.js --ipc=<pipe> --duration=60 --sample-ms=1000`. It batches one read per second for position, sync/interpolation/scaler settings, frame-drop counters, display rate and active hwdec. `mistimed-frame-count` and `estimated-display-fps` are unavailable before video output and during audio-clock sync; they become numeric in display-resample mode. Source: `scripts/mpv-frame-sample.js`; raw JSONL files were kept in `%TEMP%\empv-phase2`.

## Before/after: hardware policy and sync choice

| Setting/run | Clip | Wall sample | Position advance | hwdec | Max frame drops | Max decoder drops | Max VO-delayed |
|---|---:|---:|---:|---|---:|---:|---:|
| Before: `hwdec=d3d11va-copy`, audio clock | 24 fps | 58.88 s | 58.96 s | `d3d11va-copy` | 0 | 0 | 0 |
| Before, same | 30 fps | 59.00 s | 59.00 s | `d3d11va-copy` | 0 | 0 | 0 |
| Before, same | 60 fps | 59.04 s | 59.05 s | `d3d11va-copy` | 0 | 0 | 0 |
| After: `hwdec=auto`, audio clock | 24 fps | 59.90 s | 59.88 s | `d3d11va` | 0 | 0 | 0 |
| After, same | 30 fps | 59.80 s | 59.57 s | `d3d11va` | 0 | 0 | 0 |
| After, same | 60 fps | 59.66 s | 59.65 s | `d3d11va` | 0 | 0 | 0 |

Final fresh-path captures under the shipping audio-sync policy:

| Clip | Samples | Wall sample | Position advance | Active sync | hwdec | Frame drops | Decoder drops | Max VO-delayed | Mistimed |
|---|---:|---:|---:|---|---|---:|---:|---:|---|
| 24 fps | 60 | 59.896 s | 59.875 s | audio | `d3d11va` | 0 | 0 | 0 | unavailable |
| 30 fps | 60 | 59.796 s | 59.567 s | audio | `d3d11va` | 0 | 0 | 0 | unavailable |
| 60 fps | 60 | 59.656 s | 59.650 s | audio | `d3d11va` | 0 | 0 | 0 | unavailable |

The 24 fps sync A/B used the same config and hardware policy. An early display-resample run recorded 156 VO-delayed frames because tier 2 did not override the near-integer sync branch. After correcting tier priority, an explicit display-mode run recorded 5 VO-delayed frames, `mistimed-frame-count=0`, estimated display FPS ending at 143.995, zero frame drops and 57.75 s position advance over a 57.61 s sampled interval. The audio-clock control recorded 0 VO-delayed frames and 59.875 s position advance in 59.896 s, but the mistimed counter is unavailable in audio-clock mode. At 30 fps (ratio 4.8), an earlier display trial recorded 45 VO-delayed frames in its first 9 s before stepping down; the later explicit-mode trial remained on audio sync from its first sample and had zero VO delays. The default stays audio sync because it has the lower measured VO-delay count. `performance_governor-sync_mode=display` remains an explicit experiment switch.

The shared config changed from Windows-only `hwdec=d3d11va-copy` to portable `hwdec=auto`. The installed mpv build has no `hwdec-fallback` option; mpv's `auto` policy falls back to software when hardware decode is unavailable, and the governor switches to `auto-copy` only after decoder-drop evidence. It selected `d3d11va` on this machine and kept zero frame-drop, decoder-drop and VO-delay counts in fresh 24/30/60 fps audio-sync runs. `mpv --list-options` accepted `--d3d11-output-format=rgba8`; the 60 fps, 60 s test recorded 59.1 s advance in 59.01 s and the same zero counters as the no-format run. No render-time/GPU utilization counter showed a benefit, so rgba8 was not adopted.

The final mpv config smoke startup found and fixed two previously masked parser errors. Exact error excerpts before the fix: `Error parsing option hwdec-fallback (option not found)` and `Error parsing option ytdl-raw-options (option parameter could not be parsed)`; the latter was caused by the unbracketed comma in `format-sort=height,ext`. The fix removes the unsupported fallback option and writes `format-sort=[height,ext]`. Afterward the startup log scan returned `config_smoke_errors=0` and listed the performance governor, loader, menus and dev-tools scripts as loaded.

## Tier C simulation

VERIFIED simulation only: copied a fresh 30 fps fixture; launched mpv with `--profile=fast --vd-lavc-threads=1`; pinned mpv and the Node sampler to processor affinity mask `1`; sampled for 60 s. Output: `fps=30 n=59 start=3.966667 end=63.7 elapsed=59690.0602 pos_delta=59.733333 sync=audio hwdec=d3d11va drops=0 decoder=0 vo_delay=0 mpv_affinity=1`. The GPU remained the RTX 3060 Ti with `d3d11va`, so this does not emulate a weak GPU or old CPU. The governor stayed at tier 0 because counters were clean. This does not establish the Tier C <2% target on representative low-end hardware.

## Governor behavior and limitations

The pure transition helper requires two consecutive bad 2-second windows to step down one tier and 30 clean seconds to step back up. It passed six assertions using mpv's embedded Lua runtime (`native-host/test/fixtures/test-performance-governor.lua`). The opt-in display-resample trial stepped down within 10 s; after 30 clean seconds it stepped up one tier and, when bad windows returned, stepped down again. The shipping audio-sync policy produced zero VO delays on this machine. Tier 0 leaves configured quality; tier 1 selects bilinear scalers and disables deband; tiers 2/3 apply mpv's `fast` profile. Tier 3 suppresses the loader; loader cadence/sticker count and menu/HUD detail are reduced at tier 2 and above. Decoder fallback changes to `auto-copy` only after decoder-drop evidence and at most once per file. Tier is published at `user-data/enhanced-mpv/tier` (script-message fallback) and changes are appended to `~/.enhanced-mpv/mpv-runtime.log`.

No Tier B machine, low-end integrated GPU, Linux/macOS, battery-powered device, HDR/shader stress clip, or live HLS source was available. Exact repeat command for a maintainer: `mpv --config-dir=mpv-config --no-resume-playback --no-save-position-on-quit --input-ipc-server=<pipe> <fresh-fixture>`, then `node scripts/mpv-frame-sample.js --ipc=<pipe> --duration=60 --sample-ms=1000`. For display-sync A/B add `--script-opts=performance_governor-sync_mode=display`; default/controls omit it. Tier C simulation should pin both mpv and host/sampler to one CPU core and add `--profile=fast --vd-lavc-threads=1`; report it as a simulation.
