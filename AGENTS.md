# Enhanced MPV: agent operating rules

Project: browser extension + Node native host/daemon + mpv config and Lua scripts. Windows is primary, but Linux/macOS and Chrome/Brave/Edge/Firefox must not break. Node >= 18, stock mpv, no new runtime dependency without justification.

## Long-session protocol
1. State lives in files, not in your memory. At session start and after any context reset or summary, read docs/PROGRESS.md and run git log --oneline -15 and git status -s before doing anything.
2. Update docs/PROGRESS.md right after every task: one line each (done / reverted / skipped, commit hash, one-line reason, next step).
3. Work on a branch (git checkout -b <name>) and tag the starting commit. Never commit to main. Never push.
4. One commit per task. lint:js, lint:lua and tests must pass before each commit. If a task cannot be made green after a small fix attempt, revert it, log it, and move to the next independent task.
5. If the same command or fix fails 3 times, stop that approach, record what you learned in PROGRESS.md, and choose a different approach or skip the task. Do not loop.
6. When budget is low: finish the current task green and committed, update PROGRESS.md, stop, and report. Never leave the repo red or half-edited.

## Evidence
- Run things for real. Passing tests or mocks do not prove the product works.
- Never state a measurement you did not take. Write UNKNOWN and give the command instead.
- Tag reported claims VERIFIED / INFERRED / UNKNOWN.

## Context hygiene
- Search first, then read line ranges. Never open modernz.lua, thumbfast.lua, sub-select.lua, package-lock.json or binary assets. Read popup.html and options.html by range only.
- Save long output to docs/diagnosis/evidence/ or a temp dir and quote at most 10 lines.
- Reports stay under 40 lines unless asked.

## Safety
- Edit only files inside this repo. Do not touch browser profiles, personal folders or the installed mpv config unless the task says so. Never run scripts/install.ps1 unless the task explicitly says so.
- Every new behavior path ships behind a flag in config.json with automatic fallback to the old behavior. A failure must never leave the user without a window or playback.
- No drive-by refactors outside the task list.

## Session command
When the user's message is exactly "next":
1. Read docs/PROGRESS.md and docs/TASKS.md.
2. Do ONLY the first card in file order whose Status is "[ ]". Skip cards whose Status says GO? or blocked.
3. Use only the files the card lists: search, then read line ranges, and do not explore. For S cards, read only the sections of docs/DESIGN-streams.md that the card names.
4. Make the change, run the card's acceptance check, then lint:js, lint:lua and tests.
5. If green: commit, set Status to [x], replace the card body in TASKS.md with a one-line summary (this keeps the file small), add one PROGRESS.md line, and stop.
6. If not green after one small fix attempt: revert, set Status to blocked with the reason, and stop.
7. Never start a second card. Report in under 15 lines.