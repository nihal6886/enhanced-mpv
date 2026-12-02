# YouTube pipeline design gate (Phase 3)

## Decision

Use the daemon as the single owner of YouTube resolution and a per-video session cache. Keep `ytdl_hook` enabled for generic standalone mpv use, but set `ytdl=no` on every Enhanced MPV preload/cold load that receives resolved media URLs. Never let a standby hook and a daemon resolver process the same page.

When a supported watch tab is detected, collect the in-page adaptive video/audio candidates and start one direct range probe for the selected pair. A pair is eligible only when both streams return HTTP 200/206 within a 400 ms total deadline and the observed first-range rate exceeds the advertised bitrate. If the pair passes, use it directly. If it fails, start one `yt-dlp -J --no-playlist --simulate` resolver process and retain the JSON result for the video session. Cache by video ID and choose quality/audio from its `formats` array without another process. Use the earliest selected-stream `expire` timestamp as the cache deadline with a 60 s safety margin. Do not persist signed media URLs to disk or include them in logs.

On playback/failover, candidate order is: (1) a range-verified in-page video/audio pair; (2) an unexpired cached resolver result; (3) a cold resolver only when the session has not used its single resolver-process budget. If a stream returns 403, is throttled, or expires, mark that candidate unusable, invalidate an expired resolver entry and try the next format/source from already available data. Do not spawn a second yt-dlp process in the same session. Preserve the resolver JSON's alternate formats so quality switching and a failed chosen format can select another pair without re-extraction.

Feed selected direct URLs to mpv with `ytdl=no`, shared per-file options, validated headers, the tab's actual start time and `audio-files-append` when the video is split. The existing authenticated HLS master relay remains responsible for streams whose headers cannot be supplied directly. Apply the same start time to the loaded program and separately attached audio timeline; verify against the synthetic offset fixture and a live split source before claiming live A/V correctness.

Install or bundle a pinned Deno runtime for Windows, Linux and macOS as part of the installer when none is detected. Point yt-dlp explicitly at that runtime, report it in doctor, and verify the downloaded artifact hash (security work is completed in Phase 7). The Node host remains compatible with Node >=18 and adds no npm runtime dependency.

## Experiment evidence

VERIFIED on this Windows PC, 2026-11-24, using `https://www.youtube.com/watch?v=aqz-KE-bpKQ` and `yt-dlp --dump-single-json --simulate --no-playlist --no-warnings` (metadata only, no media download): n=25 process launches, 0 failures, median 4155.9 ms, P95 4424.2 ms, range 3937.5–4733.8 ms. The returned format count varied from 53 to 61. A verbose run took 4616 ms and emitted `JS runtimes: deno-2.9.8`, `[jsc:deno] Solving JS challenges using deno`, and `PO Token Providers: none`; the JSON contained 61 formats, all with `url`, no `signatureCipher`, no URL with a `pot` parameter, and two requested mux components. Earliest observed `expire` was `2026-11-24 08:24:28Z`. This is one video/account/network and does not establish other video, region or PO-token behavior.

The run output was captured under `%TEMP%\empv-phase3`; only non-secret metadata and elapsed times are recorded here. The verbose command lines are in the temp log; the output itself was not copied into the repository because extracted URLs are signed credentials.

## Rejected alternatives and open checks

- Keeping the daemon preload plus mpv `ytdl_hook` is rejected: `native-host/mpv-options.js` defaults `ytdl=yes` for daemon loads, while `native-host/mpv-launcher.js` also delegates page URLs to the hook. Adding a resolver without disabling the hook would make two independent extraction paths and violate the one-process budget.
- Always using in-page `signatureCipher` URLs is rejected: `browser-extension/content-extractor.js` decodes the cipher's URL and appends `sig` but does not run the player JavaScript signature decipher or transform `n`, and it does not obtain PO tokens. It cannot be treated as a validated media URL without the range probe.
- A 4.2 s median resolver is too slow to run on click. Start it after direct-probe failure during tab observation; a click before the cache is ready takes the honest cold path.

Open: verify the range probe against 403/200-with-range-ignored servers, region/age-restricted pages, an n-throttled source, PO-token-required formats and an authenticated split-HLS source. Also verify exactly one child process per tab/session, the 60 s expiry margin, cold/warm first-frame latency, and resume accuracy after the implementation lands.
