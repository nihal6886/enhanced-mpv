\---

trigger: glob

globs: "\*.lua"

description: "Rules for mpv Lua scripts: ticks, ASS drawing, timers, platform guards."

\---

\- Lua runs on mpv's script thread, so a slow tick delays IPC and property events. Pre-build static strings at init, update only what changed, never build polygon strings inside a tick.

\- Use clamped wall-clock deltas (dt = math.min(now - last\_t, 0.05) from mp.get\_time()), not tick counts.

\- Kill timers and remove overlays on every exit path: end-file, shutdown, error, timeout.

\- ASS colors are BGR (\&HBBGGRR\&). Derive geometry from osd-dimensions, never hardcode 1920x1080. Set an explicit font.

\- Detect the platform once in a helper and guard Windows-only calls.

\- Do not edit vendored scripts (modernz.lua, thumbfast.lua, sub-select.lua) unless the task names them.

\- Run lint:lua after every edit.

