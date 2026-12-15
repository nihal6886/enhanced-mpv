# Playback changes and verification

**VERIFIED on Windows.** On a split-HLS fixture with 150 ms of added video-playlist latency, reusing the planner's validated playlist removed one upstream playback request. Median host-launch-to-first-frame time fell from 637.80 to 461.45 ms. All five trials in each configuration rendered the expected primary.

## What changed

- **Phase 0** ranked seven mechanisms and identified their cross-process ownership and verification requirements. [Audit and scores](cooperation-plan.md)
- **Phase 1** extracted browser subtitle handling, native browser registration, and HLS manifest parsing from their orchestrators. Both browser packages include their new modules. Linux CI runs Node's built-in coverage and the dependency audit. The transitive development dependency update introduced no runtime package.
- **Phase 2** aligned POSIX host registration, helper paths, installed config hashing and doctor diagnostics. A remembered process must identify as mpv and confirm its PID over the expected IPC endpoint before reuse. A stale socket is removable only after refusal, age, ownership and identity checks. POSIX filesystem and registration fixtures exercise these decisions. System installers were never run.
- **Phase 3** moved takeover to the worker, overlapped settings and cookie lookup with frame discovery, and added a two-way ownership acknowledgment. The new player starts muted and minimized. The acknowledged frame must still own the exact selected source. The browser pauses within 240 ms of the reported position. mpv rechecks the playing playlist entry, seek state and position before unmuting and revealing. Navigation, user changes, failure or supersession cancel the transfer. The option applies to eligible playing direct VOD longer than 15 seconds. YouTube, MSE and ambiguous sources retain the existing takeover path.
- **Phase 4** labels first-frame alignment separately from completed playback. An unchanged rescan retains the radio nodes. Reordered tracks retain selection and focus by identity. Home and End select group endpoints. Source and caption lists have independent scrolling, and caption badges identify the file format. Options exposes the handoff preference, reports host and browser save outcomes, and shows doctor warnings above its details. The loader and OSD identify backup attempts and exhausted sources. Menus follow the window aspect ratio and retain 18-row pagination, including Page Up and Page Down.

**VERIFIED gates.** The final checkout passed token parity, JavaScript lint, manifest lint, Lua lint with zero warnings, and 791 tests with zero failures, cancellations or skips. LuaJIT compiled all 17 first-party scripts. Node's coverage run passed the same suite. The dependency audit returned zero vulnerabilities, and packaging produced Chromium and Firefox archives.

## First-frame experiment

VERIFIED on Windows NT 10.0.26200 x64, Node 26.13.1, mpv 0.42.0-38-gbcde6b93c, null video output. Five launches per scenario and configuration. The wall clock starts at the host launch call and ends at the first-frame event. Baseline bypasses the RAM playlist path on the same checkout. The 150 ms fixture delay applies only to the split video playlist.

| Added latency | Source | Baseline median | Enabled median | Playback video-playlist requests, median |
| --- | --- | ---: | ---: | --- |
| 150 ms | Split HLS | 637.80 ms | 461.45 ms | 2 to 1 |
| 150 ms | Ordinary HLS | 296.91 ms | 345.52 ms | Control |
| 150 ms | MP4 | 247.56 ms | 246.07 ms | Control |
| 0 ms | Split HLS | 348.66 ms | 337.36 ms | 2 to 2 |
| 0 ms | Ordinary HLS | 338.79 ms | 305.86 ms | Control |
| 0 ms | MP4 | 315.10 ms | 264.42 ms | Control |

All 60 launches reported a frame and selected their expected primary. The optimization handles complete, same-context, simple split-VOD video playlists when the host observes at least 35 ms to first byte. Live playlists, foreign-origin children and unsupported tags retain upstream handling. The unrelated controls moved in both directions. INFERRED production benefit depends on playlist latency and eligibility.

To repeat the delayed comparison in PowerShell, run the commands below. Repeat with the delay set to zero for the local controls.

```powershell
$env:BENCH_PLAYLIST_DELAY_MS = '150'
$env:BENCH_BASELINE = '1'
node scripts/live/first-frame-bench.js
$env:BENCH_BASELINE = '0'
node scripts/live/first-frame-bench.js
Remove-Item Env:BENCH_PLAYLIST_DELAY_MS
Remove-Item Env:BENCH_BASELINE
```

## Interaction and rendering

- VERIFIED with real headless mpv and a simulated browser clock. `node scripts/live/playback-handoff-check.js` received the initial position, sought, received the new position, and observed mute before alignment and unmute after commit. Worker and content tests exercise failover cancellation, stale identifiers and source ownership.
- VERIFIED in a headless Chromium renderer using `node scripts/live/popup-rescan-check.js`. With 20 video rows and one caption, the launch buttons stayed at the same vertical position through empty, populated and reversed scans. Movement was 0 CSS px at device scale factors 1 and 2. An identical rescan kept the same focused node. Reordering moved focus to the same item at its new index. Set `CHROME_BIN` to select an installed Chromium binary.
- VERIFIED from shared sRGB tokens. Menu ink on canvas measured 16.38:1, on a selected row 14.68:1. Muted text on canvas measured 4.73:1, secondary text on a selected row 5.71:1, and ink on the failure badge 4.92:1. The regression test checks these pairs against the 4.5:1 normal-text threshold. [WCAG contrast minimum](https://www.w3.org/WAI/WCAG22/Understanding/contrast-minimum.html)
- VERIFIED with LuaJIT and injected mpv callbacks. The menu kept track 19 selected while resizing from portrait to ultrawide, clamped page jumps at the last track, and released its navigation bindings on close.

**UNKNOWN / needs maintainer.** Physical click-to-visible-frame time, audible overlap, compositor foreground behavior, assistive-technology announcements and full-site YouTube/Miruro playback require installed-browser and display checks. macOS, Linux, Flatpak sandbox permissions and the hosted CI matrix were not run from this Windows checkout. On each target, run the doctor, confirm that the browser can reach the registered host, then launch, seek, switch tracks and reopen a playing source. Compare visibly and audibly before and after a handoff. A sandbox PID that cannot be matched takes the fresh-player path.

## WP-27 qualification record (1.9.0, opt-in)

**Disposition (VERIFIED).** Negotiated bridge sessions stay **opt-in** for 1.9.0: `BRIDGE_V2_DEFAULT = false` in `browser-extension/background.js`, enabled only by an explicit `extension.bridgeV2 = true` plus successful capability negotiation. Default promotion is blocked and deferred: the partial evidence below has missing measurements on the dash/MSE/deep cells, `primeHit` is a hard-coded `false` (no player-reuse measurement), worker `commitMs` copies `gestureRevealMs` instead of an independent host-stage offset, the worker repeat class does not retain a browser session, and no gated cell has 30 eligible trials with verified priming. All numbers in this section are headless software proxies (`--vo=null --ao=null`, component round trips), never click-to-visible-frame or audible measurements; physical evidence remains **needs maintainer**.

Instrumentation repaired in the 1.9.0 cycle: the WP-26 deep-resume settle gate (the stall window cannot open during a commanded cache fill), concurrent bridge-stage capture so an absent stage cannot skew later stage timestamps, a history-only `revealed` check for framed dash/deep launches (an 8 s wait outlived the short dash fixture and manufactured an EOF stall), and a required 2 s ongoing-motion poll with stall counting in the host bench. Deferred to a future promotion decision: independent host-stage offsets, verified priming (WP-17 claim evidence for direct; warm-capture or resolver-hit evidence for hls/split), confirmed-return measurement on the specified clock for every eligible cell, a substitute revealed measurement for dash/MSE/deep, repeat-session retention in the worker driver, a slow-but-draining consumer scenario, and the full 30-trial matrix below.

### Builder partial matrix (this cycle, stopped during MSE)

One sequential run of `node scripts/live/bridge-bench.js <mode> <route> <class> 5` invocations, summarized with the bench's own nearest-rank `summarize`. Host rows pooled over base+candidate (identical host adapter code path; emitted rows carry no mode field — recorded here as a limitation). Every collected trial reported `code OK` and zero stalls (760 rows); `audioReadyMs`, `seekSettledMs` and `captionReadyMs` were missing on all collected rows (stages not emitted for these routes; split-audio presence is asserted separately by the driver track poll).

| Cell (route \| class \| adapter) | n | fail | Reveal/commit p50 / p95 (ms) | Return p50 / p95 (ms) | Missing |
|---|---|---|---|---|---|
| direct \| cold \| host | 60 | 0 | 207 / 265 (commit) | 2 / 34 | gesture*, audioReady |
| direct \| repeat \| host | 60 | 0 | 183 / 255 (commit) | 2 / 49 | gesture*, audioReady |
| hls \| cold \| host | 60 | 0 | 180 / 222 (commit) | 23 / 35 | gesture*, audioReady |
| hls \| repeat \| host | 60 | 0 | 182 / 247 (commit) | 1 / 51 | gesture*, audioReady |
| split \| cold \| host | 60 | 0 | 214 / 245 (commit) | 2 / 36 | gesture*, audioReady |
| split \| repeat \| host | 60 | 0 | 219 / 264 (commit) | 2 / 77 | gesture*, audioReady |
| direct \| cold \| worker | 30 | 0 | 199 / 281 (gestureReveal) | 202 / 219 | audioReady |
| direct \| repeat \| worker | 30 | 0 | 193 / 280 | 201 / 221 | audioReady |
| direct \| primed \| worker | 30 | 0 | 169 / 256 | 215 / 281 | audioReady; primeHit=false on 30/30 (intent accepted 30/30) |
| hls \| cold \| worker | 30 | 0 | 280 / 336 | 186 / 204 | audioReady |
| hls \| repeat \| worker | 30 | 0 | 284 / 371 | 196 / 212 | audioReady |
| hls \| primed \| worker | 30 | 0 | 304 / 435 | 216 / 278 | audioReady; primeHit=false on 30/30 (intent accepted 30/30) |
| split \| cold \| worker | 30 | 0 | 208 / 253 | 293 / 302 | audioReady |
| split \| repeat \| worker | 30 | 0 | 207 / 253 | 294 / 315 | audioReady |
| split \| primed \| worker | 30 | 0 | 240 / 350 | 185 / 351 | audioReady; primeHit=false on 30/30 (intent accepted 30/30) |
| webm \| cold \| worker | 30 | 0 | 192 / 262 | missing 30/30 | return, audioReady |
| webm \| repeat \| worker | 30 | 0 | 192 / 253 | missing 30/30 | return, audioReady |
| dash \| cold \| worker | 30 | 0 | firstFrame 115 / 140 | missing 30/30 | commit/reveal/return (framed launch, no gesture) |
| dash \| repeat \| worker | 30 | 0 | firstFrame 114 / 175 | missing 30/30 | commit/reveal/return |
| mse \| cold \| worker | 10 | 0 | firstFrame 5034 / 5044 | missing 10/10 | commit/reveal/return (no revealed acknowledgement) |

Not collected in the builder run (stopped during MSE cold): mse repeat, and hls-deep cold/repeat (an earlier single deep smoke measured firstFrame 119 ms). Worker `commitMs` duplicates `gestureRevealMs` on these rows; it is not an independent host-stage timing.

### Independent QA 5-trial cells (same bench, one COUNT=5 per cell)

VERIFIED in `docs/swarm/QA_REPORT.md` (WP-27 section). All trials `code OK`, stalls 0. Worker gesture-reveal p95: direct cold 349, direct repeat 332, direct primed 202; **hls cold 573, hls repeat 438, hls primed 516**; split cold 347, split repeat 253, split primed 398. The hls primed result exceeds 500 ms even before priming evidence is checked, so qualification is incomplete on QA's numbers as well. MSE first-frame p50 5040 ms cold and 5034 ms repeat with reveal/return missing; dash and hls-deep reveal/return missing (framed launches). Matched base-vs-candidate host commit p95 deltas were inside n=5 noise (largest +55 ms, direct cold 238→293): no cold regression substantiated and none dismissed. QA's runs disagree with the builder partial run above on hls reveal (573 vs 336 cold p95), which is itself evidence the 30-trial cells are still owed.

### Maintainer matrix (needs maintainer)

Installed Chrome, Brave, Edge and Firefox on Windows, and Chromium plus Firefox on Linux and macOS: the same clear local source in an iframe, a closed shadow root and a normal document; popup and Alt+M launch; application hotkeys and Ctrl+Alt+B return; paused and playing. Check no duplicate audio, wrong subtitles, focus theft, flash or apparent freeze. For synchronized camera/audio measurements use a visible timed pattern and a corresponding tone, and record frame rate, output path, p50 and p95 separately from software timing. None of the numbers above satisfy these checks.
