# Enhanced MPV — Diagnostic Audit & Architecture Decision Memo

**Date:** 2026-11-25  
**Audited commits:** Baseline `3fa8ea1` (v1.2.0, worktree `..\port_001_baseline`) vs `HEAD` `5d661cc` (v1.3.0)  
**Evidence directory:** [docs/diagnosis/evidence/](evidence/)

---

## 1. Verdict

**VERDICT: SIMPLIFY -> Architecture O4 (Thin stateless Native Messaging host + page-load `yt-dlp` pre-resolve cache, dropping the persistent HTTP daemon and hidden standby `mpv`).** `[VERIFIED]`

- **Confidence:** **High.**
- **Why:** Step 3 measurements prove that on YouTube, `yt-dlp` extraction is **5.6–7.4 s** (`85–95%` of total cold-start latency), whereas spawning `mpv` cold vs reusing an already-running `mpv` over IPC differs by only **~220–390 ms** (`334–566 ms` cold vs `110–177 ms` hot IPC). Maintaining a persistent loopback HTTP daemon, a hidden standby HWND (`window-icon.lua` + watchdog), and a 7-stage `PipelineState` machine buys at most ~0.3 s in the best case—while causing **all** of the observed playback failures, pipe collisions, zombie processes, and 2.4 MB watchdog log bloat. Meanwhile, an O4 throwaway prototype (`proto_o4_preresolve_host.js`) achieved **796 ms** median click-to-first-frame on YouTube (9x faster than cold) with **zero** daemon and **zero** hidden standby window.
- **What evidence would change this verdict:**
  1. If the maintainer has a hard requirement that local/direct HLS launches must be `<180 ms` rather than `~550 ms` (in which case O4 can optionally reuse an *already-visible* `mpv` instance via single-shot IPC, still without a hidden standby or HTTP daemon).
  2. If live telemetry in the extension popup (`popup.js` polling `GET /state` at 2 Hz) is considered a must-have feature rather than expendable complexity.

---

## 2. Stage-by-Stage Health Check (STEP 2: Baseline `3fa8ea1` vs `HEAD` `5d661cc`)

| Stage | Baseline (`3fa8ea1`) | `HEAD` (`5d661cc`) | Evidence |
|---|---|---|---|
| **1. Prerequisites & `mpv-config`** | **FAIL (config warnings)** — `mpv.conf:8` (`hwdec-fallback` unknown) & `mpv.conf:120` (`format-sort` parse error); `thumbfast` subprocess init error under `--vo=null`. `[VERIFIED]` | **PASS (with thumbfast caveat)** — `mpv.conf` parses cleanly; `thumbfast` fails only when `mpv_path=` is unpinned / `--vo=null`. `[VERIFIED]` | [env-and-registry.txt](evidence/env-and-registry.txt), [stage1-mpv-head.log](evidence/stage1-mpv-head.log), [stage1-mpv-base.log](evidence/stage1-mpv-base.log) |
| **2. Native Messaging & Registry** | **PASS (with Brave/FF caveats)** — Framed stdio `getConfig` (90 ms) & `doctor` (529 ms) pass. Same Brave (`BraveSoftware\Brave` vs `Brave-Browser`) & Firefox (`chrome.json` in `HKCU\Software\Mozilla\...`) registry bugs. `[VERIFIED]` | **PASS (with Brave/FF caveats)** — Framed stdio `getConfig` (69 ms) & `doctor` (828 ms) pass. `allowed_origins` matches manifest key ID `oaholhjabdiapfijakeojjjoideniecl`. Brave works only via Chrome fallback. `[VERIFIED]` | [registry-dump.txt](evidence/registry-dump.txt), [enhanced-mpv-configs.txt](evidence/enhanced-mpv-configs.txt), [stage2-host-test.txt](evidence/stage2-host-test.txt) |
| **3. Daemon, Standby & IPC** | **PASS (fragile pipe)** — Starts in 110 ms, `/health` 200, IPC connects. Hardcodes `\\.\pipe\enhanced-mpv-socket` (pipe collision if another mpv holds it). `[VERIFIED]` | **PASS (fragile pipe)** — Starts in 112 ms, `/health` 200, IPC connects. Hardcodes `\\.\pipe\enhanced-mpv-socket`; live machine had 2 daemons + 3 `enhanced-mpv.exe` processes & `Access is denied (0x80070005)`. `[VERIFIED]` | [stage345-compare.txt](evidence/stage345-compare.txt), [running-procs.txt](evidence/running-procs.txt), [mpv-runtime-filtered.txt](evidence/mpv-runtime-filtered.txt) |
| **4a. Direct MP4 / HLS Dispatch** | **PASS** — `4a-mp4` first frame in 519 ms, `ao=wasapi`, `avsync=0.000012`. `[VERIFIED]` | **PASS** — `4a-mp4` first frame in 1816 ms (shader compile) / `4a-hls` 340 ms, `ao=wasapi`, `avsync=0`. `[VERIFIED]` | [stage4-probe-details.txt](evidence/stage4-probe-details.txt), [stage345-compare.txt](evidence/stage345-compare.txt) |
| **4b. YouTube Watch URL** | **PASS** — `jNQXAC9IVRw` ready in 7723 ms; multi-dub `O8yWDJDyu70` ready in 7357 ms (`1920x1080`, `aid=1`, `ao=wasapi`, `avsync=-0.032`). `[VERIFIED]` | **FAIL** — `jNQXAC9IVRw` works only on fresh unpaused daemon (`7241–7610 ms`), hangs paused after any prior EOF; multi-dub `O8yWDJDyu70` **fails with HTTP 502** `YOUTUBE_RESOLUTION_UNAVAILABLE` and locks out retries in 1–2 ms. `[VERIFIED]` | [stage345-compare.txt](evidence/stage345-compare.txt), [stage5-win-and-base-yt.txt](evidence/stage5-win-and-base-yt.txt), [yt-choose-check.txt](evidence/yt-choose-check.txt) |
| **4c. Split Video+Audio Pair** | **FAIL (silent)** — `aid=false`, no `ao` because `executeColdLaunch` hardcodes `"audio-file": ""`. `[VERIFIED]` | **PASS** — `firstFrameMs=283`, `aid=1`, `ao=wasapi`, `avsync=-0.0072..0.000009`. `[VERIFIED]` | [stage4-probe-details.txt](evidence/stage4-probe-details.txt), [stage345-compare.txt](evidence/stage345-compare.txt) |
| **5. Window Behavior & Recovery** | **PASS (noisy respawn)** — Standby hidden (`vis=False`), playing visible (`vis=True`). Kill triggers 100 ms auto-respawn loop causing a transient `code=1` pipe-collision exit before recovering. `[VERIFIED]` | **PASS (with stale-pipe risk)** — Standby `vis=False`, playing `vis=True`, `minimized=false`. Relaunches on next `/dispatch` (`585 ms`). Watchdog spams IPC every 1.5 s. `[VERIFIED]` | [stage5-win-and-base-yt.txt](evidence/stage5-win-and-base-yt.txt), [stage345-compare.txt](evidence/stage345-compare.txt) |
| **6. Extension & Real Logs** | **UNKNOWN (untested in live browser)** — Code has simpler direct `ytdl` path without daemon 502 short-circuit. `[INFERRED]` | **FAIL (real user logs)** — `last-launch.log` shows 15.5 s `yt-dlp` timeout -> HTTP 502 -> permanent 1–2 ms 502 retry loop; `mpv-runtime.log` shows pipe `Access is denied`. `[VERIFIED]` | [last-launch-filtered.txt](evidence/last-launch-filtered.txt), [mpv-runtime-filtered.txt](evidence/mpv-runtime-filtered.txt) |

**Prerequisite tool versions (Stage 1):** `mpv v0.42.0-38-gbcde6b93c`, `yt-dlp 2026.10.26`, `deno 2.9.8`, `node v26.13.1`, `ffmpeg 9.1-full_build`. `[VERIFIED]`  
**Browser verification gap (Stage 6):** Automated tests here dispatched directly to HTTP `/dispatch` and stdio Native Messaging without driving Brave/Chrome UI; Brave's actual runtime behavior reading `Google\Chrome` fallback vs `BraveSoftware\Brave-Browser` is `[INFERRED]` from registry inspection (`HKEY_CURRENT_USER\Software\BraveSoftware\Brave-Browser` exists while installer wrote `BraveSoftware\Brave`).

---

## 3. Root Causes of "No Working Playback", Ranked (with Bisect)

1. **YouTube multi-language refusal + permanent session lockout (`HEAD` only — regression)** `[VERIFIED]`
   - **First bad commits (bisected in `..\port_001_baseline`):**
     - `211eb7a` (`feat(youtube): add cached resolver and exact resume preload`): introduced `youtube-resolver.js` with `usedSessions.add(key)` (`native-host/youtube-resolver.js:216-217`) and HTTP 502 hard failure (`native-host/launch-daemon.js:899-905`, bypassing `executeColdLaunch` and `mpv` `ytdl_hook` fallback). `[VERIFIED]`
     - `5d661cc` (`Match sticker loader art and preserve YouTube tracks`): added `if (!wantedKey && availableLanguages.size > 1) return [];` (`native-host/youtube-resolver.js:97`). `[VERIFIED]`
   - **Live proof:** On the maintainer's own URL (`O8yWDJDyu70`), `yt-dlp` returns 4 dubbed audio tracks (`ar`, `es-US`, `nl-NL`, `en-US`). Whenever `selectedAudioTrack` is missing (e.g., shortcut, popup closed, or `movie_player.getAudioTrack()` unavailable -> `audioLanguage=unknown`), `chooseFormats()` returns `[]` -> HTTP 502. Worse, when `#1` timed out at `15000 ms` (`2026-11-25T07:09:05.785Z`), `usedSessions` permanently poisoned `(187064603:O8yWDJDyu70)` so every retry (`#3`–`#8`, even 3 minutes later at `07:12:16Z`) failed with HTTP 502 in **1–2 ms**. `[VERIFIED]`

2. **Standby `mpv` stuck `pause=yes` after EOF on second+ cold launch (both Baseline & `HEAD`)** `[VERIFIED]`
   - **Where:** `mpv-config/mpv.conf:25-26` sets `keep-open=yes` and `keep-open-pause=yes` (which sets `pause=yes` when a video ends). Neither `BASELINE/native-host/launch-daemon.js:291-298` nor `HEAD/native-host/launch-daemon.js:318-327` (`executeColdLaunch`) sends `["set_property", "pause", false]`.
   - **Live proof:** In `step3_partE_daemon.js`, after `Cold HLS` ended, all 5 `Cold YT` runs (`cyt-0`..`cyt-4`) loaded with `playback restart complete @ 5.400000, audio=playing, video=playing (paused)` (`cfg-step3e\mpv-runtime.log`), producing `core-idle=true` and zero playback. `[VERIFIED]`

3. **Duplicate standby `mpv` / hardcoded IPC pipe collision (`0x80070005`) (both Baseline & `HEAD`)** `[VERIFIED]`
   - **Where:** `native-host/launch-daemon.js:46` (`BASELINE:40`) hardcodes `const IPC_PIPE_PATH = "\\\\.\\pipe\\enhanced-mpv-socket"` instead of `config.ipcPath()`.
   - **Live proof:** On the maintainer's machine, 2 `node.exe --launch-daemon` processes (`12712`, `2780`) and 3 `enhanced-mpv.exe` processes (`13200`, `4588`, `11992`) were running simultaneously (`running-procs.txt`). `mpv-runtime.log` recorded `[1.071][e][ipc] Couldn't create first pipe instance: Access is denied. (0x80070005)`. New standby `mpv` spawns fail to bind IPC while the daemon talks to a stale process. `[VERIFIED]`

4. **Dead "Zero-Wait" prewarm state machine (`HEAD` and Baseline)** `[VERIFIED]`
   - **Where:** `startPreload()` (`native-host/launch-daemon.js:210`) loads with `pause: "yes"`, yet `maybeMarkFrameReady()` (`native-host/launch-daemon.js:630-634`) requires `coreIdle !== true`. Because mpv keeps `core-idle=true` while paused, `SHADOW_READY` **never** fires (`E_daemon_hot_hls_fresh: n=0` across 5/5 runs on fresh daemons). Additionally, `executeColdLaunch()` never transitions `PipelineState` out of `LAUNCHING`, so `shouldStartPreload()` (`native-host/standby-policy.js:10`) skips all future prewarms (`verified prewarm load skipped stage=LAUNCHING`). `[VERIFIED]`

5. **Secondary failures observed in logs & static audit:** `[VERIFIED]`
   - `modernz.lua` spawns an extra `yt-dlp --no-download -O %(filesize,filesize_approx)s` subprocess on every `loadfile` (even local HTTP `.mp4`).
   - `window-icon.lua:290-343` calls `hide_standby()` on `file-loaded`, `video-reconfig`, `vo-configured`, `media-title`, and 5 startup timers unless `window_revealed` was set by `enhanced-mpv-focus`.
   - `native-host/index.js:22` and `scripts/install.ps1` register `BraveSoftware\Brave\NativeMessagingHosts` instead of `BraveSoftware\Brave-Browser\NativeMessagingHosts`; `HKCU\Software\Mozilla\NativeMessagingHosts\com.enhanced.mpv.host` points to `.chrome.json` instead of `.firefox.json`.
   - `background.js:2163` has `DAEMON_TIMEOUT_MS = 20000`, while `youtube-resolver.js:9` has `RESOLVE_TIMEOUT_MS = 15000`; `runYtDlp` drops stderr (`stdio: ["ignore", "pipe", "ignore"]`).
   - Extension `go()` (`popup.js:710-771`) has ~8 sequential `await` steps (frame script injection, `videoStateAcrossFrames`, `pausePlaybackInFrame`, `selectedYoutubeAudioTrack`, `sessionRestorePromise`, `cookies.getAll`, `prewarmNative`, `daemonSend` with retry) before `mpv` even receives the URL.

---

## 4. Measured Timing Floor & Architecture Comparison (Steps 3 & 4)

All timings measured on this machine (`mpv v0.42.0`, `yt-dlp 2026.10.26`, `Deno 2.9.8`), local `ffmpeg` HLS/MP4 fixtures over `127.0.0.1` and `https://www.youtube.com/watch?v=jNQXAC9IVRw`. `[VERIFIED]`

| Measurement / Prototype | n | Min (ms) | Median (ms) | Max (ms) | Evidence |
|---|---:|---:|---:|---:|---|
| **A.** Plain `mpv --no-config` cold, HLS | 10 | 436 | **454** | 1824 | [step3-floor.json](evidence/step3-floor.json) |
| **A.** Plain `mpv --no-config` cold, MP4 | 8 | 426 | **527** | 586 | [step3-floor.json](evidence/step3-floor.json) |
| **A.** Plain `mpv --no-config` cold, YouTube | 10 | 5187 | **5799** | 15074 | [step3-floor.json](evidence/step3-floor.json) |
| **B.** `mpv` with repo `mpv-config` cold, HLS | 10 | 314 | **334** | 441 | [step3-floor.json](evidence/step3-floor.json) |
| **B.** `mpv` with repo `mpv-config` cold, YouTube | 10 | 5758 | **6554** | 9211 | [step3-floor.json](evidence/step3-floor.json) |
| **C.** `yt-dlp -g` alone (cold cache / warm cache) | 10 / 10 | 5158 / 4817 | **7386 / 6486** | 12045 / 14893 | [step3-floor.json](evidence/step3-floor.json) |
| **C.** `yt-dlp -J` alone (cold cache / warm cache) | 10 / 10 | 4782 / 4704 | **5630 / 6132** | 8629 / 9930 | [step3-floor.json](evidence/step3-floor.json) |
| **D.** Running `mpv` IPC `loadfile` pre-resolved HLS (`--no-config` / `mpv-config`) | 10 / 10 | 49 / 85 | **53 / 177** | 172 / 251 | [step3-floor.json](evidence/step3-floor.json), [step3-fixup.txt](evidence/step3-fixup.txt) |
| **D.** Running `mpv` IPC `loadfile` pre-resolved YT CDN URL (`mpv-config`) | 10 | 34 | **110** | 197 | [step3-d-yt.json](evidence/step3-d-yt.json) |
| **E.** Current `HEAD` daemon cold HLS (fresh) | 10 | 2* | **48*** | 367 | [step3-daemon-paths.txt](evidence/step3-daemon-paths.txt) |
| **E.** Current `HEAD` daemon hot zero-wait HLS (`SHADOW_READY`) | 5 att. | — | **FAIL (0/5)** | — | [step3-fixup.txt](evidence/step3-fixup.txt) |
| **E.** Current `HEAD` daemon cold YouTube (fresh daemon) | 3 | 7241 | **7545** | 7610 | [step3-fixup.txt](evidence/step3-fixup.txt) |
| **O2** prototype (thin host spawn, HLS / YT cold) | 10 / 4 | 437 / 6172 | **566 / 7109** | 1125 / 9190 | [step4-prototypes.txt](evidence/step4-prototypes.txt) |
| **O3** prototype (`mpv://` handler, HLS) | 10 | 408 | **711** | 1325 | [step4-prototypes.txt](evidence/step4-prototypes.txt) |
| **O4** prototype (`yt-dlp` pre-resolve at page load: `15399 ms` bg; **warm click YT**) | 5 | 668 | **796** | 1530 | [step4-prototypes.txt](evidence/step4-prototypes.txt) |

*\*Note: `E_daemon_cold_hls` `2–48 ms` reflects repeated IPC `loadfile` into an already-revealed/active VO after run 0; first-ever `4a-mp4` with shader compilation took `1816 ms` (`stage345-compare.txt`).*

**Unbeatable Floor:** No player architecture can beat **`yt-dlp` extraction (`~5.6–7.4 s` median)** when clicking a YouTube/ytdl link cold with nothing pre-resolved, nor **`~110–177 ms`** (hot IPC) / **`~334–566 ms`** (cold `mpv` spawn) for stream open + decode + first frame once URLs are known. Realistic speed targets: **Direct HLS/MP4: `350–600 ms` cold** (`<200 ms` if reusing open window); **YouTube warm (pre-resolved): `~800 ms`** (`<250 ms` if reusing open window); **YouTube cold: `6–7.5 s`**.

### Architecture Option Scorecard

Current codebase size: **14,469 custom LOC** (`native-host` 5,383 + `browser-extension` 4,727 + custom Lua 4,359, plus 1,952 test LOC). `[VERIFIED]`

| Option | Reliability (1st try) | Cold / Warm TTFF | Install Friction | Win / Mac / Linux | Chrome / Brave / Edge / FF | Failure Visibility | Maintainable LOC |
|---|---|---|---|---|---|---|---|
| **O1. Current design, repaired** (Daemon + standby mpv) | **Low–Med** (stateful pipe/pause/focus hazards) | Direct ~0.5s / ~0.2s; YT ~7.5s / ~0.8s (if fixed) | High (daemon + registry + mpv) | Hard (Win32 HWND FFI + pipe quirks) | All (needs Brave/FF reg fix) | Low (silent background errors, log spam) | ~14,500 LOC |
| **O2. Thin native host** (`ff2mpv` style, no daemon) | **High** (stateless spawn) | Direct ~566ms; YT ~7.1s / ~7.1s | Low (host manifest only) | **Trivial** (identical `spawn`) | All (needs Brave/FF reg fix) | **High** (host returns stderr/exit directly to popup) | ~1,500–2,000 LOC |
| **O3. Custom `mpv://` handler** | **Med** (URL length limits, escaping) | Direct ~711ms; YT ~7.2s | Med (OS URI scheme registration) | Medium (3 OS URL handlers) | All (no native messaging) | **Very Low** (fire-and-forget; browser shows nothing on error) | ~1,200 LOC |
| **O4. Thin host + page-load pre-resolve cache** *(Recommended)* | **High** (stateless spawn + cache fallback to `ytdl`) | Direct ~566ms; YT ~7.1s cold / **~796ms warm** | Low (host manifest only) | **Trivial** | All (needs Brave/FF reg fix) | **High** (direct native-messaging response to popup) | **~2,200–2,800 LOC** |
| **O5. Embedded `libmpv` app** | Med (custom GUI/build) | Direct ~250ms; YT ~6.8s / ~600ms | **Very High** (native binaries per OS) | High (C/Rust build matrix) | All | High | 5,000+ C/Rust/JS LOC |

---

## 5. Actionable Plan (5 Ordered Tasks, Independently Committable & Revertable)

1. **Emergency Hotfix: Unblock YouTube & remove `502` lockout**
   - *Changes:* In `native-host/youtube-resolver.js`, remove `usedSessions` lockout and remove the `availableLanguages.size > 1` hard refusal (fall back to `language_preference`/default track instead of `[]`); in `native-host/launch-daemon.js`, on resolver failure/timeout fall back to `executeColdLaunch` (`ytdl=yes`) instead of returning HTTP 502; add `["set_property", "pause", false]` to `executeColdLaunch`.
   - *Acceptance check:* `POST /dispatch` on `O8yWDJDyu70` (no `selectedAudioTrack`) and back-to-back `Cold HLS` -> `Cold YT` (`jNQXAC9IVRw`) both play with `core-idle=false`, `aid=1`, `ao=wasapi`.

2. **Fix Brave & Firefox Native Messaging registration**
   - *Changes:* Add `HKCU\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\com.enhanced.mpv.host` to `native-host/index.js` and `scripts/install.ps1` (keep `Brave` for legacy), and point Firefox's `HKCU\Software\Mozilla\NativeMessagingHosts\com.enhanced.mpv.host` to `com.enhanced.mpv.host.firefox.json` (not `.chrome.json`).
   - *Acceptance check:* `reg query` shows `Brave-Browser` -> `.chrome.json` and `Mozilla` -> `.firefox.json`; stdio host test passes.

3. **Add `yt-dlp` pre-resolve disk/memory cache to thin host (`native-host/index.js` + `mpv-launcher.js`)**
   - *Changes:* Route `action: "prewarm"` / `"preresolve"` to a lightweight background `yt-dlp -J` resolver (with TTL cache in `%USERPROFILE%\.enhanced-mpv\resolve-cache.json` keyed by videoId + audio language) and make `play` / `queue` invoke `mpv-launcher.js` (`fastDispatch` / `play`) directly, spawning `mpv --ytdl=no --audio-file=...` on cache hit (or falling back to `mpv <pageUrl>`). Feature-flag behind `config.json` `useDaemon: false` (default off, fallback to daemon if `true`).
   - *Acceptance check:* On `jNQXAC9IVRw` and `O8yWDJDyu70`, warm click-to-first-frame `< 1.2 s` (`~796 ms` target) and cold fallback `< 8 s`, with `0` background daemon processes remaining after launch.

4. **Delete the HTTP Daemon, Hidden Standby `mpv`, and Dead State Machine**
   - *Delete:* `native-host/launch-daemon.js`, `native-host/pipeline-state.js`, `native-host/standby-policy.js`, `native-host/loopback-security.js`, `native-host/stream-prep.js` (or fold its 43 LOC into `mpv-launcher.js`), standby watchdog/hide logic in `mpv-config/scripts/window-icon.lua`, and daemon/HTTP polling in `browser-extension/background.js` & `popup.js` (`pollPipelineState`, `/prewarm-stream`, `/dispatch`, `/health`).
   - *Acceptance check:* `npm test`, `npm run lint:js`, `npm run lint:lua` pass; 0 `node.exe` or hidden `enhanced-mpv.exe` processes persist after closing the player; Stage 4a/4b/4c all play with `vis=True` and `|avsync| <= 0.1`.

5. **Trim `background.js` & `mpv-config` startup overhead**
   - *Changes:* Disable `modernz.lua`'s per-file `yt-dlp` filesize probe for HTTP/stream URLs (via `modernz.conf` or small guard), remove unused `stream-controller.lua` / `enhanced-mpv.lua` 2 s config polling when idle, and streamline `popup.js` `go()` to parallelize tab-position capture with native launch.
   - *Acceptance check:* `mpv-runtime.log` shows zero `yt-dlp` spawns for direct MP4/HLS, zero 2 s `config.json` polls, and direct HLS launch stays `<= 600 ms` median.

---

## 6. Keep vs Drop Inventory

- **Keep:** `native-host/mpv-options.js`, `sanitizer.js`, `vtt-converter.js`, `filename-parser.js`, `mpv-launcher.js` (direct `spawn` + optional visible-window IPC reuse + `stream-relay.js` for auth-header HLS), `config.js`, `doctor.js`, `mpv-config/mpv.conf` (HEAD), `loading-screen.lua` + `design-tokens.lua`, `window-icon.lua` (DWM/icon/title parts only), `smart-sub-manager.lua`, `modernz.lua`, `thumbfast.lua`, `sub-select.lua`, `content-extractor.js` (audio track detection).
- **Drop:** `launch-daemon.js` (1,379 LOC), `pipeline-state.js`, `standby-policy.js`, `loopback-security.js`, `stream-controller.lua` daemon telemetry bridge, `window-icon.lua` `SW_HIDE` / watchdog / `enhanced-mpv-return-to-standby`, `popup.js` 2 Hz `/state` polling, `background.js` `daemonSend` / `prewarmStream` / `pushCandidatesUpdate` HTTP bridge, and `youtube-resolver.js` `usedSessions` lockout & multi-language refusal.

---

## 7. Open Questions for the Maintainer

1. **Test real Brave extension popup end-to-end:** Open Brave, go to `https://www.youtube.com/watch?v=O8yWDJDyu70`, open the Enhanced MPV popup, and check DevTools -> Extensions -> Enhanced MPV -> *Inspect views: service worker* for console errors after Task 1, plus verify `reg query "HKCU\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\com.enhanced.mpv.host"` after Task 2.
2. **Confirm `keepWarm` preference:** Do you actually want an open visible `mpv` window to stay open on `q` (`keepWarm`), or are you happy closing `mpv` completely when done (with O4 cache still giving `~800 ms` YouTube launches)? Check `C:\Users\User\.enhanced-mpv\config.json` (`"keepWarm": true/false`).
3. **Confirm why `package.json` & `package-lock.json` are currently deleted (`D`) in `git status -s`:** Run `git status -s` in `C:\Users\User\port_001` and restore them with `git checkout -- package.json package-lock.json` if unintended before running `npm test` / `npm run lint`.
