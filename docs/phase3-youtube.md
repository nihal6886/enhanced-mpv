# Phase 3: YouTube resolver and warm preloads

## Files changed

- `native-host/youtube-resolver.js`: video ID parsing, bounded `yt-dlp` JSON process, in-memory per-video cache with expiry margin, format selection, and paired range probe.
- Former launch daemon (removed in Card 6b; superseded by `native-host/resolve-cache.js`): prewarm resolver/probe ordering, resolver candidates for stream-controller failover, direct-URL `ytdl=no`, and exact hot-path seek before unpause.
- `browser-extension/background.js`: carries page URL, current tab time, and video/audio bitrate into daemon prewarm requests.
- `native-host/test/youtube-resolver.test.js`: tests URL parsing, split format selection, single-flight/cache, per-session process budget, and range probe behavior.
- `docs/design-youtube.md`: design gate and experiment record.

## Measurements

The original original release metadata-only `yt-dlp` baseline was 25/25 successful runs, median 4155.9 ms, P95 4424.2 ms, min 3937.5 ms, max 4733.8 ms. The sample used `yt-dlp --dump-single-json --simulate --no-playlist --no-warnings https://www.youtube.com/watch?v=aqz-KE-bpKQ`.

After the resolver implementation, 25/25 calls to `runYtDlp` on the same watch URL succeeded: median 3935 ms, P95 4134 ms, min 3791 ms, max 4147 ms. This is a metadata/extractor-process measurement only; it does not include mpv startup, decoding, a visible window, or a first presented frame. The modest difference from baseline is not evidence of a code speedup because network and extractor conditions vary.

A separate live `resolveSession` call returned 2 selected formats including split audio. Cold resolve took 4088 ms; a second same-process lookup took 0 ms at millisecond timer resolution, returned the same cached object, and reported 21,537,542 ms until the conservative cache expiry. No signed media URL was printed or persisted.

Warm-cache click-to-first-frame, A/V offset on a live split source, and resume error against browser tab time were not measured. Therefore the acceptance targets of at least 2x/under 1 s first frame, correct audio, and resume within 0.5 s are **not verified**. The live resolver and cache lookup measurements do not prove those targets.

The in-page range probe runs both requests concurrently with a 400 ms abort deadline, sends `Range: bytes=0-65535`, accepts only 200/206, and requires measured first-range bit rate to exceed the corresponding supplied bitrate. Unit tests cover successful 206 responses, missing bitrate and 403. A real browser-extracted in-page pair was unavailable to this test; the behavior for range-ignored servers, throttled `n` URLs, and real 403/expiry failover remains unverified.

## Decisions and limits

- The daemon resolver uses `spawn` with an argv array; it never invokes a shell. Result URLs remain in process memory and are omitted from added log entries.
- A direct in-page pair is eligible only after both streams pass the paired range check. If it fails, the daemon waits for the one session resolver and preloads the first selected resolver pair. On a passing pair, resolver work proceeds in parallel to populate failover candidates.
- mpv receives direct resolved media with `ytdl=no`; a supported page URL retains `ytdl=yes`. The existing mpv yt-dlp path is not used after a failed daemon resolution.
- Resolver candidates are appended to the stream-controller candidate list. `end-file` errors already trigger candidate failover, but mpv does not expose an HTTP status through the current Lua handler; automatic distinction of 403 vs other errors and immediate invalidation on a non-expiry 403 are not verified. Expired cache entries are discarded on lookup.
- A 15 s resolver timeout and 16 MiB JSON cap are guardrails, not measured optimums. There is no pinned/bundled Deno in this phase; this Windows machine has Deno on PATH, and yt-dlp auto-detects it. Installing/reporting a JS runtime is Phase 7 work.

## Phase gate

`npm.cmd run lint:js`, `npm.cmd run lint:lua`, and `npm.cmd test` passed after implementation: 87 tests passed, 0 failed, 0 skipped. The final Phase 3 report must preserve the acceptance limitations above; first-frame, live A/V, resume, 403/expiry, and other-platform verification are still required.
