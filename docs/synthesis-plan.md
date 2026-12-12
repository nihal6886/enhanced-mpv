# Browser and mpv playback continuity

## Audit of main at 1fae7bf

VERIFIED by source inspection and the Windows baseline suite (791 passed, zero skipped).

- The popup samples frames, auto-intercept pauses all media, and the shortcut and context menu lack a selected element. The worker's ordinary launch then sends a second, frame-wide pause. A negative response, native spawn, and native first frame each have different meanings. Only the selected element can acknowledge relinquishing playback.
- The worker chooses between a one-shot extractor, the native plan port, and a separate MSE producer port. The host also distinguishes a fresh process, standby reuse, late tracks, and a detached thin fallback. A detached process cannot acknowledge an aligned frame over its original message. A relay producer must keep its browser decoder running after ownership changes.
- Source equality alone excludes blob-backed players and generated split masters. A candidate's frame and the planner's source URL tie two representations together. Page extractors can select a different timeline, ads can shift timestamps, and rebased live streams can lack a shared origin. A matching number alone cannot identify arbitrary footage.
- A restart event can accompany a single stationary frame. A seek invalidates earlier motion observations. Process startup, decoder readiness, rendering and physical presentation are separately observable milestones. Physical presentation and speaker timing need maintainer verification.
- The popup negates the caption checkbox. HTTP sidecars and blob track cues take different paths through capture, message sizing, ranking and materialization. An HTTP identity can have usable browser cues even when native download fails. The isolated world can observe exposed text tracks. Canvas-rendered captions, inaccessible documents and encrypted tracks can have no readable timed text.
- The loading screen and window-icon script gate separate surfaces. Window sizing uses autofit at startup, before video display dimensions necessarily exist. Device scale, non-square source pixels, decorations and a compositor's choice of window bounds affect the final rectangle.
- Windows and POSIX installers copy the common mpv configuration. Native messaging registration, IPC names, executable identity and window activation differ. The fixture scripts exercise host and Lua on local media. Their null VO cannot measure the browser click, compositor or sound hardware.

### Where the routes meet

- In `browser-extension/background.js`, the worker binds a launch to a frame and opens its native port. In `content.js`, the originating element alone can sample, yield, recover or accept a return. Source replacement and navigation invalidate that binding. A context with no observable element can still open the native player.
- In `native-host/index.js`, a frame-owned launch follows the planned path. The planner keeps its existing representation ranking and Thompson Sampling. Direct streams, synthesized split masters and page extractions differ in how they obtain media. They share the motion and ownership exchange in `script-modules/playback-handoff.lua`. Existing detached and standby launches serve callers without an owning browser element.
- The MSE path in `media-hook.js` captures the selected MediaSource and forwards appended bytes through the loopback relay. The browser must continue appending after the cut. An unobserved init segment, incompatible buffers or a timeline that cannot be aligned can rule this route out.
- A caption choice carries its track identity through the popup, the worker, the native protocol and materialization. An expired HTTP URL can still resolve to the active frame's readable TextTrack. The loading overlay and native window fit each observe mpv locally so browser geometry and browser DPI do not need to travel over IPC.

## Candidate capabilities

INFERRED scores use integers from 1 to 5 for novelty, impact and risk. The score is novelty times impact divided by risk.

1. **Return playback to the originating browser element from mpv.** Novelty 5, impact 5, risk 3, score 8.33. Bind the return to the original document, media element and native entry. Reject a return after navigation, replacement or user intervention. Keep mpv available if browser playback is refused.
2. **Reveal the moving picture directly at the acknowledged cut.** Novelty 4, impact 4, risk 2, score 8.00. Use the browser as the visible startup surface while mpv decodes. Skip the native startup animation for that owned entry and retain ordinary loading feedback for subsequent entries.
3. **Speculatively decode the next DOM playlist item.** Novelty 5, impact 3, risk 4, score 3.75. A preview can start early, but an inferred next item can consume a metered connection, age a signed URL or select a trailer. Defer this experiment.

The first two mechanisms share the frame-owned acknowledgment but have independently testable user outcomes.

## Measurements

VERIFIED baseline medians from three launches per fixture on Windows x64, Node 26.13.1, mpv 0.42, null VO. Launch-to-first-frame was 345 ms for split HLS, 320 ms for ordinary HLS and 268 ms for MP4. All nine launches produced frames on their expected primary. Reproduce with `$env:BENCH_RUNS='3'` followed by `node scripts/live/first-frame-bench.js`. Each fixture exercises the planned media path.

UNKNOWN installed-browser cut latency and display-edge alignment on Windows, macOS and Linux. These checks need maintainer observation on each compositor. The window manager can constrain a requested size, especially for tiled or maximized windows. [mpv window options and properties](https://mpv.io/manual/stable/#window)

## Shipped behavior and measured outcomes

- **Transfer and return.** The selected browser element continues playing while a fresh muted mpv process resolves its source. A restart, configured VO, video-frame information, positive observed frame rate and two increasing playback positions precede the browser comparison. The frame accepts a cut within 240 ms. A live MSE producer yields audio while continuing to feed data. Press **Ctrl+Alt+B** in an owned mpv window to return to the original seekable browser element. A rejected browser play restores native playback. Navigation, source replacement, a superseding launch or user intervention invalidates ownership.
- **Direct reveal.** The browser supplies the visible startup picture for an acknowledged handoff. The loader suppresses the curtain for the owned entry. A fallback rendition of the same source can still transfer before the browser is asked to yield. The curtain resumes ordinary operation after the acknowledged cut. In three real mpv fixture transfers, the loader reported one overlay activation per launch before this change and zero afterward. The corresponding launch-to-commit observations were 399 to 611 ms for MP4, 415 to 598 ms for HLS, and 440 to 425 ms for split HLS. These are single runs with timing variability. The reproducible effect is the removal of the overlay activation.
- **Captions and window fit.** The checked popup option includes browser subtitles. A selected HTTP sidecar carries bounded readable frame cues through validation and planning. Native materialization uses them on download failure or an empty response. The window script observes decoded display dimensions and applies a one-time size request using the VO's scale and actual picture margins. LuaJIT fixtures cover 1×, 1.25× and 2× and deferred sizing after maximization.

VERIFIED the final three-run Windows null-VO medians for split HLS, ordinary HLS and MP4 were 384, 285 and 249 ms respectively. All nine runs rendered the expected primary. Compared with the main baseline, split HLS took 39 ms longer, ordinary HLS took 35 ms less and MP4 took 19 ms less. An earlier three-run feature measurement gave 316, 290 and 256 ms. These small samples do not establish a repeatable speed change.

VERIFIED `node scripts/live/browser-roundtrip-check.js` exercised a real Chromium media element, production content listener, native launcher, Lua controller and mpv IPC over a fixture transport. In one run the outgoing cut differed by 30 ms. The browser reported a new video frame 102 ms after the return request with a timestamp difference of 33 ms. The fixture uses Chromium's autoplay allowance and a private debugging pipe. Installed extension transport, background-tab autoplay policy and physical audio overlap need maintainer checks.

VERIFIED `node scripts/live/playback-handoff-check.js` exercised timestamp correction, mute ownership, refusal recovery, successful return and direct reveal for MP4, HLS and split HLS. A frame that cannot be identified or a legacy host that supplies no motion evidence cannot authorize a browser pause. Protected video, unexposed caption text, unrelated live timelines and compositor-enforced window bounds limit the guarantees available from these APIs.

### Extractor and MediaSource round trips

VERIFIED on the same Windows machine with real Chromium playback, mpv and local fixtures. The browser played at 1.25×, mpv inherited that rate, and the browser resumed at 1.5× after the rate changed in mpv. Each command below ran once. The three numbers are outgoing timestamp difference, time to the first returning browser frame, and returning timestamp difference.

- `node scripts/live/browser-roundtrip-check.js mp4` measured 129 ms, 95 ms and 33 ms.
- `node scripts/live/browser-roundtrip-check.js page` measured 7 ms, 107 ms and 33 ms for a local HTML page with the extractor enabled.
- `node scripts/live/browser-roundtrip-check.js mse` measured 31 ms, 29 ms and 33 ms. The first fragments were already buffered before the tee started. The production hook captured later appends from the selected MediaSource with a two-second SourceBuffer offset. The relay retained media timestamps and adjusted native playback speed or waited for the browser when the streams needed alignment. The browser continued producing data while muted and regained audio on return.

The frame comparison uses a shared timeline. Sequence-mode buffers, ambiguous video buffers and tracks with inconsistent offsets decline a synchronized transfer. The browser remains the playback owner when alignment fails. Live site behavior and installed Chrome, Brave, Edge and Firefox integration on each supported OS still need maintainer verification.

VERIFIED `node scripts/live/browser-roundtrip-check.js failover` forced a 404 on the primary and transferred through the next rendition of the selected source. The outgoing timestamp difference was 39 ms. A returning browser frame arrived in 98 ms with a timestamp difference of 33 ms. Unrelated renditions and failures after the browser receives a position offer cancel the transfer.

### Caption recovery after launch

VERIFIED the MP4 round-trip fixture returned an unavailable external subtitle response, then exposed a new timed cue in a programmatic Chromium text track. The production launcher requested fresh cues for the checked track. The player reported the expected external subtitle as selected over real IPC before returning playback. Replies expire, are accepted once per launch and are discarded if the owning document changes. A checked blob that has no readable cues yet retains its selection for this exchange. If both sources remain unreadable, the popup reports that the selected subtitle is unavailable.

## Final regression gates

VERIFIED on Windows. The suite grew from 791 to 804 passing tests, with zero failed, skipped or cancelled. The token check and all three linters passed. The dependency audit found zero vulnerabilities. Both Chromium ZIP and Firefox XPI builds completed, and LuaJIT compiled all 25 tracked Lua files. The native launcher and browser-frame fixtures ran separately from the unit suite.

## Installed playback and display verification

UNKNOWN / needs maintainer on installed Chrome, Brave, Edge and Firefox across Windows, macOS and Linux. With an already configured host, launch a playing, audible video from the popup, then press Ctrl+Alt+B in mpv. Check that the original element keeps moving and sounding until the picture transfers, and that the returning browser resumes the same moment. Repeat from an embedded frame and a background tab. A rejected handback should restore native playback.

For window fit, use landscape, portrait and non-square-pixel video in a resizable window. Repeat at native and fractional display scaling, then maximize and restore. Inspect the picture edges on the physical display and the decoded display dimensions and OSD margins over mpv IPC. The headless round trips measure media timestamps and controller events. They cannot measure screen presentation or audible gaps.
