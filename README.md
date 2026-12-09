<div align="center">

<img src="docs/media/hero.svg" alt="Enhanced MPV: click a video in your browser and it plays in mpv with a real UI, auto subtitles, and stream failover" width="100%" />

[![Release](https://img.shields.io/github/v/release/nihal6886/enhanced-mpv?style=flat-square&color=B6E548&labelColor=141514)](https://github.com/nihal6886/enhanced-mpv/releases/latest)
[![CI](https://img.shields.io/github/actions/workflow/status/nihal6886/enhanced-mpv/ci.yml?branch=main&style=flat-square&label=CI&labelColor=141514)](https://github.com/nihal6886/enhanced-mpv/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-EFF3F3?style=flat-square&labelColor=141514)](LICENSE)
![Tests](https://img.shields.io/badge/tests-600%2B-B6E548?style=flat-square&labelColor=141514)
![Manifest V3](https://img.shields.io/badge/extension-Manifest%20V3-EFF3F3?style=flat-square&labelColor=141514)
![Node](https://img.shields.io/badge/node-%E2%89%A518-EFF3F3?style=flat-square&labelColor=141514)
![Windows](https://img.shields.io/badge/Windows-primary-B6E548?style=flat-square&labelColor=141514)
![Linux and macOS](https://img.shields.io/badge/Linux%20%7C%20macOS-experimental-EFF3F3?style=flat-square&labelColor=141514)
![Browsers](https://img.shields.io/badge/Chrome%20%7C%20Brave%20%7C%20Edge%20%7C%20Firefox-EFF3F3?style=flat-square&labelColor=141514)

**Use it:** [**Quick start**](#60-second-quick-start) · [Daily use](#use-it) · [Keybinds](#keybind-reference) · [Config](#configuration) · [Platform support](#platform-support) · [Troubleshooting](#troubleshooting) · [Uninstall](#uninstall)<br>
**Understand it:** [What this is](#what-this-is) · [Why](#why-enhanced-mpv) · [Stream picking](#how-it-picks-the-right-stream) · [YouTube](#youtube-and-yt-dlp-sites) · [Architecture](#architecture) · [What's measured](#whats-measured-and-what-isnt) · [Development](#development-and-verification) · [Docs map](#docs-map)

<br>

<img src="docs/images/playback-flow.svg" alt="Play requests browser takeover. A planned launch selects streams and loads the titled playlist in mpv. Queue leaves the tab playing." width="100%" />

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
      <sub>Popup walkthrough · see current Play and Queue behavior below</sub>
    </td>
    <td align="center" width="33%">
      <img src="docs/screenshots/setup-screen.gif" alt="Installer" width="100%" /><br>
      <strong>The installer</strong><br>
      <sub>One wizard · five browser registrations · SHA256 releases</sub>
    </td>
  </tr>
</table>

<br>

**Demo clip**

https://github.com/user-attachments/assets/cd8248a4-4c51-40d7-ad9a-aa15b2c78177

</div>

## What this is

Browsers are great at finding video and bad at playing it. mpv is the reverse. **Enhanced MPV connects the two.** One click sends the video in your tab to mpv with the right headers, cookies, paired audio, matching subtitles and a failover plan, so you get a real player without copying a single URL.

It wraps stock [mpv](https://mpv.io) with a Manifest V3 browser extension, a small Node native host, and a curated Lua config. mpv is never forked or rebuilt. The project is Lua, `mpv.conf`, JavaScript, and installer scripts, so every layer upgrades on its own.

> **Fastest path on Windows:** run `irm https://raw.githubusercontent.com/nihal6886/enhanced-mpv/main/scripts/install.ps1 | iex`, load the extension, then press <kbd>Alt</kbd>+<kbd>M</kbd> on any page with a video. Details in the [quick start](#60-second-quick-start).

<img src="docs/media/features.svg" alt="Six features: one-click launch, stream intelligence, protected streams, auto subtitles, real player UI, warm restarts" width="100%" />

<div align="center">

| **600+** | **0** | **3 + 2** | **400 ms** | **5** |
|:---:|:---:|:---:|:---:|:---:|
| automated tests | runtime npm dependencies | maximum video and audio probe slots | default split-audio probe grace | browsers supported (Firefox is experimental) |

</div>

## Why Enhanced MPV


| Capability | Stock mpv | Browser `<video>` | Enhanced MPV |
|---|---|---|---|
| **Stream capture and auth** | Copy URLs and headers by hand | Locked in the tab | Cross-frame sniffer that keeps per-iframe `Referer`, `Origin`, `Cookie`, `User-Agent` |
| **Split audio and disguised segments** | Manual `--audio-file` | In-tab only | Pairs video-only and audio-only tracks, relays protected streams locally, strips fake image headers. See [how](#split-audio-and-protected-streams) |
| **Expiring signed URLs** | 403 once the token dies | Tab-bound | `token-horizon.js` reads the expiry already inside the URL and skips preparing manifests about to die. The page stays as the last failover rung to mint a fresh signature |
| **Origin routing** | None | Single CDN | `player-taxonomy.js` classifies CDN/player archetypes and feeds discounted Thompson sampling in `origin-strategy.js` to rank playback strategies for that host |
| **Startup and IPC** | Cold process per URL | Instant | Speculative `prewarm` / `prepare`, lazy standby mpv reuse, persistent pipelined IPC (`ipc-batch.js`), icc-cache, and bounded lavf probes |
| **Subtitles** | Manual load | Site-dependent | Local scan, OpenSubtitles hash lookup, and a candidate scorer. See [how](#subtitles) |
| **UI and loading** | Minimal OSC | Site player | ModernZ, thumbfast, and a custom loader that follows your display refresh rate (60 to 144 Hz) |

## 60-second quick start


### 1. Install

Pick one.

#### Windows: Smart Web Installer (recommended)

Download `EnhancedMPV-Setup.exe` from the [latest release](https://github.com/nihal6886/enhanced-mpv/releases/latest) and run it. It installs the compiled native host (`enhanced-mpv-host.exe`), mpv config, and extension, resolves `mpv` and `yt-dlp` on demand via `winget` (with a direct GitHub release download fallback), and registers Chrome, Chromium, Edge, Brave, and Firefox. (`installer/enhanced-mpv.iss` + `scripts/build-installer.ps1` remain in the repo as the legacy self-contained installer.)

#### Windows: PowerShell one-liner

Runs in memory, so there is no `.exe` for SmartScreen to block:

```powershell
irm https://raw.githubusercontent.com/nihal6886/enhanced-mpv/main/scripts/install.ps1 | iex
```

<details>
<summary>Verify the download first</summary>

<br>

Download `install.ps1` and `SHA256SUMS.txt` from the same release and run:

```powershell
scripts\verify-sha256.ps1 -Path .\install.ps1 -Sums .\SHA256SUMS.txt
```

The same verifier works for the setup `.exe`, the extension zip, and the Firefox XPI.

</details>

#### Linux and macOS (experimental)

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
| Queue the selected stream | Popup button **Queue in MPV** reads the resume position and leaves the tab playing. Queue uses the thin host. It appends to a reusable player or opens mpv if needed. |
| Play a specific link | Right-click it, **Play Link in Enhanced MPV** |
| Play or queue from the page | Context menu: **Play Now in Enhanced MPV** or **Queue in MPV** |
| Stream won't play | Popup: **Copy mpv CLI command**, or **Fallback via yt-dlp** |

It captures supported, unencrypted HLS, DASH, or progressive video in the browser. Sites that [yt-dlp](#youtube-and-yt-dlp-sites) knows get its resolver too.

Good to know:

- `Alt+M` is a normal browser extension shortcut. Remap it on your browser's extension shortcuts page if it conflicts.
- With prewarming enabled, the host can start a hidden idle mpv before you click. Playback begins on launch.
- **Launch in Enhanced MPV** requests browser takeover. On rescan, the popup keeps the selected video, subtitle and keyboard focus when those entries still exist. Launch announcements follow the current tab.

## How it picks the right stream

Capturing streams is the easy part. Choosing is the hard part. A single page can expose a dozen candidates: the real manifest, ad pods, thumbnails, a trailer, an expired signed URL, a segment that looks like a file. Enhanced MPV compares candidates with what the tab is **actually playing**. The host uses prepared results, a captured manifest or live evidence when available, and probes candidates when needed.

```mermaid
flowchart LR
  A["1 · Capture<br/>webRequest, live player graphs,<br/>manifest bodies, DOM, MSE"] --> B["2 · Gate<br/>DRM, ads, segments,<br/>expired URLs, previews"]
  B --> C["3 · Score<br/>stream-type tier<br/>plus evidence x10"]
  C --> D["4 · Probe<br/>up to 3 video + 2 audio"]
  D --> E["5 · Failover ladder<br/>best, alternates,<br/>page URL last"]

  classDef ext fill:#2E302E,stroke:#56CBEF,color:#EFF3F3;
  classDef host fill:#2E302E,stroke:#B6E548,color:#EFF3F3;
  class A,B,C ext;
  class D,E host;
```

### Gates: what never gets a vote

Anything below is dropped before scoring, so it cannot occupy a probe slot or outrank a real stream.

| Gate | Examples |
|---|---|
| Not media | Scripts, stylesheets, images, fonts, HTML responses, `blob:` and `data:` URLs |
| Not a standalone stream | fMP4 init boxes, numbered segments (`seg-12`, `chunk_00012`), tiny progressive files under 256 KB |
| Unplayable | DRM (Widevine, PlayReady, SAMPLE-AES), HTTP 4xx and 5xx, Smooth Streaming, expired signed URLs (`exp`, `Expires`, `hdnts`, SigV4) |
| Not the content | Ad and tracker URLs, VAST and SSAI ad pods, trailer and preview paths and clips of 15 s or less (unless the tab is really playing them), and VOD streams under 20% of the page's duration on pages longer than 60 s |

### Evidence: what the tab itself tells us

The scorer in [`browser-extension/shared/stream-score.js`](browser-extension/shared/stream-score.js) is deterministic and has no browser or Node dependencies, so the extension and the golden tests run the exact same code.

| Signal | Points |
|---|---:|
| The tab is playing this exact stream | +60 |
| A probe verified it | +40 |
| Pixel count is within 4x of the player's | +20 |
| HLS master (DASH +15, HLS media +12, progressive +10) | +20 |
| Duration is within 2% of the page's | +15 |
| Active frame, captured `Referer`/`Origin`/`Cookie`, fast probe (first byte under 300 ms), recency (fades over 60 s) | +10 each |
| Per-site memory from past launches | -10 to +20 |
| Audio-only stream while the page has video | -40 |
| Failed earlier (the penalty fades over 5 min) | -50 |
| Needs auth headers that were not captured | -30 |
| Very low bandwidth (under 300 kb/s) | -20 |
| Live-only stream on a VOD page | -15 |

In the extension, these points are multiplied by 10 and added to a coarse tier for the stream type, so live evidence outweighs URL guesswork:

| Tier | Base score |
|---|---:|
| Page URL for a [yt-dlp site](#youtube-and-yt-dlp-sites) | 11000 |
| Muxed HLS master (audio and video together) | 7000 |
| HLS master | 5000 |
| Live segment traffic from the tab | 4000 |
| DASH manifest | 1200 |
| Progressive file | 800 |

Two adjustments keep the ranking honest. A muxed master gains 1500 when the tab also holds an unpaired video-only rung, so you do not end up with silent video. When a fresh or live capture exists, older captures (over 15 s) lose 1000, so a stale link cannot beat what is playing now. Ties break the same way every time: score, then playing evidence, then duration closeness, then resolution closeness, then recency, then ID order.

### Proof before playback

- **Probe race.** The host races up to three video candidates and reserves up to two audio slots. The default audio grace is 400 ms. On the signed-HLS verification path, the host checks the chosen variant and requests a range from its first segment.
- **Zero-probe handoff.** Manifest bodies captured from `fetch()` and `XMLHttpRequest` are parsed in memory, and live HLS.js and Shaka graphs supply exact masters, levels, paired audio and subtitle tracks, so many clicks need no HTTP probe at all.
- **Token horizon.** [`token-horizon.js`](browser-extension/shared/token-horizon.js) reads the expiry already inside a signed URL and skips preparing anything about to die.
- **Discounted Gaussian Thompson sampling.** The router samples playback strategies using the host’s history and a player/CDN archetype prior during cold start. For a planned launch it discounts history once, scores each attempted rung on its own outcome, and credits the first-frame winner with zero failovers. A repeatedly underperforming synthesized master can lose its pinned first position. [Routing implementation](native-host/origin-strategy.js)
- **Failover ladder.** The winner is rung one. If it dies, mpv moves to the next rung, and the page itself stays as the last rung so a fresh signature can be minted.

![Example of per-rung credit after split-HLS failover](docs/images/rung-credit.svg)

Weights can be recalibrated offline from your own launch telemetry with `node scripts/train-scorer.js`.

**Limits**

| Limit | Value |
|---|---|
| Tracked streams per tab | 50 (LRU) |
| In-flight manifest probes per URL | 1 |
| Probe slots | 3 video, reserved alongside up to 2 split-audio |
| Timeouts | 1 s verification request ceiling, 1.5 s default prepare budget |
| Standby playback supervision | Polls mpv over IPC for playback position and idle state |

## YouTube and yt-dlp sites

For pages [yt-dlp](https://github.com/yt-dlp/yt-dlp) supports (YouTube, Instagram, TikTok, Vimeo, Twitch, Reddit, X, Dailymotion, Bilibili, SoundCloud, Niconico), the clean page URL beats raw chunk URLs. The host resolves it once and caches the answer, so the click usually finds the work already done.

- **Resolve ahead of the click.** When the tab's behavior points at a launch (hover, active tab, playing video), the extension asks the host to pre-resolve in a detached worker.
- **One extraction per video.** Lock files with stale-lock detection mean concurrent clicks share a single `yt-dlp` run, and a click that lands mid-resolve waits for it instead of starting another.
- **Cache that knows when to expire.** Results are keyed by video ID, capped at 64 entries, and expire at the signed URL's own deadline minus a 60 s margin.
- **Extractor fallback.** If an extractor configuration fails, the host remembers it for an hour and tries the next one.
- **Direct streams skip it.** Anything that already looks like `.m3u8`, `.mpd`, `.mp4`, `.mkv`, or `.webm` goes straight to mpv with no extraction.
- **Binary lookup.** `YT_DLP_PATH`, then the unpacked copy the Windows installer provisions in `%LOCALAPPDATA%\EnhancedMPV\yt-dlp`, then `PATH`.

On a warm YouTube hit, the host tries cached caption tracks as local sidecars. If all sidecars fail, playback keeps the cached media with `ytdl=no`. Other warm hosts can retry the page with `ytdl=yes`.

The Phase 3 metadata-only extraction benchmark recorded a 4.2 s median for 25 runs on one video. It measured extractor time. [Phase 3 measurements](docs/phase3-youtube.md)

## Split audio and protected streams


A video-only HLS, DASH, or progressive stream is paired with the best audio-only (or extensionless `Content-Type`) audio track from the same tab. When two masters need the same variant, the planner can reuse a complete, segment-verified playlist or share an in-flight read within that launch. Reuse requires a matching request context, including headers. The pair survives verification, promotion, demotion, and MSE quality switches, and split audio is re-bound on quality upgrades.

| Situation | What happens |
|---|---|
| Protected audio or video, or disguised segments (fake `PNG`, `JPEG`, `GIF`, or `BMP` headers prepended to MPEG-TS/fMP4) | The host starts an authenticated localhost relay (`stream-relay.js`) that strips the fake headers and attaches header-gated audio with `audio-add` after `file-loaded` (and during `AUDIO_REPAIR`) |
| Protected playlists and first segments | Held in an in-memory segment ring in the relay: 32 MiB, or 8 MiB under 8 GiB RAM |
| SSAI ad pods marked by `#EXT-X-CUE-OUT` or `#EXT-X-DATERANGE` | Stripped within an `EXTINF` duration budget and closed at `#EXT-X-DISCONTINUITY`, so an unclosed marker cannot swallow real content |
| Live streams | `stream-controller.lua` applies `1.025x` hysteresis catchup: speed up above `5.0 s` of demuxer cache, return to `1.0x` at or below `2.5 s` |
| Custom non-DRM MSE (`SourceBuffer.appendBuffer` with zero HTTP URLs and no `mediaKeys`) | `media-hook.js` tees init + chunks on demand through a forward-only (no seeking) chunked `127.0.0.1` progressive relay (`startMseStreamRelay`) |

## Subtitles


On `file-loaded`, `smart-sub-manager.lua` finds subtitles in this order. Nothing blocks playback.

1. Apply [mpv-sub-select](https://github.com/CogentRedTester/mpv-sub-select) rules.
2. Scan locally with fuzzy name matching.
3. Fall back to an OpenSubtitles hash lookup or release-name parsing.

`sub-evaluator.lua` scores subtitle candidates on coverage, reading speed, character entropy, and language. Downloads land next to the file (or in temp for streams), encodings are repaired through `iconv`, and the next playlist item's subtitles are prefetched.

Cloud lookup is optional. Local files and captured web `vtt` and `srt` can be used without a cloud account. Add a free [OpenSubtitles API key](https://www.opensubtitles.com/en/consumers) in the extension settings to enable hash search.

Browser-captured subtitles preserve DOM/player labels, detect language from dialogue text when URLs are unlabeled, prioritize subtitleLangs (capped at 8 tracks), and prepare sidecars in parallel with planned mpv startup. ASS and SSA tracks retain their format.

## Architecture

How the pieces fit together, for contributors and the curious. Two views: the four layers, then one click end to end.

**Universal Title.** The extension associates a title with the selected media in its frame and current route, using the player element, Media Session, page metadata or document title. The host matches the candidate to the playback entry and passes the title through per-file mpv options. During loading, the Lua overlay scopes title hints to the playlist entry and restores the prior window-title template afterward.

### Four layers


| Layer | Folder | Role |
|---|---|---|
| 1. Extension | `browser-extension/` | Captures, scores, and dedupes streams in the browser, then hands off over native messaging |
| 2. Native host | `native-host/` | Guards token expiry, plans and probes streams, relays protected media, and drives mpv over IPC |
| 3. mpv runtime | `mpv-config/` | Loader, failover and live catch-up, subtitles, and the player UI |
| 4. Design tokens | `shared/` | `tokens.json` is generated into CSS, Lua, the onboarding page, and the installer so every surface matches. CI fails if they drift |

```mermaid
flowchart LR
  WEB(["Web page<br/>video, audio, subs"])
  CDN(["Origin / CDN"])
  OUT(["Onboarding page<br/>Installer"])

  subgraph L1["Layer 1 · Extension (browser-extension/)"]
    CE["content-extractor.js<br/>media-hook.js<br/><i>playerGraphs, manifestBody, MSE init</i>"]
    CS["content.js<br/><i>DOM, inline configs, iframes, ad filter</i>"]
    BG["background.js<br/><i>sniffer, scorer, dedupe, pre-warm</i>"]
    POP["popup.js<br/>options.js"]
  end

  subgraph L2["Layer 2 · Native host (native-host/)"]
    TH["token-horizon.js<br/><i>expiry guard</i>"]
    PC["prepare-cache.js<br/>resolve-cache.js"]
    SP["stream-plan.js<br/>players.js<br/>origin-strategy.js<br/><i>ladder, standby reuse, Thompson sampling</i>"]
    IPC["ipc-batch.js<br/><i>pipelined JSON IPC</i>"]
    SR["stream-relay.js<br/><i>127.0.0.1 auth relay<br/>SSAI, header strip, MSE tee, RAM ring</i>"]
  end

  subgraph L3["Layer 3 · mpv runtime (mpv-config/)"]
    LD["loading-screen.lua<br/><i>refresh-rate loader</i>"]
    SC["stream-controller.lua<br/><i>AV watch, 1.025x live catchup, failover</i>"]
    SUB["smart-sub-manager.lua<br/>sub-evaluator.lua"]
    UI["modernz.lua<br/>thumbfast.lua<br/>player-menus.lua"]
  end

  subgraph L4["Layer 4 · Design tokens (shared/)"]
    TOK["tokens.json<br/><i>single source of truth<br/>CI fails on drift</i>"]
  end

  %% Layer 1 internals
  WEB -.->|"page context"| CE
  CE -.->|postMessage| CS
  CS --> BG
  POP --> BG

  %% Control path
  BG -->|"native messaging<br/>length-prefixed JSON"| TH
  TH --> PC --> SP
  SP -->|"spawn / loadfile"| LD
  SP --> IPC
  SP -->|"gated, SSAI,<br/>or disguised streams"| SR
  IPC <-->|"batched commands<br/>and events"| SC
  IPC -->|"sub-add / audio-add"| SUB
  SC --> UI

  %% Media data path
  CDN ==>|"direct"| SC
  CDN ==> SR
  SR ==>|"relayed HLS / DASH / MP4<br/>stripped segments"| SC

  %% Build-time generation
  TOK -.->|"CSS"| L1
  TOK -.->|"Lua"| L3
  TOK -.->|"HTML + installer"| OUT

  classDef ext fill:#2E302E,stroke:#56CBEF,color:#EFF3F3;
  classDef host fill:#2E302E,stroke:#B6E548,color:#EFF3F3;
  classDef mpv fill:#2E302E,stroke:#F6D649,color:#EFF3F3;
  classDef tok fill:#2E302E,stroke:#F478B8,color:#EFF3F3;
  classDef outside fill:#141514,stroke:#8E928F,color:#EFF3F3;
  class CE,CS,BG,POP ext;
  class TH,PC,SP,IPC,SR host;
  class LD,SC,SUB,UI mpv;
  class TOK tok;
  class WEB,CDN,OUT outside;
```

Legend: solid arrows are control, thick arrows are media data, dotted arrows are in-page messaging or build-time generation.

### Click to first frame


```mermaid
sequenceDiagram
  autonumber
  actor User
  participant Ext as Extension<br/>background.js
  participant Host as Native host<br/>index.js
  participant Plan as Planner<br/>stream-plan.js
  participant MPV as mpv<br/>loading-screen.lua<br/>stream-controller.lua

  rect rgba(86,203,239,0.10)
    Note over User,MPV: Phase 1 · Warm-up, before the click
    User->>Ext: Hover Launch button or active playback
    Ext->>Host: prepare hint, optional standby mpv pre-warm
    Note right of Ext: Skipped if token expiry is near
    Host->>Plan: Detached worker probes top candidates
    Plan-->>Host: Plan facts cached for 60 s
  end

  rect rgba(182,229,72,0.10)
    Note over User,MPV: Phase 2 · Click and plan
    User->>Ext: Click Launch or Alt+M
    Ext->>Ext: TAKEOVER_PAUSE, pause and mute tab video
    Ext->>Host: launchPlan
    alt Fresh cached plan
      Host->>Plan: Reuse cached plan
    else Browser manifestBody or live direct
      Host->>Plan: Use captured manifest or live evidence
    else No usable cache
      Host->>Plan: Probe candidates, then rank playback strategies
    end
    Plan-->>Host: Ladder + paired audio (HLS, DASH, MP4, or non-DRM MSE relay) + subtitles
  end

  rect rgba(246,214,73,0.10)
    Note over User,MPV: Phase 3 · Launch
    alt Live standby mpv available
      Host->>MPV: Reuse standby over IPC
    else Cold start
      Host->>MPV: Spawn with --force-window=immediate, icc-cache and lavf probe bounds
    end
    Note over Host,MPV: VTT/TTML to SRT materialization starts in parallel with mpv spawn
    MPV->>MPV: Loader appears on first tick
    Host-->>Ext: event started
  end

  rect rgba(244,120,184,0.10)
    Note over User,MPV: Phase 4 · Attach in parallel
    Host->>MPV: Open one persistent IPC session
    par Resume
      Host->>MPV: After the intended entry loads and duration is known, seek to the planned resume offset over IPC
    and Subtitles
      Host->>MPV: Detect language on unlabeled SRTs, prioritize subtitleLangs (<= 8), batch sub-add
    and Audio
      Host->>MPV: audio-add for split HLS, DASH, MP4 via 127.0.0.1 relay when header-gated, SSAI, or disguised
    end
  end

  rect rgba(142,146,143,0.10)
    Note over User,MPV: Phase 5 · First frame
    MPV-->>Host: First real frame
    MPV->>MPV: Loader fades out
    Host-->>Ext: event first-frame
  end
```

## Keybind reference


All bindings live in [`mpv-config/input.conf`](mpv-config/input.conf) and [`player-menus.lua`](mpv-config/scripts/player-menus.lua).

### Ten keys worth learning

| Key | Does | Key | Does |
|---|---|---|---|
| <kbd>Alt</kbd>+<kbd>M</kbd> | Launch from the browser | <kbd>q</kbd> | Quality menu |
| <kbd>Shift</kbd>+<kbd>Q</kbd> | Sources and mirrors | <kbd>Alt</kbd>+<kbd>S</kbd> | Search cloud subtitles |
| <kbd>Alt</kbd>+<kbd>Y</kbd> | Auto-sync subtitles | <kbd>Alt</kbd>+<kbd>R</kbd> | Reload stream at this time |
| <kbd>Ctrl</kbd>+<kbd>Q</kbd> | Park the player | <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>D</kbd> | Stream inspector HUD |
| <kbd>1</kbd> to <kbd>5</kbd> | Speed presets | <kbd>Alt</kbd>+<kbd>1</kbd> to <kbd>6</kbd> | Anime4K presets |

### Full list

<details open>
<summary><strong>Playback and window</strong></summary>

| Input | Action |
|---|---|
| <kbd>Alt</kbd>+<kbd>M</kbd> (browser) | Launch the active tab's video in Enhanced MPV |
| Left click / <kbd>Space</kbd> / <kbd>p</kbd> | Play / pause |
| Double-click / middle click / <kbd>f</kbd> / <kbd>Enter</kbd> / <kbd>Alt</kbd>+<kbd>Enter</kbd> | Toggle fullscreen (`Esc` exits) |
| Wheel / <kbd>9</kbd> / <kbd>0</kbd> | Volume 5 (`Shift+Wheel` for 10) |
| <kbd>m</kbd> | Mute |
| <kbd>t</kbd> | Always on top |
| <kbd>Ctrl</kbd>+<kbd>Q</kbd> | Warm standby quit (saves position, parks the player when `keepWarm` is on) |
| <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>Q</kbd> / <kbd>Alt</kbd>+<kbd>F4</kbd> / <kbd>Ctrl</kbd>+<kbd>W</kbd> | Quit mpv |

</details>

<details>
<summary><strong>Seeking, speed, playlist, and capture</strong></summary>

| Input | Action |
|---|---|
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
| <kbd>Ctrl</kbd>+<kbd>O</kbd> / <kbd>Ctrl</kbd>+<kbd>L</kbd> / <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>O</kbd> | Open file / URL / subtitle |
| <kbd>Ctrl</kbd>+<kbd>B</kbd> / <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>B</kbd> | Save bookmark / show bookmarks |
| <kbd>s</kbd> / <kbd>S</kbd> / <kbd>Ctrl</kbd>+<kbd>S</kbd> | Screenshot: video / window / with subtitles (saved to `~/Pictures/mpv-shots`) |

</details>

<details>
<summary><strong>Menus, subtitles, audio, and picture</strong></summary>

| Input | Action |
|---|---|
| <kbd>q</kbd> / <kbd>Shift</kbd>+<kbd>Q</kbd> | Quality tiers menu / sources and mirrors menu (note: `q` does not quit) |
| <kbd>Ctrl</kbd>+<kbd>Alt</kbd>+<kbd>A</kbd> / <kbd>Ctrl</kbd>+<kbd>Alt</kbd>+<kbd>S</kbd> | Audio menu / subtitle menu |
| <kbd>F1</kbd> / <kbd>Alt</kbd>+<kbd>P</kbd> / <kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>S</kbd> | Main menu / profiles menu / subtitle menu |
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

#### Language and quality

| Key | Default | What it does |
|---|---|---|
| `preferredSubtitleLanguages` | `["eng","spa"]` | Subtitle language priority |
| `nativeAudioLanguages` | `["eng","en"]` | Audio languages treated as native |
| `videoQuality` | `"best"` | Max quality for yt-dlp page launches (`2160`, `1440`, `1080`, `720`) |
| `ytdlFormat` | `"bestvideo*+bestaudio/best"` | Override the yt-dlp format. The default maps to a non-AV1 chain capped by `videoQuality` |
| `ytdlExtractorArgs` | `"youtube:player_client=default,web;skip=hls,dash"` | Extractor arguments passed to `yt-dlp` |
| `subtitleLangs` | `"en,en-US,en-GB"` | Subtitle language filter for `yt-dlp` launches |

#### Launch behavior

| Key | Default | What it does |
|---|---|---|
| `keepWarm` | `true` | `Ctrl+Q` parks mpv for a faster relaunch |
| `queueMode` / `launchMode` | `"replace"` | Replace or queue on launch |
| `autoIntercept`, `autoInterceptDomains` | `false`, `[]` | Auto-capture on chosen sites |
| `clipboardWatch` | `false` | Watch the clipboard for URLs |
| `pageRung` | `true` | Keep the page as the last failover rung |

#### Stream preparation

| Key | Default | What it does |
|---|---|---|
| `prepareStreams`, `pointerPrewarm` | `true` | Probe ahead of the click |
| `verifiedPrimary`, `verifySegmentFetch` | `true` | Enable primary verification, including a first-segment range check for signed HLS |
| `synthesizedMasterTtlMs` | `30000` | TTL (ms) before generated local master playlists are removed |

#### Performance

| Key | Default | What it does |
|---|---|---|
| `performanceGovernorTier` | `"auto"` | Scales loader and script work to your machine |
| `readaheadRamp` | `false` | Ramp demuxer readahead from `startReadaheadSecs` to `playReadaheadSecs` |
| `startReadaheadSecs`, `playReadaheadSecs` | `1.5`, `15` | Initial and steady-state readahead seconds when `readaheadRamp` is on |

#### Paths, profiles, and accounts

| Key | Default | What it does |
|---|---|---|
| `ytdlpUnpackedDir` | `""` | Custom unpacked `yt-dlp` directory on Windows (empty uses `%LOCALAPPDATA%\EnhancedMPV\yt-dlp`) |
| `profiles` | Anime Upscale, Battery Saver, Cinema HDR | Switchable from the player menu |
| `opensubtitles` | empty | API credentials for hash search |

</details>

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
| The wrong video plays | Press <kbd>Shift</kbd>+<kbd>Q</kbd> for every working link, or pick another ranked stream in the popup. See [how streams are ranked](#how-it-picks-the-right-stream) |
| DRM or Widevine video | Cannot be decrypted. Use a normal stream URL, or copy the CLI command from the popup |
| Garbled subtitles | `iconv` is missing, or convert the file to UTF-8 |
| No ModernZ UI | Re-run `scripts/install.ps1` or `scripts/install.sh` to fetch ModernZ, thumbfast, and sub-select |
| Queue does nothing | The first window must be an Enhanced MPV instance. `doctor` shows `ipc (live)` while playing |
| Auto-sync fails | Install `ffsubsync` (`pip install ffsubsync`) or `alass`. Local files with external subtitles only |
| Split HLS has no audio | Check `last-launch.log` for `planned split audio attached=` and look at the player's audio track list |

### Diagnostics

| Tool | What it shows |
|---|---|
| `node native-host/doctor.js` | mpv path, ModernZ, yt-dlp, ffmpeg, ffsubsync, curl, iconv, config paths, IPC status, native messaging registration, and platform |
| `last-launch.log` (in the config dir) | Plan source, timing, redacted stream URLs, mpv stderr, and exit code |
| `mpv-runtime.log` (in the config dir) | mpv's own output |
| <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>D</kbd> in the player | Live stream, relay, and header state |

## Uninstall


Linux and macOS:

```bash
./scripts/install.sh --uninstall
```

Windows:

```powershell
.\scripts\install.ps1 -Uninstall
```

This restores your most recent `mpv.conf` and `input.conf` backups and removes the native messaging registration.

## What's measured, and what isn't


The measurements below come from repository verification runs. Host playback events and physical screen presentation have different timing boundaries.

| Claim | Status |
|---|---|
| Local fixtures (progressive, muxed HLS, split HLS) reach `playback-restart` with no errors, audio within 20 ms at first sample | Measured with `vo=null` ([phase 8](docs/phase8-verification.md)) |
| Phase 6 loader, about 0.2 ms mean per tick | Historical instrumented run with null output, excludes GPU work ([phase 6](docs/phase6-loader.md)) |
| Duplicate split-HLS variant reads | The offline comparison dropped from two reads to one. Five local runs per revision rendered successfully. Host first-frame medians were 468 ms before and 476 ms after. [Recorded comparison at 64c871b](docs/PROGRESS.md) |
| Click-to-first-presented-frame | Not measured |
| 144 Hz frame pacing on real hardware | Not measured |
| Linux, macOS, Firefox runtime | Not verified |

For local outcomes, run `node scripts/live/summarize-launch-data.js`. It groups planned launches by primary kind, failover and first-frame time, and counts no-frame cases by the first failed rung’s bounded reason and observed HTTP status. Missing observations stay unknown. Reused standby players contribute an outcome too. The host credits the strategy when the playlist entry identifies which rung rendered.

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

- **Requirements.** Node 18 or newer. There are no runtime npm dependencies; ESLint and its config packages are the only dev dependencies. Some tests need a Lua interpreter and skip themselves without one (set `LUA_BIN` to point at one).
- **Code standards.** Lua is held to 0 luacheck warnings and a 120 column limit.
- **Design tokens.** Colors and spacing come from [`shared/tokens.json`](shared/tokens.json). After editing it, run `npm run tokens:build`.
- **CI.** Runs on Windows, Ubuntu, and macOS: tokens, tests, ESLint, manifest lint, luacheck, installer syntax checks, and packaging.
- **Releases.** Tagged releases build `EnhancedMPV-Setup.exe`, the extension zip, the Firefox XPI, and `SHA256SUMS.txt`.

<details>
<summary><strong>Project layout</strong></summary>

| Path | What lives there |
|---|---|
| `browser-extension/` | MV3 extension: sniffer, scorer, popup, options, MAIN-world hooks |
| `native-host/` | Node native messaging host, stream planner, relay, resolve cache, `doctor.js`, and the test suite |
| `mpv-config/` | `mpv.conf`, `input.conf`, Lua scripts, shaders, sticker assets |
| `shared/` | `tokens.json`, the single source for colors and spacing |
| `installer/` | Inno Setup wizard sources and the onboarding page |
| `scripts/` | Installers, release build, token generator, scorer trainer, live checks |
| `docs/` | Design notes, measurements, platform notes, README media |

</details>

## Docs map

| Doc | What it covers |
|---|---|
| [`CHANGELOG.md`](CHANGELOG.md) | Every release, with the files and behavior each one touched |
| [`docs/platform-support.md`](docs/platform-support.md) | Browser and OS verification status, plus the manual Firefox test plan |
| [`docs/benchmarks.md`](docs/benchmarks.md) and [`docs/phase2-benchmarks.md`](docs/phase2-benchmarks.md) | Baselines, frame pacing, and governor results with their limits |
| [`docs/phase3-youtube.md`](docs/phase3-youtube.md) and [`docs/design-youtube.md`](docs/design-youtube.md) | The YouTube resolver design record and measurements. Written when a launch daemon existed; `resolve-cache.js` replaced it |
| [`docs/phase4-transport-relay.md`](docs/phase4-transport-relay.md) | Relay and transport behavior |
| [`docs/phase5-ui-tokens.md`](docs/phase5-ui-tokens.md) and [`docs/phase6-loader.md`](docs/phase6-loader.md) | Design tokens, telemetry, and the loader's measured cost |
| [`docs/phase7-security-portability.md`](docs/phase7-security-portability.md) and [`docs/phase8-verification.md`](docs/phase8-verification.md) | Security and portability review, and the verification run |
| [`docs/audit-addendum.md`](docs/audit-addendum.md) | The audit baseline, with VERIFIED, INFERRED, and UNKNOWN labels |

## Credits and license


MIT, see [LICENSE](LICENSE). This repo vendors configuration, glue, and the Anime4K shader files. [mpv](https://mpv.io), [ModernZ](https://github.com/Samillion/ModernZ), [thumbfast](https://github.com/po5/thumbfast), [mpv-sub-select](https://github.com/CogentRedTester/mpv-sub-select), [Anime4K](https://github.com/bloc97/Anime4K), and [yt-dlp](https://github.com/yt-dlp/yt-dlp) keep their own upstream licenses.

<br>

<img src="docs/media/palette.svg" alt="Design palette: alabaster, lime, cyan, coral, yellow, pink, cream on ink" width="100%" />
