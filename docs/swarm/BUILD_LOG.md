# Swarm build log

## WP-01 — Freeze an executable baseline

- Parent: `ea341e5` · Branch: `architecture/v1.9.0-swarm-spec` · Commit SHA: recorded in the next ledger entry after it exists (per SPEC execution contract).
- Files: `scripts/live/bridge-stdio-check.js`, `scripts/live/bridge-bench.js`, `native-host/test/bridge-driver.test.js`, `docs/swarm/BUILD_LOG.md`, `docs/PROGRESS.md` (updated on disk; local-only and git-excluded in this checkout since 3aa616f, so not staged).
- VERIFIED focused: `node --require ./native-host/test/setup-config-dir.js --test native-host/test/bridge-driver.test.js` — 3 pass, titles: `fragmented prefix and reversed replies settle both assertions`, `EOF before the body never invokes a handler`, `timeout disposes the child and returns TIMEOUT once`.
- VERIFIED G: `tokens:check` exit 0; `lint:js` exit 0; `lint:lua` 0 warnings / 0 errors in 18 files; `lint:manifest` ok; `npm test` 904 pass / 0 fail / 0 cancelled (LUA_BIN=luajit); luajit loadfile + `luajit -bl` clean for 18 first-party scripts; `git diff --check` and `git diff --cached --check` clean (checked at commit time).
- VERIFIED L (automated): `bridge-stdio-check.js smoke` → `PASS smoke`; `disconnect` → `PASS disconnect`; `playback-handoff-check.js` exit 0 with all five labels (MP4, HLS, split HLS, loader, lost lock); `browser-roundtrip-check.js` exit 0 for mp4, page, mse, failover, recovery, seek, loader, drift, paused, each with finite `returnFrameMs`. Live browser/physical display and listening checks: needs maintainer.
- VERIFIED bench COUNT=1 per cell, all `code:"OK"` with finite `commitMs`: direct/cold 544, direct/repeat 220, hls/cold 227, hls/repeat 170, split/cold 275, split/repeat 185. These are host-side proxy measurements (null-vo handoff), never a real click or visible-motion measurement. The 30-samples-per-cell collection (six COUNT=5 invocations) for WP-27 was not run by the builder.
- Rollback: revert only this WP commit on a clean branch after QA.
