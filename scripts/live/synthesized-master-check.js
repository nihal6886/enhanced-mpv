"use strict";

// Live check: a synthesized local master whose video/audio renditions are HTTP
// loopback HLS must open in real mpv with the planned argv, including
// --load-unsafe-playlists=yes and the file,http,https protocol whitelist.
//
// Run from the repo root: node scripts/live/synthesized-master-check.js
// It uses the local fixture server, --no-config, a null VO/AO and --frames=1,
// so no window opens and the maintainer's config is untouched.

const fs = require("fs");
const { spawn } = require("child_process");
const { start, stop } = require("../fixtures/server");
const { planLaunchArgs, planPrimaryArgs } = require("../../native-host/index");
const { synthesizeMaster } = require("../../native-host/stream-plan");
const { findMpv } = require("../../native-host/mpv-launcher");
const { sharedHeaderPromotion, promotedHeaderValues } = require("../../native-host/sanitizer");

function runMpv(bin, args, timeoutMs = 15000) {
  return new Promise((resolve) => {
    const child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    const timer = setTimeout(() => {
      child.kill();
      resolve({ code: null, timedOut: true, output });
    }, timeoutMs);
    child.on("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, timedOut: false, output });
    });
  });
}

async function main() {
  const fixture = await start();
  const headers = {
    Referer: fixture.appOrigin + "/watch",
    Origin: fixture.appOrigin,
    "User-Agent": "Mozilla/5.0 Enhanced-MPV synthesized-master-check",
  };
  const master = synthesizeMaster({
    url: fixture.urls.splitVideo,
    kind: "hls-video-only",
    headers,
    audioFiles: [{ url: fixture.urls.splitAudio, headers }],
  }, { pageUrl: fixture.appOrigin + "/watch" }, { synthesizedMasterTtlMs: 60000 });
  if (!master) throw new Error("synthesizeMaster returned null");
  if (!fs.existsSync(master.localPath)) throw new Error("synthesized master was not written");

  const entry = {
    url: master.localPath,
    localPath: master.localPath,
    sourceUrl: fixture.urls.splitVideo,
    kind: "hls-synthesized",
    headers,
  };
  const promote = sharedHeaderPromotion([entry]);
  const values = promotedHeaderValues(entry, promote);
  const args = [
    "--no-config", "--vo=null", "--ao=null", "--frames=1", "--terminal=yes",
    ...planLaunchArgs("\\\\.\\pipe\\enhanced-mpv-synth-check",
      planPrimaryArgs(entry, null, promote, values), entry, null, { promote, promoteValues: values }),
    // The planned player stays idle after playback by design; the smoke check
    // needs a real exit after the single frame.
    "--idle=no",
    "--msg-level=all=info",
  ];

  try {
    const bin = findMpv();
    if (!bin) throw new Error("mpv was not found");
    console.log("MPV " + bin);
    console.log("MASTER " + master.localPath);
    const result = await runMpv(bin, args);
    const tail = result.output.split(/\r?\n/).filter(Boolean).slice(-20).join("\n");
    if (result.timedOut) throw new Error("mpv did not exit after --frames=1\n" + tail);
    if (result.code !== 0) throw new Error("mpv exited " + result.code + "\n" + tail);
    if (!/Video\s+--vid=1/.test(result.output)) throw new Error("no video track opened\n" + tail);
    if (!/Audio\s+--aid=1/.test(result.output)) throw new Error("no audio track opened\n" + tail);
    if (/Failed to open|protocol whitelist|unsafe playlist/i.test(result.output)) {
      throw new Error("mpv rejected the local master or its children\n" + tail);
    }
    console.log("PASS synthesized master played video and split audio");
  } finally {
    try { fs.unlinkSync(master.localPath); } catch { /* already gone */ }
    await stop(fixture);
  }
}

main().catch((error) => {
  console.error("FAIL " + error.stack);
  process.exit(1);
});
