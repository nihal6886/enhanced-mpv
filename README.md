<div align="center">

<img src="docs/media/hero.svg" alt="Enhanced MPV: click a video in your browser and it plays in mpv with a real UI, auto subtitles, and stream failover" width="100%" />

[![Release](https://img.shields.io/github/v/release/nihal6886/enhanced-mpv?style=flat-square&color=B6E548&labelColor=141514)](https://github.com/nihal6886/enhanced-mpv/releases/latest)
[![CI](https://img.shields.io/github/actions/workflow/status/nihal6886/enhanced-mpv/ci.yml?branch=main&style=flat-square&label=CI&labelColor=141514)](https://github.com/nihal6886/enhanced-mpv/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-EFF3F3?style=flat-square&labelColor=141514)](LICENSE)
![Windows](https://img.shields.io/badge/Windows-primary-B6E548?style=flat-square&labelColor=141514)
![Linux and macOS](https://img.shields.io/badge/Linux%20%7C%20macOS-experimental-EFF3F3?style=flat-square&labelColor=141514)
![Browsers](https://img.shields.io/badge/Chrome%20%7C%20Brave%20%7C%20Edge%20%7C%20Firefox-EFF3F3?style=flat-square&labelColor=141514)

[**Quick start**](#60-second-quick-start) · [Why](#why-enhanced-mpv) · [Architecture](#architecture) · [Keybinds](#keybind-reference) · [Config](#configuration) · [Troubleshooting](#troubleshooting)

<br>

<img src="docs/media/flow.svg" alt="Three steps. 1 Click: popup, Alt+M or context menu. 2 Plan: score streams, probe the top three, build a failover ladder. 3 Play: mpv opens with headers, audio and subtitles, and a loader covers the wait until the first frame." width="100%" />

<br>

<table>
  <tr>
    <td align="center" width="33%">
      <img src="docs/screenshots/player-ui.gif" alt="Player UI" width="100%" /><br>
      <strong>The player</strong><br>
      <sub>ModernZ controls · thumbfast previews · Anime4K presets</sub>
    </td>
    <td align="center" width="33%">
      <img src="docs/screenshots/extension-popup.gif" alt="Extension popup" width="100%" /><br>
      <strong>The extension</strong><br>
      <sub>Ranked streams · launch status · copy CLI command</sub>
    </td>
    <td align="center" width="33%">
      <img src="docs/screenshots/setup-screen.gif" alt="Installer" width="100%" /><br>
      <strong>The installer</strong><br>
      <sub>One wizard · five browser registrations · SHA256 releases</sub>
    </td>
  </tr>
</table>

Watch the demo clip

https://github.com/user-attachments/assets/cd8248a4-4c51-40d7-ad9a-aa15b2c78177

</div>

## What this is

Enhanced MPV wraps stock [mpv](https://mpv.io) with a Manifest V3 browser extension, a small Node native host, and a curated Lua config. Hit a button on any page with a video and the stream opens in mpv with the right headers, the best quality, matching subtitles, and a fallback plan if a stream dies.

mpv is never forked or rebuilt. The project is Lua, `mpv.conf`, JavaScript, and installer scripts, so each layer upgrades on its own.

<img src="docs/media/features.svg" alt="Six features: one-click launch, stream intelligence, protected streams, auto subtitles, real player UI, warm restarts" width="100%" />

## Why Enhanced MPV

| Capability | Stock mpv | Browser `<video>` | Enhanced MPV |
|---|---|---|---|
| **Stream capture and auth** | Copy URLs and headers by hand | Locked in the tab | Cross-frame sniffer that keeps per-iframe `Referer`, `Origin`, `Cookie`, `User-Agent` |
| **Split audio & disguised segments** | Manual `--audio-file` | In-tab only | Video-only HLS, DASH, and progressive streams pair with audio-only or extensionless tracks, attach with `audio-add`, relay locally when protected, and strip fake PNG/JPEG/GIF/BMP headers (`stream-relay.js`) |
| **Expiring signed URLs** | 403 once the token dies | Tab-bound | `token-horizon.js` reads the expiry already inside the URL and skips preparing manifests about to die. The page stays as the last failover rung to mint a fresh signature |
| **Origin routing** | None | Single CDN | `player-taxonomy.js` classifies CDN/player archetypes and feeds a contextual UCB1 bandit (`origin-strategy.js`) that ranks winning origins higher |
| **Startup and IPC** | Cold process per URL | Instant | Speculative `prewarm` / `prepare`, lazy standby mpv reuse, persistent pipelined IPC (`ipc-batch.js`), icc-cache, and bounded lavf probes |
| **Subtitles** | Manual load | Site-dependent | Local scan, OpenSubtitles hash lookup, and a scorer (`sub-evaluator.lua`) that weighs coverage, reading speed, character entropy, and language |
| **UI and loading** | Minimal OSC | Site player | ModernZ, thumbfast, and a custom loader that follows your display refresh rate (60 to 144 Hz) |

## 60-second quick start

### 1. Install

**Windows (recommended): Smart Web Installer.** Download `EnhancedMPV-Setup.exe` from the [latest release](https://github.com/nihal6886/enhanced-mpv/releases/latest) and run it. It bundles the mpv config, native host, extension, `yt-dlp`, and a portable `node.exe`, and registers Chrome, Chromium, Edge, Brave, and Firefox.

**Windows: PowerShell one-liner.** Runs in memory, so there is no `.exe` for SmartScreen to block:

```powershell
irm https://raw.githubusercontent.com/nihal6886/enhanced-mpv/main/scripts/install.ps1 | iex
```

To verify first, download `install.ps1` and `SHA256SUMS.txt` from the same release and run:

```powershell
scripts\verify-sha256.ps1 -Path .\install.ps1 -Sums .\SHA256SUMS.txt
```

The same verifier works for the setup `.exe`, the extension zip, and the Firefox XPI.

**Linux and macOS (experimental).**

```bash
chmod +x scripts/install.sh native-host/host.sh
./scripts/install.sh
```

The script is syntax checked in CI but has not been run end to end on Linux or macOS. See [Platform support](#platform-support).

### 2. Load the extension

1. Open `chrome://extensions` (or `brave://extensions`, `edge://extensions`).
2. Turn on **Developer mode**, click **Load unpacked**, and select the `browser-extension` folder. On Windows the installer's onboarding page shows the exact path.

### 3. Check it worked

```bash
node native-host/doctor.js
```

Then open any page with a video, click the extension icon, and hit **Launch in Enhanced MPV**.

## Use it

| Action | How |
|---|---|
| Launch the page's video | Popup button **Launch in Enhanced MPV**, or `Alt+M` |
| Play a specific link | Right-click it, **Play Link in Enhanced MPV** |
| Play or queue from the page | Context menu: **Play Now in Enhanced MPV** or **Queue in MPV** |
| Stream won't play | Popup: **Copy mpv CLI command**, or **Fallback: Open Page URL via yt-dlp** |

`Alt+M` is a normal browser extension shortcut. Remap it on your browser's extension shortcuts page if it conflicts. mpv never starts on its own, and on launch the tab's `<video>` is paused and muted so the browser stops competing for bandwidth.

### Ten keys worth learning

| Key | Does | Key | Does |
|---|---|---|---|
| <kbd>Alt</kbd>+<kbd>M</kbd> | Launch from the browser | <kbd>q</kbd> | Quality menu |
| <kbd>Shift</kbd>+<kbd>Q</kbd> | Sources and mirrors | <kbd>Alt</kbd>+<kbd>S</kbd> | Search cloud subtitles |
| <kbd>Alt</kbd>+<kbd>Y</kbd> | Auto-sync subtitles | <kbd>Alt</kbd>+<kbd>R</kbd> | Reload stream at this time |
| <kbd>Ctrl</kbd>+<kbd>Q</kbd> | Park the player | <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>D</kbd> | Stream inspector HUD |
| <kbd>1</kbd> to <kbd>5</kbd> | Speed presets | <kbd>Alt</kbd>+<kbd>1</kbd> to <kbd>6</kbd> | Anime4K presets |

## Architecture

### Four layers

```mermaid
flowchart LR
  subgraph L1["1. Extension (browser-extension/)"]
    CE["content-extractor.js + media-hook.js<br/>(MAIN world)"]
    CS["content.js<br/>(DOM, iframes, ad filter)"]
    BG["background.js<br/>(sniffer, scorer, dedupe, pre-warm)"]
    POP["popup.js / options.js"]
  end

  subgraph L2["2. Native host (native-host/)"]
    TH["token-horizon.js<br/>(expiry guard)"]
    PC["prepare-cache.js + resolve-cache.js"]
    SP["stream-plan.js + players.js + origin-strategy.js<br/>(ladder, standby reuse, UCB1 router)"]
    IPC["ipc-batch.js<br/>(pipelined JSON IPC)"]
    SR["stream-relay.js<br/>(127.0.0.1 auth relay, SSAI + header strip, RAM ring)"]
  end

  subgraph L3["3. mpv runtime (mpv-config/)"]
    LD["loading-screen.lua<br/>(refresh-rate loader)"]
    SC["stream-controller.lua<br/>(AV watch, 1.025x live catchup, failover)"]
    SUB["smart-sub-manager.lua + sub-evaluator.lua"]
    UI["modernz.lua + thumbfast.lua + player-menus.lua"]
  end

  CE -.->|postMessage| CS
  CS --> BG
  POP --> BG
  BG -->|"native messaging (length-prefixed JSON)"| TH
  TH --> PC --> SP
  SP -->|"spawn / loadfile"| LD
  SP --> IPC
  SR -->|"relayed HLS / DASH / MP4 + stripped segments"| SC
  IPC <-->|"batched commands + events"| SC
  IPC -->|"sub-add / audio-add"| SUB
  SC --> UI
```

The fourth layer is the shared design token file, `shared/tokens.json`, which is generated into CSS, Lua, the onboarding page, and the installer so every surface matches. CI fails if they drift.

### Click to first frame

```mermaid
sequenceDiagram
  autonumber
  actor User
  participant Ext as Extension (background.js)
  participant Host as Native host (index.js)
  participant Plan as Planner (stream-plan.js)
  participant MPV as mpv (loading-screen.lua, stream-controller.lua)

  User->>Ext: Hover Launch button or active playback
  Ext->>Host: "prepare" hint (skipped if token expiry is near; optional standby mpv pre-warm)
  Host->>Plan: Detached worker probes top candidates, caches plan facts for 60 s
  User->>Ext: Click Launch (or Alt+M)
  Ext->>Ext: TAKEOVER_PAUSE (pause and mute the tab video)
  Ext->>Host: "launchPlan"
  Host->>Plan: Reuse fresh plan, or probe race (3 video + 2 audio), ranked with origin bandit
  Plan-->>Host: Ladder + paired audio (HLS/DASH/MP4) + subtitles
  Host->>MPV: Reuse a live standby mpv over IPC, or cold-spawn with --force-window=immediate and icc-cache/lavf probe bounds
  MPV->>MPV: Loader appears on the first tick
  Host-->>Ext: event "started"
  Host->>MPV: Open one persistent IPC session
  par Attach in parallel
    Host->>MPV: Wait for file-loaded, then seek #EXT-X-START for instant HLS resume
    Host->>MPV: Convert VTT/TTML to SRT, batch sub-add (pool of 4)
    Host->>MPV: audio-add for split HLS / DASH / MP4 (via 127.0.0.1 relay for header-gated, SSAI, or disguised streams)
  end
  MPV-->>Host: first real frame
  MPV->>MPV: Loader fades out
  Host-->>Ext: event "first-frame" and origin reward update
```

### Stream selection

A deterministic scorer ranks every captured stream, with offline weight calibration via `node scripts/train-scorer.js`. Live traffic is the strongest signal: if the browser is downloading segments for a manifest, that manifest beats stubs and dead playlists. Muxed masters beat proxy wrappers, `player-taxonomy.js` identifies CDN/player archetypes for cold-start priors, and pages yt-dlp supports (YouTube, Vimeo, Twitch, Reddit, X, Dailymotion, Bilibili) use the clean page URL instead of raw chunk URLs. Ad/tracker URLs, DOM ad containers, and VAST/SSAI ad pods are filtered out, progressive captures require `Accept-Ranges: bytes` and a 256 KB floor, and the popup dedupes wrapped/same-path playlists.

Limits: 50 tracked streams per tab (LRU), one in-flight manifest probe per URL, 3 video probe slots reserved alongside up to 2 split-audio probes, 2.5 s manifest and 1.5 s liveness timeouts, no polling loops. If a stream dies, mpv moves to the next rung of the ladder.

### Split audio and protected streams

A video-only HLS, DASH, or progressive stream is paired with the best audio-only or extensionless `Content-Type` audio track from the same tab, and the pair survives verification, promotion, demotion, and MSE quality switches (re-binding split audio on quality upgrades). If the audio or video is protected or uses disguised segments (fake `PNG`, `JPEG`, `GIF`, or `BMP` headers prepended to MPEG-TS/fMP4), the host starts an authenticated localhost relay (`stream-relay.js`) that strips fake headers and attaches header-gated audio with `audio-add` after `file-loaded` (and during `AUDIO_REPAIR`). The relay includes an in-memory segment ring (32 MiB, or 8 MiB under 8 GiB RAM) for protected playlists and first segments. SSAI ad pods marked by `#EXT-X-CUE-OUT` or `#EXT-X-DATERANGE` are stripped within an `EXTINF` duration budget and closed at `#EXT-X-DISCONTINUITY`, so an unclosed marker cannot swallow real content. On live streams, `stream-controller.lua` applies `1.025x` hysteresis catchup: speed up above `5.0 s` of demuxer cache and return to `1.0x` at or below `2.5 s`.

### Subtitles

On `file-loaded`, `smart-sub-manager.lua` applies [mpv-sub-select](https://github.com/CogentRedTester/mpv-sub-select) rules, scans locally with fuzzy name matching, then falls back to an OpenSubtitles hash lookup or release-name parsing. Downloads land next to the file (or in temp for streams), encodings are repaired through `iconv`, and the next playlist item's subtitles are prefetched. Nothing blocks playback.

Cloud lookup is optional. Local files and captured web `vtt` and `srt` always work. Add a free [OpenSubtitles API key](https://www.opensubtitles.com/en/consumers) in the extension settings to enable hash search.

## Keybind reference

All bindings live in [`mpv-config/input.conf`](mpv-config/input.conf) and [`player-menus.lua`](mpv-config/scripts/player-menus.lua).

<details open>
<summary><strong>Playback</strong></summary>

| Input | Action |
|---|---|
| <kbd>Alt</kbd>+<kbd>M</kbd> (browser) | Launch the active tab's video in Enhanced MPV |
| Left click / <kbd>Space</kbd> / <kbd>p</kbd> | Play / pause |
| Double-click / middle click / <kbd>f</kbd> / <kbd>Enter</kbd> / <kbd>Alt</kbd>+<kbd>Enter</kbd> | Toggle fullscreen (`Esc` exits) |
| Wheel / <kbd>9</kbd> / <kbd>0</kbd> | Volume 5 (`Shift+Wheel` for 10) |
| <kbd>m</kbd> | Mute |
| <kbd>Left</kbd> / <kbd>Right</kbd> | Seek 5 s (horizontal wheel too) |
| <kbd>Ctrl</kbd>+<kbd>Left</kbd> / <kbd>Ctrl</kbd>+<kbd>Right</kbd> / <kbd>;</kbd> / <kbd>l</kbd> | Seek 10 s |
| <kbd>Up</kbd> / <kbd>Down</kbd> | Seek 60 s |
| <kbd>Shift</kbd>+<kbd>Left</kbd> / <kbd>Shift</kbd>+<kbd>Right</kbd> | Exact 1 s seek |
| <kbd>,</kbd> / <kbd>.</kbd> | Frame back / forward |
| <kbd>[</kbd> / <kbd>]</kbd> / <kbd>Backspace</kbd> / <kbd>{</kbd> / <kbd>}</kbd> | Speed x0.91 / x1.1 / reset / x0.5 / x2 |
| <kbd>1</kbd> to <kbd>5</kbd> | Speed presets 0.5x, 1x, 1.25x, 1.5x, 2x |
| <kbd>L</kbd> / <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>L</kbd> | Set A-B loop / clear it |
| <kbd>&lt;</kbd> <kbd>&gt;</kbd> / <kbd>PgUp</kbd> <kbd>PgDn</kbd> / <kbd>n</kbd> <kbd>N</kbd> | Previous / next playlist item |
| <kbd>e</kbd> | Next episode now |
| <kbd>t</kbd> | Always on top |
| <kbd>Ctrl</kbd>+<kbd>O</kbd> / <kbd>Ctrl</kbd>+<kbd>L</kbd> / <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>O</kbd> | Open file / URL / subtitle |
| <kbd>Ctrl</kbd>+<kbd>B</kbd> | Save bookmark |
| <kbd>s</kbd> / <kbd>S</kbd> / <kbd>Ctrl</kbd>+<kbd>S</kbd> | Screenshot: video / window / with subtitles (saved to `~/Pictures/mpv-shots`) |
| <kbd>Ctrl</kbd>+<kbd>Q</kbd> | Warm standby quit (saves position, parks the player when `keepWarm` is on) |
| <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>Q</kbd> / <kbd>Alt</kbd>+<kbd>F4</kbd> / <kbd>Ctrl</kbd>+<kbd>W</kbd> | Quit mpv |

</details>

<details>
<summary><strong>Menus, subtitles, audio</strong></summary>

| Input | Action |
|---|---|
| <kbd>q</kbd> / <kbd>Shift</kbd>+<kbd>Q</kbd> | Quality tiers menu / sources and mirrors menu (note: `q` does not quit) |
| <kbd>Ctrl</kbd>+<kbd>Alt</kbd>+<kbd>A</kbd> / <kbd>Ctrl</kbd>+<kbd>Alt</kbd>+<kbd>S</kbd> | Audio menu / subtitle menu |
| Arrows or <kbd>j</kbd> <kbd>k</kbd>, <kbd>Enter</kbd>, <kbd>Esc</kbd> | Navigate, select, close an open menu |
| <kbd>A</kbd> / <kbd>c</kbd> / <kbd>C</kbd> / <kbd>v</kbd> | Cycle audio / subtitle forward / subtitle back / toggle subtitles |
| <kbd>z</kbd> / <kbd>x</kbd> / <kbd>Ctrl</kbd>+<kbd>Z</kbd> | Subtitle delay -0.1 s / +0.1 s / reset |
| <kbd>Ctrl</kbd>+<kbd>Wheel</kbd> | Subtitle scale 0.05 |
| <kbd>Ctrl</kbd>+<kbd>Up</kbd> / <kbd>Ctrl</kbd>+<kbd>Down</kbd> | Secondary subtitle position |
| <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>Left</kbd> / <kbd>Right</kbd> / <kbd>Down</kbd> | Audio delay -50 ms / +50 ms / reset |
| <kbd>Alt</kbd>+<kbd>S</kbd> / <kbd>/</kbd> | Cloud subtitle search / subtitle text search and jump |
| <kbd>Alt</kbd>+<kbd>Y</kbd> / <kbd>Alt</kbd>+<kbd>E</kbd> / <kbd>Alt</kbd>+<kbd>D</kbd> | Auto-sync (`ffsubsync` or `alass`) / quick editor / dual subtitles |
| <kbd>Alt</kbd>+<kbd>N</kbd> / <kbd>Alt</kbd>+<kbd>H</kbd> / <kbd>Alt</kbd>+<kbd>R</kbd> | Night mode / hardware decode toggle / reload stream |
| <kbd>Alt</kbd>+<kbd>1</kbd> to <kbd>Alt</kbd>+<kbd>6</kbd>, <kbd>Alt</kbd>+<kbd>0</kbd> | Anime4K presets A, B, C, A+A, B+B, C+A / clear shaders |

</details>

<details>
<summary><strong>Debugging</strong></summary>

| Input | Action |
|---|---|
| <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>D</kbd> | Stream Inspector HUD: active candidate, stream type, relay URL, forwarded header names, codecs, cache state, recent errors |
| <kbd>i</kbd> / <kbd>I</kbd> | mpv stats / stats page 4 |
| <kbd>&#96;</kbd> / <kbd>F12</kbd> | Console |
| <kbd>F8</kbd> / <kbd>F9</kbd> | Show playlist / track list |

</details>

## Configuration

`~/.enhanced-mpv/config.json` is shared by the host and the Lua scripts. The extension's **Settings** page edits it, so you rarely touch the file. Set `ENHANCED_MPV_CONFIG_DIR` to relocate it.

<details>
<summary><strong>All config keys and defaults</strong></summary>

| Key | Default | What it does |
|---|---|---|
| `preferredSubtitleLanguages` | `["eng","spa"]` | Subtitle language priority |
| `nativeAudioLanguages` | `["eng","en"]` | Audio languages treated as native |
| `videoQuality` | `"best"` | Max quality for yt-dlp page launches (`2160`, `1440`, `1080`, `720`) |
| `ytdlFormat` | `"bestvideo*+bestaudio/best"` | Override the yt-dlp format. The default maps to a non-AV1 chain capped by `videoQuality` |
| `ytdlExtractorArgs` | `"youtube:player_client=default,web;skip=hls,dash"` | Extractor arguments passed to `yt-dlp` |
| `subtitleLangs` | `"en,en-US,en-GB"` | Subtitle language filter for `yt-dlp` launches |
| `keepWarm` | `true` | `Ctrl+Q` parks mpv for a faster relaunch |
| `queueMode` / `launchMode` | `"replace"` | Replace or queue on launch |
| `autoIntercept`, `autoInterceptDomains` | `false`, `[]` | Auto-capture on chosen sites |
| `clipboardWatch` | `false` | Watch the clipboard for URLs |
| `prepareStreams`, `pointerPrewarm` | `true` | Probe ahead of the click |
| `verifiedPrimary`, `verifySegmentFetch` | `true` | Only promote streams whose manifest (and first segment) answered |
| `synthesizedMasterTtlMs` | `30000` | TTL (ms) before generated local master playlists are removed |
| `pageRung` | `true` | Keep the page as the last failover rung |
| `performanceGovernorTier` | `"auto"` | Scales loader and script work to your machine |
| `readaheadRamp` | `false` | Ramp demuxer readahead from `startReadaheadSecs` to `playReadaheadSecs` |
| `startReadaheadSecs`, `playReadaheadSecs` | `1.5`, `15` | Initial and steady-state readahead seconds when `readaheadRamp` is on |
| `ytdlpUnpackedDir` | `""` | Custom unpacked `yt-dlp` directory on Windows (empty uses `%LOCALAPPDATA%\EnhancedMPV\yt-dlp`) |
| `profiles` | Anime Upscale, Battery Saver, Cinema HDR | Switchable from the player menu |
| `opensubtitles` | empty | API credentials for hash search |

</details>

Design colors and spacing come from [`shared/tokens.json`](shared/tokens.json). After editing it, run `npm run tokens:build`.

## Platform support

| Platform | Status |
|---|---|
| Windows | Primary target. Installer, one-liner, window chrome, and icon stamping are Windows-only |
| Linux, macOS | Installer script and Unix IPC path exist, and CI runs tests and lint on both. Runtime not verified end to end |
| Chrome, Chromium, Edge, Brave | Supported |
| Firefox | Packaged as an XPI, but service-worker lifetime, `extraHeaders`, and MAIN-world scripts are unverified. Treat as experimental |

Details and the manual Firefox test plan are in [`docs/platform-support.md`](docs/platform-support.md).

## Troubleshooting

| Symptom | Fix |
|---|---|
| Native host "not found" | Re-run the installer, then run `node native-host/doctor.js` |
| YouTube is black or shows `-0:00` EOF | Make sure `yt-dlp` is available and current. Re-run the installer to refresh it |
| DRM or Widevine video | Cannot be decrypted. Use a normal stream URL, or copy the CLI command from the popup |
| Garbled subtitles | `iconv` is missing, or convert the file to UTF-8 |
| No ModernZ UI | Re-run `scripts/install.ps1` or `scripts/install.sh` to fetch ModernZ, thumbfast, and sub-select |
| Queue does nothing | The first window must be an Enhanced MPV instance. `doctor` shows `ipc (live)` while playing |
| Auto-sync fails | Install `ffsubsync` (`pip install ffsubsync`) or `alass`. Local files with external subtitles only |
| Split HLS has no audio | Check `last-launch.log` for `planned split audio attached=` and look at the player's audio track list |

**Diagnostics.** `node native-host/doctor.js` reports the mpv path, ModernZ, yt-dlp, ffmpeg, ffsubsync, curl, iconv, config paths, IPC status, native messaging registration, and platform. `last-launch.log` (in the config dir) records plan source, timing, redacted stream URLs, mpv stderr, and exit code. `mpv-runtime.log` has mpv's own output. `Ctrl+Shift+D` in the player shows live stream, relay, and header state.

## What's measured, and what isn't

This project avoids numbers it can't back up.

| Claim | Status |
|---|---|
| Local fixtures (progressive, muxed HLS, split HLS) reach `playback-restart` with no errors, audio within 20 ms at first sample | Measured with `vo=null` ([phase 8](docs/phase8-verification.md)) |
| Loader script cost, about 0.2 ms mean per tick | Measured, CPU only, excludes GPU work ([phase 6](docs/phase6-loader.md)) |
| Click-to-first-presented-frame | Not measured |
| 144 Hz frame pacing on real hardware | Not measured |
| Linux, macOS, Firefox runtime | Not verified |

`node scripts/benchmark-launch.js --runs=25` measures mock transport dispatch only. It is not a launch-latency benchmark. Full write-ups live in [`docs/`](docs).

## Development and verification

```bash
npm ci
npm test                 # node --test, 600+ tests
npm run tokens:check     # token parity across CSS, Lua, HTML, and Inno Setup
npm run lint:js          # ESLint over extension, host, and scripts
npm run lint:manifest    # manifest and icon checks
npm run lint:lua         # luacheck over mpv-config/scripts
npm run package          # build the extension zip and Firefox XPI
node native-host/doctor.js
```

Node 18 or newer. Some tests need a Lua interpreter and skip themselves without one (set `LUA_BIN` to point at one). Lua is held to 0 luacheck warnings and a 120 column limit.

CI runs on Windows, Ubuntu, and macOS: tokens, tests, ESLint, manifest lint, luacheck, installer syntax checks, and packaging. Tagged releases build `EnhancedMPV-Setup.exe`, the extension zip, the Firefox XPI, and `SHA256SUMS.txt`.

## Uninstall

```bash
./scripts/install.sh --uninstall
```

```powershell
.\scripts\install.ps1 -Uninstall
```

This restores your most recent `mpv.conf` and `input.conf` backups and removes the native messaging registration.

## Credits and license

MIT, see [LICENSE](LICENSE). This repo vendors configuration, glue, and the Anime4K shader files. [mpv](https://mpv.io), [ModernZ](https://github.com/Samillion/ModernZ), [thumbfast](https://github.com/po5/thumbfast), [mpv-sub-select](https://github.com/CogentRedTester/mpv-sub-select), [Anime4K](https://github.com/bloc97/Anime4K), and [yt-dlp](https://github.com/yt-dlp/yt-dlp) keep their own upstream licenses.

<br>

<img src="docs/media/palette.svg" alt="Design palette: alabaster, lime, cyan, coral, yellow, pink, cream on ink" width="100%" />
