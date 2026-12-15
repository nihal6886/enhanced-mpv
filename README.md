<div align="center">

<img src="docs/media/hero.svg" alt="Enhanced MPV: click a video in your browser and it plays in mpv with a real UI, auto subtitles, and stream failover" width="100%" />

[![Version](https://img.shields.io/badge/version-1.9.0-B6E548?style=flat-square&labelColor=141514)](https://github.com/nihal6886/enhanced-mpv/releases/latest)
[![CI](https://img.shields.io/github/actions/workflow/status/nihal6886/enhanced-mpv/ci.yml?branch=main&style=flat-square&label=CI&labelColor=141514)](https://github.com/nihal6886/enhanced-mpv/actions/workflows/ci.yml)
![Tests](https://img.shields.io/badge/tests-1,111%20passing-B6E548?style=flat-square&labelColor=141514)
![Runtime deps](https://img.shields.io/badge/runtime%20deps-0-56CBEF?style=flat-square&labelColor=141514)
[![License: MIT](https://img.shields.io/badge/license-MIT-EFF3F3?style=flat-square&labelColor=141514)](LICENSE)
![Manifest V3](https://img.shields.io/badge/extension-Manifest%20V3-EFF3F3?style=flat-square&labelColor=141514)
![Node](https://img.shields.io/badge/node-%E2%89%A518-EFF3F3?style=flat-square&labelColor=141514)
![Windows](https://img.shields.io/badge/Windows-primary-B6E548?style=flat-square&labelColor=141514)
![Linux and macOS](https://img.shields.io/badge/Linux%20%7C%20macOS-experimental-F6D649?style=flat-square&labelColor=141514)
![Browsers](https://img.shields.io/badge/Chrome%20%7C%20Brave%20%7C%20Edge%20%7C%20Firefox-EFF3F3?style=flat-square&labelColor=141514)

**Use it:** [**Quick start**](#60-second-quick-start) · [Keybinds and config](https://github.com/nihal6886/enhanced-mpv/wiki/Keybinds-and-Configuration) · [Troubleshooting](https://github.com/nihal6886/enhanced-mpv/wiki/Troubleshooting-and-Telemetry)<br>
**Understand it:** [Capabilities](#core-capabilities) · [Architecture](https://github.com/nihal6886/enhanced-mpv/wiki/Architecture-and-Routing) · [Measured vs. unverified](#measured-vs-unverified) · [Changelog](CHANGELOG.md)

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
      <sub>Popup walkthrough · Play takes over, Queue keeps the tab playing</sub>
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

Browsers are great at finding video and bad at playing it. mpv is the reverse. **Enhanced MPV connects the two.** One click sends the video in your tab to mpv with the right headers, cookies, paired audio, matching subtitles and a failover plan, so you get a real player without copying a URL.

It wraps stock [mpv](https://mpv.io) with a Manifest V3 extension, a small Node native host, and a curated Lua config. mpv is never forked or rebuilt, so every layer upgrades on its own.

## 60-second quick start

### 1. Install

#### Windows: Smart Web Installer (recommended)

Download `EnhancedMPV-Setup.exe` from the [latest release](https://github.com/nihal6886/enhanced-mpv/releases/latest) and run it. It installs the compiled native host, the mpv config and the extension, resolves `mpv` and `yt-dlp` through `winget` (with a direct GitHub release fallback), and registers Chrome, Chromium, Edge, Brave and Firefox.

#### Windows: PowerShell one-liner

Runs in memory, so there is no `.exe` for SmartScreen to block:

```powershell
irm https://raw.githubusercontent.com/nihal6886/enhanced-mpv/main/scripts/install.ps1 | iex
```

<details>
<summary>Verify the download first</summary>

<br>

Download `install.ps1` and `SHA256SUMS.txt` from the same release, then run:

```powershell
scripts\verify-sha256.ps1 -Path .\install.ps1 -Sums .\SHA256SUMS.txt
```

The same verifier works for the setup `.exe`, the extension zip and the Firefox XPI.

</details>

#### Linux and macOS (experimental)

```bash
chmod +x scripts/install.sh native-host/host.sh
./scripts/install.sh
```

The script is syntax checked in CI but has not been run end to end on Linux or macOS. See [platform support](docs/platform-support.md).

### 2. Load the extension

Open `chrome://extensions` (or `brave://extensions`, `edge://extensions`), turn on **Developer mode**, click **Load unpacked**, and select the `browser-extension` folder. On Windows the installer's onboarding page shows the exact path.

### 3. Check it, then launch

```bash
node native-host/doctor.js
```

Open any page with a video and press <kbd>Alt</kbd>+<kbd>M</kbd>, or click the extension icon and choose **Launch in Enhanced MPV**.

| Action | How |
|---|---|
| Launch the page's video | Popup **Launch in Enhanced MPV**, or <kbd>Alt</kbd>+<kbd>M</kbd> |
| Return playback to browser | <kbd>Ctrl</kbd>+<kbd>Alt</kbd>+<kbd>B</kbd> in a frame-owned mpv window |
| Queue without leaving the tab | Popup **Queue in MPV**. The tab keeps playing and mpv appends to a reusable player |
| Play a specific link | Right-click it, **Play Link in Enhanced MPV** |
| A stream will not play | Popup **Copy mpv CLI command**, or **Fallback via yt-dlp** |

Good to know:

- <kbd>Alt</kbd>+<kbd>M</kbd> is a normal browser extension shortcut. Remap it on your browser's extension shortcuts page if it conflicts.
- With prewarming on, the host can start a hidden idle mpv before you click. Playback only begins on launch.
- Supported extractor pages are also pre-resolved in the background: keyed per page (the video id on YouTube, a stable `u_<40hex>` hash elsewhere), joining a run that is already in flight and cancelled when the tab navigates or closes. A warm click opens that result in about 0.6 s (measured 595-1100 ms in Brave); a missing or expired entry falls back to the normal cold plan.
- Launch requests browser takeover. On rescan the popup keeps the selected video, subtitle and keyboard focus.

## Core capabilities

<img src="docs/images/playback-flow.svg" alt="Play requests browser takeover. A planned launch selects streams and loads the titled playlist in mpv. Queue leaves the tab playing." width="100%" />

| **1,111** | **0** | **3 + 2** | **400 ms** | **5** |
|:---:|:---:|:---:|:---:|:---:|
| automated tests | runtime npm dependencies | max video and audio probe slots | default split-audio probe grace | browsers (Firefox is experimental) |

| Capability | What it does |
|---|---|
| **Frame-owned handoff & `Ctrl+Alt+B` return** | Transfers live playback rate, position, and mute state only after mpv renders moving video, pauses/mutes the browser element promptly (including MSE producers and players inside closed shadow roots, addressed frame 0 first), reveals at the first ready frame when the page already stopped instead of waiting on a live alignment, and lets <kbd>Ctrl</kbd>+<kbd>Alt</kbd>+<kbd>B</kbd> return playback to the originating `<video>` |
| **Thompson sampling** | Ranks four playback strategies per host (synthesized master, IPC audio add, direct primary, yt-dlp page rung) with discounted Gaussian Thompson sampling. Each attempted rung is credited on its own outcome, and a CDN and player archetype prior covers cold starts. Only hostnames and two numbers per strategy are stored |
| **Universal Title** | Carries the title of the media you picked, per frame and route, into mpv. It comes from the player element, Media Session, page metadata or the document title. The loader scopes it to the playlist entry and restores the window title afterward |
| **Split-HLS, MSE & 403 failover** | Pairs video-only and audio-only tracks, pipelines startup, relays protected or custom non-DRM MSE streams through an authenticated `127.0.0.1` relay with instant byte-level HLS/binary classification (`sendRelayBody`), and fails over pre-first-frame HTTP 403 errors via page extraction and `yt-dlp` |
| **Subtitle & live-frame caption recovery** | Captures late subtitles after launch, retries a throttled (`429`) or empty caption reply with a bounded backoff and fetches YouTube `/api/timedtext` tracks one at a time, reuses cue text it already fetched in the same session, reads timed cues from `blob:` or live frame tracks when native downloads fail (up to 256 KiB inline WebVTT), and covers other media via local scan, OpenSubtitles hash lookup, and candidate scoring |
| **ModernZ, HiDPI window fit & 144 Hz loader** | ModernZ controls, thumbfast previews, HiDPI-aware `window-fit.lua`, direct reveal on synchronized live handoffs, and the Paper & Ink loader for paused, cold, and subsequent entries (60 to 144 Hz; real-hardware pacing is not measured, see below) |

Streams are scored against what the tab is actually playing, gated for DRM, ads, segments and expired signed URLs, then probed before they get a vote. The full gates, weights and sequence diagrams are on the [Architecture and Routing](https://github.com/nihal6886/enhanced-mpv/wiki/Architecture-and-Routing) wiki page.

### Negotiated sessions (bridge v2)

Bridge V2 is **opt-in** in 1.9.0 (`BRIDGE_V2_DEFAULT = false`). There is no Options toggle in this release. To enable V2, open the Enhanced MPV Options page, open DevTools for that page, and run this in the Console. It sets `extension.bridgeV2 = true` in the browser's synced extension settings and preserves your other settings.

```js
{
  const { extension = {} } = await chrome.storage.sync.get("extension");
  extension.bridgeV2 = true;
  await chrome.storage.sync.set({ extension });
}
```

The setting applies to the next launch. **To roll back**, run the same block with `extension.bridgeV2 = false;`. This setting lives in the extension, separate from the native host's `config.json`.

When enabled, each launch first tries one versioned native session: the extension says hello and the host answers with the features it supports (launch events and milestone traces, checked MSE relay transport and append flow control, readiness gating, continuous player-state mirroring, acknowledged pause/seek/rate/volume/mute and audio/caption/quality controls, an in-memory resolver lease for extractor pages, an optional primed idle player, and the reversible browser return). Exactly one plan may claim a negotiated port; a second claim is refused.

V1 is the default launch path in 1.9.0. The extension uses it when the setting is off or absent, or when an older host cannot negotiate V2. If a negotiated control, track switch or return fails, the extension reports the failure without retrying the action through V1.

Permissions, briefly: `nativeMessaging` talks to the installed host; `webRequest` observes media responses so signed playlist URLs and their headers can be captured; `scripting` plus the content scripts read the playing element in its exact frame (including closed shadow roots and subframes); `tabs`/`activeTab` identify the launching tab; `cookies` is read only for the play origin, scoped per candidate, and cookie values are never written to disk or logs; `storage` keeps settings and a five-field last-launch summary (`at`, `tabId`, `ok`, `code`, `stage` — no URLs, headers or media); the copyable launch command lives only in worker memory for 60 seconds. Trace and log output use fixed stage/code vocabularies and strip URL query strings, header values and relay paths.

While a negotiated session is playing, the popup section replaces the picker with live controls (seek, pause, rate, volume, mute, audio/caption/quality, return) fed by the host state mirror; <kbd>Alt</kbd>+<kbd>M</kbd> launches the active video and <kbd>Ctrl</kbd>+<kbd>Alt</kbd>+<kbd>B</kbd> returns playback to the browser element.

## Measured vs. unverified

Measurements come from repository verification runs. Host playback events and physical screen presentation have different timing boundaries, so the two lists stay separate.

| Claim | Status |
|---|---|
| Local fixtures (progressive, muxed HLS, split HLS) reach `playback-restart` with no errors, audio within 20 ms at first sample | **Measured** with `vo=null` ([phase 8](docs/phase8-verification.md)) |
| Loader cost of about 0.2 ms mean per tick | **Measured** in a historical instrumented run with null output, excludes GPU work ([phase 6](docs/phase6-loader.md)) |
| Duplicate split-HLS variant reads dropped from two to one. Host first-frame medians were 468 ms before and 476 ms after, five local runs per revision | **Measured** offline comparison at 64c871b |
| Warm YouTube click on a pre-resolved entry (first frame, Brave on Windows) | **Measured** in live runs: 595, 598, 640 and 1100 ms, against 8923 ms for the same page on a cold ladder |
| Bridge v2 (opt-in) worker reveal on local fixtures, headless null-output proxy | **Measured, partial** in the 1.9.0 qualification run: QA 5-trial p95 573 ms (HLS cold), 438 ms (HLS repeat), 516 ms (HLS primed); builder partial 30-trial primed p95 256 ms (direct), 435 ms (HLS), 350 ms (split). Full table, failures and missing fields in [`docs/playback-verification.md`](docs/playback-verification.md) |
| MSE relay first frame on the local fixture | **Measured**: p50 about 5040 ms cold and 5034 ms repeat (QA, 5 trials); no revealed acknowledgement is emitted on this route |
| 30-trial default-promotion qualification for bridge v2 | **Not measured — deferred**: instrumentation repairs (independent host stages, verified priming, retained repeat session, substitute revealed measurement for dash/MSE/deep) and 30 eligible trials per gated cell are owed before any default flip |
| Click-to-first-presented-frame | **Not measured** |
| 144 Hz frame pacing on real hardware | **Not measured** |
| Linux, macOS and Firefox runtime | **Not verified** |

For your own outcomes, run `node scripts/live/summarize-launch-data.js`. `node scripts/benchmark-launch.js --runs=25` measures mock transport dispatch only and is not a launch-latency benchmark. The audit baseline in [`docs/audit-addendum.md`](docs/audit-addendum.md) labels every claim VERIFIED, INFERRED or UNKNOWN.

### Platform status

| Platform | Status |
|---|---|
| Windows | Primary target. The installer, one-liner, window chrome and icon stamping are Windows-only |
| Linux, macOS | Installer script and Unix IPC path exist, and CI runs tests and lint on both. Runtime is not verified end to end |
| Chrome, Chromium, Edge, Brave | Supported |
| Firefox | Packaged as an XPI, but service-worker lifetime, `extraHeaders` and MAIN-world scripts are unverified. Treat it as experimental |

Details and the manual Firefox test plan are in [`docs/platform-support.md`](docs/platform-support.md).

## Documentation

The reference material lives in the [GitHub Wiki](https://github.com/nihal6886/enhanced-mpv/wiki).

| Page | What is in it |
|---|---|
| [Home](https://github.com/nihal6886/enhanced-mpv/wiki/Home) | Index, project layout, development commands and repo docs map |
| [Architecture and Routing](https://github.com/nihal6886/enhanced-mpv/wiki/Architecture-and-Routing) | Four layers, click-to-first-frame sequence, scorer gates and weights, Thompson sampling, Universal Title, MSE and HLS failover |
| [Keybinds and Configuration](https://github.com/nihal6886/enhanced-mpv/wiki/Keybinds-and-Configuration) | Every keybind, every `config.json` key and default, profiles, Anime4K presets |
| [Troubleshooting and Telemetry](https://github.com/nihal6886/enhanced-mpv/wiki/Troubleshooting-and-Telemetry) | `doctor.js`, `last-launch.log`, launch summaries, the <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>D</kbd> HUD, symptoms and fixes, uninstall |

In the repo: [`CHANGELOG.md`](CHANGELOG.md) for every release, and [`docs/`](docs) for design notes and measurement write-ups.

## Credits and palette

MIT, see [LICENSE](LICENSE), which also lists every third-party component and its license.

Bundled here, with upstream license headers kept: [ModernZ](https://github.com/Samillion/ModernZ) v0.3.3 and its `modernz-icons.ttf` (LGPL-2.1-or-later), [thumbfast](https://github.com/po5/thumbfast) (MPL-2.0), [mpv-sub-select](https://github.com/CogentRedTester/mpv-sub-select) (MIT) and the [Anime4K](https://github.com/bloc97/Anime4K) v4.0 shaders (MIT).

Downloaded from official releases at install time, never bundled: [mpv](https://mpv.io) (GPL-2.0-or-later, with parts under LGPL-2.1-or-later, from [shinchiro/mpv-winbuild-cmake](https://github.com/shinchiro/mpv-winbuild-cmake)), [yt-dlp](https://github.com/yt-dlp/yt-dlp) (Unlicense), and the optional FFmpeg (LGPL/GPL per build), 7-Zip `7za` (LGPL-2.1-or-later) and [rcedit](https://github.com/electron/rcedit) (MIT) helpers. uosc is not used.

Every surface draws from one file, [`shared/tokens.json`](shared/tokens.json), and CI fails if the generated CSS, Lua, HTML and installer values drift.

<img src="docs/media/palette.svg" alt="Design palette: canvas, card, ink, lime, cyan, yellow, coral, pink and cream" width="100%" />
