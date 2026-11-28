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
Status: [ ]
Budget: 30
Read: launchThin and the pipe and spawn code in native-host/index.js and resolve-cache.js (rg first); mpv-options.js; the launch and queue message handling in background.js (rg for queue)
Edit: native-host/index.js, resolve-cache.js, background.js only if the message needs a new field, tests
Context: the daemon used to keep one mpv and replace or append to it. The thin host spawns a new mpv with a unique pipe on every launch, so players pile up and Queue in MPV has no pipe to talk to.
Change:
- The host records the current player in ~/.enhanced-mpv/player.json: pid, pipe name, startedAt, page URL. No headers, cookies or tokens.
- On Launch: if the recorded player is alive (pid exists and its pipe answers), reuse it: send loadfile with replace and the per-file options over its pipe, and raise its window. Otherwise spawn a new player and record it. Clean up a stale player.json.
- On Queue: loadfile append over the recorded pipe. With no live player, behave like Launch.
- A user config option chooses "replace" or "new window" (default replace); defaults live in native-host code.
Acceptance: unit tests with a fake pipe and fake pid liveness; live: launch twice and Get-Process mpv shows one process with the second video playing in the same window; Queue appends; after killing mpv, Launch spawns a new player.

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
Status: [ ]
Budget: 30
Read: docs/DESIGN-streams.md section 9 only
Edit: new scripts/fixtures/server.js and scripts/fixtures/make-media.js, plus a smoke test
Change:
- make-media.js uses ffmpeg to generate into the OS temp dir: a 10 s mp4, an HLS master with two variants, a 5 s preview HLS, and a split video and audio HLS pair.
- server.js (127.0.0.1, node http only, several ports acting as different origins) serves: HLS with a Referer check; mp4 with Range; an iframe-embedded player page; a preview manifest beside the main one; a Widevine-style DASH manifest (ContentProtection only); an expired-token 403; a route that returns 403 after N bytes; a page with two videos. Add an hls.js blob: MSE page only if hls.js already exists in node_modules.
- Export start() and stop(). Nothing runs at import time.
Acceptance: the smoke test hits every route and checks status, headers and Referer behaviour; mpv plays the HLS master and the mp4 from it (one live command in the report); lint and tests green.

## Card S1: Capture and now-playing signals (extension only)
Status: [ ]
Budget: 35
Read: docs/DESIGN-streams.md sections 2 and 3; in background.js rg for webRequest and scoreStreamCandidate and read the existing sniffing code first (evolve it, do not rewrite); content.js; media-hook.js; manifest.json permissions
Edit: those files (manifest permissions only if missing)
Change: implement the section 2 and 3 capture: exact request headers, content-type classification, segment inference, the nowPlaying model, storage in chrome.storage.session with caps. No change to launch behavior yet.
Acceptance: unit tests for classification and segment inference (pure functions with fixtures); on an S0 fixture page the service worker console lists candidates with kind and nowPlaying; lint green.

## Card S1b: Copy diagnostics (candidates only)
Status: [ ]
Budget: 20
Read: docs/DESIGN-streams.md section 9 (diagnostics) only; popup.js; the candidate storage added in S1
Edit: popup.html, popup.js, background.js, a redaction test
Change: a "Copy diagnostics" button copies redacted JSON for the active tab: candidates (kind, host, path shape, query parameter names and expiry timestamps only, no values), frame info, nowPlaying, statuses and content types, header names only, extension version.
Acceptance: redaction test (no cookie, authorization or token values and no query values); JSON under 50 KB; lint green.

## Card S2: Scorer module
Status: [ ]
Budget: 35
Read: docs/DESIGN-streams.md section 4; the current scoreStreamCandidate and native-host/test/extension-scoring.test.js
Edit: new shared/stream-score.js (must load as a classic script in the extension and via require in Node tests, unless the extension already uses ES modules), the call site in background.js
Change: implement the gates and weights from one config object, with reasons[]. Evolve the old scorer: keep its tests or update them deliberately. Add at least 25 golden tests covering the section 9 scenarios.
Acceptance: tests green; print the score table for 5 fixtures with reasons.

## Card S3: Host probe and plan
Status: [ ]
Budget: 40
Read: docs/DESIGN-streams.md sections 5 and 9; native-host/index.js, sanitizer.js, mpv-options.js, resolve-cache.js
Edit: new native-host/stream-plan.js (probe race, HLS parse, DRM gate, variant pick, ladder) and tests using the S0 fixture server
Acceptance: against fixtures: correct gate decisions (DRM, expired, short preview); the iframe fixture passes only with the captured Referer; race logic; ladder output; every probe times out within 1500 ms. Live: a plan handed to mpv plays the HLS master and mp4 fixtures.

## Card S4a: Host events, fallback ladder and in-mpv failover
Status: [ ]
Budget: 35
Read: docs/DESIGN-streams.md section 6 and the last bullet of section 5; native-host/index.js launch path, protocol.js, sanitizer.js; stream-controller.lua (rg first)
Edit: native-host/index.js, protocol.js, sanitizer.js, stream-controller.lua, tests
Change: a connectNative port per launch (host alive only while mpv runs) emitting planned, started, first-frame, failover, failed and ended events; the ladder built as an mpv playlist with per-entry options (verify the loadfile append and per-entry option syntax on the installed mpv); a Lua handler that advances on failure and restores start to the last time-pos.
Acceptance: protocol validation tests; live with the S0 route that returns 403 after N bytes: mpv advances to the second entry and resumes within 2 s of the same position, and the host logs the events.

## Card S4b: Extension and popup event display
Status: [ ]
Budget: 30
Read: docs/DESIGN-streams.md section 6; background.js launch path; popup.js
Edit: background.js, popup.js, popup.html, tests
Change: open the launch port, forward events to the popup, show planned, first-frame and failover live, and feed the telemetry strip from events (missing values show a dash).
Acceptance: dispatcher and popup tests with a fake port; lint green; the maintainer verifies in Brave.

## Card S5: Prepare for all sites
Status: [ ]
Budget: 35
Read: docs/DESIGN-streams.md section 8; resolve-cache.js
Edit: native-host (prepare worker), background.js (debounced hints), user config defaults in native-host code
Acceptance: with prepare done, the click-to-spawn decision takes under 50 ms in the host log; without it under 400 ms; a test greps the cache files and logs and finds no Cookie, Authorization or token values.

## Gate G2: Real-site test and diagnostics (maintainer, manual)
Status: [manual]
Steps:
1. On 5 sites you actually use (at least one embedded iframe player, one plain mp4 page, one HLS site), start the video in the tab, then press Launch.
2. For each, note whether mpv opened with the right stream, audio, the right time position, and how long it took.
3. For any failure or wrong pick, press Copy diagnostics, skim the JSON, and paste it to Claude.
4. Set Status to [x] when done. Claude tunes the S2 weights from your results.

## Card 7: Make the README honest
Status: [ ]
Budget: 15
Edit: README.md only
Change: replace every performance claim with measured numbers from docs/diagnosis and the G2 and G3 results (floors, warm and cold, direct vs YouTube). Remove the daemon and hot-path description. Fix option mismatches.
Acceptance: no number in the README without a source in docs/diagnosis.

## Card S6: Site memory (optional)
Status: [hold]
Budget: 25
Read: docs/DESIGN-streams.md section 7
Edit: new shared/site-memory.js and tests; hook into the scorer
Acceptance: the memory cap and 30 day expiry are tested; stored signatures contain no URLs, tokens or cookies.

# Backlog ideas (not cards)
- Capture the page's real playback URLs with webRequest and hand them to mpv, to skip yt-dlp. Try only after G2.
- Auto-update yt-dlp with a signature or hash check.
