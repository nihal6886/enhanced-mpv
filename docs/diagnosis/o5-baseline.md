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
