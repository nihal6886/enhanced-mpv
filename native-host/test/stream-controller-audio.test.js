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

test("the ladder health tick supervises audio, not only video", () => {
  const input = functionBody("local function health_input()", "local function health_tick");
  assert.match(input, /aid = mp\.get_property\("aid"\)/, "the selected audio track is health input");
  assert.match(input, /audio-params\/samplerate/, "a zero samplerate is the silent-video signal");
  assert.match(input, /audio_expected = audio_url/, "only a rung with paired audio is verified");
  assert.match(input, /audio_repair_available = audio_url/, "the repair needs the paired URL");

  const tick = functionBody("local function health_tick()", "local function start_health_timer");
  assert.match(tick, /core\.watch_done/, "the tick keeps running until the AV watch settles");
  assert.match(tick, /ev\.event == "repair-audio"/, "a repair request must be handled, not emitted");
  assert.match(tick, /"audio-add", audio_url, "select"/, "the repair re-attaches the paired audio");
  assert.match(tick, /Repairing audio/, "the repair is announced once");
  assert.match(tick, /Audio attached/, "success is announced only once the samplerate appears");
  assert.match(tick, /emit_host_event\(ev\.event, ev\)/, "a real failover still emits a host event");
  assert.match(tick, /notify_testing\(ev\.to \+ 1/, "a real failover still announces the next rung");
});

test("the host can announce planned split audio before mpv reports it", () => {
  assert.match(script, /register_script_message\("planned-audio"/,
    "the launch plan's audio URL must reach the ladder supervisor");
  assert.match(script, /state\.planned_audio_url = announced/,
    "a failover rung can still repair from the planned URL");
});

test("the host announces planned split audio before attaching it", () => {
  const host = fs.readFileSync(path.join(ROOT, "native-host", "index.js"), "utf8");
  assert.match(host, /\["script-message-to", "stream_controller", "planned-audio", hintUrl\]/,
    "the launch plan's audio URL must reach the ladder supervisor");
  assert.match(host, /isSafeUrl\(hintUrl\)/, "the hint is validated like every other attach URL");
  const hintIndex = host.indexOf('"planned-audio"');
  const attachIndex = host.indexOf("attachPlannedAudio(audioFiles, ipcPipe");
  assert.ok(hintIndex > 0 && attachIndex > hintIndex, "the hint must precede the attach");
});

test("file-loaded starts the audio supervisor immediately, not on the first 0.5s period", () => {
  const lua = fs.readFileSync(path.join(ROOT, "mpv-config", "scripts", "stream-controller.lua"), "utf8");
  assert.match(lua, /local function start_health_timer\(\)[\s\S]*?add_periodic_timer\(0\.5, health_tick\)/,
    "the steady-state cadence stays 0.5s");
  const startFn = lua.slice(lua.indexOf("local function start_health_timer"), lua.indexOf('register_script_message("planned-audio"'));
  assert.match(startFn, /add_timeout\(0\.05, function\(\)/,
    "an armed audio watch gets one 50ms tick right after file-loaded");
  assert.match(startFn, /armed and armed ~= ""/,
    "the early tick only fires when a paired audio URL is actually armed");
  // The early tick outlives its owner unless it is tracked: an end-file at
  // 20 ms (a rejected rung) must not let a queued tick land on the next rung.
  assert.match(startFn, /early_health_tick = mp\.add_timeout\(/,
    "the early tick is stored so stop_health_timer can cancel it");
  const stopFn = lua.slice(lua.indexOf("local function stop_health_timer"),
    lua.indexOf("local function audio_watch_url"));
  assert.match(stopFn, /early_health_tick:kill\(\)/,
    "every stop path (end-file, failover, quit) cancels the pending early tick");
});

test("start-file and end-file clear repair_toast_pending across rungs", () => {
  const startBody = functionBody('mp.register_event("start-file", function()', 'mp.register_event("file-loaded"');
  const endBody = functionBody('mp.register_event("end-file", function(reason)', 'mp.register_event("playback-restart"');
  assert.match(startBody, /repair_toast_pending\s*=\s*false/);
  assert.match(endBody, /repair_toast_pending\s*=\s*false/);
});
test("live-edge catchup uses 5.0s/2.5s hysteresis at 1.025x and resets on end-file", () => {
  const source = fs.readFileSync(
    path.join(__dirname, "..", "..", "mpv-config", "scripts", "stream-controller.lua"), "utf8");
  assert.match(source, /cache_dur\s*>\s*5\.0\s+and\s+not\s+live_catching_up/);
  assert.match(source, /mp\.set_property_number,\s*"speed",\s*1\.025/);
  assert.match(source, /cache_dur\s*<=\s*2\.5\s+and\s+live_catching_up/);
  assert.match(source, /stop_live_edge_timer\(\)/);
});
