"use strict";
// Measures which HTTP headers mpv actually sends for the primary manifest and
// its segments when the exact planned argv (global promoted flags + a per-file
// group) is used. Prints one line per request.
const http = require("http");
const { spawn } = require("child_process");
const { planLaunchArgs, planPrimaryArgs } = require("../../native-host/index");
const { sharedHeaderPromotion, promotedHeaderValues } = require("../../native-host/sanitizer");

const MPV = process.env.MPV || "C:/Users/User/AppData/Local/Programs/mpv/mpv.exe";
const NAMES = ["referer", "origin", "user-agent", "cookie", "x-probe"];

function line(req) {
  const shown = NAMES.filter((n) => req.headers[n] !== undefined)
    .map((n) => n + "=" + JSON.stringify(req.headers[n]));
  return req.url + "  " + (shown.join(" ") || "(no tracked headers)");
}

const server = http.createServer((req, res) => {
  console.log("REQ " + line(req));
  if (req.url.endsWith(".m3u8")) {
    res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" })
      .end("#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\nseg.ts\n#EXT-X-ENDLIST\n");
    return;
  }
  res.writeHead(200, { "content-type": "video/mp2t" }).end(Buffer.alloc(188 * 8, 0x47));
});

server.listen(0, "127.0.0.1", () => {
  const port = server.address().port;
  const entry = {
    kind: "hls-media",
    url: "http://127.0.0.1:" + port + "/hls/index.m3u8",
    start: 0,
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
  const base = planLaunchArgs("\\\\.\\pipe\\enhanced-header-probe", ["--no-config", "--vo=null", "--ao=null"],
    entry, null, { promote, promoteValues: values });
  const group = planPrimaryArgs(entry, null, promote, values);
  const args = [...base, ...group];
  console.log("ARGV " + JSON.stringify(args.slice(11)));
  const child = spawn(MPV, args, { windowsHide: true });
  child.stdout.on("data", () => {});
  child.stderr.on("data", () => {});
  setTimeout(() => {
    child.kill();
    server.close(() => process.exit(0));
  }, Number(process.env.MS || 3000));
});
