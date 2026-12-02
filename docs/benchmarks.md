# Original release baseline measurements (Phase 0)

Phase 2 frame-pacing/governor results and environment details: [phase2-benchmarks.md](phase2-benchmarks.md).

Captured 2026-11-24 on the current Windows workstation with `node scripts/benchmark-launch.js --runs=25`. These are microbenchmarks of mock transports, not application click-to-first-frame measurements. The harness uses a local mock IPC server and loopback HTTP; no media is decoded and no window/frame is presented. Values are one run and machine/load dependent.

| Scenario | n | Median | P95 | Max | Notes |
|---|---:|---:|---:|---:|---|
| Named-pipe IPC dispatch, per connection | 25 | 0.43 ms | 1.67 ms | 8.30 ms | Mock mpv server |
| Persistent-socket IPC dispatch | 25 | 0.11 ms | 1.13 ms | 1.85 ms | Pre-connected mock pipe |
| Loopback daemon dispatch | 25 | 2.08 ms | 10.42 ms | 80.82 ms | Mock HTTP endpoint |
| Mock loopback-to-pipe forwarding | 25 | 1.96 ms | 6.11 ms | 10.23 ms | Mock HTTP handler forwards a command to mock IPC |

The persistent-socket and per-connection entries are transport round trips with synthetic JSON acknowledgements. `--real` is not included because its load URL is `example.com/benchmark.mp4`, it measures IPC acknowledgement rather than presented frame, and no real media was used. The “loopback-to-pipe” row is now actually forwarded, but remains mock. It is explicitly labeled to avoid implying full daemon/mpv execution.

There is no defensible original release click-to-first-frame baseline in this environment yet. `scripts/mpv-measure.js` measures from harness dispatch to mpv events/properties, but not the physical popup click; correlate with an external click timestamp before making the acceptance claim. For repeatable local A/V tests, generate fixtures with `scripts/generate-fixtures.ps1` and serve them as described in `audit-addendum.md`. The generator was verified with ffmpeg 9.1; generated media stays outside the repository.

## Phase 1 initial-audio-sync probe (first sample)

Command used local generated split HLS, with offset audio and mpv v0.42.0-38-gbcde6b93c: `mpv.exe --no-config --vo=null --ao=null --hwdec=no --initial-audio-sync={no|yes} --audio-file=<offset-audio.m3u8> --term-status-msg='${time-pos},${avsync},${audio-pts},${video-pts}' <split-video.m3u8>`. At approximately `time-pos=00:00:11`, both variants returned `avsync` `+0` or `+0.00001`; audio-pts was `00:00:11` or unavailable at EOF; video-pts returned `(error)`. This single end-of-file observation does not cover the first 2 seconds and does not reproduce the suspected -5.86s offset. It is insufficient to justify removing `initial-audio-sync=no`; no product setting changed based on this probe. Capture 250ms samples over the first 10s with the IPC harness after adding external audio-file option support to the harness.

Quality checks after Phase 0 tooling edits: `npm.cmd run lint:js` exit 0; `npm.cmd run lint:lua` exit 0 (0 warnings/errors); `npm.cmd test` exit 0 (74 pass, 0 fail, 0 skipped). No 144 Hz, Linux, macOS, Firefox, or Tier C one-core measurements were available. Tier C simulation command for Windows maintainer: launch the host and mpv with `start /affinity 1 ...`, `--vd-lavc-threads=1`, `--profile=fast`; Linux equivalent `taskset -c 0 ...`. These are simulation results, not low-end hardware measurements.

### First two seconds, 250 ms samples

The updated sampler was run twice against the generated split-video playlist and 5.86-second offset audio playlist. Exact sampled rows:

```text
no:  0.264s avsync=+0.000003; 0.518s not included in summary; 1.024s avsync=+0.000006; 2.043s avsync=+0.000005
yes: 0.268s avsync=-0.015937; 0.517s avsync=-0.007620; 1.034s avsync=-0.001555; 2.075s avsync=-0.000049
```

Both modes are within 50 ms at the first sample and converge near zero; the `yes` run starts about 16 ms out of sync and converges within 50 ms before 2.1 s. The fixture does not reproduce the reported -5.86 s. The experiment shows no benefit to forcing `no`; per Phase 1, the forced `initial-audio-sync=no` override was removed so mpv's default policy applies. This does not prove behavior for arbitrary live sources.

## Phase 1 probe comparison (progressive fixture)

A small exploratory run (n=1 per setting; not the required n>=25) used `progressive.mp4`, mpv v0.42.0-38-gbcde6b93c, `--vo=null --ao=null --hwdec=no`, and a fresh idle mpv process for each per-file setting. Time from harness dispatch to observed `video-out-params`: mpv defaults 4.16ms; current `131072`/`0.25` 5.24ms; moderate `1048576`/`1` 4.33ms. First 250ms sample `avsync` was unavailable for this silent fixture. This shows no local-file startup benefit for current low values in one run; it is exploratory only and does not justify changing the network configuration. Repeat n>=25 per stream type before a decision.

## Phase 1 repeated local probe test

Fresh mpv process per trial, mpv v0.42.0-38-gbcde6b93c, `--no-config --vo=null --ao=null --hwdec=no --idle=yes`; metric is IPC harness dispatch-to-`video-out-params` notification (not presentation). 25 trials per setting, split configuration of probe/analyze treated as one policy pair:

| Fixture | Settings | n | Median | P95 |
|---|---|---:|---:|---:|
| progressive MP4 | mpv defaults | 25 | 3.84 ms | 4.39 ms |
| progressive MP4 | probesize 131072, analyzeduration 0.25 | 25 | 3.78 ms | 4.15 ms |
| split HLS | mpv defaults | 25 | 3.81 ms | 4.03 ms |
| split HLS | probesize 131072, analyzeduration 0.25 | 25 | 3.87 ms | 4.43 ms |

These are local-file fixtures loaded into `vo=null`; observed differences are below 0.1ms median and direction differs by fixture. They show no measurable local first-output gain from the low-probe pair. They do not characterize HTTP buffering, extractor latency, real presentation, Tier C or graphics cost. Keep configuration unchanged until localhost HTTP fixture measurements and sync checks compare settings independently.

### Localhost HTTP split-HLS comparison (25 trials each)

Generated fixture served from `127.0.0.1:18765`, mpv v0.42.0-38-gbcde6b93c, `vo=null/ao=null/hwdec=no`, fresh mpv per trial. Metric remains IPC dispatch to `video-out-params`, not presented frame:

| Settings | n | Median | P95 |
|---|---:|---:|---:|
| mpv defaults | 25 | 3.86 ms | 4.34 ms |
| current low probe pair | 25 | 3.88 ms | 4.47 ms |

The low probe pair is slightly slower in this fixture. Together with the progressive and local split-HLS results above, there is no measured first-output gain in these controlled fixtures. This does not establish YouTube extractor/network cold-start performance.

## First-two-second A/V checks after shared stream preparation

Using mpv 0.42.0-38-gbcde6b93c, null outputs, and 250ms IPC sampling, muxed HLS and split HLS with the generated 5.86s-offset audio fixture both reached `|avsync| < 0.05s` at the first sample and converged near zero by 2s. Muxed samples: 0.27s -0.015939s, 0.53s -0.007621s, 1.04s -0.001563s, 1.82s -0.000121s. Split samples: 0.26s -0.017710s, 0.52s -0.007621s, 1.02s -0.001566s, 1.79s -0.000135s. These prove the generated offset HLS fixture is aligned by mpv in this test setup; they do not establish sync for arbitrary live sources or separately timed track metadata.

## Phase 3 YouTube resolver

On the same live watch URL (`aqz-KE-bpKQ`), 25 metadata-only original release `yt-dlp` runs measured median 4155.9 ms and P95 4424.2 ms. After adding daemon resolver code, 25 `runYtDlp` calls measured median 3935 ms and P95 4134 ms (min 3791 ms, max 4147 ms; 25/25 succeeded). The before/after difference is small and network-dependent; it does not establish a speedup. The command used was `yt-dlp --dump-single-json --simulate --no-playlist --no-warnings https://www.youtube.com/watch?v=aqz-KE-bpKQ`; the daemon uses the same option set via argv.

One live `resolveSession` call took 4088 ms and selected 2 format entries including a split audio/video pair. A same-process cached lookup took 0 ms at `Date.now()` resolution. These are extractor/cache timings only. No end-to-end click-to-first-presented-frame, live A/V, resume-error, or range-probe timing was measured. See `docs/phase3-youtube.md`; do not treat the warm cache lookup time as first-frame latency.

## Phase 4 transport and relay IPC check

`node scripts/benchmark-launch.js --runs=25 --real` was run before and after the transport changes:

| Scenario | Before median / P95 | After median / P95 | Runs |
|---|---:|---:|---:|
| Mock named pipe, per connection | 0.20 / 0.61 ms | 0.24 / 0.90 ms | 25 / 25 |
| Mock persistent socket | 0.05 / 0.09 ms | 0.06 / 0.09 ms | 25 / 25 |
| Mock loopback HTTP | 0.67 / 3.22 ms | 0.67 / 2.57 ms | 25 / 25 |
| Mock loopback-to-pipe forwarding | 0.67 / 2.41 ms | 0.71 / 2.36 ms | 25 / 25 |
| Real mpv IPC dispatch | 3.92 / 30.61 ms | 1.43 / 8.14 ms | 10 / 10 |

These are IPC mock/dispatch results. The real row sends an IPC `loadfile` for `https://example.com/benchmark.mp4` to a benchmark mpv process and measures reply latency; it does not run the daemon cold-launch path, measure window creation, verify a visible window, decode a real frame, or measure first presentation. The difference between real samples is not attributable to the cold-path batch change from this harness alone. The relay test confirms split playlists overlap and a prefetched segment is served from the ring; see the Phase 4 test description. No real split-HLS first-byte network comparison or post-unpause stall test was measured.
