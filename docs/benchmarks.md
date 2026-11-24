# v1.2.0 baseline measurements (Phase 0)

Captured 2026-11-24 on the current Windows workstation with `node scripts/benchmark-launch.js --runs=25`. These are microbenchmarks of mock transports, not application click-to-first-frame measurements. The harness uses a local mock IPC server and loopback HTTP; no media is decoded and no window/frame is presented. Values are one run and machine/load dependent.

| Scenario | n | Median | P95 | Max | Notes |
|---|---:|---:|---:|---:|---|
| Named-pipe IPC dispatch, per connection | 25 | 0.43 ms | 1.67 ms | 8.30 ms | Mock mpv server |
| Persistent-socket IPC dispatch | 25 | 0.11 ms | 1.13 ms | 1.85 ms | Pre-connected mock pipe |
| Loopback daemon dispatch | 25 | 2.08 ms | 10.42 ms | 80.82 ms | Mock HTTP endpoint |
| Mock loopback-to-pipe forwarding | 25 | 1.96 ms | 6.11 ms | 10.23 ms | Mock HTTP handler forwards a command to mock IPC |

The persistent-socket and per-connection entries are transport round trips with synthetic JSON acknowledgements. `--real` is not included because its load URL is `example.com/benchmark.mp4`, it measures IPC acknowledgement rather than presented frame, and no real media was used. The “loopback-to-pipe” row is now actually forwarded, but remains mock. It is explicitly labeled to avoid implying full daemon/mpv execution.

There is no defensible v1.2.0 click-to-first-frame baseline in this environment yet. `scripts/mpv-measure.js` measures from harness dispatch to mpv events/properties, but not the physical popup click; correlate with an external click timestamp before making the acceptance claim. For repeatable local A/V tests, generate fixtures with `scripts/generate-fixtures.ps1` and serve them as described in `audit-addendum.md`. The generator was verified with ffmpeg 9.1; generated media stays outside the repository.

Quality checks after Phase 0 tooling edits: `npm.cmd run lint:js` exit 0; `npm.cmd run lint:lua` exit 0 (0 warnings/errors); `npm.cmd test` exit 0 (74 pass, 0 fail, 0 skipped). No 144 Hz, Linux, macOS, Firefox, or Tier C one-core measurements were available. Tier C simulation command for Windows maintainer: launch the host and mpv with `start /affinity 1 ...`, `--vd-lavc-threads=1`, `--profile=fast`; Linux equivalent `taskset -c 0 ...`. These are simulation results, not low-end hardware measurements.
