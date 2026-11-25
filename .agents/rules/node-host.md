\---

trigger: glob

globs: "native-host/\*\*/\*.js, browser-extension/\*.js, scripts/\*.js"

description: "Rules for the Node native host, daemon and extension JavaScript."

\---

\- Node >= 18, CommonJS, no new dependencies without justification.

\- Treat all input as untrusted: URLs and headers go through sanitizer.js. No unauthenticated state endpoints; validate Host and Origin.

\- MV3 service worker memory is not durable. Persist state in chrome.storage.

\- Every await on the launch critical path needs a reason. Prefer parallel dispatch with rollback.

\- Use native-host/mpv-options.js (if present) for per-file mpv options. Do not duplicate option sets.

\- New logic goes in pure functions with tests. Keep all existing tests passing.

\- Windows-only code (named pipes, Win32 FFI) stays behind the platform helper.

