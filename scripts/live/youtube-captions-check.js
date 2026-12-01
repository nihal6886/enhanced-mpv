"use strict";
// Live check: a YouTube page launch must end up with a visible English subtitle
// track that actually renders text (the "button lit, no captions" symptom).
// Uses the real planned argv (planLaunchArgs + planPrimaryArgs), the repo mpv
// config and a null VO, then reads mpv over IPC.
//   node scripts/live/youtube-captions-check.js [--url <youtube url>]
const { spawn } = require("child_process");
const { planLaunchArgs, planPrimaryArgs } = require("../../native-host/index");
const { sendIpc } = require("../../native-host/mpv-launcher");

const MPV = process.env.MPV || "C:/Users/User/AppData/Local/Programs/mpv/mpv.exe";
const CFG = { subtitleLangs: "en,en-US,en-GB", ytdlExtractorArgs: "youtube:player_client=default,web;skip=hls,dash" };
const pipe = "\\\\.\\pipe\\enhanced-ytcaptions-" + process.pid;

function argValue(name, fallback) {
  const i = process.argv.indexOf(name);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const url = argValue("--url", "https://www.youtube.com/watch?v=dQw4w9WgXcQ");
const entry = { kind: "page", url, start: 40, headers: {} };
const thin = process.argv.includes("--thin");
// --thin mirrors the launchThin argv (URL last, no per-file group), which is
// what the browser used when the captions did not render.
const args = thin
  ? [...require("../../native-host/resolve-cache").buildLaunchArgs({
    playUrl: url, headersPayload: {}, title: "", startTime: 40, duration: 0, startTimeSource: "",
    useYtdl: true, ytdlFormat: "bestvideo*+bestaudio/best", ytdlExtractorArgs: CFG.ytdlExtractorArgs,
    subtitleLangs: CFG.subtitleLangs, ipcPipe: pipe, configDir: "mpv-config", profile: "",
  }), "--vo=null", "--ao=null"]
  : [...planLaunchArgs(pipe, ["--config-dir=mpv-config", "--vo=null", "--ao=null", "--length=4"], entry, CFG),
    ...planPrimaryArgs(entry, CFG)];
console.log("MODE " + (thin ? "thin" : "planned") + " " + JSON.stringify(args.slice(-3)));
const child = spawn(MPV, args, { stdio: ["ignore", "pipe", "pipe"] });
child.stdout.on("data", () => {});
child.stderr.on("data", () => {});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function prop(name, tries = 40) {
  for (let i = 0; i < tries; i += 1) {
    try {
      const reply = await sendIpc(["get_property", name], pipe, 800);
      if (reply && reply.error === "success") return reply.data;
    } catch { /* IPC not ready yet */ }
    await sleep(500);
  }
  return null;
}

(async () => {
  const loaded = await prop("file-loaded");
  const tracks = (await prop("track-list")) || [];
  const subs = tracks.filter((t) => t && t.type === "sub");
  const sid = await prop("sid");
  const visible = await prop("sub-visibility");
  const lang = await prop("current-tracks/sub/lang");
  const text = await prop("sub-text");
  const report = {
    fileLoaded: loaded, subs: subs.length, sid, lang, subVisibility: visible,
    subTextLength: String(text || "").length,
  };
  console.log("CAPTIONS " + JSON.stringify(report));
  const ok = subs.length > 0 && sid !== "no" && visible === true &&
    /^en/i.test(String(lang || "")) && String(text || "").length > 0;
  console.log(ok ? "PASS visible English captions rendered" : "FAIL " + JSON.stringify(report));
  try { await sendIpc(["quit"], pipe, 600); } catch { /* exiting */ }
  child.kill();
  process.exit(ok ? 0 : 1);
})();
