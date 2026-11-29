\# Stream intelligence: design spec

Goal: on any site, pick the stream that is actually playing in the tab, verify it works in mpv, and start it fast. Cards name the sections to read; do not read the rest.



\## 1. Principles

\- Evidence over URL patterns: what the page is really playing beats what merely looks like a video URL.

\- Cheap first: static score for every candidate, network probes only for the top 3.

\- Explainable: every candidate carries a score and reasons\[]; diagnostics can print them.

\- Fail forward: a ranked fallback ladder tried automatically, never a dead end.

\- Secrets: Cookie, Authorization and tokens live only in memory (chrome.storage.session, host process memory). Never written to disk, logs or diagnostics (names only).



\## 2. Capture (extension: background.js, content.js, media-hook.js)

Per tab and frame, store in chrome.storage.session (cap 50 candidates per tab, drop oldest):

\- webRequest.onSendHeaders with requestHeaders and extraHeaders: URL, frameId, initiator, the exact headers the browser sent (Referer, Origin, Cookie, User-Agent, Range), timestamp.

\- webRequest.onHeadersReceived: status, Content-Type, Content-Length, Content-Range, Accept-Ranges.

\- Classify by content type and URL shape, not extension alone: HLS (mpegurl, .m3u8, format=m3u8, master or playlist paths), DASH (dash+xml, .mpd), progressive (video/mp4, video/webm, video/x-matroska, .mp4 .webm .mkv .mov, Accept-Ranges), subtitles (.vtt .srt .ass, text/vtt), audio-only (audio/\*, .m4a .aac).

\- Segment inference: numbered files (seg-12.ts, chunk\_00012.m4s, frag-3.mp4), small ranged responses, 3 or more siblings in one directory within 30 s. Record as segment evidence for the directory, NOT as a candidate. Use it to mark the owning manifest as actively playing, and to infer the manifest URL when it was missed.

\- Ignore: segments, thumbnails and sprites, tracker hosts, data: URLs, and tiny media (under 1 MB or under 10 s) unless it is the page's only video. A blob: URL means MSE: the real stream is the manifest requests.

\- Page DOM (content script), every <video>: currentSrc, src, <source>, <track> (kind, srclang, src, mode), duration, currentTime, paused, muted, playbackRate, videoWidth, videoHeight, visible ratio (IntersectionObserver). JSON-LD and og:video as low-weight hints only.

\- MAIN-world hook (media-hook.js): wrap fetch and XMLHttpRequest.open to log media-looking URLs with frame context; flag MediaSource and URL.createObjectURL use. Never alter playback.



\## 3. Now-playing model (content script, attached to every hint and launch)

activeVideo = the playing video with the highest (visible area x unmuted x recent user interaction); else the largest visible one; else none.

nowPlaying = { frameUrl, currentTime, duration, paused, videoWidth, videoHeight, playbackRate, muted, isLive, decoded-bytes growth over 2 s (webkitVideoDecodedByteCount), audioLang, subLang (textTracks showing) }.

Playing evidence for a candidate = segment or range requests under its base path in the last 10 s, in the active video's frame, while currentTime advanced.



\## 4. Scorer (pure module, shared by extension and Node tests; golden-tested)

scoreCandidates(candidates, nowPlaying, prefs, siteMemory) returns ranked \[{id, score, gated, reasons\[]}].

Gates (excluded with a reason): blob: or data:; DRM (section 5); HTML or error response; probe 4xx; expired signed URL (expire, exp or e parameter in the past); known ad or tracker host; duration under 20% of the page video when the page video is VOD and over 60 s (ad or preview); unsupported container (Smooth Streaming .ism).

Weights (starting values in ONE config object; tune from diagnostics):

\- Playing evidence: +60. Candidate seen in the active video's frame: +10.

\- Variant resolution within one rung of videoWidth x videoHeight: +20. Duration within 2% of the page video: +15.

\- Type: HLS master +20, DASH +15, HLS media +12, mp4 +10, webm or mkv +6, audio-only -40 when a video exists.

\- Probe verified playable: +40, plus +10 if time to first byte is under 300 ms. Probe not run: 0, never negative.

\- Browser's real headers captured (Referer, Origin, Cookie): +10.

\- Recency: +10 decaying to 0 over 60 s (tie-breaker only).

\- Penalties: failed earlier in this tab -50 (decays after 5 min); live-only on a VOD page -15; bandwidth under 300 kbps -20; needs auth headers that were not captured -30.

\- Site memory (section 7): -10 to +20.

Quality is chosen separately: the variant matching prefs.maxHeight and the current resolution; higher only if a bandwidth probe supports it.

Fallback ladder = ranked non-gated candidates (max 4), then the page URL through yt-dlp as the last rung.



\## 5. Host planning (native-host, thin host)

Input: PlaybackIntent (section 6). Output: Plan { primary, fallbacks\[], mpvOptions, subs\[], audioFiles\[] }.

\- Re-validate the top 3 concurrently using the browser's captured headers (never the tab URL as Referer): HEAD or Range 0-1023. Accept 200 or 206 and check the magic: HLS starts with #EXTM3U, DASH contains <MPD, mp4 has ftyp at byte 4. 1500 ms timeout each. First valid wins unless a later valid candidate scores more than 15 higher within a 300 ms grace.

\- Parse HLS masters (BANDWIDTH, RESOLUTION, CODECS, audio and subtitle groups) and media playlists (total duration, EXT-X-KEY, DISCONTINUITY count).

\- DRM gate: EXT-X-KEY with KEYFORMAT com.apple.streamingkeydelivery or SAMPLE-AES with a non-identity KEYFORMAT; DASH ContentProtection for Widevine or PlayReady. Return the reason "DRM protected" to the UI. AES-128 is fine.

\- When the user's current quality is known, pass that variant's media playlist URL directly. Otherwise pass the master.

\- mpv options: captured headers, start = currentTime for VOD (none for live), subtitles from <track> and sniffed .vtt or .srt, preferred audio language.

\- Build the ladder as an mpv playlist with per-entry options so a failed entry advances inside mpv with no extension round trip. A Lua handler restores start = last time-pos on advance. Verify the loadfile append and per-entry option syntax on the installed mpv version.



\## 6. Protocol v2 (extension <-> host <-> mpv)

\- Versioned JSON, validated and sanitized in native-host. Unknown fields dropped.

\- hint { v, tabId, pageUrl, candidates\[] (url, kind, headers, frameId, evidence, staticScore), nowPlaying }: debounced 500 ms, triggers prepare (section 8). No reply.

\- launch { v, intent, prefs }: opens a chrome.runtime.connectNative port for that launch. The host process lives only while mpv runs.

\- Host events on the port: planned { primary, fallbackCount, reasons }, started, first-frame { ms }, failover { from, to, reason }, failed { reason, code }, quality { height, bitrate }, ended. The popup shows planned, first-frame and failover live; the telemetry strip reads from these.

\- Player to extension: Lua script-messages (quality change, next source) travel through the host port.

\- No persistent process between launches.



\## 7. Learning (optional, local only)

Per registrable domain in chrome.storage.local: signature of the winning candidate (kind, host class, path template with digits as #, query parameter names only), success EMA, last used. Expire after 30 days, cap 200 domains. Never store URLs, tokens or cookies.



\## 8. Acceleration

\- Register webRequest listeners at the top level so a sleeping service worker wakes for them.

\- prepare: on hint (and on hover or popup open), a short-lived detached host worker probes the top 3 and parses playlists. Result cached 60 s. Headers stay in the worker's memory. On disk keep only non-secret fields (URL hash, kind, variants, verdict, expiry).

\- Click with a fresh prepare: decision in under 50 ms, then spawn mpv. Without it: a 400 ms probe-race budget.

\- YouTube and other sites yt-dlp handles by name use the resolve-cache (Card 3a). The page URL is a ladder rung, not a competitor to sniffed streams, unless sniffing found nothing.



\## 9. Testing without live sites

\- Local fixture server on 127.0.0.1 (several ports as different origins): HLS master and media with a Referer check; mp4 with Range; an iframe-embedded player (Referer is the iframe origin); an ad or preview manifest beside the main one; a Widevine DASH manifest; an expired-token 403; an hls.js page using blob: MSE; segment-only evidence with the manifest missed; two videos on one page.

\- Golden scorer tests: fixed candidates and nowPlaying, expected order and reasons.

\- Live mpv checks with the existing harness: first frame, audio, avsync <= 0.05 s, failover time.

\- Diagnostics: a popup button "Copy diagnostics" outputs redacted JSON (candidates, scores, reasons, probe verdicts, outcome, timings).



\## 10. Known limits (say so in the UI)

DRM, single-use or IP-bound tokens, WebRTC, per-request signed segments with no manifest. Report the reason, then fall back to yt-dlp page extraction.

