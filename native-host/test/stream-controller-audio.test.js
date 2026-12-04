"use strict";

// stream-controller.lua runs inside mpv, which the unit suite must not start.
// These assertions pin the split-audio attach contract: per-file
// audio-files-append is unreliable in mpv 0.42, so a rung switch must clear
// the list and attach the paired audio with audio-add after file-loaded.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..", "..");
const script = fs.readFileSync(path.join(ROOT, "mpv-config", "scripts", "stream-controller.lua"), "utf8");

function functionBody(name, nextMarker) {
  const start = script.indexOf(name);
  assert.ok(start >= 0, name + " must exist");
  const end = nextMarker ? script.indexOf(nextMarker, start) : script.length;
  assert.ok(end > start, "could not bound " + name);
  return script.slice(start, end);
}

test("a rung switch never passes audio through audio-files-append", () => {
  const body = functionBody("local function switch_to_candidate", "advance_candidate = function");
  assert.match(body, /change-list", "audio-files", "clr"/, "the old audio list must be cleared");
  assert.equal(body.includes("audio-files-append"), false,
    "per-file audio-files-append must not be used in mpv 0.42");
  assert.match(body, /state\.pending_audio_url = cand\.audioUrl/,
    "the paired audio URL must be remembered for the file-loaded hook");
});

test("file-loaded attaches the paired audio once with audio-add", () => {
  const body = functionBody('mp.register_event("file-loaded", function()', "mp.register_event(\"playback-restart\"");
  assert.match(body, /local pending_audio = state\.pending_audio_url/, "the pending pair must be read on load");
  assert.match(body, /state\.pending_audio_url = nil/, "the pending pair must be one-shot");
  assert.match(body, /mp\.commandv, "audio-add", pending_audio, "select"/,
    "audio-add is the reliable nested-HLS attach path");
  assert.equal(body.includes("audio-files-append"), false, "file-loaded must not use the old option path");

  const loadIndex = script.indexOf('mp.command_native({ "loadfile"');
  const addIndex = script.indexOf('"audio-add"');
  assert.ok(loadIndex >= 0 && addIndex > loadIndex, "audio-add must run after the loadfile request");
});
