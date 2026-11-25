\# Tasks: SIMPLIFY to architecture O4

One card per session, in order. Evidence: docs/diagnosis/decision.md and docs/diagnosis/evidence/. For live checks, reuse the commands recorded there.



\## Card 1: Unblock YouTube on the current build (interim)

Goal: the current build plays every YouTube URL, repeatedly, without a restart.

Read: native-host/youtube-resolver.js (usedSessions, language refusal), native-host/launch-daemon.js (executeColdLaunch, resolver error path)

Edit: those two files and their tests

Change:

\- Remove the usedSessions lockout.

\- Remove the multi-language refusal: for videos with several audio languages, hand the page URL to mpv with ytdl=yes instead of refusing.

\- On any resolver error or timeout, fall back to loadfile with ytdl=yes instead of returning 502.

\- In executeColdLaunch send set\_property pause false after loadfile (the standby is left paused after EOF).

\- Unit test each change.

Acceptance: live, through the daemon, no restart between runs: O8yWDJDyu70 (dubbed) twice, a single-language video twice, then let one reach EOF and launch again. Every run reaches first frame with audio and plays unpaused. lint:js, lint:lua and tests green.

Budget: 25 tool calls

Status: \[ ]



\## Card 2: Fix Brave and Firefox native messaging registration

Read: native-host/index.js, scripts/install.ps1 (registration and uninstall sections only)

Edit: those files plus a test

Change:

\- Register HKCU\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts\\<host> (currently BraveSoftware\\Brave).

\- Point the Firefox key at the Firefox manifest (.firefox.json, allowed\_extensions), not .chrome.json.

\- Leave Chrome and Edge unchanged. Uninstall must remove exactly the keys install writes.

\- Build key names and manifest paths in a pure function and unit test it.

Acceptance: tests green. Do NOT run install.ps1. The maintainer re-runs it and checks with reg query.

Budget: 20

Status: \[ ]



\## Card 3a: Thin host with pre-resolve cache (host side)

Goal: the native host can prewarm and launch with no daemon.

Read: docs/diagnosis/evidence/step4-prototypes.txt, the O4 prototype in %TEMP%\\mpv-audit, native-host/index.js, native-host/mpv-options.js (if present), native-host/mpv-launcher.js (spawn path only)

Edit: native-host/index.js, new native-host/resolve-cache.js, tests

Change:

\- resolve-cache.js: key by video id; store video/audio URLs, headers and expiry (from the URL expire parameter) in a file in the OS cache dir; atomic writes; max entries and TTL; pure functions where possible.

\- Message "prewarm": start one detached yt-dlp per video id. Dedupe in-flight work with a lock file. Kill after 30 s.

\- Message "launch": cache hit and not expired: spawn mpv with ytdl=no, audio attached through mpv-options.js, start = tab time. In-flight: wait up to 20 s, then use the result. Miss, 403 or expired: delete the entry and spawn mpv with ytdl=yes on the page URL. Never two yt-dlp processes for one id.

\- Unique IPC pipe name per launch (enhanced-mpv-<pid>), never the fixed name.

\- Non-YouTube URLs: spawn mpv directly with the sanitized URL, headers and audio.

Acceptance: unit tests for the cache logic. Live through the host (stdin/stdout framing as in the audit): direct HLS; split fixture (audio present, avsync <= 0.05 s); YouTube cache hit; YouTube miss; two launches back to back with no pipe error.

Budget: 40 (if not finished, commit what is green and log the rest in PROGRESS.md)

Status: \[ ]



\## Card 3b: Wire the extension to the thin host behind a flag

Read: browser-extension/background.js (launch path, prewarm trigger), browser-extension/popup.js (go() only), config.json handling

Edit: those files

Change:

\- Flag useDaemon in config.json, default true until the maintainer flips it. When false, launch and prewarm go through sendNativeMessage to the host and no daemon HTTP call happens.

\- Prewarm on YouTube watch pages as soon as the tab URL is known, once per video id.

\- Pass the tab currentTime as start.

\- Keep the pending-state UI with rollback on failure.

Acceptance: lint and tests green. With useDaemon false the extension never touches the daemon endpoint (rg plus a unit test of the dispatcher). The maintainer verifies in Brave using the service worker console.

Budget: 30

Status: \[ ]



\## Card 4: Where do the 6 seconds of yt-dlp go

Goal: cut yt-dlp extraction (5.6 to 7.4 s alone, 15.4 s as a background prewarm).

Time-box: 30 minutes. Edit only the resolver arguments in resolve-cache.js.

Measure, n=5 each, same video: default; yt-dlp cache dir on vs off; -J vs -g with a single format selector; extractor-args that skip needless requests (check yt-dlp's docs for youtube options such as hls, dash, translated\_subs); different player clients; Deno JS solver cold vs warm; raw RTT to youtube.com and to a googlevideo host.

Acceptance: a table of medians in docs/diagnosis/ytdlp-budget.md. Adopt the fastest variant only if it still returns playable URLs for O8yWDJDyu70 and a single-language video. State whether the bottleneck is network latency, the JS challenge, or request count.

Budget: 25

Status: \[ ]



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



