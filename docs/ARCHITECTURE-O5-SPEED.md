Companion task list: docs/TASKS-O5.md (one card per session, run with "next o5", rules in AGENTS.md).

# Architecture O5: Speed layer on top of O4

Status: proposed. Extends Architecture O4 (stateless thin host). Nothing here replaces O4.
Companion task list: TASKS-O5.md (one card per session).

## 0. Goal and honest targets

Cut cold-start latency (click to first frame) without breaking the 267 existing tests or the O4 design.

| Path | Today (measured, docs/diagnosis/ytdlp-budget.md) | O5 target | Why |
|---|---|---|---|
| YouTube, cold, yt-dlp rung | about 2434 ms extraction + mpv start | about 1.5 s (predicted) | Unpacked yt-dlp saves about 960 ms of the 1378 ms PyInstaller floor. The two YouTube requests (about 1056 ms) remain. |
| YouTube, warm resolve-cache hit | near 0 ms extraction | 150 to 400 ms | Already cached; O5 trims mpv startup and first-frame work. |
| YouTube, direct harvested rung | not implemented | 150 to 400 ms | No extraction. Only works when a clean adaptive URL was captured. |
| Sniffed HLS/MP4 sites | S5 prepared decision 1 ms, probe race 265 ms | 150 to 400 ms | Prepared plan plus buffer ramp plus shader cache. |

The yt-dlp rung cannot reach 400 ms. Say so in the README. Every number above is a prediction until Card O5-0 records a baseline and the final gate records results.

## 1. Non-goals and forbidden things

- No persistent background daemon, no hidden or standby mpv window, no loopback HTTP bridge (removed in Cards 6a to 6c, must stay removed).
- No site-specific domain hacks. YouTube is handled by capability ("yt-dlp handles it by name", existing `ytdlSupported`/`isYoutubeVideoPage`), not by special-casing hostnames in scoring.
- No repo-level config.json. User config is ~/.enhanced-mpv/config.json; defaults live in native-host code (config.js, default-config.json).
- No secrets on disk. Cookie, Authorization, tokens and signed URLs stay in chrome.storage.session and host process memory. Logs and Copy diagnostics show names only.
- Do not break: ~/.enhanced-mpv/player.json single-window reuse (Cards 6e/6f), `--demuxer-lavf-o-append` with allowed_extensions=ALL, comma-joined IPC `loadfile` option maps (all values strings), redacted Copy diagnostics.

## 2. Guardrails for every card

- Linux, macOS and Chrome/Brave/Edge/Firefox must not break. Windows-only paths (%LOCALAPPDATA%, WASAPI, PowerShell) are guarded by platform checks and fall back to the old behaviour.
- Every new behaviour path ships behind a flag in ~/.enhanced-mpv/config.json (defaults in native-host code) with automatic fallback to the old path. A failure never leaves the user without a window or playback.
- No new runtime dependency. Zip extraction uses PowerShell Expand-Archive. Agents never run scripts/install.ps1; only [manual] maintainer cards do.
- Unit tests use injected fakes and a temp dir, never the real ~/.enhanced-mpv.
- One commit per card, docs/PROGRESS.md updated after each card, current branch only, never push.

- `npm run lint:js` with 0 warnings.
- `npm run lint:lua` with 0 warnings, max line length 120.
- `npm test`: all existing tests (267 at the time of writing) plus the card's new tests.
- Unit tests never touch the network, a live daemon, mpv or yt-dlp. Live checks live in scripts/live/.
- Every behaviour change ships behind a config flag with a safe default until its gate passes.

## 3. Pillar 1: Zero-delay first-frame pipeline

Files: mpv-config/mpv.conf, mpv-config/scripts/performance-governor.lua (owner of the ramp), mpv-config/scripts/enhanced-mpv.lua (only if the governor already hooks the same events), native-host/index.js (`planLaunchArgs`), native-host/resolve-cache.js (`buildLaunchArgs`).

### 3.1 Persistent shader cache

mpv.conf already uses `vo=gpu-next` and `profile=high-quality`, which compile many shaders. Add:

```
gpu-shader-cache=yes
gpu-shader-cache-dir=~~/cache/shaders
```

Verify on the installed mpv (v0.42.0-38 in the budget doc) that both option names exist (`mpv --list-options | findstr shader-cache`). The default may already be yes with a platform cache dir; the point is an explicit, stable, writable location that survives reinstalls of the config dir only if ~~/cache is not wiped by install.ps1 (check that script). Measure run 1 vs run 2 first-frame; if there is no gain, keep the explicit dir and record the result rather than claiming a win.

mpv.conf has no flag mechanism, so this card is the one exception to the flag rule: it is only accepted if both option names are confirmed valid on the installed mpv (`mpv --list-options`), since an invalid key there would affect every launch. If either is invalid, mark the card [blocked] instead of shipping it.

### 3.2 Keyframe-first adaptive buffer ramp
- mpv.conf keeps `cache-pause-initial=no`. Its `demuxer-readahead-secs=10` stays as the steady-state default for non-launcher use.
- Launcher passes a low start value: `--demuxer-readahead-secs=<startReadaheadSecs>` (default 1.5) in `planLaunchArgs` and `buildLaunchArgs`, and as a per-entry option in `planEntryOptions` so a reused player (player.json loadfile replace) gets it too. All values are strings.
- performance-governor.lua: on `start-file` set the low value if the launcher opted in (script-opt `ramp-readahead=1`, appended, see 4.3); on the first `playback-restart` of that file, set `demuxer-readahead-secs` to `playReadaheadSecs` (default 15). Ramp immediately if `paused-for-cache` becomes true while low. Idempotent: never lower the value, never ramp twice per file.
- `cache-secs=20` in mpv.conf must stay at or above the ramp target.
- Flag: config `readaheadRamp` (default true after its card passes live check, false until then).

## 4. Pillar 2: Unpacked yt-dlp runtime

Evidence: onefile yt-dlp.exe `--version` 1264 to 1378 ms vs yt-dlp_win.zip directory build 415 ms.

### 4.1 Provisioning (scripts/install.ps1)
Download the pinned yt-dlp_win.zip release asset from github.com, verify its SHA-256 against the release's SHA2-256SUMS asset, extract to `%LOCALAPPDATA%\EnhancedMPV\yt-dlp\`. Fail closed on a hash mismatch (keep the old install, print a clear error). Keep the winget yt-dlp.yt-dlp install as the fallback. Verify on the installed version whether `yt-dlp -U` works for the directory build; if not, document the update path in doctor.js output and the README (this is the update-channel drift risk noted in ytdlp-budget.md section 6.3).

### 4.2 Resolution order
`resolveYtDlpBinary()` in resolve-cache.js becomes: `YT_DLP_PATH` env, then `%LOCALAPPDATA%\EnhancedMPV\yt-dlp\yt-dlp.exe` if it exists (injectable `existsSync` for tests), then `yt-dlp` on PATH. `doctor.js` reports which one is active, its version and its age (keep the existing >30-day warning).

The unpacked path is Windows-only. On other platforms `resolveYtDlpBinary()` skips it and keeps today's order (YT_DLP_PATH, then PATH). The platform is injectable for tests.

### 4.3 mpv's own ytdl_hook
mpv spawns yt-dlp itself for rung 2 and for `useYtdl` launches. Pass the same binary with `--script-opts-append=ytdl_hook-ytdl_path=<path>`. NOTE: `planLaunchArgs` currently emits `--script-opts=stream-controller-ladder=1`, which replaces the list; any new script-opt must be added with `-append` (or merged into that single flag) so neither is lost. Path must pass `isSafeLocalPath`.

## 5. Pillar 3: Shadow-harvested direct stream plus timedtext, with ytdl fallback

Gated behind config `ytAdaptiveHandoff` (default false) and behind G2 in TASKS.md. Rung 1 is opportunistic: when it cannot be built cleanly, the plan is just Rung 2, which is today's behaviour.

### 5.1 Capture (extension only)
In background.js (`captureRequestMetadata`, `captureResponseMetadata`, `classifyStreamCandidate`, `addVideo`) and media-hook.js:
- Observe googlevideo.com requests that look like adaptive media (`itag`, `mime`, `clen`, `dur`, `expire`). Today `isYoutubeMediaUrl`/`SEGMENT_HOST_RE` treat these as segment-ish; verify and add a separate "yt-adaptive" record, not a normal candidate.
- Normalize before storing: strip per-chunk params (`range`, `rn`, `rbuf`, and any similar chunk or request counter the extension sees in the capture) so the URL addresses the whole stream. Keep `itag`, `expire`, signature params untouched.
- Pair one video and one audio record: same `expire` window, same video id (`id`/`ei`), video height within one rung of `videoWidth x videoHeight` from nowPlaying, audio matching `audioLang` when known.
- Capture the signed timedtext request (`/api/timedtext`) seen while the page's captions are on, with its language. Store the base URL; at launch request `fmt=vtt`. If the CDN rejects the changed `fmt`, fall back to the captured format and convert with the existing `convertSubtitle`/`materializeSubtitles` in the host.
- Headers: Origin, Referer, User-Agent, Cookie come from the browser's real sent headers (existing `captureRequestHeaders`). Memory only (chrome.storage.session). Cap per tab like MAX_CANDIDATES_PER_TAB.
- Never alter playback (media-hook.js rule from DESIGN-streams.md section 2).

### 5.2 Planning (native-host/stream-plan.js)
New pure builder `buildYoutubeLadder(intent, prefs)` returns:
- Rung 1 `{ kind: "yt-adaptive", url, audioUrl, subs[], headers, start }` only if: both URLs present, `expire` more than 60 s ahead (`EXPIRY_MARGIN_MS` style), height within prefs.maxHeight, no DRM signal.
- Rung 2 `{ kind: "page-ytdl", url: <watch page URL, query-free except v>, ytdl: true }`.
The existing HLS/mp4 ladder logic is untouched. Rung 1 is never raced against sniffed streams for the same page; the page URL stays the last rung (DESIGN-streams.md section 8).

### 5.3 Launch (native-host/index.js)
- Extend `planEntryOptions`: a `page-ytdl` entry sets `ytdl: "yes"` plus `ytdl-format`, `ytdl-raw-options` (via the existing escaped builder used by `buildLaunchArgs`, keeping the `%<len>%` escaping for commas), `sid: "auto"`. Direct entries keep `ytdl: "no"`. All option values are strings, comma-joined headers as today.
- Rung 1 video loads through `loadPlanEntry`; audio through `attachPlannedAudio` (audio-add after file-loaded, never audio-files); captions through `attachPlannedSubtitles` or a direct `sub-add` of the VTT.
- Failover triggers (Lua in stream-controller.lua, env-gated like S4a, restores last time-pos on advance): HTTP 403 or open failure, throttling (cache-speed under a threshold for N seconds in the first window), or a missing caption track when the page had captions showing (`nowPlaying.subLang` set). Missing captions fail over only when config `ytFailoverOnMissingCaptions` is true (default true); otherwise play without captions.
- Events (existing names, no new event types): `planned { primary, fallbackCount, reasons }` gains `rungs: ["yt-adaptive","page-ytdl"]`; `started` and `first-frame { ms }` gain `rung`; `failover { from, to, reason }` uses reasons `http-403`, `throttled`, `captions-missing`. `sanitizeEvent` must whitelist the new fields and drop unknown ones.
- Never log URLs, headers or tokens. Diagnostics show kind, itag, expiry timestamp, header names only.

### 5.4 Known limits (surface in UI and README)
YouTube may serve signed adaptive URLs that require a PO token or use SABR-style streaming, where no clean whole-stream URL exists to capture; URLs can be IP-bound and short-lived; a captured URL can 403 on first use. All of these must land on Rung 2 with no dead end. Prove this with the fixture server before touching real YouTube.

## 6. Pillar 4: Speculative intent pre-warm

Files: browser-extension/popup.js, browser-extension/background.js (`schedulePrepareHint`, `sendPrepareHint`, `prewarmNative`, `schedulePreResolve`, `buildLaunchPlanMessage`), native-host/index.js (`prepareStreams`, `prewarm` action), native-host/prepare-cache.js.

- Popup open already triggers a throttled prepare hint (S5, PREPARE_HINT_MIN_GAP_MS 5000). Add a second trigger on Launch-button `pointerenter` (and `focus` for keyboard) that reuses the same throttle. Do not add a new native action.
- For YouTube pages the hint also calls the existing `prewarm` so resolve-cache is warm for Rung 2. Once-per-videoId rule stays.
- The hint never spawns mpv. The only spawn is the existing detached, short-lived prepare/resolve worker; headers stay in that worker's memory.
- Expected gain is modest (the popup-open hint already covers most of the cursor travel time); measure it, do not assume.

## 7. Config additions (defaults in native-host/config.js and default-config.json)

| Key | Default | Meaning |
|---|---|---|
| `startReadaheadSecs` | 1.5 | launch-time demuxer-readahead-secs |
| `playReadaheadSecs` | 15 | value after first frame |
| `readaheadRamp` | true after Card O5-2 passes | enable ramp |
| `ytdlpUnpackedDir` | `%LOCALAPPDATA%\EnhancedMPV\yt-dlp` | preferred yt-dlp location |
| `ytAdaptiveHandoff` | false | Rung 1 for YouTube |
| `ytFailoverOnMissingCaptions` | true | caption-missing failover |
| `pointerPrewarm` | true | Launch hover prepare |

## 8. Testing

- Pure unit tests: resolver order, URL normalization, pairing, expiry gate, ladder building, option escaping, event sanitizing, config defaults, throttle logic. Inject `fs`, `spawn`, clocks.
- Extend the S0 fixture server for: a fake "adaptive" video plus audio pair, a 403-after-N-bytes URL, a throttled URL, a VTT endpoint, and a missing-caption case.
- Popup harness in native-host/test/extension-thin-host.test.js for pointerenter throttling.
- scripts/live/ (not run by npm test): first-frame bench (Card O5-0), shader cache cold/warm, readahead ramp trace, yt-dlp unpacked vs onefile, ladder failover timing.
- Every acceptance claim in the README must cite a measured number in docs/diagnosis/.

## 9. Files not available when this spec was written (verify before editing)

native-host/stream-plan.js, native-host/mpv-options.js, native-host/doctor.js, native-host/config.js, native-host/prepare-cache.js, browser-extension/popup.js, browser-extension/media-hook.js, mpv-config/scripts/enhanced-mpv.lua, performance-governor.lua, stream-controller.lua, scripts/install.ps1. Function and option names for these files come from TASKS.md summaries; each card's Read step re-checks them and the card must stop and report if reality differs.