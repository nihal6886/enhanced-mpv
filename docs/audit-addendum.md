# Phase 0 audit addendum

Status labels: VERIFIED means code/config inspected or command run; INFERRED is a reasoned portability or behavior conclusion; UNKNOWN means not tested on the named platform/device.

## Platform and install matrix

| Surface | Evidence and status | Portability finding |
|---|---|---|
| mpv options | `hwdec=d3d11va-copy` and `ao=wasapi,coreaudio,pulse,pipewire,alsa` in [mpv.conf:7-11,143](../mpv-config/mpv.conf#L7); Windows named-pipe rewrite in [install.ps1:584-595](../scripts/install.ps1#L584) | INFERRED: D3D11VA and WASAPI are Windows-specific; coreaudio and Linux audio backends are selected by mpv platform. No option-level platform helper exists. `gpu-api=auto`, `vo=gpu-next`, cache/demuxer/scalers are generally portable mpv options, but backend capability varies. |
| Lua scripts | `window-icon.lua` contains Win32 FFI calls ([window-icon.lua:1-50](../mpv-config/scripts/window-icon.lua#L1)); other scripts use mpv Lua APIs ([loading-screen.lua:3-6](../mpv-config/scripts/loading-screen.lua#L3)) | VERIFIED code is separated by script; INFERRED native UI/FFI calls are Windows-only and need runtime guards. Runtime behavior on Linux/macOS UNKNOWN. |
| Native host IPC | daemon chooses Windows pipe or Unix socket in [launch-daemon.js:1-35](../native-host/launch-daemon.js#L1); host paths use `process.platform` in [mpv-launcher.js:340-390](../native-host/mpv-launcher.js#L340) | VERIFIED platform branches exist, but actual Linux/macOS runs UNKNOWN. |
| installer | [install.ps1](../scripts/install.ps1#L1) uses winget/registry/shortcuts/Win32 tools; [install.sh](../scripts/install.sh#L1) is separate | VERIFIED two paths differ. Inference: shell installer lacks feature parity with Windows deployment and packages; exact breakages require Linux/macOS run. Installer script references differ in docs (README install instructions reference scripts/install.sh [README.md:54-59](../README.md#L54)). |
| Browser manifests | Chrome manifest is MV3 service worker with nativeMessaging, webRequest/cookies and MAIN-world scripts ([manifest.json:23-64](../browser-extension/manifest.json#L23)); Firefox manifest uses `allowed_extensions` ([firefox.json:1-9](../native-host/manifests/firefox.json#L1)) | VERIFIED Firefox uses same extension manifest with Gecko ID and MV3 declarations ([manifest.json:90-95](../browser-extension/manifest.json#L90)). Browser compatibility for `webRequest.extraHeaders`, MAIN-world execution, and MV3 worker lifecycle is UNKNOWN without browser runs. |

## Popup interaction and telemetry

Launch handler calls `go()` from play/queue buttons ([popup.js:722-723](../browser-extension/popup.js#L722)); `go` pauses media and then awaits launch dispatch ([popup.js:630-704](../browser-extension/popup.js#L630)). Thus first visible state is after click handler starts its synchronous UI work; exact pixel feedback time is UNKNOWN absent browser instrumentation. Quality click sends `switch-quality` through extension messaging ([popup.js:141-165](../browser-extension/popup.js#L141)); state UI updates from `PipelineState` and relay byte/segment stats ([popup.js:254-312](../browser-extension/popup.js#L254)), with polling every 400ms ([popup.js:361-374](../browser-extension/popup.js#L361)).

`player-menus.lua` consumes candidates and qualities via script messages, reads `time-pos`, `track-list`, and `ytdl-format`, and changes source via loadfile ([player-menus.lua:75-96](../mpv-config/scripts/player-menus.lua#L75), [player-menus.lua:136-177](../mpv-config/scripts/player-menus.lua#L136), [player-menus.lua:289-396](../mpv-config/scripts/player-menus.lua#L289)). `dev-tools.lua` reads path, codecs, dimensions, container fps, cache duration/buffering, pause/time and HTTP header fields ([dev-tools.lua:100-124](../mpv-config/scripts/dev-tools.lua#L100)); it also consumes pipeline state/relay stats ([dev-tools.lua:142-181](../mpv-config/scripts/dev-tools.lua#L142)). HUD updates on property/message callbacks and its own render paths, not a single documented rate ([dev-tools.lua:124-181](../mpv-config/scripts/dev-tools.lua#L124)).

## Design tokens and accessibility snapshot

No shared token source is present in package tree; popup CSS is inline in popup.html and theme.css is separate ([popup.html:1-25](../browser-extension/popup.html#L1), [theme.css:1-80](../browser-extension/theme.css#L1)); onboarding and installer own independent styles ([onboarding/index.html:1-80](../installer/onboarding/index.html#L1), [setup.iss:1-70](../installer/setup.iss#L1)). Extracted representative values:

| Intent | Popup / browser | Onboarding / installer | Lua / ASS | Assessment |
|---|---|---|---|---|
| dark surface | `#0D1117` in popup styles ([popup.html:15-25](../browser-extension/popup.html#L15)) | independent dark literals ([onboarding/index.html:1-80](../installer/onboarding/index.html#L1)) | `#0D1117`, `#111318` and several colors in loader ([loading-screen.lua:55-90](../mpv-config/scripts/loading-screen.lua#L55)) | same intent, multiple values |
| accent green | `#4ADE80` appears in README design claims ([README.md:76-83](../README.md#L76)) | separate values in onboarding/setup styles | loader lime `#A3E635` ([loading-screen.lua:59-90](../mpv-config/scripts/loading-screen.lua#L59)) | different accent hue |
| radius/type/spacing | multiple inline CSS declarations in popup | independently defined values | ASS uses explicit font sizes/positions; no token module | no shared source, full literal-level scrape not automated |
| strokes | CSS border widths plus ASS `\bord2/3` | setup-specific border values | ASS outlines use BGR tags such as `\3c&H181311&` ([loading-screen.lua:158-164](../mpv-config/scripts/loading-screen.lua#L158)) | units/format differ |

ASS colors use BGR byte order; `ass_color` reverses CSS RGB ([loading-screen.lua:19-22](../mpv-config/scripts/loading-screen.lua#L19)). Popup has tab order from DOM and buttons use click listeners ([popup.html:1-25](../browser-extension/popup.html#L1), [popup.js:722-735](../browser-extension/popup.js#L722)); complete keyboard traversal/focus styling and contrast ratios were not measured (UNKNOWN). OS scaling at 125–200% and browser zoom was not measured.

## Measurements and fixtures

Harness: [mpv-measure.js](../scripts/mpv-measure.js#L1) connects to an already-running mpv IPC endpoint, subscribes to playback/window properties/events, sends loadfile, and samples at a configurable interval. Its t=0 is the harness start, not an actual popup click; visible-window timing is approximated from `window-minimized`, so end-to-end physical click-to-presented-frame remains UNKNOWN. Use the actual extension for click timing and correlate a click timestamp with the emitted `video-reconfig`/`playback-restart` events.

Fixtures: [generate-fixtures.ps1](../scripts/generate-fixtures.ps1#L1) generates progressive MP4, muxed HLS, separate video/audio HLS and audio offset by 5.86 seconds. Verified generated under `%TEMP%\empv-fixtures` using ffmpeg 9.1; fixture outputs are intentionally outside the repository. Run: `powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\generate-fixtures.ps1`; then serve the fixture directory over localhost (e.g. `node -e "require('http').createServer((q,s)=>{const f=require('fs').createReadStream('.'+decodeURIComponent(q.url));f.on('error',()=>{s.statusCode=404;s.end()});f.pipe(s)}).listen(8765,'127.0.0.1')"`).

Example sampler: `node scripts/mpv-measure.js --ipc=\\.\pipe\enhanced-mpv-socket --url=http://127.0.0.1:8765/progressive.mp4 --duration=10 --sample-ms=250 > sample.jsonl`. On Linux/macOS replace IPC with `~/.enhanced-mpv/mpv-socket`. This harness changes the active mpv playlist; run only on a test player.

## Browser paths / known UNKNOWNs

The extension declares MV3 for Chromium and Gecko metadata but there is no separate browser-specific background implementation. `chrome.runtime.sendNativeMessage` is one-call messaging in [background.js:1876-1895](../browser-extension/background.js#L1876). No Firefox automation was available; MV3 event-page/service-worker wake behavior, `webRequest` permissions, cookies, and `world: MAIN` support need Chrome/Firefox integration runs.

## Phase 5 update (supersedes the token/UI snapshot above)

Phase 0 found no shared token source; Phase 5 adds [shared/tokens.json](../shared/tokens.json), a generator in [build-tokens.js](../scripts/build-tokens.js), and generated CSS, Lua and Inno constants. See [phase5-ui-tokens.md](phase5-ui-tokens.md) for telemetry coverage, accessibility checks, exact benchmark results and remaining browser/device UNKNOWNs. The Phase 0 statement describes the baseline before Phase 5.

## Phase 6 update

The loader lifecycle, hot-path suppression, milestone progress, scaling, pure math checks, and measured CPU/heap results are documented in [phase6-loader.md](phase6-loader.md). `install.sh` now copies the generated `scripts/script-modules` directory; the Windows release stage validates both new Lua modules ([install.sh:140-151](../scripts/install.sh#L140), [build-release.ps1:127-129](../scripts/build-release.ps1#L127)).
