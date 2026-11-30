# Systemic Audit — enhanced-mpv 1.3.0

Read-only audit of `browser-extension/`, `native-host/`, `mpv-config/`, `scripts/`, `installer/`
and the test/CI harness. No code was changed.

Claim tags: **VERIFIED** = reproduced or read directly in code; **INFERRED** = code path is
provable but the live condition was not replayed; **UNKNOWN** = needs the maintainer's machine.

Evidence actually taken in this pass:

| Check | Result |
| --- | --- |
| `npm test` | 289 pass / 0 fail, 36 suites, 5.3 s (VERIFIED) |
| mpv 0.42.0 planned-launch replay against a local header-echo server | **two `Referer` headers on the wire** for master, variant and segment (VERIFIED, `tmp` harness) |
| mpv 0.42.0 HLS replay for the reported log lines | `[curl] HTTP error 404` then `[curl] transfer failed: Failed writing received data to disk/application` then `finished playback, loading failed (reason 4)` (VERIFIED) |
| Real `stream-controller.lua` ladder replay (`loadfile replace` + 2× `append`) | `failover 0→1` at 11 ms with `reason:"loading failed"`, then `1→2` at 102 ms (VERIFIED) |
| Segment re-request after the first body read | second request had **no `Referer`** even though the first had it (VERIFIED in the same replay) |

---

## 1. Focus Card: Active Live Failure Analysis

### 1.1 Why `hls.shegu.net/*/*/*/*.m3u8` 403s in mpv but plays in Brave

**Two independent defects are stacked; either alone is enough to 403.**

**(a) The planned launch sends a malformed header set — duplicate `Referer`.** VERIFIED.

The extension sends the same header values twice, in two shapes, in one payload:

```js
// browser-extension/background.js:2437-2445
headers,                                              // {Referer, Origin, Cookie, User-Agent, ...}
referer: requestHeaders.referer || pageUrl,
userAgent: requestHeaders.userAgent || ... ,
cookies: requestHeaders.cookie || cookies,
```

`sanitizer.headerFields()` then emits the scalar form *and* every entry of `headers`, with no
dedupe:

```js
// native-host/sanitizer.js:67-81
if (ua)      parts.push("User-Agent: " + ua);
if (referer) parts.push("Referer: " + referer);
if (cookies) parts.push("Cookie: " + cookies);
for (const [k, v] of Object.entries(extra)) parts.push(key + ": " + sanitizeHeaderValue(v));
```

Both consumers consume that duplicated list:

* thin path — `resolve-cache.js:412-415` (`headerFields(headersPayload)`) where `launchThin`
  passes the whole message (`resolve-cache.js:1012`), and `mpv-launcher.js:293-300`
  (`--http-header-fields`);
* planned path — `index.js:697-722` adds a *global* `--referrer=`/`--user-agent=` from
  `planHeaderFlags` (`index.js:668-681`) **and** the per-file `http-header-fields`
  (`index.js:598-626`).

Measured with mpv 0.42 against a header-echo server using the planned flag set: `Referer`
arrives as `["https://site.example/watch/123","https://site.example/watch/123"]` on
`/master.m3u8`, on the nested `/variant.m3u8` **and** on `/seg.ts`. `User-Agent` collapses to one
value (ffmpeg's `user_agent` AVOption overwrites the raw header), which is why the defect looks
intermittent: only `Referer` (and `Cookie`/`Origin` when a redirect or a second rung changes the
origin) is duplicated. Node's `fetch` in `stream-plan.probeCandidate` (`stream-plan.js:302-350`)
uses a plain map and therefore sends exactly one `Referer` — this is the probe/mpv divergence the
Focus Card asks for. Brave sends one frame-accurate request; mpv sends a different byte stream.

The two `Referer` values are *not* always equal. `planHeaderFlags` is computed from the
**primary** entry only (`index.js:722`), then applied globally to the whole process, while each
rung's per-file list carries its own `Referer` (`index.js:622-623`). On failover to rung 1 the
request carries the primary's origin as `--referrer` **and** rung 1's own `Referer` — two
different values in one request. Strict CDNs/WAFs answer 403 for that (INFERRED for shegu
specifically; VERIFIED that two headers are sent).

**(b) A probe success is not evidence that mpv will succeed.** VERIFIED as a design gap.

`probeCandidate` (`stream-plan.js:302`) does `fetch(url, {headers})`; mpv gets
`--demuxer-lavf-o-append=allowed_extensions=ALL`, a global `--referrer`, an extra
`--http-header-fields`, `Range: bytes=0-` behaviour of its own, and mpv.conf's
`ytdl=yes`/`hls-bitrate` defaults. Nothing in the plan compares what was probed with what mpv
will emit (`index.js:697-722`), so `ok:true` from Node is promoted to a rung regardless.

**(c) `status: null` in the diagnostics is the tell that the candidate was scored from a request,
not a response.** VERIFIED.

`onBeforeRequest` adds a candidate with no `response` object
(`background.js:1814-1822` → `addVideo`), and diagnostics read
`status: Number.isFinite(Number(response.status)) ? ... : null`
(`background.js:578-588`). A candidate that is added by `onBeforeRequest`, or restored from
`chrome.storage.session` (`background.js:333-350`), or added from `pageResources`
(`background.js:1931-1937`) keeps `status:null` forever if `onHeadersReceived` never upgrades the
same URL. `score: 3732` is then a *static/legacy* score (`background.js:1296-1306`,
`staticScore: Number(candidate.score)` at `background.js:2534`) computed without any server
verdict, and it can outrank a genuinely playable candidate. The 3732 rung is "best guess", not
"verified".

**Fix direction:** one header model, one builder. Keep only HTTP-name headers in
`candidate.headers`; delete the scalar `referer`/`userAgent`/`cookies` fan-out and the
`headerFields` merge. Probe with the *exact* header list the launcher will pass
(`joinHeaderFields(headerFields(entry))`), including any global promotion, and compare the
resulting header names before ranking.

### 1.2 Why `failover (from: 0, to: 1, reason: "loading failed")` fires, and what rung 1 is

`[curl] HTTP error 403` + `Failed writing received data to disk/application` is **not** a disk
failure. Reproduced against a local 404: mpv prints

```
[curl] HTTP error 404
[curl] transfer failed: Failed writing received data to disk/application
Failed to open http://127.0.0.1:8793/bad.m3u8.
[cplayer] finished playback, loading failed (reason 4)
```

`reason 4` is `MPV_END_FILE_REASON_ERROR`, and `reason.error` is the string `"loading failed"`.
That string is forwarded verbatim by the ladder block:

```lua
-- mpv-config/scripts/stream-controller.lua:609-630
local from = ladder.entry
if from < 0 and type(reason.playlist_entry_id) == "number" ... then from = reason.playlist_entry_id - 1 end
local has_next = from >= 0 and from + 1 < count
local failed = reason.error or reason.file_error or reason.reason == "error" or ladder.pos < 1
...
emit_host_event("failover", { from = from, to = from + 1, reason = tostring(reason.file_error or reason.error or ...), ... })
```

Measured with the host's exact sequence (`replace` + two `append`s, per-file options,
`ENHANCED_MPV_LADDER=1`): the 404 on rung 0 produces `failover {from:0,to:1,reason:"loading
failed"}` 11 ms after the load. It is therefore **not premature in time** — it is the correct
reaction to rung 0 being rejected. It is premature in *content*, for four reasons:

1. **Rung 1 is the same stream, retried as a different kind.** `buildPlan` deliberately inserts
   the raw captured master behind the picked variant (`stream-plan.js:655-671`), with the same
   `headers`. Rung 0 = variant URI synthesized by `new URL(...)` from the master
   (`stream-plan.js:191-203`, `402-415`); rung 1 = the master exactly as captured. mpv then picks
   its own variant. So `0→1` is "our URL rewrite failed, the untouched URL worked" — the event
   describes an internal URL-mutation failure as a CDN failover. That is why the ladder "works"
   in the lab and looks broken live.
2. **`from` comes from two different counters.** `ladder.entry` is incremented on **every**
   `file-loaded` (`stream-controller.lua:631-639`), while the fallback path uses mpv's
   `playlist_entry_id`. A reload/redirect of one entry increments `ladder.entry` twice, so later
   events report a lower `from` than reality. Because the host dedupes failovers by `to`
   (`index.js:1081-1094`), a repeated `to:1` is silently dropped and `lastProgressAt` is not
   updated (`index.js:1091`) — the host then believes the ladder is idle.
3. **`failed` is true whenever `time-pos < 1`.** A user who stops playback in the first second, or
   an audio-only/first-frame-slow stream, is reported as a failover and **advances the playlist**.
   Measured: a normal end of an entry whose segment failed emitted
   `failover {from:1,to:2,reason:"redirect"}` — the reason string is mpv's end-reason, not an
   error, yet it was counted as a failure because `ladder.pos` was 0.
4. **The planned session never fails over to the page.** Only `hls-video-only` winners get a
   `page` rung (`stream-plan.js:679-699`). A 403 on a normal `hls-master` ladder has no yt-dlp
   rung, which is why the next step is the host's 20 s no-frame timeout → thin fallback
   (`index.js:1227-1290`) rather than a fast recovery.

Also note that in ladder mode the legacy handlers are still registered
(`stream-controller.lua:342-436`): a second `file-loaded`/`end-file` pair runs on every launch,
`arm_failover()` is a no-op there (`stream-controller.lua:93-96`) but the legacy handler still
mutates `loading_state` and emits `script-message` traffic. Two state machines, one process.

### 1.3 Why `pid 6680` (blank window) outlives `pid 6716` and `ended`

Three facts make this possible; together they are the mechanism.

1. **Planned players are never recorded anywhere durable.** `writePlayerState` is called only
   inside `launchThin` (`index.js:467`, `index.js:510`). `launchPlanned` spawns mpv
   (`index.js:1042-1050`) and keeps the pid only in a local variable. There is no
   `player.json` entry, no `mpv.pid`, and no unique-pipe registry for a planned player, so after
   the host process exits nothing can find 6680 again.
2. **`ended` can be about a different process than the window on screen.**
   `finishThinFallback` waits for the *fallback* pid and then emits `ended`
   (`index.js:961-966`, `index.js:824-833`). 6716 is exactly that detached fallback
   (`launchThin` with `noReuse:true`, `index.js:959-960` → `spawn(..., {detached:true, stdio:"ignore"})`,
   `index.js:490-497`), and it overwrites `player.json` at `index.js:510`. When 6716 exits, the
   extension gets `ended` — while 6680 was never waited on by anyone.
3. **A planned player is designed to survive.** `--force-window=immediate` + `--idle=yes`
   (`index.js:697-704`) means mpv keeps a visible window at idle forever; the only thing that
   closes it is the host's own poll (`index.js:1193-1218`) or `retirePlannedChild`
   (`index.js:938-944`). That timer is `unref`'d and the poll only quits when it observes idle
   **and** 1.5 s of no progress; if the host exits first (port disconnect, MV3 worker death,
   host crash, extension's 8 s port timeout at `background.js:2823-2826` followed by
   `nativeSend(thin)`) the child is reparented and stays on screen with no owner.

`retirePlannedChild` also cannot be relied on: it calls `child.kill()` and waits at most 1.5 s
(`PLAN_RETIRE_TIMEOUT_MS`, `index.js:559`) without checking liveness or using `taskkill /T`, while
the thin path's `closeHiddenPlayer` does both (`index.js:354-375`). If `kill()` does not take
(EPERM, wrapper executable, Job object quirk) the function proceeds to spawn the replacement
anyway — by construction the orphan scenario of the trace (INFERRED for pid ordering; VERIFIED
for "no durable record + detached fallback + idle window").

**Fix direction:** planned players must be first-class: write them to the same
`player.json`/pipe registry as thin players, key them by `(pid, pipe, pageUrl, startedAt)`, and
have every new launch retire *all* recorded live players it did not create, with `taskkill /T`
and a liveness assertion. Give the planned player `--idle=no` (it already has `--keep-open`
semantics elsewhere) so the window cannot outlive the session.

---

## 2. Executive Diagnosis

The regressions are not independent bugs. They come from **five missing single sources of truth**,
each of which was papered over with a local fallback:

1. **Header truth.** Headers exist as `{headers}` *and* `{referer,userAgent,cookies}` from the
   extension (`background.js:2437-2445`), and every consumer merges them differently
   (`sanitizer.js:67`, `resolve-cache.js:412`, `index.js:598`, `index.js:668`,
   `mpv-launcher.js:298`). Each new CDN fixes one path and breaks another.
2. **Player truth.** Three registries coexist: `~/.enhanced-mpv/player.json`
   (`index.js:263-305`), `~/.enhanced-mpv/mpv.pid` (`mpv-launcher.js:406-458`), and the single
   named pipe `\\.\pipe\enhanced-mpv-socket` (`config.js:96-105`, used by `buildArgs` at
   `mpv-launcher.js:276` and `fastDispatch` at `mpv-launcher.js:1229`). A launch made by one
   stack is invisible to the other, so "one player at a time" holds only inside a stack.
3. **Plan truth.** The same click produces three different ladders: `buildPlan` (probe),
   `planFromPrepared` (cache, `prepare-cache.js:151-200`), and the explicit `msg.ladder`
   (`protocol.js:167-186`, which *strips* `sourceUrl`, `audioFiles`, `subs` and `effectiveUrl`).
   `planFromPrepared` always returns `subs: []` and `audioFiles: []` and uses the raw master as
   rung 0, while `buildPlan` picks a variant, appends the master as rung 1 and pairs split audio
   (`stream-plan.js:655-698`). A warm cache therefore silently disables subtitles and split audio
   and changes which URL is tried first — the 403 appears or disappears depending on whether a
   prepare worker ran.
4. **Failure truth.** Four independent failure detectors race: the Lua ladder marker
   (`stream-controller.lua:584-645`), the host's `playlist-pos` poll (`index.js:1193-1204`), the
   host's 20 s no-frame deadline (`index.js:1227-1252`), and the extension's 8 s port timeout
   (`background.js:2823-2826`). They do not share a clock or an id, and they dedupe with
   different keys (`to` at `index.js:1084`, the `state` patch at `background.js:2669-2700`), so events are
   dropped as duplicates in one layer and double-counted in another.
5. **Config truth.** Defaults live in `native-host/config.js:23-64` *and* in
   `native-host/default-config.json`; `mpv.conf` ships its own `ytdl=yes`, `ytdl-format`,
   `hls-bitrate` and script list (`mpv-config/mpv.conf:58-73`, `125-127`) that the CLI then
   partially overrides. `mpv-options.js:26-31` already carries a "legacy values shipped by older
installs" table — an admission that installed and expected config drift has no migration path.

The pattern: a fix lands on one path, the other paths keep the old behaviour, the live test hits
the other path, and the bug "comes back". This is why 289 green unit tests do not move the
needle: they assert each path in isolation.

---

## 3. All Discovered Issues

### Critical

| # | Issue | Evidence | Mechanism |
| --- | --- | --- | --- |
| C1 | Planned and thin launches emit duplicate `Referer` (and diverging header sets), so probe success ≠ mpv success | `background.js:2437-2445`; `sanitizer.js:67-81`; `resolve-cache.js:412-415`; `index.js:598-626`, `668-681` | Same value sent as scalar and as raw header; verified on the wire for master, variant and segment |
| C2 | Planned players have no durable identity; `ended` can refer to a different process than the visible window | `index.js:938-944`, `959-966`, `824-833`, `1047-1056`; `writePlayerState` only at `index.js:467,510` | Orphan window by construction (Focus Card 1.3) |
| C3 | Prepare-cache plan silently drops split audio and subtitles and changes rung 0 | `prepare-cache.js:151-200` vs `stream-plan.js:617-700`; `index.js:986-998` | Cache-warm clicks behave differently from cache-cold clicks |
| C4 | Three player registries and two launch stacks can both run; `playNow`/`play` spawn a second player next to a thin player | `mpv-launcher.js:276`, `1002-1120`, `1229-1245`; `config.js:96-105`; `index.js:391-520` | `ipcAlive()` looks at the legacy global pipe only; thin launches never create it, so the legacy path "respawns" |
| C5 | Ladder `from`/`failed` accounting is wrong and can advance the ladder on a normal end | `stream-controller.lua:612-630`, `631-639` | Two counters + `ladder.pos < 1` treated as failure; measured `1→2` with `reason:"redirect"` |

### High

| # | Issue | Evidence | Mechanism |
| --- | --- | --- | --- |
| H1 | No launch serialization: two clicks, an 8 s port timeout, or a popup + shortcut open two players | `background.js:2823-2826`; `index.js:946-1290` (no mutex); `LS` | 8 s timeout is shorter than the worst planned path (5 s IPC + 5×900 ms loadfile retries + 4 s HLS duration poll) |
| H2 | `validateLaunchPlan` strips `sourceUrl`, `audioFiles`, `subs`, `effectiveUrl` from explicit ladder entries, so a pre-built ladder loses split audio and the raw-manifest retry | `protocol.js:167-186` | Silent field stripping; the host then falls back to `primaryFallbackMessage` with a different header model |
| H3 | Segment/nested requests can lose the per-file header list (measured: second `/seg.ts` had no `Referer`), and `Cookie` is never promoted globally | `index.js:668-681`, `664-667`; measured replay | The host's own comment at `index.js:664-667` admits per-file lists stop at the master; the global promotion only covers UA/Referer/Origin |
| H4 | Extension resets `status`/`response` silently and keeps `status:null` candidates rankable | `background.js:578-588`, `1814-1822`, `2534` | Static score promoted without a server verdict (Focus Card 1.1c) |
| H5 | `chrome.storage.session` state is never size-bounded per tab; `videos`/`requestHeaders`/`requestMeta` each hold full header maps and are persisted on every captured request | `background.js:333-350`, `2857-2872`, `1814-1822` | Write amplification + quota errors swallowed; restore path rehydrates stale signed URLs |
| H6 | MV3 service-worker death is treated as `ended` | `background.js:2805-2816` (`else if (pending) recordLaunchEvent({event:"ended"})`) | The UI reports a clean end while a planned mpv is still on screen; user cannot tell "finished" from "lost the host" |
| H7 | Firefox cannot run this MV3 background | `manifest.json:24`, `90-95` | `background.service_worker` is Chromium-only; Firefox needs `background.scripts`/event page. `browser_specific_settings` alone does not add support |
| H8 | Content scripts are injected twice (manifest + `scripting.executeScript` on every open tab), including the MAIN-world hooks | `manifest.json:55-88`; `background.js:2905-2926` | `content-extractor.js`/`media-hook.js`/`content.js` run twice per frame unless their own guard catches it; double `fetch`/XHR wrapping and double `postMessage` |
| H9 | `fastDispatch`'s own failover recursively relaunches a *new* player and never retires the old one | `mpv-launcher.js:1203-1227`, `1229-1240` | `applyCandidate` → `fastDispatch` → `play` spawns a second window; no kill, no record |
| H10 | Doctor reports green while the ladder script, loader, governor or `script-opts` are missing or stale | `doctor.js:205-255` | Only `modernz.lua`, `thumbfast.lua`, `sub-select.lua`, `smart-sub-manager.lua` and an icon are checked; `stream-controller.lua`, `loading-screen.lua`, `enhanced-mpv.lua`, `performance-governor.lua` and all `script-opts` are not |
| H11 | No repo↔installed hash verification anywhere; installer copies trees wholesale | `scripts/install.ps1:585-610`; no manifest/hash file | A missing `stream-controller.lua` makes the ladder silently inert and the host falls back to 400 ms polling |

### Medium

| # | Issue | Evidence | Mechanism |
| --- | --- | --- | --- |
| M1 | Two `probeCandidate` implementations with different policies | `stream-plan.js:302-350` vs `mpv-launcher.js:1178-1186` | The second one has no loopback policy, no init/segment gate, 3 s instead of 1.5 s, and treats 401/403/404/410 as "terminal" without recording why |
| M2 | Three argument builders drift | `resolve-cache.js:391-465` (thin), `index.js:697-720` (planned), `mpv-launcher.js:270-345` (legacy) | Different ytdl flags, header flags, `--keep-open`, `--idle`, script-opts and start handling |
| M3 | `staticScore` is not the same number as `score` | `background.js:1296-1306` vs `2534`; `stream-plan.js:365-380` (+15 grace) | Ranking uses a combined score where the ladder uses the policy score; the `+15` grace and the `>=1000` manifest fallback compare different scales |
| M4 | Extension synthesizes request headers from the *page* and applies them to every candidate origin | `background.js:2425-2429`, `2211-2219` | Page cookies sent to third-party CDNs; no origin gate (contrast `stream-plan.js:138-152`) |
| M5 | `arm_failover`'s 1.8 s legacy timer can still fire from stale `sources.json` on thin launches | `stream-controller.lua:93-121`, `567-571`; `mpv-launcher.js:1139-1160` writes it | A fresh thin launch can switch to a URL captured in a previous session |
| M6 | `loading-screen.lua` treats `eof|error|stop|quit` uniformly | `loading-screen.lua:296` | Stop/quit does not distinguish a user action from a failure; combined with `force-window` this can leave the loader armed |
| M7 | `chrome.storage.session` is trusted across worker restarts without an expiry check on signed URLs | `background.js:333-350`, `background.js:527-540` (expiry names only in diagnostics) | Expired tokens keep their score and rank |
| M8 | `relayReady: true` is set although no relay exists | `background.js:1152`, `1888` | Popup/diagnostics believe a relay path is available |
| M9 | `startRelay` action and `stream-relay`'s single-URL relay are unreachable from the extension | `index.js:236-249`; no caller in `background.js` | Dead public surface that still runs code and holds sockets |
| M10 | `config.readConfig()` writes defaults as a side effect and swallows the failure | `config.js:66-90` | A read in a sandboxed context can return defaults while the on-disk file says otherwise; `writeConfig` re-reads (two reads, one merge) |
| M11 | `headerFields` accepts header names after stripping characters, so `"X Yi"` becomes `"XYi"` | `sanitizer.js:77-90` | Malformed captured names are silently rewritten instead of rejected |
| M12 | `pic`/`X-...` header allow-list is absent — `Sec-Fetch-*`, `Priority`, `DNT` are forwarded verbatim | `background.js:359-367`; `sanitizer.js:77-90` | mpv sends browser-only fetch metadata; some WAFs treat it as an automated client |
| M13 | `stream-plan` drops `Range` from probe headers but mpv adds `Range: bytes=0-` itself | `stream-plan.js:319-321`; measured wire | Probe and player differ in a header the CDN can see |
| M14 | Installer/CI never executes `install.ps1` or the ISCC build | `.github/workflows/ci.yml`; `docs/PROGRESS.md` install steps | Packaging breakage reaches the user; only a manual run catches it |

### Low

| # | Issue | Evidence |
| --- | --- | --- |
| L1 | `ipcPath()` writability probe on Windows is a no-op (`C:.`), `ipcWritable` is effectively always true | `doctor.js:243-248` |
| L2 | `pathShape` in diagnostics collapses every non-final segment, hiding the `a/b/c` structure that made this case distinguishable | `background.js:524-535` |
| L3 | `resumeStartTime` silently discards a start ≤3 s or within 10 s of the end | `background.js:2181-2188` |
| L4 | Lua `msg.warn` strings embed URLs in the launch log (`playUrl`) though `redactMpvStderr` only covers stderr | `mpv-launcher.js:1218-1220`, `962-965` |
| L5 | `docs/` still describe the removed daemon/pipeline (`docs/PROGRESS.md` historical lines, `docs/diagnosis/*`) | repo docs |
| L6 | `dev-tools.lua`, `stats.lua`, `console.lua` are loaded in every production launch | `mpv-config/mpv.conf:69-74` |

---

## 4. Dead / Duplicated Code Inventory

**Duplicate launch stacks (both reachable from the message handler).**
`index.js:handle()` maps `play`/`playNow`/`copyCommand` to `fastDispatch`
(`index.js:220-231`) and `launch`/`launchPlan` to `launchThin`/`launchPlanned`
(`index.js:233-235`). `mpv-launcher.js` therefore still owns a complete second launcher:
`buildArgs` (270), `prepareLaunch` (956), `play` (1002), `replaceViaIpc` (772),
`monitorAndFailover` (1203), `fastDispatch` (1229), its own `probeCandidate` (1178) and its own
IPC/pid-file layer (`ipcCandidates` 348, `connectIpc` 359, `pidFilePath` 406, `forceKill` 449,
`terminateMpv` 473, `ipcAlive` 504). Only 12 helpers are imported by `index.js:6`, so the rest is
dead weight that still ships and still runs on `playNow`.

**Three option builders.** `resolve-cache.buildLaunchArgs` (391), `index.planLaunchArgs` (697),
`mpv-launcher.buildArgs` (270). They disagree on `--no-terminal` vs `--terminal=yes`,
`--keep-open`, `--idle`, `--input-ipc-server`, header flags, `--script-opts`, ytdl flags and
`--start`. Any behavioural fix must be made three times or it regresses on one path.

**Two failure state machines in one Lua file.** Ladder block
(`stream-controller.lua:584-645`) plus the legacy candidate machine
(`stream-controller.lua:93-121`, `206-436`) which stays registered in ladder mode. The legacy
`PipelineStage`, `relay_stats`, `prewarm_ms`, `launch_ms`, `bridge_connected`,
`stream-controller-load`, `enhanced-mpv-sources`, `pipeline:state` and `WebSocket bridge`
handlers (`stream-controller.lua:36-66`, `440-566`) all date from the removed HTTP daemon and can
never fire now.

**Duplicate plan builders.** `buildPlan` (`stream-plan.js:617`) and `planFromPrepared`
(`prepare-cache.js:151`) produce the same shape with different semantics; `validated.ladder`
(`protocol.js:228-233`) is a third, lossy input.

**Duplicate header plumbing.** `headerFields` (sanitizer 67) is called from five places; the
extension maintains both `headers` and the scalar trio; `httpHeaderObject`
(`background.js:2195-2210`) re-derives names that `candidateFromVideo` (`background.js:2240`) already has.

**Conflicting config keys / sources.** `launchMode` (`config.js:30`) vs `queueMode`
(`config.js:29`) vs `payload.action`/`payload.mode` (`background.js:2464-2473`); `ytdlFormat`
in `config.js:32` vs `mpv.conf:126`; `subtitleLangs` in `config.js:34` vs `DEFAULT_YTDL_SLANGS` in
`mpv-options.js:17` vs `mpv.conf:127`; `keepWarm` (`config.js:35`) now only drives a no-op
`prewarmNative` (`background.js:2898-2902`); `performanceGovernorTier` never read by the host.

**Unreachable/redundant public surface.** `startRelay` (`index.js:236`), `stream-relay.startRelay`
unused by the extension, `relayReady` flag with no relay, `copyCommand` (same as `play`),
`default-config.json` duplicating `DEFAULTS`, `browser-extension/content.js` injected twice,
`shared/stream-score.js` loaded via `importScripts` *and* required by tests from two locations.

---

## 5. Unified Consolidation Blueprint

Five moves, in this order. Each one deletes a class of bug rather than a bug.

**Step 1 — One header object, built once (kills C1, H3, M11-M13).**
Make `entry.headers` the only representation from capture to argv:
delete `referer`/`userAgent`/`cookies` from the launch payload (`background.js:2437-2445`),
delete the scalar fan-out in `sanitizer.headerFields` (67-81), and make
`planEntryOptions`/`planLaunchArgs`/`buildLaunchArgs` call one function:

```js
launchHeaders(entry) -> { perFile: "<escaped list>", globals: ["--referrer", "--user-agent", "--http-header-fields"] }
```

Dedupe by lower-cased name (last wins), allow-list names, and never emit both a dedicated flag
and a raw header for `Referer`/`User-Agent`. Add a unit test that asserts the *wire* header list
the argv would produce has no duplicates, and a fixture-server test that 403s on duplicates.

**Step 2 — One player registry with a generation id (kills C2, C4, H1, H9).**
`~/.enhanced-mpv/players.json` = `{ launches: [{ id, pid, pipe, kind, pageUrl, startedAt }] }`,
written by both `launchThin` and `launchPlanned`. Every launch: (a) takes a file lock, (b)
enumerates and retires every recorded live player it did not create using `taskkill /T` plus a
liveness assertion, (c) records its own entry before returning. Delete `mpv.pid` and
`config.ipcPath()`; every mpv gets `uniqueIpcPipe`. Give planned players `--idle=no` and a
`--keep-open=no` policy so a window cannot outlive its session. Terminate on
`process.on("exit")`/`SIGINT` and on port disconnect.

**Step 3 — One planner (kills C3, M1, M3, M9).**
`buildPlan(intent, prefs, {prepared})` becomes the only builder; `planFromPrepared` turns into a
*probe-result source* (freshest prepared probe wins the race) instead of a plan source. Then the
ladder always contains: picked variant → raw captured master → split audio → subtitles, whether
or not the cache is warm. Delete `mpv-launcher.probeCandidate` and have the legacy stack call
`stream-plan.probeCandidate`.

**Step 4 — One failure model (kills C5, H6, H7, M6).**
Move the ladder state machine into a small pure module (`stream-controller-core.lua`) fed by raw
mpv events, and make it emit `{from_entry_id, to_entry_id, cause}` using `playlist_entry_id`
only — no `file-loaded` counter, no `pos < 1` heuristic. The host becomes the only event
*mapper* (ladder marker → `failover`), and the `playlist-pos` poll is deleted. `ended` carries a
cause (`eof`, `quit`, `error`, `host-lost`) so the extension can stop rendering "ended" for a
lost service worker.

**Step 5 — One configuration and one verification surface (kills H10, H11, M14, and the
"installed ≠ repo" class).**
`config.js` exports its defaults and generates `default-config.json` (delete the checked-in
copy); `mpv-options.js`'s legacy table becomes an explicit versioned migration. `install.ps1` /
`install.sh` write `~/.enhanced-mpv/installed.json` with a sha256 per copied script/asset;
`doctor.js` compares against the repo manifest and fails when `stream-controller.lua`,
`loading-screen.lua`, `enhanced-mpv.lua` or the required `script-opts` are missing or differ.
CI gains `web-ext lint` / manifest validation and a Windows job that runs `install.ps1 -WhatIf`
and the ISCC compile.

**Acceptance for the refactor (do not merge without it):** one live Brave run of the shegu page
whose captured request and argv-derived header list are diffed header-by-header and match except
for hop-by-hop headers; one live run proving exactly one mpv process exists during a 403→success
failover and after `ended`; one live run showing a cache-warm and a cache-cold click produce the
same ladder.

---

## Appendix: What the current tests cannot see

* 289 unit tests, 5.3 s, all green (VERIFIED) while every Critical issue above is live: the tests
  assert the three launch paths in isolation, with `deps` injected for `spawn`, `fetch`, `sendIpc`
  and `isProcessAlive`, so "the host spawns exactly one player" and "the wire headers are
  well-formed" are never asserted.
* `native-host/test/stream-controller-ladder.test.js` tests the Lua text with a pattern/regex
  harness, not mpv; the measured `from`/`failed` errors above are invisible to it.
* No test compares `resolve-cache.buildLaunchArgs`, `index.planLaunchArgs` and
  `mpv-launcher.buildArgs` against each other, which is why M2 survives.
* `planFromPrepared` tests assert the returned shape, not parity with `buildPlan`
  (C3 invisible).
* Live checks (`scripts/live/`) are manual, require the maintainer, and are not in CI; the
  fixture server (`card S0`) serves single-header requests, so duplicate-`Referer` cannot fail
  there (C1 invisible).
* CI runs Node 20 only, no Firefox, no manifest lint, no installer run, no `luacheck` on
  Windows/macOS (`.github/workflows/ci.yml`).
