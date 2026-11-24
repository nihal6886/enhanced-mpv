# Phase 4: Transport and relay

## Files changed

- `browser-extension/background.js`, `browser-extension/content.js`: restore tab state, including request headers, from `chrome.storage.session`; avoid cached-endpoint health probes; dispatch and takeover overlap; best-effort resume of media elements if launch fails.
- `native-host/launch-daemon.js`: one request-ID IPC batch for cold setup plus `loadfile`, no 200 ms window-id poll, coalesce standby startup, initialize a hidden standby, and assign a shader cache directory. GPU lavfi warm-up is now optional through `gpuWarmup` in `config.json` (default `false`).
- `native-host/stream-relay.js`: prefetch audio and video playlists concurrently, size the cache from system RAM, serve cached resources by actual resource URL, and report ring hit/miss and first-byte timing fields.
- `native-host/stream-prep.js`: use a relay only when audio and video require different HTTP headers; identical shared headers are passed directly to mpv.
- `native-host/test/stream-relay.test.js`, `native-host/test/mpv-options.test.js`: verify concurrent split prefetch, a real ring hit through a local relay, and direct split-HLS use when headers match.
- `docs/benchmarks.md`: before/after timing table and limits.

## Evidence and measurements

Before and after IPC benchmark commands and results are in `docs/benchmarks.md`. In the real mpv dispatch row the median changed from 3.92 ms to 1.43 ms and P95 from 30.61 ms to 8.14 ms (10 samples in each run). The benchmark sends a test `loadfile` to mpv and measures the IPC reply. It does not measure daemon cold launch or first frame, so this is not attributed to the batched cold setup.

The local split-HLS test observes video and audio playlist requests at the same time (`maxActivePlaylists >= 2`), confirms the first segment from both playlists is present in the ring, fetches a segment through the local relay, and observes cache-hit and first-byte counters increment. This validates the local path only, not external server latency or post-unpause playback stalls.

The standby lavfi source command was checked directly with the installed mpv binary: `mpv.exe --no-config --vo=gpu-next --ao=null --frames=1 --force-window=yes --window-minimized=yes av://lavfi:color=c=black:s=16x16:r=1` exited 0 and printed `● Video  --vid=1  (wrapped_avframe 16x16 1 fps)`. `--gpu-shader-cache-dir` is present in that mpv version's `--list-options`. This proves option/source availability on this Windows installation, not GPU warmup benefit or portability on other mpv builds.

`npm.cmd run lint:js`, `npm.cmd run lint:lua`, and `npm.cmd test` passed: 89 tests passed, 0 failed, 0 skipped.

## Decisions, risks, and unmeasured items

- A valid persisted endpoint is tried directly. A failed dispatch clears it and re-discovers through Native Messaging. Stale endpoint recovery remains one retry.
- `TAKEOVER_RESUME` restores prior DOM media pause/mute state. The page's hidden player-hook pause request has no corresponding state query in this code, so its exact prior state cannot be restored; browser autoplay policy can also reject `play()`.
- The standby starts with `--window-minimized=yes` as a fallback. On Windows, `window-icon.lua` hides its HWND after creation and after load/video-output events until the explicit launch focus message; a daemon watchdog repeats the hide while no launch is active. If LuaJIT FFI is unavailable, mpv remains minimized. GPU lavfi warm-up is disabled by default and can be enabled with `gpuWarmup: true`; its benefit before a real stream's first frame is not measured.
- RAM cache caps are 4 MiB below 4 GiB total RAM, 8 MiB below 8 GiB, and 32 MiB otherwise. This is a bounded heuristic, not an empirically tuned capacity.
- The relay first-byte metric records time to the first response data event for upstream misses and local serve time for hits. It does not include browser-to-daemon time or mpv decode/presentation.
- Real cold/hot click-to-first-frame median/P95, real authenticated split-HLS stall behavior, Tier C memory pressure, Linux/macOS hidden standby behavior, and Firefox session storage behavior remain unverified.

### Exact maintainer verification

1. Run `node scripts/benchmark-launch.js --runs=25 --real` and retain its output for IPC only.
2. Start the native host and mpv with the app configuration, then collect actual launch events with the visible-window and first-presented-frame harness from a popup click and Alt+M, 25 hot and 25 cold trials.
3. Run `node scripts/mpv-measure.js --ipc=\\.\pipe\enhanced-mpv-socket --url=<authenticated-split-master-url> --audio-file=<split-audio-url> --duration=10 --sample-ms=250` and check the first 2 seconds and playback after unpause.
4. Repeat steps 2 and 3 on 4 GiB Windows Tier C simulation, Linux, and macOS; record hardware and exact configuration.
