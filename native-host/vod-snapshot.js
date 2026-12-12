"use strict";

const http = require("node:http");
const fs = require("node:fs");
const { randomUUID } = require("node:crypto");
const { isSafePlanUrl } = require("./sanitizer");
const { synthesizedMasterPath } = require("./protocol");

// Only a complete, native-fetched, immutable media playlist can replace the
// next demuxer read. Leave encryption, variable substitution, alternate
// origins, extension tags and partial responses to the normal HLS loader.
function mediaSnapshot(probe, entry, allowLoopback) {
  if (!probe?.ok || probe.status !== 200 || probe.fromBrowserCache || probe.kind !== "hls-media" ||
      probe.parsed?.live !== false || probe.effectiveUrl !== entry.sourceUrl ||
      probe.candidate?.url !== entry.sourceUrl || !isSafePlanUrl(entry.sourceUrl, { allowLoopback })) return null;
  const normalize = (map) => Object.entries(map || {}).map(([k, v]) => [k.toLowerCase(), v]).sort();
  if (JSON.stringify(normalize(entry.headers)) !== JSON.stringify(normalize(probe.headers))) return null;
  // A local relay costs a socket and another HTTP hop. Spend those only
  // after the native probe observed appreciable playlist response latency.
  if (!(probe.ttfbMs >= 35)) return null;
  const body = probe.manifestText;
  if (probe.parsed.truncated || probe.prepared) return null;
  if (typeof body !== "string" || body.length > 65536 || !body.trimEnd().endsWith("#EXT-X-ENDLIST")) return null;
  const lines = body.trim().split(/\r?\n/);
  if (lines[0] !== "#EXTM3U") return null;
  const origin = new URL(entry.sourceUrl).origin;
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    if (line.startsWith("#")) {
      if (!/^#(?:EXTINF:|EXT-X-(?:VERSION:|TARGETDURATION:|MEDIA-SEQUENCE:|PLAYLIST-TYPE:VOD$|INDEPENDENT-SEGMENTS$|ENDLIST$))/.test(line)) return null;
    } else {
      let url;
      try { url = new URL(line, entry.sourceUrl); } catch { return null; }
      if (url.origin !== origin || !isSafePlanUrl(url.href, { allowLoopback })) return null;
      lines[i] = url.href;
    }
  }
  return lines.join("\n") + "\n";
}

async function serveVodSnapshot(plan, allowLoopback) {
  const entry = plan.primary;
  if (entry?.kind !== "hls-synthesized" || entry.url !== entry.localPath ||
      !synthesizedMasterPath(entry.localPath)) return null;
  const probe = plan.probes?.find((p) => p.candidate?.url === entry.sourceUrl);
  const sameOrigin = (track) => {
    try { return new URL(track.url).origin === new URL(entry.sourceUrl).origin; } catch { return false; }
  };
  if (!entry.audioFiles?.every(sameOrigin) || !entry.subs?.every(sameOrigin)) return null;
  const media = mediaSnapshot(probe, entry, allowLoopback);
  if (!media) return null;
  const master = fs.readFileSync(entry.localPath, "utf8").split(/\r?\n/);
  const index = master.indexOf(entry.sourceUrl);
  if (index < 0) return null;
  master[index] = "video.m3u8";
  const prefix = "/" + randomUUID() + "/";
  const bodies = new Map([[prefix + "master.m3u8", master.join("\n")], [prefix + "video.m3u8", media]]);
  const server = http.createServer((req, res) => {
    const body = bodies.get(req.url);
    if (!body || !["HEAD", "GET"].includes(req.method)) return res.writeHead(404).end();
    res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl", "content-length": Buffer.byteLength(body) });
    res.end(req.method === "HEAD" ? undefined : body);
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  server.unref();
  return { url: "http://127.0.0.1:" + server.address().port + prefix + "master.m3u8",
    close() { server.close(); server.closeAllConnections(); } };
}

module.exports = { serveVodSnapshot, mediaSnapshot };
