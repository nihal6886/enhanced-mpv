# Changelog

## 1.9.0 — 2026-12-15

### Added

- **Negotiated bridge sessions (v2), opt-in:** With `extension.bridgeV2` set to `true`, each native port negotiates one versioned session (hello with feature replies, one claimed plan, multiplexed replies with a 16-request cap). The host advertises milestone traces, a checked MSE relay lease with append-flow control, readiness gating on position/motion/required audio, a continuous observed-state mirror, acknowledged transport and track controls, an in-memory resolver lease, an optional primed idle player, failover/disconnect state transfer, and the reversible `return2` browser-return transaction. Capability checks gate every feature; negotiated sessions are **off by default** (`BRIDGE_V2_DEFAULT = false` for 1.9.0), an old host keeps working through the original launch path, and a failed negotiated mutation is never replayed on it. Default promotion is deferred to a future qualification decision (see below).
- **Popup playback controls:** While a negotiated session plays, the popup shows live seek/pause/rate/volume/mute and audio/caption/quality controls plus browser return (with an explicit Resume here state after an uncertain return), fed by the host mirror and disabled when stale.
- **Whole-transaction fault fixtures:** `scripts/live/bridge-roundtrip.js` exercises sixteen routes (direct, WebM, DASH, protected, deep HLS resume, split, iframe, shadow, MSE, pressure, expiry, caption, failover, return, lost-ack, cancel) through the complete worker, framed host entry and a real mpv, counting opens by category with zero leaked resources per route.

### Changed & Fixed

- **Module boundaries:** Shared helpers ship as ordered modules in both browser packages (launch status, plan media, relay playlist, launch events), and `node scripts/live/stage-check.js` verifies the staged module graph, stable IDs and required Lua scripts before release.
- **Trace privacy:** The persisted last-launch summary is five fields (`at`, `tabId`, `ok`, `code`, `stage`); the copyable command stays in worker memory for 60 seconds; traces and logs carry fixed stage/code vocabularies with URL queries, header values and relay paths stripped.
- **Release qualification (partial, promotion deferred):** `scripts/live/bridge-bench.js` now reports paired host/worker cold, repeat and primed cells with nearest-rank p50/p95 summaries, and `docs/playback-verification.md` records the partial matrix from this cycle (builder partial run plus the independent QA 5-trial cells). The 30-eligible-trial qualification matrix, independent host-stage timings, verified priming evidence and repeat-session retention are deferred to a future promotion decision, so 1.9.0 ships negotiated sessions opt-in only. Physical-display and installed-browser evidence remains needs maintainer.

## 1.8.0 — 2026-12-13

### Added

- **Frame-owned browser handoff and `Ctrl+Alt+B` return:** Browser-to-mpv launches bind to the originating frame and `<video>` element (`playback-handoff.lua`, `handoff-session.js`), transfer playback rate, position, and mute state once moving video is verified, and return playback to the browser element via `Ctrl+Alt+B` (restoring mpv if browser playback is refused).
- **Direct reveal for live handoffs:** Live frame-owned handoffs reveal synchronized video directly in mpv while keeping the Paper & Ink loader active for paused, cold, and subsequent playlist entries.
- **Live-frame caption recovery and late-subtitle capture:** Captures late subtitles arriving after launch, recovers readable frame cues (`recoverCaption`) when native sidecar downloads fail, and surfaces unavailable subtitle state clearly.
- **HiDPI window fit (`window-fit.lua`):** Observes decoded `video-out-params` and `osd-dimensions` to scale the mpv window accurately across native and fractional display scaling while deferring maximized/fullscreen windows and yielding to manual resizes.

### Changed & Fixed

- **Pipelined startup and instant relay classification:** Extracted `probe-race.js`, `mse-relay.js`, `audio-relays.js`, and `relay-window.js`, and added instant byte-level HLS/binary classification (`sendRelayBody`) alongside pipelined startup to cut pre-frame latency.
- **Pre-first-frame HTTP 403 failover and prompt media yielding:** Fails over pre-first-frame HTTP 403/401/404 errors through page extraction and `yt-dlp`, pauses the browser element promptly during page extraction, and keeps offset MSE producers muted and feeding data across transfers.
- **POSIX/XDG parity:** Unified `XDG_CONFIG_HOME` and `XDG_CACHE_HOME` path handling across `scripts/install.sh`, `native-host/doctor.js`, `native-host/registration.js`, and `native-host/resolve-cache.js`.
- **Warm pre-resolve across extractor sites:** Keys a non-YouTube extractor page as `u_<40hex>` (YouTube keeps the video id), has a click join a run already in flight (2 s cap), cancels a tab's run when the route changes or the tab closes, and treats a YouTube `und`/itag audio track and an explicit page route as the page's own track. A warm click lands in about 0.6 s (measured 595-1100 ms in Brave) instead of an 8923 ms cold ladder.
- **Pause before every non-relay launch, reveal at the first ready frame:** `quietOtherMedia` pauses the launching frame directly through the MAIN-world hook (frame 0 asked first), so a player inside a closed shadow root or a subframe acknowledgment cannot keep streaming behind mpv. `deepVideos`, the popup and the caption reader isolate each node and only ask `chrome.dom.openOrClosedShadowRoot` about `HTMLElement`s, so one inline `<svg>` no longer empties the video list. A handoff whose page already answered the pause reveals at its first ready frame instead of waiting for live alignment.
- **Caption throttling:** Retries a `429`, 5xx or empty-200 sidecar with a bounded backoff (250/900/2000 ms), fetches YouTube `/api/timedtext` tracks one at a time instead of a burst, and reuses converted cue text already fetched in the same host process.
- **Paper & Ink popup refinements:** Refined the Media Capture Deck layout and synced generated design tokens across `browser-extension/popup.html`, with `901/901` passing unit tests.

## 1.7.3 — 2026-12-09

- Discounted Thompson sampling credits each attempted playback strategy, including the fallback that renders the first frame.
- Universal Title carries frame-owned episode metadata into mpv. Queue keeps browser playback running, and rescans preserve selection and keyboard focus.
- Split-HLS planning shares verified variant reads and overlaps audio relay preparation with player startup. Planned subtitle tracks retain their request context.
- Scoped IPC gates, safer redirects and spawn handling protect player handoffs. Warm YouTube playback survives caption download failures.
- Improved muted text contrast, keyboard access to onboarding controls, and long-label rendering in player menus.

## 1.7.2 — 2026-12-07

### Fixed

- Deferred `seekPlannedHlsStart` until `file-loaded` in `launchPlanned` (and raised `PLAN_HLS_DURATION_TIMEOUT_MS` to `2500 ms`), fixing skipped HLS resume seeks on cold/slow loads.
- Prioritized confirmed muxed `AUDIO+VIDEO` masters over un-paired `video-only` rungs and decayed stale captures when fresh `liveTraffic` arrives on the same tab.
- Kept paused non-DRM MSE relays alive under backpressure (dropping excess chunks past `16 MiB` without evicting open relays) and expanded `isLoopbackUrl` in `sanitizer.js` to cover all `127.0.0.0/8`, `0.0.0.0`, `[::]`, and IPv4-mapped IPv6 addresses while keeping RFC1918 LAN servers allowed.

## 1.7.1 — 2026-12-07

### Fixed

- MSE fallback relay hardening: enforced a `16 MiB` `writableLength` backpressure cap on active client writes (`startMseStreamRelay`), evicted closed/idle-expired relays from `activeMseRelays` via `onClose` and `pushChunk` checks (`mseChunk` now returns `BAD_STATE`), closed relays on host exit/`stdin` end, replayed per-channel `initBuffer`, skipped probes for live MSE relay candidates with paired audio, and targeted `mseStart`/`mseStop` by `frameId`.
- SSRF & stream-plan hardening: enforced strict loopback rejection in `protocol.js` (`allowLoopback`) and `stream-plan.js` (`isSafePlanUrl` across `parseHls`, `manifestResultFromBody`, and `readHlsMedia` redirects), mapped Shaka `.mpd` masters to `dash`, and flagged `ssaiAds` on browser-captured manifests.
- Menus, standby & popup fixes: added nested submenus, `menu-back`, 18-row pagination, and `F1` / `Alt+P` / `Alt+Shift+S` bindings in `player-menus.lua` / `input.conf`, waited up to `1500 ms` for `file-loaded` in `superviseStandbyPlayback`, isolated popup video/subtitle radio groups and row-click selection, and skipped the hidden canvas animation loop when unused.
- Documentation: updated `README.md` architecture diagrams, menu keybinds, `YTDL_HOSTS`, and noted forward-only (no seeking) streaming on the custom non-DRM MSE relay row.

## 1.7.0 — 2026-12-07

### Added

- Zero-probe browser manifest handoff: `media-hook.js` captures `.m3u8`/`.mpd` bodies from `fetch()` and `XMLHttpRequest` into a non-persisted per-tab heap cache, `protocol.js` forwards bounded `manifestBody` strings, and `stream-plan.js` (`manifestResultFromBody`) parses HLS/DASH manifests in memory with zero HTTP re-fetch.
- Live player introspection & closure tracking: `media-hook.js` hooks `window.Hls` / `window.shaka` prototypes and reads `levels`, `audioTracks`, and `subtitleTracks` to promote `AUDIO+VIDEO` (`hls-master`) rungs on the first click, while `content.js` scans inline `<script>` / `<video>` configs pre-play.
- Zero-idle non-DRM `SourceBuffer.appendBuffer` fallback relay: `startMseStreamRelay` in `native-host/stream-relay.js`, `mseStart`/`mseChunk`/`mseStop` in `native-host/index.js`, and on-demand chunk streaming in `media-hook.js`/`content.js`/`background.js` when no HTTP/manifest candidate exists and no `mediaKeys` are present.
- Generic `open-menu` handler in `mpv-config/scripts/player-menus.lua` and `player_menus` routing in `enhanced-mpv.lua` and `smart-sub-manager.lua`, restoring `/`, `Ctrl+Shift+B`, and the subtitle/profile/delay menus under ModernZ.

### Fixed

- Parallelized `seekPlannedHlsStart` and `attachPlannedSubtitles` in `native-host/index.js`, skipped redundant click-time probes on `liveBoosted` candidates, parallelized `cookiesForUrl` lookups in `buildPayload`, and aborted pending audio probes immediately in `stream-plan.js` when the winning video candidate already carries `audioUrl`.
- Filtered `<track kind="metadata|chapters|descriptions|thumbnails">` and `/thumbs`/`storyboard`/`sprite`/`bif` URLs out of subtitle capture (`content.js` and `background.js`).
- Tightened `browser-extension/popup.html` above the fold, updated `README.md` installer docs to match `installer/setup.iss`, and removed stale `uosc` descriptions from `package.json` and `options.html`.

## 1.6.0 — 2026-12-06

### Added

- `icc-cache` in `mpv-config/mpv.conf`, a `1.5 s` VOD / `0.5 s` live pre-reveal buffer in `loading-screen.lua`, a live-traffic direct fast-path with lazy standby `mpv` prewarm (`superviseStandbyPlayback`), SSAI ad-pod stripping (`stripSsaiAdPods`) with an `EXTINF` budget and `#EXT-X-DISCONTINUITY` termination, and `1.025x` live-edge catchup in `stream-controller.lua`.

### Fixed

- Removed `#EXT-X-START` from `synthesizeMaster` (resumed HLS seeks now run post-`file-loaded` concurrently with subtitle attachment), paused the `2.5 s` post-load stall clock during active `seeking`, and raised `LAVF_IO_OPTIONS` (`probesize=2097152,analyzeduration=2000000`).

## 1.5.0 — 2026-12-05

### Added

- Token-expiry horizon oracle: `exp`, `Expires`, `e`, `hdnts`, `KEY2`, SigV4 and JWT tokens now yield one absolute expiry, the prepare cache is capped to that expiry minus 5 s, and a near-expiry capture is refreshed from the live tab before a launch or prewarm.
- Persistent pipelined IPC session for planned launches: one socket, one write per batch, `request_id` demux, forwarded events and an event-driven `file-loaded` wait, with the one-shot `sendIpc` kept as the fallback.
- Bounded per-tab frame graph with graph-scored cross-frame audio pairing (frame 40 + path prefix 30 + language 30, 35 gate) and a behavioral `autoPrewarm` intent (0.45 active + 0.30 playing + 0.25 hover, 0.70 gate, suppressed in background tabs).
- Bounded per-origin strategy store: hostname-only keys, 256-host LRU, atomic `0600` writes, discounted UCB1 reordering of the plan ladder and per-launch outcome recording.
- Closed-loop AV health supervisor for the ladder (BOOT, VIDEO_WAIT, AV_VERIFY, AUDIO_REPAIR, STEADY) driven by `aid` plus `audio-params/samplerate`, one `audio-add` repair after 1.5 s of silence and a no-audio failover 1.5 s later, guarded on paused rungs and the last rung. The host announces the planned audio before the split-audio attach.
- Lexical/structural subtitle classifier: four-class entropy, digit-ratio gating, an ad-slate ratio penalty, fixed-grid storyboard rejection in Lua and `vtt-converter`, BCP-47/ISO-639 language folding and wanted-language pre-ranking before the top-3 slice.
- Loading overlay: Paper & Ink micro-stage badge (PROBING, SYNTHESIZING, BUFFERING) and a 110 ms curtain-lift reveal.

### Fixed

- Split-audio attach now happens at `file-loaded` instead of after the first frame, rides in one `batchSend` with the planned-audio hint, and shares a single `file-loaded` wait with subtitles. It never attaches before the player answers IPC, so a pipe that does not exist yet can no longer swallow the `audio-add`.
- An unverified fallback winner keeps its captured audio sibling even when that sibling's own probe failed, so a fallback launch is no longer silent video.
- The ladder supervisor takes one 50 ms health tick right after `file-loaded` when a paired audio URL is armed, and cancels it on end-file, failover or quit.
- Repaired the chat-export identifier corruption in `loading-screen.lua`, restored the `smooth_velocity`, `predict_target` and `stage_label` helpers it calls, and added a `CORE.*` API-parity test that fails on any future drift.
- CI installs `luacheck` and `luajit` before `npm test` on Linux and macOS, so the five Lua unit tests run instead of skipping.
- Aligned the extension manifest, Inno Setup `MyAppVersion`, the subtitle-service user agent and `package-lock.json` on 1.5.0.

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
