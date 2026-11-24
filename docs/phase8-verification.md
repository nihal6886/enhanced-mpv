# Phase 8: 1.3.0 verification

## Version audit

`npm.cmd version 1.3.0 --no-git-tag-version` set package metadata; the extension manifest, Inno Setup version, README badge, native host user-agent/log strings, and subtitle-service user-agent were updated. `CHANGELOG.md` records the release.

The required old-version search was run with Git Bash, excluding node_modules, Git internals, and the lockfile. Output: no matching lines; grep exit status 1 (zero matches). A direct JSON check printed:

```json
{
  "package": "1.3.0",
  "lock": "1.3.0",
  "lockRoot": "1.3.0",
  "manifest": "1.3.0"
}
```

## Gates and install

Run after the version changes on 2026-11-24:

```text
npm.cmd run lint:js     exit 0
npm.cmd run lint:lua    exit 0 (0 warnings / 0 errors, 11 files)
npm.cmd test            94 pass, 0 fail, 0 skipped
npm.cmd run tokens:check exit 0
```

The requested install command, `powershell -ExecutionPolicy Bypass -File .\scripts\install.ps1 -Yes -Force -DevTools`, exited 0. It found and copied the installed Enhanced MPV executable, stamped its icon, configured ModernZ/thumbfast/ytdl_hook, enabled the `dev-diag` profile and registered native messaging hosts. The attempt to stamp the separate local `%LOCALAPPDATA%\Programs\mpv\mpv.exe` returned `Fatal error: Unable to commit changes`; the installer warned and continued. `node native-host/doctor.js` then reported `Health check passed`, live IPC, `hwdec: no`, governor tier `0`, and Deno plus Node on PATH. The installer changed user machine state as intended; no tracked installer output changed the source tree.

## Local fixture playback and A/V

Direct player executable: `C:\Users\User\AppData\Local\Programs\mpv\mpv.exe`. Fixtures were already present under `%TEMP%\empv-fixtures`, generated with ffmpeg 9.1. A single `--no-config --vo=null --ao=null --idle=yes` mpv process was kept open and `scripts/mpv-measure.js` loaded each fixture with 250 ms sampling for 10 seconds. For split fixtures, `--audio-file=<audio playlist>` was supplied. JSONL logs are outside the repository in `%TEMP%\empv-phase8-playback\`.

The first `video-out-params` event after `loadfile-sent` was followed by `playback-restart`; values below are `playback-restart` offsets from the harness start, not display presentation times. The harness was attached to an already-running idle player; these are local load-event measurements, not user-click hot/cold launch timings.

| Fixture | Samples | First sample: t / time-pos / audio-pts / avsync | Near 2 s: t / time-pos / audio-pts / avsync | playback-restart t | Errors |
|---|---:|---|---|---:|---:|
| progressive MP4 | 38 | 266 ms / 0.2667 / n/a / n/a | 2058.8 ms / 2.0333 / n/a / n/a | 30.99 ms | 0 |
| muxed HLS | 38 | 256.5 ms / 0.2547 / n/a / -0.019677 s | 2075.4 ms / 2.0547 / 2.0362 / -0.000062 s | 59.40 ms | 0 |
| split HLS, aligned audio | 38 | 260.2 ms / 0.2667 / n/a / -0.017710 s | 2083.7 ms / 2.1000 / 2.0534 / -0.000048 s | 28.70 ms | 0 |
| split HLS, audio offset +5.86 s | 38 | 289.5 ms / 0.2333 / n/a / -0.019678 s | 2104.1 ms / 2.0333 / 2.0178 / -0.000053 s | 85.33 ms | 0 |

All audio-bearing fixture samples were within 20 ms at the first ~250 ms sample and within 0.1 ms at the sample nearest 2 seconds. These generated files do not reproduce a multi-second offset. The run used null output and `--no-config`; it does not verify the installed render stack or live split HLS.

## Frame pacing samples

Generated 60-second 640x360 H.264 patterns at 24, 30, and 60 fps with ffmpeg 9.1 outside the repository. For each run, started the direct mpv executable with `--no-config --vo=gpu-next --gpu-api=d3d11 --hwdec=no --profile=fast --vd-lavc-threads=1 --force-window=yes --loop-file=inf`; the mpv process was pinned to logical CPU 0 with `ProcessorAffinity = 1`. `scripts/mpv-frame-sample.js --duration=60 --sample-ms=1000` recorded 60 samples per run. This is a one-core CPU simulation; the host/daemon was not in this decode-only path and this does not represent a physical low-end CPU. The display reported 143.997 Hz.

| Input fps | Sample span | Median time-pos advance/sample | Frame drops | VO delayed | Decoder drops | hwdec-current |
|---:|---:|---:|---:|---:|---:|---|
| 24 | 59.6 s | 1.000 s | 0 | 0 | 0 | no |
| 30 | 59.6 s | 1.000 s | 0 | 0 | 0 | no |
| 60 | 59.6 s | 1.017 s | 0 | 0 | 0 | no |

`mistimed-frame-count` and `estimated-display-fps` returned `property unavailable` on this mpv build, so they are not reported as zero. The clip time wraps near the end because `--loop-file=inf` was used. This test used a lightweight pattern and `profile=fast`; it does not establish the 1% target for the full application configuration, loader, shaders, subtitles, or Tier A/Tier C hardware classes.

## End-to-end launch status

The acceptance test for physical popup/Alt+M click to first presented frame was not completed. `scripts/mpv-measure.js` starts its clock at harness dispatch and issues `loadfile`; it does not timestamp a browser click or observe an independent launch without changing the playlist. The output timings above must not be labeled hot/cold E2E. To complete that measurement, open a test page serving the fixture, confirm the popup shows `SHADOW READY` for the hot case, and use browser automation that timestamps the Launch click while capturing mpv `start-file`, `file-loaded`, `video-reconfig`, and `playback-restart` events plus a window-visible/presented-frame marker. For cold, use a fresh candidate with no ready standby. Current in-repo harness can provide the player-side trace after a manual load:

```powershell
node .\scripts\mpv-measure.js --ipc='\\.\pipe\enhanced-mpv-socket' --url='http://127.0.0.1:8765/progressive.mp4' --duration=10 --sample-ms=250 > "$env:TEMP\mpv-measure.jsonl"
```

Run the same command with the appropriate HLS URL and `--audio-file=<audio playlist>` for A/V sampling. A browser click timestamp and physical presentation marker still require browser/device instrumentation; neither is emitted by this command.
