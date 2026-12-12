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

## Candidate capabilities

INFERRED scores use integers from 1 to 5 for novelty, impact and risk. The score is novelty times impact divided by risk.

1. **Return playback to the originating browser element from mpv.** Novelty 5, impact 5, risk 3, score 8.33. Bind the return to the original document, media element and native entry. Reject a return after navigation, replacement or user intervention. Keep mpv available if browser playback is refused.
2. **Reveal the moving picture directly at the acknowledged cut.** Novelty 4, impact 4, risk 2, score 8.00. Use the browser as the visible startup surface while mpv decodes. Skip the native startup animation for that owned entry and retain ordinary loading feedback for subsequent entries.
3. **Speculatively decode the next DOM playlist item.** Novelty 5, impact 3, risk 4, score 3.75. A preview can start early, but an inferred next item can consume a metered connection, age a signed URL or select a trailer. Defer this experiment.

The first two mechanisms share the frame-owned acknowledgment but have independently testable user outcomes.

## Measurements

VERIFIED baseline medians from three launches per fixture on Windows x64, Node 26.13.1, mpv 0.42, null VO. Launch-to-first-frame was 345 ms for split HLS, 320 ms for ordinary HLS and 268 ms for MP4. All nine launches produced frames on their expected primary. Reproduce with `$env:BENCH_RUNS='3'` followed by `node scripts/live/first-frame-bench.js`. Each fixture exercises the planned media path.

UNKNOWN installed-browser cut latency and display-edge alignment on Windows, macOS and Linux. These checks need maintainer observation on each compositor. The window manager can constrain a requested size, especially for tiled or maximized windows. [mpv window options and properties](https://mpv.io/manual/stable/#window)
