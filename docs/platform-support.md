# Phase 7 platform and browser support notes

## Daemon request boundary

The launch daemon binds to `127.0.0.1`. Before routing any request it now requires a loopback `Host` authority and either no `Origin` or a syntactically valid `chrome-extension://<32-char-id>` / `moz-extension://<uuid>` origin. This is browser-origin filtering; the random daemon token remains the authorization control for mutating endpoints and `/state` and `/pipeline-state`. `/health` is the only token-free route and returns only `{ "ok": true }`. It intentionally allows no-Origin local clients such as the native host and doctor.

Firefox uses the same MV3 service-worker manifest and the Firefox XPI packaging path. The checked-in manifest names `background.js` as `service_worker`, sets MAIN-world content scripts and declares `webRequest`/`extraHeaders`; Firefox support is therefore not established by manifest inspection alone. The workflow packages an XPI but does not launch Firefox or verify service-worker lifetime, `extraHeaders`, or MAIN-world behavior. Treat Firefox support for those APIs as unverified pending a real browser smoke test.

## Platform guard review

- `window-icon.lua` exits unless LuaJIT FFI is present and `jit.os == "Windows"`; Win32 calls are only reached after that guard.
- Native host paths select Windows named pipes and Windows registry / PowerShell installation branches by `process.platform`; Unix uses a filesystem IPC socket and per-platform native-messaging manifest directories.
- `install.sh` handles Darwin via `uname -s` and Linux package managers, copies the mpv scripts and generated script modules, and installs user-scoped manifests. It was syntax checked on Windows using Git Bash; it was not executed on Linux or macOS in this environment.
- `install.ps1`, Inno Setup, `rcedit`, and `ie4uinit` are Windows-specific. `rcedit`/`ie4uinit` are installer conveniences and do not participate in playback. The Windows installer itself was not run as part of this phase.
- D3D11-specific render/decode configuration is selected by platform installer/config logic; Linux and macOS runtime behavior remains unmeasured here. See the hardware notes in `docs/phase2-benchmarks.md`.

## Verification commands for maintainers

Run the CI-equivalent checks on Linux and macOS:

```sh
npm ci
npm test
npm run lint:js
npm run lint:lua
node native-host/doctor.js
bash -n scripts/install.sh
```

For Firefox, install the generated `dist/enhanced-mpv-firefox.xpi`, inspect `about:debugging`, then test launch, quality switching, webRequest header capture, MAIN-world extraction, and daemon status requests. Record browser and OS versions with the result.

## SHA256 release verification

The release workflow publishes `install.ps1`, the setup executable, browser packages, and `SHA256SUMS.txt`. Download the script and checksum list from the same tagged release, then verify before running:

```powershell
Invoke-WebRequest https://github.com/nihal6886/enhanced-mpv/releases/latest/download/install.ps1 -OutFile .\install.ps1
Invoke-WebRequest https://github.com/nihal6886/enhanced-mpv/releases/latest/download/SHA256SUMS.txt -OutFile .\SHA256SUMS.txt
.\scripts\verify-sha256.ps1 -Path .\install.ps1 -Sums .\SHA256SUMS.txt
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

Use the same verifier for `EnhancedMPV-Setup.exe`, extension ZIP, or Firefox XPI by passing that downloaded file as `-Path`. The existing `irm .../scripts/install.ps1 | iex` one-liner remains available but cannot verify the bytes before execution because it executes the response in memory.
