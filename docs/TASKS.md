\# Tasks: SIMPLIFY to architecture O4

One card per session, in order. Evidence: docs/diagnosis/decision.md and docs/diagnosis/evidence/. For live checks, reuse the commands recorded there.



\## Card 1: Unblock YouTube on the current build (interim)

Summary: Removed `usedSessions` lockout, fell back to `mpv` `ytdl=yes` on multi-language refusal/resolver errors instead of 502, added `pause=false` after `loadfile` and kept `ytdl=yes` in `executeColdLaunch`; unit tests and live 5-run daemon check passed.

Status: \[x]



\## Card 2: Fix Brave and Firefox native messaging registration

Summary: Fixed Brave (`BraveSoftware\Brave-Browser`) and Firefox (`.firefox.json`, `allowed_extensions`) native messaging registration and uninstall in `scripts/install.ps1` and `native-host/index.js` using pure key/path builder functions (`buildRegistryKeys`, `buildManifestPaths`, `Get-NativeHostRegistryKeys`, `Get-NativeHostManifestPaths`), with unit tests in `native-host/test/native-messaging-registration.test.js`; lint and 114 tests passed.

Status: \[x]



\## Card 3a: Thin host with pre-resolve cache (host side)

Summary: Added `native-host/resolve-cache.js` (per-video-id OS cache files with `expire`-based expiry, atomic writes, TTL/max-entries pruning, lock-file deduped detached `yt-dlp` prewarm with 30s timeout kill, 20s in-flight wait, 403/expired invalidation, and `mpv-options.js` + `sanitizer.js` launch args with unique `enhanced-mpv-<pid>` pipes) and wired `launch`/`prewarm`/`--resolve-worker` + async stdin drain into `native-host/index.js`; lint, 125 unit tests, and all 5 live host checks passed.

Status: \[x]



## Card 3b: Wire the extension to the thin host behind a flag

Summary: Added `useDaemon: true` default in `native-host/config.js` (omitting daemon creds in `getConfig` when false), routed `background.js` launch/prewarm/UI messages via `sendNativeMessage` without daemon HTTP calls when `useDaemon === false`, added once-per-videoId YouTube watch prewarm in `tabs.onUpdated`, passed `currentTime` as `start`, guarded `popup.js` daemon polling and added `go()` pending-state rollback on failure; lint and 132 tests passed.

Status: [x]



## Card 4: Where do the 6 seconds of yt-dlp go

Summary: Measured yt-dlp extraction medians (n=5) + Deno/RTT in `docs/diagnosis/ytdlp-budget.md` (`docs/diagnosis/evidence/ytdlp-budget.json`); bottleneck is request count + forced Deno solver + 1.38s PyInstaller startup; added `--extractor-args youtube:player_client=visionos;skip=hls,dash,translated_subs` in `native-host/resolve-cache.js` (3895 ms -> 2434 ms median) and verified `jNQXAC9IVRw` + `O8yWDJDyu70`.

Status: [x]

## Card 4b: Make the faster yt-dlp setup safe, and cut the startup floor

Summary: Made `ytdlExtractorArgs` configurable in `config.js`/`default-config.json`, added fallback-to-default retry + 1-hour failure cache + audio-language-loss fallback in `resolve-cache.js`, applied `%<len>%`-escaped `extractor-args` in `mpv-options.js`/`mpv-launcher.js`, added >30-day `yt-dlp` age warning in `doctor.js`, documented Deno error/throttling/3-video quality parity/`yt-dlp_win.zip` (415 ms vs 1264 ms) in `docs/diagnosis/ytdlp-budget.md`, and added unit + live fallback tests; lint and 136 tests passed.

Status: [x]

\## Card 5: Trim startup overhead

Read: mpv-config/script-opts/modernz.conf, the yt-dlp filesize probe in mpv-config/scripts/modernz.lua (search only), browser-extension/popup.js (go())

Edit: modernz.conf first; patch modernz.lua only if no option exists, with one small commented change

Change:

\- Stop modernz's per-file yt-dlp filesize probe on HTTP streams.

\- In popup.js go(), run independent awaits in parallel and show the pending state before the first await.

Acceptance: lint:lua and lint:js green. Log click-to-dispatch timestamps before and after in the report.

Budget: 25

Status: \[ ]

\## Card S1: Capture and now-playing signals (extension only)

Read: DESIGN-streams.md sections 2 and 3; in background.js search for webRequest and scoreStreamCandidate; content.js; media-hook.js; manifest.json permissions

Edit: those files (manifest permissions only if missing)

Change: implement section 2 and 3 capture: exact request headers, content-type classification, segment inference, nowPlaying model, storage in chrome.storage.session with caps. No change to launch behavior yet.

Acceptance: unit tests for classification and segment inference (pure functions, fixtures); on a fixture page the service worker console lists candidates with kind and nowPlaying; lint green.

Budget: 35

Status: \[ ]



\## Card S2: Scorer module

Read: section 4; the current scoreStreamCandidate and native-host/test/extension-scoring.test.js

Edit: new shared/stream-score.js (must load both in the extension and in Node tests), the call site in background.js

Change: implement gates and weights from one config object, with reasons\[]. Evolve the old scorer: keep or deliberately update its tests. Add at least 25 golden tests covering the section 9 scenarios.

Acceptance: tests green; print the score table for 5 fixtures with reasons.

Budget: 35

Status: \[ ]



\## Card S3: Host probe and plan

Read: sections 5 and 9; native-host/index.js, sanitizer.js, mpv-options.js, resolve-cache.js

Edit: new native-host/stream-plan.js (probe race, HLS parse, DRM gate, variant pick, ladder) and tests using the fixture server

Acceptance: against fixtures: correct gate decisions (DRM, expired, short preview); the iframe fixture passes only with the captured Referer; race logic; ladder output; every probe times out within 1500 ms. Live: plan to mpv plays HLS master and mp4 fixtures.

Budget: 40

Status: \[ ]



\## Card S4: Protocol v2, events and in-mpv failover

Read: section 6 and the last bullet of 5; native-host/index.js launch path, protocol.js, sanitizer.js; stream-controller.lua (search); background.js launch path

Edit: those files and popup.js (event display)

Acceptance: protocol validation tests; live: first candidate returns 403 mid-stream, mpv advances to the second and resumes within 2 s of the same position; extension receives planned, first-frame and failover events; popup shows them.

Budget: 40

Status: \[ ]



\## Card S5: Prepare for all sites

Read: section 8; resolve-cache.js

Edit: native-host (prepare worker), background.js (debounced hints), config flags

Acceptance: with prepare done, click to spawn decision under 50 ms in the host log; without it under 400 ms; a test greps the cache files and logs and finds no Cookie, Authorization or token values.

Budget: 35

Status: \[ ]



\## Card S6: Diagnostics export and site memory

Read: sections 7 and 9

Edit: popup (button), background.js, new shared/site-memory.js and tests

Acceptance: the exported JSON passes a redaction test; memory cap and expiry are tested.

Budget: 30

Status: \[ ]



\## Card 6: Delete the daemon and hidden standby (start ONLY when Status says GO)

Read: rg the imports of each file before deleting it

Delete: native-host/launch-daemon.js, pipeline-state.js, standby-policy.js, loopback-security.js and their tests; standby SW\_HIDE and watchdog code in mpv-config/scripts/window-icon.lua; daemon HTTP polling in browser-extension/background.js and popup.js; daemon registration in scripts/install.ps1, install.sh and installer/setup.iss.

Keep: sanitizer.js, mpv-options.js, stream-relay.js (only if the thin host still imports it), the loader, tokens, the Lua player telemetry strip.

Remove popup telemetry that depended on the daemon. Leave no dead UI.

Acceptance: lint and tests green; rg "launch-daemon|pipeline-state|standby-policy|loopback-security|useDaemon" returns nothing; report custom LOC before and after. Split over two sessions if needed (6a code, 6b installers and docs).

Budget: 40 per session

Status: \[ ] GO?



\## Card 7: Make the README honest

Edit: README.md only.

Change: replace every performance claim with the measured numbers from docs/diagnosis (floors, warm and cold, direct vs YouTube). Remove the daemon and hot-path description after Card 6. Fix option mismatches.

Acceptance: no number in the README without a source in docs/diagnosis.

Budget: 15

Status: \[ ]



