# Enhanced MPV: agent operating rules

Project: browser extension + thin Node native-messaging host + mpv config and Lua scripts. The old HTTP daemon and hidden standby mpv are being removed (see docs/TASKS.md). Windows is primary, but Linux/macOS and Chrome/Brave/Edge/Firefox must not break. Node >= 18, stock mpv, no new runtime dependency without justification.

## Long-session protocol
1. State lives in files, not in your memory. At session start and after any context reset or summary, read docs/PROGRESS.md and run git log --oneline -8 and git status -s before doing anything.
2. Update docs/PROGRESS.md right after every task: one line (done / partial / reverted / blocked, commit hash, one-line reason, next step).
3. Stay on the current branch (never main). Do not create branches or tags unless asked. Never push.
4. One commit per task. lint:js, lint:lua and tests must pass before each commit. If a task cannot be made green after one small fix attempt, revert it, log it, and stop.
5. If the same command or fix fails 3 times, stop that approach and record what you learned in PROGRESS.md. Do not loop.
6. API errors (429, 503) or a rate-limit message: stop, report, and wait. Never retry in a loop.
7. Stop cleanly when budget is low or the card's Budget (tool calls) is reached: leave the repo green and committed, update PROGRESS.md, report.

## Evidence
- Run things for real. Passing tests or mocks do not prove the product works.
- Never state a measurement you did not take. Write UNKNOWN and give the command instead.
- Tag reported claims VERIFIED / INFERRED / UNKNOWN.
- Checks that need the maintainer (real browser, other hardware, the 144 Hz display) are reported as "needs maintainer", never as passed.

## Context hygiene
- Search first, then read line ranges of at most 120 lines. Never print a whole file.
- Never open modernz.lua, thumbfast.lua, sub-select.lua, package-lock.json or binary assets, unless a card names the file; then rg first and read only the matched lines. Read popup.html and options.html by range only.
- Cap every search and command output: rg -l first, rg -m 5 --max-columns 160, Select-Object -First 40.
- Save long output to docs/diagnosis/evidence/ or a temp dir and quote at most 10 lines.
- Never run a command that could exceed 5 minutes without a timeout. If one runs past 5 minutes, kill it and find the cause by running test files one at a time.
- Reports stay under 15 lines for a card and under 40 lines for anything else.

## Testing rules
- Unit tests never touch the network, a live daemon, mpv, yt-dlp or the real ~/.enhanced-mpv. Use injected fakes and a temp dir.
- Live checks go in scripts/live/, not in npm test.

## Safety
- Edit only files inside this repo. Do not edit AGENTS.md or anything in .agents/. Do not touch browser profiles, personal folders or the installed mpv config unless the task says so. Never run scripts/install.ps1 or any installer unless the card explicitly says so.
- User config is ~/.enhanced-mpv/config.json; defaults live in native-host code. Never create a repo-level config.json. Every new behavior path ships behind a flag there with automatic fallback to the old behavior. A failure must never leave the user without a window or playback.
- Never write Cookie, Authorization or token values to disk, logs, tests or reports (header names only).
- No drive-by refactors outside the card.

## Session command
When the user's message is exactly "next":
1. Read docs/PROGRESS.md. Do NOT read all of docs/TASKS.md.
2. Run rg -n -A1 "^## " docs/TASKS.md (it prints each card heading with its Status). Take the first card whose Status is not [x] or [skip]. Read only that card, from its heading to the next "## " heading.
3. If that card's Status is [hold], [manual] or [blocked], do nothing else: tell the user which card is waiting and why, then stop. Never do [manual] cards.
4. Use only the files the card lists: search, then read line ranges, and do not explore. For S cards, read only the sections of docs/DESIGN-streams.md that the card names.
5. Make the change, run the card's acceptance check, then lint:js, lint:lua and tests.
6. If green: commit, set Status to [x], keep the Status line directly under the heading, replace the rest of the card with one Summary line, add one PROGRESS.md line, and stop. If the card is only partly done but green: commit, keep Status [ ], add a "Remaining:" line to the card, log it, and stop.
7. If not green after one small fix attempt: revert, set Status to [blocked] with a one-line reason under it, and stop.
8. Never start a second card. Report in under 15 lines.

Safety: "Never delete code with multi-line regex scripts. Delete exact line ranges you have read, one hunk at a time, and run lint:js after each file."
Safety: "The bash tool may be Windows PowerShell 5.1: no && (use ;), no wc, grep or head, rg takes -g not --include, and the working directory is already the repo root."