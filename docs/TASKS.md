# Tasks: SIMPLIFY to architecture O4

Work order is file order. One card per session. The Status line sits directly under each heading.
Status values: [ ] open, [x] done, [hold] waiting for maintainer release, [manual] maintainer-only step, [blocked] failed, [skip] intentionally skipped.
The agent takes the first card whose Status is not [x] or [skip]. If that card is [hold], [manual] or [blocked], the agent stops and says why.
Evidence: docs/diagnosis/decision.md and docs/diagnosis/evidence/. Spec: docs/DESIGN-streams.md (read only the sections a card names).
User config is ~/.enhanced-mpv/config.json; defaults live in native-host code. Never create a repo-level config.json.
Unit tests never touch the network, a live daemon, mpv or yt-dlp. Live checks go in scripts/live/.

## Card 1: Unblock YouTube on the current build (interim)
Status: [x]
Summary: Removed the usedSessions lockout, fell back to mpv ytdl=yes on multi-language refusal or resolver errors instead of 502, sent pause=false after loadfile; tests and a live 5-run check passed.

## Card 2: Fix Brave and Firefox native messaging registration
Status: [x]
Summary: Brave (BraveSoftware\Brave-Browser) and Firefox (.firefox.json, allowed_extensions) registration and uninstall fixed in scripts/install.ps1 and native-host/index.js via pure key and path builders, with tests.

## Card 3a: Thin host with pre-resolve cache (host side)
Status: [x]
Summary: Added native-host/resolve-cache.js (per-video cache, expire-based TTL, atomic writes, lock-file deduped prewarm, in-flight wait, 403 invalidation, unique enhanced-mpv-<pid> pipes) and wired launch, prewarm and --resolve-worker into native-host/index.js; live host checks passed.

## Card 3b: Wire the extension to the thin host behind a flag
Status: [x]
Summary: useDaemon flag (default true) in native-host/config.js; background.js launch and prewarm go through sendNativeMessage when false; once-per-videoId YouTube prewarm; tab currentTime passed as start; popup go() pending state with rollback.

## Card 4: Where do the 6 seconds of yt-dlp go
Status: [x]
Summary: Measured yt-dlp budget (n=5) in docs/diagnosis/ytdlp-budget.md; added extractor-args youtube:player_client=visionos;skip=hls,dash,translated_subs in resolve-cache.js (3895 ms to 2434 ms median); both test videos verified.

## Card 4b: Make the faster yt-dlp setup safe, and cut the startup floor
Status: [x]
Summary: Made `ytdlExtractorArgs` configurable in `config.js`/`default-config.json`, added fallback-to-default retry + 1-hour failure cache + audio-language-loss fallback in `resolve-cache.js`, applied `%<len>%`-escaped `extractor-args` in `mpv-options.js`/`mpv-launcher.js`, added >30-day `yt-dlp` age warning in `doctor.js`, documented Deno error/throttling/3-video quality parity/`yt-dlp_win.zip` (415 ms vs 1264 ms) in `docs/diagnosis/ytdlp-budget.md`, and added unit + live fallback tests; lint and 136 tests passed.

## Card 5: Trim startup overhead
Status: [x]
Summary: Set download_button=no in mpv-config/script-opts/modernz.conf to stop per-file yt-dlp filesize probes on HTTP streams (0 yt-dlp processes during playback), and parallelized popup.js go() awaits (reusing tab in selectedStream(tab) and starting selectedYoutubeAudioTrack concurrently with playback/takeover, 115.55 ms -> 86.76 ms at 20 ms simulated IPC); lint:js, lint:lua, and 137 tests passed.

## Card 6a: Remove daemon paths from the extension
Status: [x]
Summary: Removed the daemon HTTP bridge, endpoint discovery, status/pipeline polling, useDaemon branches and pipeline popup UI from background.js, popup.js and popup.html (thin host is now the only launch and prewarm path), restored selectedStream and selectedYoutubeAudioTrack, and deleted the daemon-retry test; lint:js, lint:lua and 135 tests passed (68 insertions, 1091 deletions); the popup live check needs the maintainer.

## Card 6b: Delete the daemon, hidden standby and loopback code from the host
Status: [x]
Summary: Deleted launch-daemon.js, pipeline-state.js, standby-policy.js, loopback-security.js and their 3 test files, removed --launch-daemon, daemon routing/creds, and useDaemon from index.js/config.js, removed SW_HIDE standby/watchdog code from window-icon.lua, and updated extension-thin-host.test.js; kept stream-relay.js (still imported by index.js and mpv-launcher.js); lint:js, lint:lua, and 125 tests passed; custom LOC 18,360 -> 16,521 (-1,839; +28/-1,859 diff lines); remaining rg hits are in scripts/install.ps1 (Card 6c) and 2 Lua comments.

## Card 6c: Installers, doctor and docs match the new design
Status: [x]
Summary: Removed daemon startup, health check, and process-kill rules from scripts/install.ps1 (plus cleaned up local enhanced-mpv.ico on uninstall), aligned Brave-Browser registry key in installer/setup.iss and native-host/doctor.js, printed config precedence in doctor.js CLI output, and updated daemon references in README.md, docs/, dev-tools.lua, and stream-controller.lua; lint:js, lint:lua, 125 tests, install.ps1 parse check, and rg check passed (install.ps1 not executed; maintainer reruns install.ps1 and reg query).

## Card 6d: Repair live regressions: popup stream list and window raise
Status: [x]
Summary: Restored `escapeHtml`, `shortUrl`, `qualityBadges`, `COPY_ICON`, `renderList`, `needsAudioScan`, `applyPopupState`, and `load()` on `DOMContentLoaded` in `browser-extension/popup.js`, restored `reveal_window(hwnd)` on first window appearance in `mpv-config/scripts/window-icon.lua` using `IsIconic` -> `SW_RESTORE` and `HWND_TOPMOST` -> `HWND_NOTOPMOST` + `BringWindowToTop`/`SetForegroundWindow` (no permanent `--ontop`), and added Card 6d popup harness tests in `native-host/test/extension-thin-host.test.js`; `lint:js`, `lint:lua`, and 127 tests pass, live launch places `enhanced-mpv` above Notepad in Z-order (`GetForegroundWindow()` is `0` in this non-interactive session; Brave popup + unlocked foreground check need the maintainer).

## Card 6e: One player at a time, and a Queue that works
Status: [x]
Summary: Host records ~/.enhanced-mpv/player.json (pid, pipe, startedAt, query-free page URL), reuses a live pid+pipe for Launch (loadfile replace + raise) and Queue (append), clears stale state, respawns when loadfile/pipe fails, and honors launchMode "replace" (default) or "new"; 8 fake-pipe/pid unit tests and the live one-player/queue/kill-respawn check passed.

## Card 6f: Player window is hidden after launch
Status: [x]
Summary: Player spawns without windowsHide, stale hidden recorded players are retired before reuse, and window-icon.lua calls SW_SHOWNORMAL before restoring and raising; the maintainer's live Brave evidence confirms the MPV window is visible.

## Card 6g: Restore launch loading screen and pre-6a direct-stream behavior
Status: [skip]
Remaining: loading-screen.lua now arms on start-file, before the HTTP seek or first frame, and the audit confirms thin-host direct launches still pass headers, Referer, and start. lint and unit tests are green; the maintainer needs to confirm a cold launch and a player.json replacement on febbox render the overlay immediately and resume at the tab timestamp.

## Gate G1: Live test of the thin host in Brave (maintainer, manual)
Status: [manual]
Steps:
1. Close old players: Stop-Process -Name mpv -ErrorAction SilentlyContinue. Reload the extension in brave://extensions, then reload the YouTube tab (content scripts only attach to pages loaded after a reload).
2. On a YouTube watch page, play for 20 s, open the popup (streams or the yt-dlp fallback line should show), then click Launch.
3. Pass if the mpv window comes to the front with audio at the tab's current time, Launch again replaces the video in the same window (Get-Process mpv shows one process), and Queue in MPV appends.
4. Repeat on a direct mp4 or m3u8 page.
5. Set Status to [x] when everything passes. If not, send Claude the service worker console error, what the popup shows, and the output of Get-Process mpv | Select Id,MainWindowTitle,MainWindowHandle.

## Gate G3: Frame pacing check on the 144 Hz display (maintainer, manual)
Status: [manual]
Steps:
1. Play a 60 fps video and a 24 or 30 fps video for 60 s each in the player on the 144 Hz display.
2. After 60 s press I (capital, or whichever key input.conf binds to stats) and screenshot stats pages 1 and 2. Note hwdec-current if the Ctrl+Shift+D inspector shows it.
3. Send the screenshots and the video frame rates to Claude. Set Status to [x] once sent.

## Card S0: Local fixture server for stream tests
Status: [x]
Summary: Added temp-dir FFmpeg fixtures (MP4, dual-variant HLS, preview HLS, and split HLS), a three-origin Node HTTP fixture server, and route smoke coverage for Referer, Range, iframe, DRM, expiry, failover, two-video, and optional MSE pages; lint and 136 unit tests passed, and one live MPV command played the HLS master followed by MP4 with exit code 0.

## Card S1: Capture and now-playing signals (extension only)
Status: [x]
Summary: Captures sent headers and response metadata, classifies content types and URL shapes, retains bounded candidates/segment evidence/session state, reports page nowPlaying, and passively observes MAIN-world requests/MSE without changing launch behavior. Maintainer verified in Brave on the S0 fixture: a progressive candidate, nowPlaying, duration 10, 320x180, and status 206 were recorded in the service worker and chrome.storage.session.

## Card S1b: Copy diagnostics (candidates only)
Status: [x]
Summary: Added Copy diagnostics for the active tab. It copies bounded (<50 KB) redacted JSON with candidate kind/type/score, host and path shape, query names and expiry timestamps, frame summaries, nowPlaying, status/content type, header names, and extension version; the regression test proves URL query values plus Cookie, Authorization, and token values are absent.

## Card S2: Scorer module
Status: [x]
Summary: Added a classic-script/CommonJS shared scorer with configured gates, weights, and reasons; background preserves HLS pairing while adding its policy score; 27 golden cases, all checks, and the five-fixture score table pass.

## Card S3: Host probe and plan
Status: [x]
Summary: Added native-host/stream-plan.js (top-3 concurrent probe with a 1500 ms ceiling, magic/HLS parsing, DRM and short-preview gates, 300 ms / 15-point race, variant pick, fallback ladder), fixture tests including the iframe-origin Referer case, and scripts/live/stream-plan-check.js; lint:js, lint:lua, 174 tests, and live HLS+mp4 mpv playback passed.

## Card S4a: Host events, fallback ladder and in-mpv failover
Status: [x]
Summary: Added launchPlan port events (planned/started/first-frame/failover/failed/ended) with sanitized validation, a loopback-only-with-flag URL policy, a loadfile ladder with per-entry options and --force-window=immediate, an env-gated Lua failover/first-frame handler that restores the last time-pos, protocol/ladder tests, and scripts/live/stream-ladder-check.js; lint:js, lint:lua, 181 tests, and live /forbidden-after/1024 failover (6 ms) with playback and ended event passed.

## Card S4b: Extension and popup event display
Status: [x]
Summary: Play now opens a connectNative launchPlan port (sniffed candidates, captured headers/Referer/Cookie, nowPlaying, prefs.maxHeight) and the host's planned/started/first-frame/failover/quality/failed/ended events update a redacted chrome.storage.session launchStatus plus a runtime broadcast; ended/failed/port disconnect close the port, diagnostics include the redacted launch outcome/events, and the popup shows a live status line with a plan/first-frame/failover/quality telemetry strip (dashes when missing) that survives reopening; queue and no-candidate launches keep the thin host path, with automatic thin fallback when the port cannot open; lint:js, lint:lua and 188 tests pass; Brave 158 verified against the S0 fixture (planned 2 fallbacks, started, first-frame 1922 ms, two failovers, popup telemetry/reopen/ended, redacted diagnostics), which exposed and fixed background.js importing the shared scorer from outside the extension root (moved to browser-extension/shared/stream-score.js).

## Card S5: Prepare for all sites
Status: [x]
Summary: Added native-host/prepare-cache.js (60 s per-candidate cache holding only URL hashes, kind, variant height/bandwidth, verdict and expiry; headers and URLs stay in the detached worker's memory) plus a prepared-plan builder that plays a cached HLS master with --hls-bitrate capped by prefs.maxHeight, a --prepare-worker entry, a prepare action behind the prepareStreams config default, background.js throttled hints on candidate capture and popup open, and scripts/live/stream-prepare-check.js; the host log now records plan decision source/decision_ms; lint:js, lint:lua and 196 tests pass; live fixture check measured a 1 ms prepared decision versus 265 ms for the probe race (under the 400 ms budget) with no Cookie/Authorization/token/URL values in the cache or log, and a real detached worker run wrote 2 playable entries; real-site prepare behaviour still needs maintainer verification under Gate G2.

## Gate G2: Real-site test and diagnostics (maintainer, manual)
Status: [manual]
Steps:
1. On 5 sites you actually use (at least one embedded iframe player, one plain mp4 page, one HLS site), start the video in the tab, then press Launch.
2. For each, note whether mpv opened with the right stream, audio, the right time position, and how long it took.
3. For any failure or wrong pick, press Copy diagnostics, skim the JSON, and paste it to Claude.
4. Set Status to [x] when done. Claude tunes the S2 weights from your results.

## Card 7: Make the README honest
Status: [x]
Summary: Replaced the unsourced Speed claim with the measured yt-dlp numbers (2434 ms median extraction vs 3895 ms defaults, 1378 ms startup floor) sourced to docs/diagnosis/ytdlp-budget.md, and rebuilt the Benchmarks section to list what is measured and what is not (click-to-first-frame and 144 Hz pacing still unmeasured), removing the daemon, persistent-socket and hot/cold-latency rows; removed the removed hover pill and pipeline/stage-pill wording, dropped all daemon/hot-path text, renamed Architecture and fixed its anchors, and corrected option mismatches (50 tracked streams, 2.5 s manifest and 1.5 s liveness timeouts, demuxer-readahead-secs=10, cache/cache-secs flags, ytdl raw options with extractor-args, 8 MiB ring on low-RAM machines, last-launch.log contents, .cursorrules reference). README only, so no code checks were needed; the two real-site results referenced by earlier cards remain UNKNOWN until Gate G2.

## Card S6: Site memory (optional)
Status: [hold]
Budget: 25
Read: docs/DESIGN-streams.md section 7
Edit: new shared/site-memory.js and tests; hook into the scorer
Acceptance: the memory cap and 30 day expiry are tested; stored signatures contain no URLs, tokens or cookies.

# Backlog ideas (not cards)
- Capture the page's real playback URLs with webRequest and hand them to mpv, to skip yt-dlp. Try only after G2.
- Auto-update yt-dlp with a signature or hash check.
