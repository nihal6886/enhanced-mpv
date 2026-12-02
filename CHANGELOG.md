# Changelog

## 1.3.0 — 2026-11-24

- Corrected cold-path split-audio attachment and consolidated shared per-file mpv options.
- Added the portable performance governor, resolver cache, exact resume seek, and concurrent relay preparation.
- Added popup/player telemetry and generated design tokens; rebuilt the loading overlay with lower measured script cost.
- Hardened daemon loopback request handling, documented platform/browser verification limits, and added SHA256 release verification.
- Removed README launch-latency claims that were not measured by the component benchmark.

The phase-by-phase changes, measurements, and platform verification gaps are documented in `docs/phase*.md`, `docs/benchmarks.md`, and `docs/platform-support.md`.
