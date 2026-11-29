# O5 baseline: click-to-first-frame (Card O5-0)

Measured 2026-11-29 on Windows_NT 10.0.26200 (x64), Node v26.13.1,
mpv v0.42.0-38-gbcde6b93c, yt-dlp 2026.10.26.

Command: `node scripts/live/first-frame-bench.js` (5 runs per scenario, S0
fixture server, repo mpv config, headless `--vo=null --ao=null`, 2 s playback
cap so every player exits).

`host` is the host's `first-frame { ms }` event. `wall` is the script's own
launch-to-first-frame clock. The two match here because the planned path
detects the frame in its 100 ms IPC poll.

| Scenario | n | host median | host min | host max | wall median | wall min | wall max |
|---|---:|---:|---:|---:|---:|---:|---:|
| fixture hls-master | 5 | 447 | 430 | 476 | 447 | 430 | 476 |
| fixture mp4 | 5 | 370 | 368 | 409 | 370 | 368 | 409 |

All values are milliseconds, measured with the null video output. They cover
plan decision, player spawn, IPC load and demux to the first played frame; no
GPU shader compilation is included.

## How later cards use this

- Card O5-1 (shader cache) must rerun with a real output for the shader-cache
  comparison: `BENCH_VO=gpu-next node scripts/live/first-frame-bench.js`, with
  the shader directory wiped before run 1. The null-VO numbers above cannot
  show a shader-cache gain.
- Card O5-2 (readahead ramp) compares the same command with the flag off and
  on. Steady-state playback start is unchanged by the ramp; the median should
  stay within noise.
- Card O5-8 (hover pre-warm) can reuse the bench after the popup hint exists.

## YouTube baseline

UNKNOWN. The real YouTube scenario is opt-in and was not run in this session:

```
YT_BENCH=1 node scripts/live/first-frame-bench.js
```

It measures the thin path (cold resolve cache per invocation, real yt-dlp and
network), so it is expected to be order-of-magnitude slower than the fixture
rows. Run it only when the network and yt-dlp state are representative.

## Shader cache (Card O5-1)

`mpv --list-options` on the installed mpv v0.42.0-38 reports both
`--gpu-shader-cache` (flag, default yes) and `--gpu-shader-cache-dir`
(string), so `mpv.conf` now sets an explicit writable location:

```
gpu-shader-cache=yes
gpu-shader-cache-dir=~~/cache/shaders
```

`cache-pause-initial=no`, `force-window=immediate` and `load-scripts=no` are
unchanged. install.ps1 copies config files and uninstall removes only the
recorded installed file list, so `~~/cache` survives a config re-sync.

Bench with a real output (`BENCH_VO=gpu-next`), the shader directory wiped
before the cold invocation, 5 runs per scenario:

| Scenario | Cold median | Cold min | Cold max | Cold run 1 | Warm median | Warm min | Warm max |
|---|---:|---:|---:|---:|---:|---:|---:|
| fixture hls-master | 413 | 380 | 588 | 588 | 353 | 337 | 372 |
| fixture mp4 | 346 | 328 | 1738 | 1738 | 322 | 317 | 330 |

All values are milliseconds. The cache is real: the cold invocation wrote
about 152 KB of shader files into `mpv-config/cache/shaders`. The gain is
concentrated in the first run against an empty cache: mp4 1738 to 323 ms and
HLS 588 to 372 ms. The 5-run medians gain only 24 ms (mp4) and 60 ms (HLS)
because runs 2 to 5 in the cold invocation are already warm.

## Readahead ramp (Card O5-2)

Flag `readaheadRamp` (default false). With it on, planned and thin launches
start the file at `startReadaheadSecs` (1.5 s), and performance-governor.lua
raises `demuxer-readahead-secs` to `playReadaheadSecs` (15 s, capped by
`cache-secs`) on the first playback-restart, or at once on paused-for-cache.
mpv.conf's steady `demuxer-readahead-secs=10` is unchanged, and the Lua only
arms when it sees a value below 10, so an ordinary launch is never touched.

Live trace (`node scripts/live/readahead-ramp-check.js`, 60 s of looped
fixture HLS over IPC): first sample 1.5 s at 131 ms, 15 s from 331 ms on,
minimum 1.5, maximum 15, zero paused-for-cache samples, first frame 438 ms.

Bench with the flag off and on (`BENCH_RAMP=1`), 5 runs per scenario:

| Scenario | Off median | Off min | Off max | On median | On min | On max |
|---|---:|---:|---:|---:|---:|---:|
| fixture hls-master | 433 | 416 | 489 | 425 | 410 | 427 |
| fixture mp4 | 366 | 362 | 440 | 375 | 357 | 403 |

No first-frame gain: the HLS fixture's first keyframe is already at the start,
so the ramp cannot help here (INFERRED). The flag therefore stays false by
default; the ramp is kept behind it for adaptive streams where the first
keyframe is late. The trace showed no stall at the 1.5 s start value.
