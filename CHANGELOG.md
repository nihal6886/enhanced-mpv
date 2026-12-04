# Changelog

## 1.4.1 — 2026-12-04

### Fixed

- Split-audio HLS now keeps its paired `audioUrl` on cold and cache-warm launches, through manifest verification, promotion to `hls-master`, and demotion. Later ladder rungs attach the pair with `audio-add` after `file-loaded`; the unreliable `audio-files-append` path is gone, and attach failures are surfaced with a bounded budget.
- Regenerated `assets/enhanced-mpv.ico` with a proportional, clamped border: 1 px through 64 px and at most 2 px at 128/256 px. Removed the secondary render-time stroke so the titlebar and taskbar icon no longer look doubled.

### Added

- Added a token-driven 1 px separator between the titlebar/tab bar and the video viewport. It is drawn once at the top of the windowed OSD, divided by `display-hidpi-scale` to stay one physical pixel at 100–150% DPI, and hidden in fullscreen. Tune `colors.chromeSeparator` / `strokeWidth.chromeSeparator` in `shared/tokens.json`, then run `npm run tokens:build`.

## 1.4.0 – 2026-12-03

- Fixed stream-plan probe cancellation and background launch waits that could outlive the test runner; evicted prepared entries whose synthesized temp master was swept.
- Dropped blank captured header values before probing and moved junk-scheme/host/path/extension rules into one shared classifier used by background capture, popup diagnostics and tests. Signed manifests still pass.
- Added a bold `#141514` ink frame around playing video on the alabaster canvas, removed it in fullscreen, and re-applied the DWM caption after an HWND recreation. Subtitles now measure from the inset rect.
- Added token-parity and icon-bootstrap CI gates, macOS Lua lint, a 120-column Lua limit, and an actionable missing-generated-icon error.
- Tokenized the extension, options and onboarding ink/paper colors, normalized card padding to the 8px rhythm, and sourced the mpv sticker toast font from design tokens.

## 1.3.0 — 2026-11-24

- Corrected cold-path split-audio attachment and consolidated shared per-file mpv options.
- Added the portable performance governor, resolver cache, exact resume seek, and concurrent relay preparation.
- Added popup/player telemetry and generated design tokens; rebuilt the loading overlay with lower measured script cost.
- Hardened daemon loopback request handling, documented platform/browser verification limits, and added SHA256 release verification.
- Removed README launch-latency claims that were not measured by the component benchmark.

The phase-by-phase changes, measurements, and platform verification gaps are documented in `docs/phase*.md`, `docs/benchmarks.md`, and `docs/platform-support.md`.
