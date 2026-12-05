"use strict";

// smart-sub-manager.lua runs inside mpv, so these assertions pin the contract
// structurally (the same style as stream-controller-ladder.test.js): mpv's
// hyphenated property names, one selection loop at a time, and a single toast.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..", "..");
const script = fs.readFileSync(path.join(ROOT, "mpv-config", "scripts", "smart-sub-manager.lua"), "utf8");

test("reads mpv's hyphenated external-filename property", () => {
  // mpv never exposes `external_filename`; feeding that nil into the evaluator
  // made rejects() score an empty URL and kept storyboard tracks eligible.
  assert.equal(script.includes("t.external_filename"), false,
    "external_filename (underscore) is always nil in mpv");
  assert.match(script, /t\["external-filename"\] or t\.src or ""/,
    "the subtitle url must come from external-filename");
});

test("auto selection is single-flight and debounced by track-list rewrites", () => {
  assert.match(script, /local auto_select_active = false/, "the guard must be module-level");
  assert.match(script, /if auto_select_active then/, "a second run must not start while one is scoring");
  assert.match(script, /auto_select_rerun = true/, "the deferred run must be remembered");
  const observer = script.slice(script.indexOf('mp.observe_property("track-list"'));
  assert.ok(observer.indexOf("auto_select_web_subtitle()") > 0,
    "the track-list observer still asks for a selection");
  assert.equal(/mp\.observe_property\("track-list"[\s\S]{0,120}auto_select_web_subtitle\(\)[\s\S]{0,120}auto_select_web_subtitle\(\)/.test(script),
    false, "one observer entry point, not two");
});

test("scores a materialized local sidecar instead of polling sub-text", () => {
  assert.match(script, /local function local_cue_stats\(path, evaluator\)/,
    "a local file must be scored from its own cues");
  assert.match(script, /local direct = local_cue_stats\(track\["external-filename"\], evaluator\)/);
  // The subtitle flicker came from re-setting sid during silent intros; a local
  // file short-circuits the 300 ms sid-stealing loop.
  const local_branch = script.slice(script.indexOf("local direct = local_cue_stats"), script.indexOf("local samples = {}"));
  assert.ok(local_branch.indexOf("next_candidate(index + 1)") > 0,
    "a local file must not re-select sid for a 300 ms sample");
});

test("shows one toast per selection and defers the OpenSubtitles search", () => {
  const finish = script.slice(script.indexOf("local function finish()"), script.indexOf("-- Score up to 3 candidates"));
  const toasts = finish.match(/(^|\s)toast\(/g) || [];
  assert.equal(toasts.length, 1, "back-to-back toasts overwrote the sticker card; one call is enough");
  assert.equal(script.includes('toast("Clean dialogue track selected"'), false,
    "the second toast must be gone");
  assert.match(script, /auto_select_web_subtitle\(function\(\)\s*\n\s*if has_web_subtitles\(\) or has_usable_subtitle\(\) then/,
    "the cloud search must run only after selection settles");
  assert.equal(/auto_select_web_subtitle\(\)\s*\n\s*if has_web_subtitles/.test(script), false,
    "search_flow(false) must not race the async sub-add");
});

test("creates the temp subtitle dir without a shell-OR one-liner", () => {
  // `mkdir "x" 2>nul || mkdir -p "x"` runs on both branches: cmd.exe sees
  // `-p` as a second name and POSIX creates a stray ./nul file.
  assert.equal(script.includes('\'mkdir "%s" 2>nul || mkdir -p "%s"\''), false);
  assert.match(script, /package\.config:sub\(1, 1\) == "\\\\"/,
    "the helper branches on the OS separator");
  assert.match(script, /os\.execute\('cmd \/c mkdir "/);
  assert.match(script, /local quoted = "'" \.\. dir:gsub\("'", "'\\\\''"\) \.\. "'"/,
    "POSIX paths must be single-quoted and escaped");
  assert.match(script, /os\.execute\("mkdir -p " \.\. quoted/);
});
