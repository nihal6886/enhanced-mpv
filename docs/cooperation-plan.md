# Playback cooperation plan

## Audit at 4716361

VERIFIED by source inspection. In the popup, `launch` broadcasts takeover and samples all frames, then pauses a chosen player. Background `launch` broadcasts takeover again. Content retains the original playback state for recovery. A tab-wide reply can come from a different frame. The hook captures SourceBuffer init data, while the extractor reports player graphs and labeled tracks. MSE already has a replayable init buffer.

The planner already races distinct candidates, gives split audio its own cancellation budget and reuses verified variant evidence. The relay already streams response bodies. Native IPC batches commands, gates late tracks on the loaded entry and supervises standby and spawned players differently. The standby first-frame notification can lack a confirmed playlist winner. Thompson Sampling credits the winning rung. Keep that decision independent of whether the browser can relinquish its player.

The Lua controller manages failover and reports frame progress. The loader separately gates the visual reveal. Menus already preserve a stack and paginate. The popup replaces radio rows on rescan and restores focus by identity. Replacing a focused node or changing a pane's height can still be perceptible.

Both installers enumerate Chromium-family browsers and Firefox. The shell installer copies the shared mpv configuration, conditionally edits existing thumbfast keys, and suppresses tracking failures. Windows additionally resolves the extractor for ytdl_hook. Doctor assumes a default POSIX config root even when the installer honors XDG. The launcher identifies Linux processes via argv[0] and Darwin processes via ps. A wrapper name alone cannot establish which process owns a socket.

## Ranked experiments

INFERRED engineering scores range from 1 to 5. Higher impact and platform safety are favorable. Higher risk means a more consequential failure. Ranking weighs benefit and the availability of a decisive experiment.

1. **Transfer playback at a verified media position.** Impact 5, risk 4, safety 4. Let the selected element advance while a muted new player starts. Compare the same entry's presentation position with a fresh frame sample. Commit only after a frame-bound pause acknowledgment. Cancel on user seek, navigation, mute change or supersession. Measure the final browser-to-player position difference and count overlapping audible intervals.
2. **Let a complete captured VOD playlist retire a network round trip.** Impact 4, risk 2, safety 5. For selected split media, hand mpv a launch-local relay response seeded with the exact validated playlist bytes already examined by the planner. Require matching request context, a final playlist and correctly resolved relative children. Compare playback playlist requests and first-frame medians with an origin delay and with no delay. Live refreshes must continue upstream.
3. **Give click-time frame sampling a single owner.** Impact 4, risk 2, safety 5. Return element identity, document identity, playback position and ownership state in one frame-targeted reply. Settings and credential acquisition can overlap independent frame discovery. Measure message counts for nested players and restore the original element once after launch failure.
4. **Identify a reusable player with its IPC peer.** Impact 4, risk 3, safety 4. Cross-check the PID returned by mpv with its recorded PID, executable identity and launch socket. Retire a private stale socket only on confirmed refusal and unchanged socket identity. Test path replacement, another live process, permission denial and a sandboxed player.
5. **Anchor rescans to the selected track.** Impact 3, risk 1, safety 5. Persist the radio identity and its visual offset inside a bounded list. Reconcile label-only changes without replacing controls. Exercise keyboard selection, changing rank, disappearing tracks and the empty-to-populated transition.
6. **Give recovery notices an explicit scope.** Impact 3, risk 1, safety 5. Translate bounded planner outcomes to actions in the popup and player menus. Announce rung transitions once, preserve the current menu page and distinguish trying another source from an exhausted ladder. Verify keyboard focus and speech announcements through repeated failovers.
7. **Resolve the installed profile once.** Impact 3, risk 2, safety 4. Generate POSIX mpv socket and helper settings from the same resolved paths that doctor checks. Hash the resulting bytes after patching. Test custom XDG roots, spaces, missing optional runtimes and an unwriteable manifest without running the installer.

## Verification order

Extract modules and exercise both extension packaging targets first. Then validate platform behavior with injected filesystem/process fixtures. Compare identical local fixture runs before and after transport changes using `node scripts/live/first-frame-bench.js`. Record no-frame counts, chosen primary and request counts alongside timings. An unchanged or slower result is reportable. Browser click-to-visible-frame, OS foreground behavior and physical-display readability need maintainer verification.
