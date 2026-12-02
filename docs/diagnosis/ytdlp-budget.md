# yt-dlp Extraction Budget (`docs/diagnosis/ytdlp-budget.md`)

Measured on Windows 11 (`yt-dlp 2026.10.26` win_exe, `deno 2.9.8`, `node v26.13.1`, `mpv v0.42.0-38-gbcde6b93c`), `n = 5` runs per row on `https://www.youtube.com/watch?v=jNQXAC9IVRw`. Raw timings saved in [ytdlp-budget.json](evidence/ytdlp-budget.json).

## 1. Bottleneck Verdict

The bottleneck is **request count + forced JS solver execution + PyInstaller binary startup**, **not raw network latency** and **not a single JS challenge alone** (`[VERIFIED]`):

- **Raw network RTT is small:** `www.youtube.com` TCP RTT is **23 ms** (cold TLS+HEAD **321 ms**, warm keep-alive HEAD **244 ms**); `googlevideo.com` TCP RTT is **7 ms** (cold TLS+HEAD **22 ms**, warm HEAD **21 ms**).
- **Default `yt-dlp` wastes ~1.46 s on extra requests + failing Deno solver:** On `yt-dlp 2026.10.26`, the default run makes 5+ sequential network/subprocess steps: (1) `webpage`, (2) `tv_samsung` player API JSON (returns no video formats on `jNQXAC9IVRw` and an ad warning on `O8yWDJDyu70`), (3) `visionos` player API JSON, (4) `player b485e332-main` JS download + `deno run --no-code-cache` (which fails on `b485e332` with `TypeError: a.addOnDisposeCallback is not a function`), and (5) `m3u8` HLS manifest download.
- **Unbeatable binary startup floor:** `yt-dlp.exe --version` alone takes **1378 ms median** (PyInstaller unpack + 1747-extractor import) before opening any socket.
- **Fastest playable variant (`player_client=visionos;skip=hls,dash,translated_subs`):** Cuts extraction from **3895 ms** to **2434 ms** (**-37.5%**, saving **1461 ms**). Only 2 HTTP requests remain (`webpage` + `visionos` player API JSON), with zero `tv_samsung`, zero `player.js`, zero `deno` subprocess, and zero `m3u8` fetch. Of the remaining **2434 ms**, **1378 ms (57%)** is `yt-dlp.exe` startup and **~1056 ms (43%)** is the 2 YouTube requests + JSON output.

## 2. `yt-dlp` Extraction Medians (`n = 5`, `jNQXAC9IVRw`)

| Variant | Median (ms) | Min (ms) | Max (ms) | OK | Output / Notes |
|---|---:|---:|---:|---:|---|
| `yt-dlp --version` (startup floor) | **1378** | 1286 | 1511 | 5/5 | PyInstaller + extractor import baseline |
| `default` (`-J`, default cache on) | **3895** | 3732 | 4083 | 5/5 | `242(240p)+251`; webpage + `tv_samsung` + `visionos` + `player.js` + Deno + `m3u8` |
| `cache_dir_warm` (`--cache-dir`, primed) | **4008** | 3747 | 4092 | 5/5 | `242+251`; `youtube-sigfuncs` cache does not skip `n`-challenge / `tv_samsung` |
| `cache_dir_cold` (`--cache-dir`, wiped each run) | **3910** | 3796 | 4268 | 5/5 | `242+251`; within noise of warm cache |
| `cache_dir_off` (`--no-cache-dir`) | **3898** | 3870 | 4226 | 5/5 | `242+251`; identical to default (`sigfuncs` cache negligible) |
| `-J` single format (`-f best[height<=1080]/best`) | **3802** | 3615 | 4493 | 0/5 | Fails: `best` requires muxed format; default clients return split DASH only |
| `-g` default format | **3847** | 3651 | 4493 | 5/5 | 2 URLs; loses `title`, `duration`, `http_headers`, and `formats[]` |
| `-g` single format (`-f best[height<=1080]/best`) | **4125** | 3882 | 6762 | 0/5 | Fails: no muxed format in default clients |
| `-J` single format (`-f 242`) | **4308** | 4147 | 4385 | 5/5 | Single format `242` |
| `-g` single format (`-f 242`) | **4112** | 4055 | 5335 | 5/5 | 1 URL (`-J` vs `-g` difference is noise vs 1.4s startup + network) |
| `skip=hls,dash,translated_subs` | **3806** | 3537 | 3838 | 5/5 | `242+251`; skips `m3u8` (~90 ms saved), still runs `tv_samsung` + `player.js` + Deno |
| `player_skip=configs,initial_data` | **4088** | 4036 | 4198 | 5/5 | `242+251`; no gain |
| `skip=hls,dash,translated_subs;player_skip=js,configs,initial_data` | **2551** | 2463 | 2882 | 5/5 | `242+251`; skips `player.js` + Deno, still fetches `tv_samsung` |
| `skip=hls,dash,translated_subs` + `--no-js-runtimes` | **2433** | 2343 | 2498 | 5/5 | `242+251`; skips `player.js` + Deno, emits deprecation warning + calls `tv_samsung` |
| `skip=hls,dash,translated_subs` + `--js-runtimes node` | **3518** | 3463 | 3675 | 5/5 | `242+251`; Node solver ~380 ms faster than Deno, still slow |
| `player_client=visionos` | **2889** | 2844 | 2955 | 5/5 | `242+251`; skips `tv_samsung` + `player.js` + Deno, still fetches `m3u8` |
| **`player_client=visionos;skip=hls,dash,translated_subs`** *(adopted)* | **2434** | 2392 | 2606 | 5/5 | **`242+251`; 2 requests only (`webpage` + `visionos`), no Deno, no `tv_samsung`, no `m3u8`** |
| `player_client=visionos;skip=...;player_skip=configs,initial_data` | **2597** | 2402 | 2654 | 5/5 | `242+251`; slightly slower than `visionos+skip` |
| `player_client=visionos;skip=...;player_skip=js,configs,initial_data` | **2502** | 2355 | 2566 | 5/5 | `242+251`; `visionos` already skips `js` |
| `player_client=visionos;skip=...` (`-g` default format) | **2470** | 2377 | 2568 | 5/5 | 2 URLs; no speed win over `-J` (`2434 ms`), and loses JSON metadata |
| `player_client=visionos;skip=...` (`-J` vs `-g`, `-f 242`) | **2309 / 2330** | 2188 / 1937 | 2414 / 2524 | 5/5 | `-J` and `-g` are within ~20 ms |
| `player_client=android` | **2593** | 2451 | 2923 | 5/5 | **Degraded quality:** returns `18` (240p/360p) only |
| `player_client=android_sdkless` | **3859** | 3608 | 3927 | 5/5 | `242+251`; triggers `player.js` + Deno |
| `player_client=android_vr` | **2523** | 2284 | 2623 | 5/5 | **Unplayable:** format `18` only, returns HTTP `403` on `jNQXAC9IVRw` |
| `player_client=tv_samsung` | **3757** | 3319 | 3897 | 0/5 | Fails: `No video formats found!` on `jNQXAC9IVRw`, format error on `O8yWDJDyu70` |
| `player_skip=webpage,configs,initial_data` *(n=1 probe)* | 2198 | — | — | 0/1 | Fails: `Sign in to confirm you're not a bot` |

## 3. Deno JS Solver Cold vs Warm (`n = 5`)

`yt-dlp` invokes Deno with `--no-code-cache`, preventing V8 bytecode caching across runs:

| Measurement | Median (ms) | Min (ms) | Max (ms) | Notes |
|---|---:|---:|---:|---|
| `deno eval "console.log(1)"` (`DENO_DIR` cold / warm) | **55 / 38** | 47 / 36 | 56 / 45 | Minimal process startup |
| `deno run --no-code-cache` (~1.9 MB JS, 40k functions) | **137** | 136 | 318 | Matches `yt-dlp`'s `--no-code-cache` flag |
| `deno run` with code cache (`DENO_DIR` cold / warm) | **348 / 107** | 344 / 99 | 451 / 120 | Cold code-cache generation adds ~240 ms |
| `yt-dlp` default with `DENO_DIR` cold / warm | **4152 / 4056** | 4073 / 4008 | 4230 / 4361 | ~96 ms diff; `--no-code-cache` disables bytecode reuse |

## 4. Raw Network RTT (`n = 5`)

| Probe | Median (ms) | Min (ms) | Max (ms) |
|---|---:|---:|---:|
| `www.youtube.com:443` TCP connect | **23** | 21 | 24 |
| `www.youtube.com` TLS + HTTPS HEAD (cold) | **321** | 305 | 383 |
| `www.youtube.com` HTTPS HEAD (warm keep-alive) | **244** | 232 | 473 |
| `googlevideo.com` TCP connect | **7** | 7 | 9 |
| `googlevideo.com` TLS + HTTPS HEAD (cold) | **22** | 20 | 24 |
| `googlevideo.com` HTTPS HEAD (warm keep-alive) | **21** | 20 | 22 |

## 5. Adopted Change & Playability Verification

Updated `buildYtDlpArgs` in `native-host/resolve-cache.js` to pass:

```text
--extractor-args youtube:player_client=visionos;skip=hls,dash,translated_subs
```

Playability verified (`n = 1` each, `parseYtDlpOutput` + `mpv --no-config --vo=null --ao=null --frames=2 --ytdl=no`):
- **`jNQXAC9IVRw` (single-language):** `extractMs=2283`, `exit=0`, `parsedOk=true`, `hasAudioUrl=true` (`242+251`), `mpv` decoded 2 frames (`exit=0`, `933 ms`).
- **`O8yWDJDyu70` (multi-dub: `ar`, `es-US`, `nl-NL`, `en-US`):** `extractMs=2807`, `exit=0`, `parsedOk=true`, `hasAudioUrl=true` (`313` 2160p + `251-3` `en-US`), all 4 audio tracks preserved in `formats[]`, `mpv` decoded 2 frames (`exit=0`, `1302 ms`).
- **`aqz-KE-bpKQ` (4K60) & `dQw4w9WgXcQ`:** `extractMs=2621 / 2191`, `exit=0`, `parsedOk=true`, `hasAudioUrl=true` (`315+251` on `aqz-KE-bpKQ`).

## 6. Card 4b: Quality Parity, Exact Deno Error, Fallback Throttling, and Startup Floor

### 6.1 Exact Deno Solver Error & Throttling Check
Running default `yt-dlp -v --simulate --no-playlist -J https://www.youtube.com/watch?v=jNQXAC9IVRw` (`yt-dlp 2026.10.26`, `deno 2.9.8`) emits (`docs/diagnosis/evidence/card4b-deno-stderr.txt`):

```text
WARNING: [youtube] [jsc] Error solving n challenge request using "deno" provider: Error running deno process (returncode: 1): error: Uncaught (in promise) TypeError: a.addOnDisposeCallback is not a function
    at Object.g.X (eval at <anonymous> (file:///C:/Users/User/port_001/$deno$stdin.js:58:6268), <anonymous>:4345:7)
    ...
WARNING: [youtube] jNQXAC9IVRw: n challenge solving failed: Some formats may be missing. Ensure you have a supported JavaScript runtime and challenge solver script distribution installed.
```

**Are fallback URLs throttled?** **No** (`[VERIFIED]`): on `yt-dlp 2026.10.26`, after `deno` fails on player `b485e332`, `yt-dlp` falls back to formats from the `visionos` client (`&c=VISIONOS`, no `n=` challenge parameter in the returned `googlevideo.com` URLs). Fetching the 223,779-byte `jNQXAC9IVRw` video format (`itag=395`, `Range: bytes=0-223778`, `n = 3`) took **96 / 30 / 27 ms** (**2,276 / 7,284 / 8,094 KB/s**) for default vs **50 / 28 / 29 ms** (**4,371 / 7,805 / 7,536 KB/s**) for `visionos+skip`; `aqz-KE-bpKQ` 1 MiB range took **343 ms (2,985 KB/s)** default vs **171 ms (5,988 KB/s)** `visionos+skip`.

### 6.2 Three-Video Quality & Audio-Language Check (`visionos+skip` vs `default`)
Measured via `-J` (`docs/diagnosis/evidence/card4b-probe.json`):

| Video ID | Variant | Max Height | Video Codecs | Audio Codecs | Audio Languages | Selected Formats |
|---|---|---:|---|---|---|---|
| `jNQXAC9IVRw` | `visionos+skip` | 240p | `av01, avc1, vp9` | `mp4a, opus` | `[]` (single track, 10 audio fmts) | `395+251` |
| `jNQXAC9IVRw` | `default` | 240p | `av01, avc1, vp09, vp9` | `mp4a, opus` | `[]` (single track, 10 audio fmts) | `395+251` |
| `O8yWDJDyu70` | `visionos+skip` | 2160p | `av01, avc1, vp9` | `mp4a, opus` | `ar, en-US, es-US, nl-NL` (20 audio fmts) | `401+251-3 (en-US)` |
| `O8yWDJDyu70` | `default` | 2160p | `av01, avc1, vp09, vp9` | `mp4a, opus` | `ar, en-US, es-US, nl-NL` (20 audio fmts) | `401+251-3 (en-US)` |
| `aqz-KE-bpKQ` | `visionos+skip` | 2160p | `av01, avc1, vp9` | `mp4a, opus` | `[]` (single track, 10 audio fmts) | `401+251` |
| `aqz-KE-bpKQ` | `default` | 2160p | `av01, avc1, vp09, vp9` | `mp4a, opus` | `[]` (single track, 10 audio fmts) | `401+251` |

`visionos+skip` preserves max resolution (`240p` / `2160p`), `av01`/`avc1`/`vp9` video codecs, `mp4a`/`opus` audio codecs, and all 4 audio languages + `language_preference` metadata on `O8yWDJDyu70`. As a safeguard, if a requested `selectedAudioTrack` is missing in `visionos+skip` output, `resolveWithYtDlp` falls back once to default `yt-dlp` (no `--extractor-args`).

### 6.3 Startup Floor (`yt-dlp --version`, `n = 5`)

| Build | Median (ms) | Min (ms) | Max (ms) | Notes |
|---|---:|---:|---:|---|
| `yt-dlp.exe` (PyInstaller onefile, winget `2026.10.26`) | **1264** | 1202 | 1285 | Earlier run in same session: **1316 ms** median (1292–1419 ms) |
| `yt-dlp_win.zip` (unpackaged directory build `2026.10.26`) | **415** | 407 | 512 | Warm OS cache (`[512, 428, 407, 415, 407]`); first cold-extract run after unzip was 1476 ms (median **549 ms**) |
| `python -m yt_dlp` | **N/A** | — | — | `python` is not installed on this host (Windows Store alias only) |

The unpackaged `yt-dlp_win.zip` build cuts startup by **~849 ms (-67%)**, but `scripts/install.ps1` installs `yt-dlp.yt-dlp` via `winget` (which only ships the onefile `.exe`) and `doctor.js` is read-only. Keeping the numbers documented here rather than adding an ad-hoc GitHub zip downloader avoids update-channel drift.
