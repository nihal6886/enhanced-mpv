Where stream-controller.lua is mentioned, read mpv-config/scripts/enhanced-mpv.lua and mpv-config/scripts/performance-governor.lua to find the existing stream-controller-ladder script-opt handler.

# Tasks O5: SPEED layer on top of architecture O4

Run with "next o5" (see AGENTS.md). Spec: docs/ARCHITECTURE-O5-SPEED.md (read only the sections a card names).
Work order is file order. One card per session. The Status line sits directly under each heading.
Status values: [ ] open, [x] done, [hold] waiting for maintainer release, [manual] maintainer-only step, [blocked] failed, [skip] intentionally skipped.
The agent takes the first card whose Status is not [x] or [skip]. If that card is [hold], [manual] or [blocked], the agent stops and says why. Never do [manual] cards.
Budget = maximum tool calls for the card. When reached, leave the repo green and committed, log it in docs/PROGRESS.md, report.
User config is ~/.enhanced-mpv/config.json; defaults live in native-host code. Never create a repo-level config.json.

Rules for every card (from AGENTS.md, repeated because they are easy to miss):
- Start with docs/PROGRESS.md, git log --oneline -8, git status -s. Current branch only, one commit per card, never push.
- Search first (rg -l, then rg -m 5 --max-columns 160), then read line ranges of at most 120 lines. Never print a whole file. background.js, index.js and resolve-cache.js are large: always rg for the function name first. Never open modernz.lua, thumbfast.lua, sub-select.lua, package-lock.json. Read popup.html by range only.
- Shell may be PowerShell 5.1: no &&, no wc/grep/head, rg uses -g, cwd is the repo root.
- Green means: npm run lint:js (0 warnings), npm run lint:lua (0 warnings, max line length 120), npm test (all existing tests, 267 at the time of writing, plus the card's new ones). One small fix attempt, then revert and set [blocked].
- Unit tests use injected fakes and a temp dir. No network, mpv, yt-dlp or real ~/.enhanced-mpv. Live checks go in scripts/live/, long output in docs/diagnosis/evidence/ (quote at most 10 lines).
- Every new behaviour ships behind a config flag with automatic fallback to the old behaviour. Windows-only code is platform-guarded.
- Never run scripts/install.ps1 or any installer. Never edit AGENTS.md or .agents/.
- Never write Cookie, Authorization or token values or URL query values to disk, logs, tests or reports.
- Preserve: ~/.enhanced-mpv/player.json single-window reuse (Cards 6e/6f), `--demuxer-lavf-o-append` allowed_extensions=ALL, comma-joined IPC loadfile options with string values only, redacted Copy diagnostics.
- Tag claims VERIFIED / INFERRED / UNKNOWN. No speedup is claimed without a measured number in docs/diagnosis/.
- On success: commit, set Status [x], replace the rest of the card with one Summary line, add one PROGRESS.md line, stop. Partly done but green: commit, keep [ ], add a "Remaining:" line. Report in under 15 lines.

## Card O5-0: Baseline click-to-first-frame benchmark
Status: [x]
Summary: Added scripts/live/first-frame-bench.js (5 planned runs per scenario on the S0 fixture with the repo mpv config, reporting the host first-frame event and wall clock) and docs/diagnosis/o5-baseline.md; HLS master median 447 ms (430-476), mp4 median 370 ms (368-409); the real YouTube scenario is gated behind YT_BENCH=1 and stays UNKNOWN.

## Card O5-1: Persistent shader cache
Status: [x]
Summary: Confirmed gpu-shader-cache and gpu-shader-cache-dir on the installed mpv, added them to mpv.conf with the existing cache-pause-initial/force-window/load-scripts keys untouched, added native-host/test/mpv-conf-o5.test.js, and recorded the cold/warm bench in docs/diagnosis/o5-baseline.md; first-run gain mp4 1738 to 323 ms and HLS 588 to 372 ms, 5-run medians 346 to 322 and 413 to 353.

## Card O5-2: Keyframe-first buffer ramp
Status: [x]
Summary: Added readaheadRamp (default false), startReadaheadSecs 1.5 and playReadaheadSecs 15 to config and default-config; planLaunchArgs/planEntryOptions and buildLaunchArgs override the fast-start value only behind the flag, and performance-governor.lua ramps once per file on playback-restart or paused-for-cache without lowering or exceeding cache-secs. New readahead-ramp tests, scripts/live/readahead-ramp-check.js (60 s trace 1.5 to 15, no stall) and on/off bench in o5-baseline.md; no first-frame gain (HLS 433 to 425 ms, mp4 366 to 375 ms), so the flag stays false.

## Card O5-2b: Diagnose and fix real-site non-YouTube stream launch stalls
Status: [ ]
Budget: 45
Read: ARCHITECTURE-O5 sections 1 and 2; rg -n "launchPlanned|planLaunchArgs|planEntryOptions|attachPlannedAudio|buildPlan" native-host/index.js native-host/stream-plan.js, then ranges around matches; rg -n "buildDiagnostics|launchStatus" browser-extension/background.js
Edit: native-host/index.js; native-host/stream-plan.js; browser-extension/background.js (diagnostic fields only); tests
Acceptance:
- **Capture real `mpv` failure reason in diagnostics**: `launchPlanned` captures bounded, redacted `mpv` stderr lines (`ffmpeg`/`demux`/`cplayer` warnings and errors, stripping all URL query values, tokens, and header values) and surfaces `stderrTail` in the `failed` / `failover` event and `Copy diagnostics` JSON whenever `firstFrameMs === 0`.
- **Non-blocking `audio-add` & fallback rungs**:
  - `attachPlannedAudio` runs asynchronously *after* `first-frame` / `vo-configured` (with a 5 s timeout) so a slow or rejected external `hls-audio-only` manifest never blocks video playback from starting.
  - `buildPlan` always attaches the raw captured candidate URL (and `pageUrl` when `ytdlSupported`) as fallback rungs behind any `hls-video-only` primary (`fallbackCount >= 1`), rather than `fallbackCount: 0`.
- **Preserve O4 guarantees**: `~/.enhanced-mpv/player.json` single-window reuse, `--demuxer-lavf-o-append` `allowed_extensions=ALL`, comma-joined string-valued IPC `loadfile` option maps, and redacted `Copy diagnostics` stay intact.
Verification: lint:js (0 warnings); lint:lua (0 warnings, max line 120); npm test (all existing + new unit tests for redacted `stderrTail`, non-blocking post-first-frame `audio-add`, and non-zero fallback rungs on split `hls-video-only`).


## Card O5-3a: Prefer the unpacked yt-dlp in the host and in mpv
Status: [ ]
Budget: 40
Read: ARCHITECTURE-O5 sections 4.2 and 4.3; rg -n "resolveYtDlpBinary|YT_DLP_PATH" native-host; rg -n "script-opts" native-host/index.js native-host/mpv-options.js (note `--script-opts=stream-controller-ladder=1` replaces the list); rg -n "ytdl|yt-dlp" native-host/doctor.js; rg -n "isSafeLocalPath" native-host/sanitizer.js
Edit: native-host/resolve-cache.js; native-host/mpv-options.js; native-host/index.js; native-host/doctor.js; native-host/config.js and default-config.json (`ytdlpUnpackedDir`); tests
Acceptance: on Windows `resolveYtDlpBinary()` order is YT_DLP_PATH, then `%LOCALAPPDATA%\EnhancedMPV\yt-dlp\yt-dlp.exe` if present, then `yt-dlp` on PATH. On other platforms the unpacked path is skipped. Platform, env and existsSync are injectable. mpv gets `ytdl_hook-ytdl_path=<path>` through a script-opts append or merge that keeps `stream-controller-ladder=1`; the path passes `isSafeLocalPath`. doctor.js prints the active binary, version and age and keeps the >30-day warning. Existing extractor-args fallback, 1-hour failure cache and audio-language fallback tests stay green and unchanged.
Verification: lint:js; lint:lua; npm test; a test proves no path drops `stream-controller-ladder=1`; no real yt-dlp in unit tests.

## Card O5-3b: install.ps1 provisions yt-dlp_win.zip safely
Status: [ ]
Budget: 40
Read: ARCHITECTURE-O5 section 4.1; rg -n "yt-dlp|winget|Uninstall|LOCALAPPDATA" scripts/install.ps1, then ranges of at most 120 lines around the matches; rg -n "yt-dlp" installer/setup.iss
Edit: scripts/install.ps1 only (plus the README install section)
Acceptance: downloads a pinned yt-dlp_win.zip, verifies SHA-256 against the release SHA2-256SUMS and fails closed (keeps any previous install), extracts with Expand-Archive to `%LOCALAPPDATA%\EnhancedMPV\yt-dlp\`, keeps the winget install as fallback, removes the directory on uninstall, needs no admin, prints the update path. States whether `-U` works for the directory build only if checked, otherwise UNKNOWN.
Verification: PowerShell parse check with `[System.Management.Automation.Language.Parser]::ParseFile` passes; lint:js; lint:lua; npm test unchanged. install.ps1 is NOT executed (needs maintainer).

## Card O5-3c: Verify the unpacked yt-dlp on the real machine (maintainer, manual)
Status: [manual]
Steps:
1. Run scripts/install.ps1, then `node native-host/doctor.js` and confirm the active yt-dlp is the unpacked one.
2. Run `$env:YT_BENCH=1; node scripts/live/first-frame-bench.js` and compare with docs/diagnosis/o5-baseline.md.
3. Launch one YouTube video from Brave; confirm playback, audio, captions, and that Get-Process mpv shows one player.
4. Send the bench table and doctor output to Claude. Set Status to [x] once sent.

## Card O5-4: Gate before harvested YouTube URLs
Status: [hold]
Summary: Waiting for docs/TASKS.md Gate G2 to be [x] and Card O5-0 to be [x]. The backlog in docs/TASKS.md says to try capturing real playback URLs only after G2. Do not start O5-5 to O5-8 until the maintainer sets this to [x].

## Card O5-5: Capture adaptive URLs and timedtext (extension only)
Status: [ ]
Budget: 50
Read: ARCHITECTURE-O5 section 5.1; rg -n "captureRequestHeaders|captureRequestMetadata|captureResponseMetadata|classifyStreamCandidate|isYoutubeMediaUrl|SEGMENT_HOST_RE|capCandidates|diagnosticCandidate|buildDiagnostics" browser-extension/background.js, then ranges around the matches; rg -n "fetch|XMLHttpRequest|MediaSource" browser-extension/media-hook.js; rg -n "diagnostics" native-host/test/extension-thin-host.test.js
Edit: browser-extension/background.js; browser-extension/media-hook.js if needed; a pure helper under browser-extension/shared/ if useful; tests
Acceptance: pure, tested helpers normalize a googlevideo media URL (strip per-chunk params, keep itag/expire/signature), pair video and audio by expiry window and video id, pick by nowPlaying size and audioLang, and capture a timedtext base URL with its language. Stored only in chrome.storage.session, capped per tab, expired entries dropped, playback never altered. Copy diagnostics shows kind, itag, expiry timestamp, host and header names only; a test proves no query values, Cookie, Authorization or token strings appear. Scoring and the 27 S2 golden scorer cases are unchanged. Works under both chrome.* and Firefox without new permissions beyond what the manifests already grant (check the manifests, report if a permission would be needed).
Verification: lint:js; lint:lua; npm test; needs maintainer: load the extension in Brave on a YouTube page and report what was captured by name only.

## Card O5-6: Ladder builder for yt-adaptive plus page-ytdl
Status: [ ]
Budget: 40
Read: ARCHITECTURE-O5 sections 5.2 and 7; rg -n "^function |module.exports" native-host/stream-plan.js, then ranges of the functions the ladder touches; rg -n "validateLaunchPlan|sanitizeEvent" native-host; rg -n "function buildLaunchPlanMessage" browser-extension/background.js
Edit: native-host/stream-plan.js; the protocol validator/sanitizer module; browser-extension/background.js (`buildLaunchPlanMessage`); native-host/config.js and default-config.json (`ytAdaptiveHandoff` default false); tests
Acceptance: `buildYoutubeLadder` is pure. Rung 1 only when both URLs exist, expiry margin holds, height fits prefs.maxHeight and there is no DRM signal; otherwise the ladder is just Rung 2 (page-ytdl). With the flag false, plan output is byte-identical to today's for every existing fixture. Validator and sanitizer accept the new fields and drop unknown ones; unsafe URLs are still rejected. HLS/mp4 ordering and the 300 ms / 15-point race are unchanged.
Verification: lint:js; lint:lua; npm test; golden tests for ladder shape.

## Card O5-7: Launch, per-entry ytdl rung and failover
Status: [ ]
Budget: 60
Read: ARCHITECTURE-O5 section 5.3; rg -n "planEntryOptions|loadPlanEntry|attachPlannedAudio|attachPlannedSubtitles|thinFallbackMessage" native-host/index.js, ranges only; rg -n "buildYtdlRawOptions" native-host (keep the `%<len>%` escaping); rg -n "ladder|failover|first-frame" mpv-config/scripts/stream-controller.lua; scripts/live/stream-ladder-check.js by range
Edit: native-host/index.js; mpv-config/scripts/stream-controller.lua; the S0 fixture server (adaptive pair, 403-after-N, throttled, VTT, missing-caption routes); native-host/config.js and default-config.json (`ytFailoverOnMissingCaptions`); tests; new scripts/live/yt-ladder-check.js
Acceptance: a `page-ytdl` entry loads with `ytdl: "yes"`, escaped ytdl-raw-options and `sid: "auto"`; direct entries keep `ytdl: "no"`; every option value is a string. Failover reasons `http-403`, `throttled`, `captions-missing` (only when the page had captions showing and the flag is true) emit `failover { from, to, reason }`, restore the last time-pos, and keep one mpv process with player.json intact. `planned`, `started`, `first-frame` carry `rung`; sanitizeEvent whitelists only these fields. Logs and events hold no URLs, headers or tokens. Fixture tests cover: clean Rung 1, 403 to Rung 2, throttled to Rung 2, missing captions per flag, and no capture giving plain Rung 2. With `ytAdaptiveHandoff` false nothing changes.
Verification: lint:js; lint:lua; npm test; live: `node scripts/live/yt-ladder-check.js` (timeout under 5 minutes), record failover ms and first-frame ms.

## Card O5-8: Hover and focus pre-warm
Status: [ ]
Budget: 35
Read: ARCHITECTURE-O5 section 6; rg -n "go\(|launch|prepare" browser-extension/popup.js; rg -n "schedulePrepareHint|sendPrepareHint|prewarmNative|PREPARE_HINT_MIN_GAP_MS|schedulePreResolve" browser-extension/background.js, ranges only; rg -n "function prepareStreams" native-host/index.js; popup harness cases in native-host/test/extension-thin-host.test.js by range
Edit: browser-extension/popup.js; browser-extension/background.js (a hover hint message reusing the same throttle); config key `pointerPrewarm` (default true); tests
Acceptance: `pointerenter` and `focus` on the Launch button send one throttled hint (same 5 s gap as popup open). YouTube pages also trigger the existing once-per-videoId prewarm. No hint spawns mpv and no new native action is added. Hover spam is rate-limited in a test. S4b popup live status behaviour is unchanged.
Verification: lint:js; lint:lua; npm test (harness cases added); live: measure with and without the hover hint in the bench and record whether it helps (UNKNOWN until measured).

## Card O5-9: Maintainer gate and README honesty (maintainer, manual, then agent)
Status: [manual]
Steps:
1. Reload the extension in brave://extensions, then on 3 YouTube videos (one with captions on) and 2 non-YouTube sites press Launch. Note first-frame time, which rung played and any failover reason.
2. Run `node scripts/live/first-frame-bench.js` and send the tables plus Copy diagnostics JSON for any failure to Claude.
3. Set Status to [x]. The agent then updates README.md Benchmarks with measured numbers only (same rule as Card 7) and keeps UNKNOWN for anything not measured.

# Backlog ideas (not cards)
- Auto-update yt-dlp with a signature or hash check (extends O5-3b).
- If YouTube's streaming scheme makes Rung 1 unbuildable in practice, mark O5-5 to O5-7 [skip] and keep O5-1 to O5-3 and O5-8 as the whole speedup.