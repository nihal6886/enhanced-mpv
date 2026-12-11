# Where the first frame waits

**VERIFIED** against main at `f31126d` on Windows 11 x64, Node 26.13.1 and mpv 0.42.0-38. The change applies when the launch already uses the local HTTP relay. Browser-to-display latency on a production site is **UNKNOWN — needs maintainer**.

## Click budget

In `popup.js`, `go` awaits the active tab, then joins stream selection, takeover pause, cross-frame playback collection and the YouTube audio selection when applicable. A failed frame lookup adds another query. In `background.js`, `launch` sends a second takeover pause. `buildPayload` waits for page cookies and extension settings. It can wait up to 300 ms for an unmatched split-audio sibling. Candidate enrichment precedes subtitle collection, including blob cue extraction from the owning frame. These are source-level dependencies. Their individual wall times are **UNKNOWN**. To measure them, record the popup and service worker in browser DevTools while launching the same fixture. Match the click, extension message and native-port dispatch to the same launch.

`launchPlanDispatch` sends YouTube watch pages through the thin host. For other pages it recovers the captured ladder, considers the clear MSE fallback, checks freshness and opens the native launch port. The host planner can parse a captured manifest directly, race other candidates or verify a signed master, variant and first segment in series. In `launchPlanned`, subtitle preparation overlaps player startup. Standby reuse uses IPC and supervises position on a default 250 ms poll. The spawned path also accepts the Lua frame marker. Those reporting intervals can outlast the decode itself.

**VERIFIED** cumulative host-clock medians in ms, three cold-process launches per fixture with `BENCH_STAGES=1`. Times begin at entry to the planned-launch benchmark. The timestamps measure receipt of mpv messages in Node. Several stages overlap.

| Milestone | Split HLS | Ordinary HLS | MP4 |
|---|---:|---:|---:|
| Plan ready | 6 | 5 | 3 |
| Spawn called | 7 | 6 | 4 |
| Lua entered its first overlay tick | 54 | 57 | 52 |
| mpv start-file | 149 | 64 | 60 |
| Demuxer file-loaded | 494 | 442 | 435 |
| Playback restart | 556 | 525 | 484 |
| Lua accepted its frame readiness evidence | 739 | UNKNOWN | 483 |
| Lua removed overlay | 1190 | 1900 | 939 |

The null VO produced no ordinary-HLS readiness trace in this sample. Removal can also occur during cleanup. GPU presentation, actual curtain opacity on screen and click-to-photon time require a maintainer with a display. The configured curtain minimum is 140 ms, the lift is 260 ms, and the alpha dissolve is at most 280 ms. Network readiness normally also checks for 1.5 seconds of VOD buffer or 0.5 seconds of live buffer.

## Which walls remain

| Evidence | Trigger | Consequence |
|---|---|---|
| VERIFIED on baseline fixture | Binary media on a playlist-looking path | The relay buffers to EOF before mpv gets byte one. A continuing stream can keep this gate open indefinitely. |
| VERIFIED on baseline fixture | Extensionless HLS, generic MIME, relative child URI | The original relay forwards the playlist bytes and the child loses its upstream base. All five local playback attempts failed. |
| INFERRED from planner and relay | Rotating signed objects or browser-connection-bound media | A successful browser capture or verification request can precede a native 403. Native TLS/session acceptance on production CDNs is UNKNOWN. |
| INFERRED from capture and attachment paths | Cross-origin frame owns an unreadable caption blob, missing audio sibling or separate MSE tracks | Cue recovery needs the owning frame. Audio pairing can wait, and an init segment alone cannot supply missing media or dialogue. |
| VERIFIED in code | EME/CDM-bound samples, SAMPLE-AES signaling or protected DASH | The planner rejects recognized protection and a clear SourceBuffer relay cannot provide CDM playback. Ordinary identity AES-128 has a separate path. |
| INFERRED from Lua gates | A slow edge shows advancing video before the demuxer reaches its buffer floor | The loading curtain can still cover playable motion. The prevalence on installed players is UNKNOWN. |

## Ranked mechanisms

Scores are engineering judgments. Payoff and risk each range from 1 to 5. Ranking uses payoff divided by risk, with applicability as the tiebreaker. Estimates below are conditional on the named bottleneck.

| Rank | Mechanism | Physical saving or unlocked class | Failure mode | Payoff / risk |
|---:|---|---|---|---:|
| 1 | Route a live HTTP response by its first HLS header line | Removes the wait for the final byte of mislabeled binary media and restores base-URI resolution for opaque HLS | A partial response cannot safely be rewritten. A malformed or oversized playlist can exceed the recognition limits. | 5 / 2 |
| 2 | Let the selected browser frame sample position and pause in one acknowledged operation, carrying the frame and document identity to the host dispatch | Removes redundant renderer IPC and narrows the race between sampling and pause. Saves one to two renderer round trips on a matched frame. | A navigation or competing player invalidates the receipt. Requires rediscovery on that document. | 4 / 2 |
| 3 | Let the existing browser video keep playing until mpv reports the matching entry and media timestamp, then transfer audio and foreground ownership | Keeps motion visible during native startup. Potentially hides most of the measured 0.45–1.67 s host interval. | Drift, orphaned acknowledgements, focus restrictions and double audio require explicit ownership on cancel and failover. | 5 / 3 |
| 4 | For tail-indexed progressive MP4, request the final byte range alongside the head, then serve mpv's matching seek from that exact representation | Removes a serial tail seek RTT when the final range contains the complete moov box | Mutable representations, missing validators, huge boxes and ignored ranges invalidate the splice. | 3 / 2 |
| 5 | Drive early curtain reveal from entry-scoped advancement of video presentation evidence while the player is running | Unlocks low-buffer playback that is already showing motion. The gap from restart to Lua readiness was 183 ms on split HLS here. | A seek, paused prewarm frame or old VO sample can falsely uncover black. VO support varies. | 4 / 3 |
| 6 | Keep CDM-owned playback in the browser's picture-in-picture surface and route supported transport commands there | Provides a detached viewing path for protected video while the original renderer retains playback ownership | User activation, iframe policy and platform PiP support constrain entry. Native mpv filters cannot operate on that surface. | 3 / 3 |

## Implementation and proof

The first mechanism won because the same change removes a measured latency gate and makes a previously failing fixture playable. It needs no new browser permission, IPC field, runtime dependency or mpv build. The relay reads one upstream response. A bounded prefix recognizes the HLS marker across split chunks and optional UTF-8 BOM. Matching whole playlists reuse the existing child URI and rendition rewriter against the effective URL. Binary bodies stream under backpressure. Partial ranges retain their original coordinates, and downstream closure releases the upstream. The HLS marker must fit in the first 256 bytes. The whole-playlist rewrite has an 8 MiB ceiling.

**Relay invariant.** Route whole responses by body evidence, preserve partial ranges byte-for-byte, and restrict relay-prefix exemptions to the current relay. Guards are in `relay-body.test.js`.

`scripts/live/relay-body-bench.js` generates four seconds of clear MPEG-TS with FFmpeg. It serves one response with the last packet delayed 850 ms and a second as an opaque playlist with a relative TS segment. Each timing run uses a real local HTTP origin, the production relay and stock mpv with one frame and null video/audio outputs. The byte and player measurements use separate requests. Player time covers process startup through successful one-frame exit.

**VERIFIED** in the final paired run, five attempts per cell. Times are medians in ms.

| Real HTTP fixture | First relay byte, main → branch | One-frame mpv exit, main → branch | Successful decodes, main → branch |
|---|---:|---:|---:|
| Binary with playlist suffix, delayed final packet | 862 → 4 | 1025 → 169 | 5/5 → 5/5 |
| Extensionless HLS with generic MIME | 2 → 2 | no decode → 167 | 0/5 → 5/5 |

**VERIFIED** through the native host's normal `launchPlanned` entry with a captured extensionless fixture manifest carrying cue markers. One instrumented launch opened the production relay once, fetched two TS segments and reported its first frame at 511 ms. This places planning, the relay and the configured mpv process inside the same measurement.

**VERIFIED** on ordinary full-host fixtures, all nine launches on each revision produced a host frame marker and the expected primary. Uninstrumented before/after wall medians were 1665/535 ms for split HLS, 537/528 ms for ordinary HLS and 540/446 ms for MP4. These fixtures do not isolate the modified relay branch. The cold-process differences include run-to-run and filesystem warmup effects. Only the delayed-tail and opaque fixtures support attributing a change to this mechanism.

To reproduce, use the same machine, mpv binary and harness on each revision. Set `TEMP` and `TMP` to a repository-local scratch directory for the fixture generator. Run `node scripts/live/relay-body-bench.js`, then `node scripts/live/first-frame-bench.js` with `BENCH_RUNS=3`. Set `BENCH_STAGES=1` for the additional stage clocks. The first benchmark returns a failure code when a one-frame run fails. No public CDN is required.

**Next-pass moonshot.** Keep the selected browser frame playing until the native player proves it owns the same entry and timeline position. Measure uninterrupted motion and the audio gap alongside click-to-native-frame time.
