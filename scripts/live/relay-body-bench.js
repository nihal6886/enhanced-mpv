"use strict";

// Compare the working tree with the same script against main. No URL logging.
const http = require("node:http");
const { execFile, execFileSync } = require("node:child_process");
const { promisify } = require("node:util");
const { performance } = require("node:perf_hooks");
const { startRelay, stopRelay } = require("../../native-host/stream-relay");

async function main() {
  const ts = execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i",
    "testsrc2=size=320x180:rate=25", "-t", "4", "-c:v", "mpeg2video", "-f", "mpegts", "pipe:1"],
  { timeout: 15000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 });
  let reloads = 0;
  let attempts = 0;
  const playlist = "#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\nrotate.ts";
  const origin = http.createServer((req, res) => {
    if (req.url === "/renew.m3u8") {
      reloads++;
      res.end(playlist + (reloads > 1 ? "#fresh" : "") + "\n#EXT-X-ENDLIST\n");
    } else if (req.url === "/rotate.ts") {
      if (++attempts === 1) res.writeHead(403).end();
      else res.end(ts);
    } else if (req.url === "/binary.m3u8") {
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.write(ts.subarray(0, -188));
      const tail = setTimeout(() => res.end(ts.subarray(-188)), 850);
      res.once("close", () => clearTimeout(tail));
    } else if (req.url === "/opaque") {
      res.setHeader("Content-Type", "application/octet-stream");
      res.end("#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\nmedia.ts\n#EXT-X-ENDLIST\n");
    } else if (req.url === "/media.ts") {
      res.end(ts);
    } else res.writeHead(404).end();
  });
  await new Promise((resolve) => origin.listen(0, "127.0.0.1", resolve));
  try {
    // Exercise real HTTP refusal and playlist refresh without retaining any
    // signed test material. The origin rotates once after the first request.
    const url = await startRelay("http://127.0.0.1:" + origin.address().port + "/renew.m3u8", {},
      { allowLoopback: true });
    try {
      await promisify(execFile)(process.env.MPV_PATH || "mpv",
        ["--no-config", "--vo=null", "--ao=null", "--frames=1", "--msg-level=all=no", url],
        { timeout: 6000, windowsHide: true });
      console.log(JSON.stringify({ reloads, attempts }));
      if (reloads !== 2 || attempts !== 2) process.exitCode = 1;
    } finally { stopRelay(new URL(url).pathname.split("/")[1]); }
    for (const path of ["/binary.m3u8", "/opaque"]) {
      const relayUrl = await startRelay("http://127.0.0.1:" + origin.address().port + path, {});
      const token = new URL(relayUrl).pathname.split("/")[1];
      try {
        for (let i = 0; i < 5; i++) {
          const start = performance.now();
          const response = await fetch(relayUrl, { signal: AbortSignal.timeout(4000) });
          const reader = response.body.getReader();
          await reader.read();
          const firstByteMs = Math.round(performance.now() - start);
          await reader.cancel();
          const spawnAt = performance.now();
          const played = await promisify(execFile)(process.env.MPV_PATH || "mpv",
            ["--no-config", "--vo=null", "--ao=null", "--frames=1", "--msg-level=all=no", relayUrl],
            { timeout: 5000, windowsHide: true }).then(() => true, () => false);
          const decodedOneFrameMs = played ? Math.round(performance.now() - spawnAt) : null;
          console.log(JSON.stringify({ path, firstByteMs, decodedOneFrameMs }));
          if (!played) process.exitCode = 1;
        }
      } finally {
        stopRelay(token);
      }
    }
  } finally {
    origin.closeAllConnections();
    origin.close();
  }
}

main().catch(() => { console.error("Relay fixture failed"); process.exitCode = 1; });
