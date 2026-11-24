# Phase 7: security, portability, and docs

## Changes

- Daemon request filtering now runs before every route. It permits only loopback `Host` values and either no `Origin` or an extension origin. `/health` now returns `{ "ok": true }`. `/pipeline-state` remains behind the daemon's existing shared token check.
- Added unit tests for valid and hostile Host/Origin forms.
- Added `native-host/platform.js` and routed native-host Windows/macOS/Linux branches in config, launcher, daemon, doctor, and native-host registration through its predicates. LuaJIT Win32 code remains isolated behind the Windows guard in `window-icon.lua`.
- `doctor.js` reports yt-dlp JavaScript runtimes found on PATH and queries live mpv `hwdec-current` and governor tier when IPC is available. It also explains configuration precedence in its structured report.
- CI now runs Node tests and JS lint on Windows, Ubuntu, and macOS; Lua lint and extension packaging run on Ubuntu.
- Release CI now publishes `install.ps1` and SHA256 checksums for the installer, browser packages, and script. Added `scripts/verify-sha256.ps1`; README retains the one-line `irm | iex` option and documents pre-execution verification.
- README no longer promises sub-millisecond ring service or specific hot/cold first-frame times. Its benchmark section identifies the mock component timings and excludes window/presentation latency.
- Firefox compatibility remains unconfirmed for MV3 service-worker lifetime, `webRequest.extraHeaders`, and MAIN-world scripts; the limitation and verification steps are in `docs/platform-support.md`.

## Verification

Windows checks on 2026-11-24:

```text
npm.cmd run lint:js     exit 0
npm.cmd run lint:lua    exit 0 (0 warnings / 0 errors, 11 files)
npm.cmd test            94 pass, 0 fail, 0 skipped
```

The SHA256 verifier passed a matching fixture and rejected a deliberately mismatched checksum. `install.sh` shell syntax and the release workflow matrix are statically reviewed; the Linux/macOS jobs have not run locally. No Firefox browser session or Linux/macOS host was available for runtime compatibility tests.

## Risks and open verification

- The request-origin filter allows any syntactically valid extension ID; the random daemon token is still required on privileged routes. It is not an extension identity allowlist.
- Linux and macOS playback/install behavior still needs CI and end-user testing; this workstation only ran Windows.
- Firefox is packaged but browser API and lifecycle compatibility is not demonstrated.
- The doctor reports external JS runtimes visible on PATH; yt-dlp may also bundle or discover runtimes through its own configuration, so the report is a host-level availability check rather than proof of runtime selection.
- Validate the first tagged release workflow end-to-end to confirm uploaded `SHA256SUMS.txt` filenames match the release asset names.
