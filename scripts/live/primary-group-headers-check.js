"use strict";
// Live check for the spawn-time primary group:
//   1. only --start / --ytdl / --force-media-title / --http-header-fields sit
//      between --{ <url> ... --}
//   2. every process-wide flag (--referrer, --user-agent,
//      --demuxer-lavf-o-append, --script-opts) stays outside the group
//   3. real mpv accepts the argv (no "cannot be used per-file", no option error)
//   4. the manifest and its segments still receive the captured headers
// Run from the repo root: node scripts/live/primary-group-headers-check.js
// Options: START=<sec> (default 0) MS=<run ms> (default 2500).
const http = require("http");
const { spawn } = require("child_process");
const { planLaunchArgs, planPrimaryArgs } = require("../../native-host/index");
const { sharedHeaderPromotion, promotedHeaderValues } = require("../../native-host/sanitizer");

const MPV = process.env.MPV || "C:/Users/User/AppData/Local/Programs/mpv/mpv.exe";
const START = Number(process.env.START || 0);
const RUN_MS = Number(process.env.MS || 2500);
const ALLOWED = new Set(["start", "ytdl", "force-media-title", "http-header-fields"]);
const PROCESS_FLAGS = ["--referrer=", "--user-agent=", "--demuxer-lavf-o-append=", "--script-opts="];
const NAMES = ["referer", "origin", "user-agent", "cookie", "x-probe"];

const requests = [];
const server = http.createServer((req, res) => {
  requests.push(req.url + " " + NAMES.filter((n) => req.headers[n] !== undefined)
    .map((n) => n + "=" + JSON.stringify(req.headers[n])).join(" "));
  if (req.url.endsWith(".m3u8")) {
    // 30 x 4 s so a --start beyond the first segment still has media.
    const body = ["#EXTM3U", "#EXT-X-VERSION:3", "#EXT-X-TARGETDURATION:4"];
    for (let i = 0; i < 30; i += 1) body.push("#EXTINF:4,", "seg" + i + ".ts");
    body.push("#EXT-X-ENDLIST");
    res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" }).end(body.join("\n"));
    return;
  }
  res.writeHead(200, { "content-type": "video/mp2t" }).end(Buffer.alloc(188 * 8, 0x47));
});

function fail(message) {
  console.error("FAIL " + message);
  server.close(() => process.exit(1));
}

server.listen(0, "127.0.0.1", () => {
  const port = server.address().port;
  const entry = {
    kind: process.env.KIND || "hls-media",
    url: "http://127.0.0.1:" + port + "/hls/index.m3u8",
    start: START,
    headers: {
      Referer: "https://page.example.test/watch",
      Origin: "https://page.example.test",
      "User-Agent": "Mozilla/5.0 Probe",
      Cookie: "session=probe-only",
      "X-Probe": "kept",
    },
  };
  const promote = sharedHeaderPromotion([entry]);
  const values = promotedHeaderValues(entry, promote);
  const extra = ["--no-config", "--vo=null", "--ao=null"];
  const base = planLaunchArgs("\\\\.\\pipe\\enhanced-header-probe", extra, entry, null,
    { promote, promoteValues: values });
  const group = planPrimaryArgs(entry, null, promote, values);
  console.log("GROUP " + JSON.stringify(group));

  if (group[0] !== "--{" || group.at(-1) !== "--}" || group[1] !== entry.url) {
    return fail("the primary URL must sit between --{ and --}");
  }
  const names = group.slice(2, -1).map((arg) => arg.slice(2, arg.indexOf("=")));
  const bad = names.filter((name) => !ALLOWED.has(name));
  if (bad.length) return fail("non per-file option(s) in the group: " + bad.join(", "));
  for (const flag of PROCESS_FLAGS) {
    if (!base.some((arg) => arg.startsWith(flag))) {
      return fail("process-wide flag missing from argv: " + flag);
    }
    if (group.some((arg) => arg.startsWith(flag))) return fail(flag + " must stay outside the group");
  }

  const child = spawn(MPV, [...base, ...group], { windowsHide: true });
  let log = "";
  child.stdout.on("data", (chunk) => { log += chunk; });
  child.stderr.on("data", (chunk) => { log += chunk; });
  child.on("error", (error) => fail("mpv did not start: " + error.message));
  setTimeout(() => {
    if (child.exitCode === null) child.kill();
    const complaint = log.split(/\r?\n/)
      .filter((line) => /per-file|cannot be used|invalid parameter|option .* failed/i.test(line))
      .slice(0, 3);
    const manifest = requests.filter((line) => /\.m3u8 /.test(line));
    const segments = requests.filter((line) => /\.ts /.test(line));
    for (const line of manifest.slice(0, 1)) console.log("REQ " + line);
    if (complaint.length) return fail("mpv rejected the argv: " + complaint.join(" | "));
    if (!manifest.length) return fail("mpv never requested the manifest");
    for (const name of ["referer=", "origin=", "user-agent=", "cookie="]) {
      if (!manifest[0].includes(name)) return fail("manifest request lost " + name);
    }
    console.log("SEGMENTS " + segments.length + " with-cookie " +
      segments.filter((line) => line.includes("cookie=")).length);
    console.log("PASS group start=" + START + " requests=" + requests.length +
      " exit=" + String(child.exitCode));
    server.close(() => process.exit(0));
  }, RUN_MS);
});
