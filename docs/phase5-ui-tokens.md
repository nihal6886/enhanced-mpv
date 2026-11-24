# Phase 5: UI telemetry and shared tokens

## Changes

- Popup progress UI is shown synchronously at entry to `go()` before its first `await` (`browser-extension/popup.js:650-668`). Launch errors from the extension message are converted into the existing error panel flow (`browser-extension/popup.js:714-737`); the existing Copy mpv CLI command button remains available (`browser-extension/popup.html:1492`, `browser-extension/popup.js:759-768`). Exact click-to-pixel-paint timing was not instrumented, so it is UNKNOWN.
- Daemon observed properties now include video/audio bitrate, codecs, container fps, hwdec and dropped-frame counters (`native-host/launch-daemon.js:361-369`). `PipelineState.telemetry` is published no more often than every 500 ms (`native-host/launch-daemon.js:373-388`) and popup polling is 500 ms while the popup is open (`browser-extension/popup.js:381-389`). Missing telemetry values render as an em dash (`browser-extension/popup.js:307-326`). Relay shows `off` only after relay stats supply an active relay count; absent stats show a dash.
- The q/Shift+Q menu includes a live property summary (`mpv-config/scripts/player-menus.lua:193-220`, `:373`); the Ctrl+Shift+D inspector shows bitrate, hwdec and drop counters (`mpv-config/scripts/dev-tools.lua:350-366`). These are local mpv properties; no separate performance claim is made for their redraw cost.
- `shared/tokens.json` holds CSS colors, radii, fonts, type sizes, spacing and stroke widths. `scripts/build-tokens.js` generates browser CSS roots, Lua RGB/BGR tables and Inno Setup constants. Lua display colors use ASS BGR (`mpv-config/scripts/design-tokens.lua:1-48`). Generation is checked by `npm.cmd run tokens:check` and `native-host/test/design-tokens.test.js:1-15`.
- Popup launch stage rendering now retains its child label while changing the stage class (`browser-extension/popup.js:259-286`). Initial relay state is unknown rather than a fabricated zero (`native-host/pipeline-state.js:29-40`).

## Measurements and gate

`node scripts/benchmark-launch.js --runs=25` completed without a `MaxListenersExceededWarning`. The HTTP-to-pipe row now sends a mock HTTP dispatch through the daemon handler, which calls `dispatchIpc` on its configured IPC server (`scripts/benchmark-launch.js:250-286`, `:316-350`). Output from this run:

```text
Named-pipe IPC dispatch (per-connection)        25    0.16 ms  0.30 ms  0.25 ms  0.59 ms  1.15 ms
Persistent-socket IPC dispatch (pre-connected)  25    0.04 ms  0.08 ms  0.06 ms  0.09 ms  0.50 ms
Loopback daemon dispatch (HTTP)                 25    0.46 ms  2.95 ms  1.49 ms  4.55 ms  36.00 ms
Mock HTTP daemon -> named-pipe IPC forwarding   25    0.62 ms  1.34 ms  0.79 ms  3.36 ms  9.58 ms
```

These are mock transport timings, not UI feedback or launch-to-first-frame timings. Phase 5 gate: `npm.cmd run tokens:check` passed; JS lint passed; Lua lint passed with 0 warnings/errors in 10 files; tests passed (91 pass, 0 fail, 0 skipped). Exact command output is available in the phase execution log; later release report records the final gates.

## Decisions and open questions

- No click-to-first-pixel measurement was captured because the installed extension was not instrumented in a browser automation session. To measure it, add `performance.now()` marks at the first statement of `go()` and a `requestAnimationFrame` callback after setting pending UI; record `firstFeedbackMs = paintMark - clickMark` for at least 25 clicks in the target browser.
- The popup exposes candidate stream selection rather than a dedicated quality-tier control; quality switching remains in the player menu path. The task's standalone popup quality-click behavior is therefore not applicable to an existing popup control.
- The compact popup strip currently renders bitrate, cache duration, resolution, codec and relay count. hwdec, container fps and drop counters are collected for the Lua inspector but are not shown in the popup.
- Contrast of accent `#34D399` on canvas `#06080B` is 10.43:1 (computed from the sRGB relative-luminance formula), above WCAG AA for normal text. At 125–200% browser scaling native controls and visible `:focus-visible` outlines remain; popup fixed minimum width is 396 CSS px (`browser-extension/popup.html:1179-1188`, `:1256-1262`, `:120-145`). Browser-specific overflow at OS scaling was not visually measured.
- Linux/macOS font fallback and Inno Setup rendering were not run here. CSS uses platform generic fallbacks; ASS font fallback depends on installed fonts.
