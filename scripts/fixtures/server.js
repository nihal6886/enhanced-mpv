"use strict";

const fs = require("fs");
const http = require("http");
const path = require("path");
const { makeMedia } = require("./make-media");

const HOST = "127.0.0.1";
const MIME = {
  ".html": "text/html; charset=utf-8", ".mp4": "video/mp4", ".m3u8": "application/vnd.apple.mpegurl",
  ".mpd": "application/dash+xml", ".ts": "video/mp2t", ".js": "text/javascript; charset=utf-8",
  ".webm": "video/webm", ".m4s": "video/iso.segment", ".vtt": "text/vtt; charset=utf-8",
  ".srt": "text/plain; charset=utf-8", ".aac": "audio/aac",
};

// WP-26: count fixture opens by resource category (never by target). Only
// media-bearing categories count as opens; pages/scripts do not.
function classifyOpen(pathname) {
  const path = String(pathname || "").split("?")[0].toLowerCase();
  if (/\.vtt$|\.srt$/.test(path)) return "subtitle";
  if (path.includes("/split/audio") || /\.aac$|\.m4a$/.test(path)) return "audio";
  if (/\.mpd$/.test(path)) return "dash";
  if (/\.m3u8$/.test(path)) return "manifest";
  if (/\.ts$|\.m4s$|\.cmfv$|\.cmfa$/.test(path)) return "segment";
  if (/\.mp4$|\.webm$|\.mkv$|\.mov$/.test(path)) return "media";
  return null;
}

function contentType(file) {
  return MIME[path.extname(file).toLowerCase()] || "application/octet-stream";
}

function safeFile(root, relative) {
  const file = path.resolve(root, relative.replace(/^[/\\]+/, ""));
  return file.startsWith(path.resolve(root) + path.sep) ? file : null;
}

async function pipeMaybeSlow(req, res, stream, throttle) {
  if (!throttle) return stream.pipe(res);
  try {
    for await (const chunk of stream) {
      if (res.destroyed || req.aborted) return;
      await new Promise((resolve) => setTimeout(resolve, Math.max(1, Math.round(chunk.length / throttle))));
      if (!res.write(chunk)) await new Promise((resolve) => res.once("drain", resolve));
    }
    if (!res.destroyed) res.end();
  } catch {
    if (!res.destroyed) res.destroy();
  }
}

function serveFile(req, res, file, headers = {}, throttle) {
  if (!file || !fs.existsSync(file)) {
    res.writeHead(404).end("not found");
    return;
  }
  res.writeHead(200, { "content-type": contentType(file), "content-length": fs.statSync(file).size, ...headers });
  void pipeMaybeSlow(req, res, fs.createReadStream(file), throttle);
}

function serveRange(req, res, file, throttle, seekDelay) {
  const size = fs.statSync(file).size;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(String(req.headers.range || ""));
  if (!match) {
    res.writeHead(200, { "content-type": "video/mp4", "content-length": size, "accept-ranges": "bytes" });
    void pipeMaybeSlow(req, res, fs.createReadStream(file), throttle);
    return;
  }
  const start = Math.min(Number(match[1] || 0), size - 1);
  const end = Math.min(Number(match[2] || size - 1), size - 1);
  if (start > end) {
    res.writeHead(416, { "content-range": "bytes */" + size }).end();
    return;
  }
  res.writeHead(206, {
    "content-type": "video/mp4", "content-length": end - start + 1, "content-range": "bytes " + start + "-" + end + "/" + size,
    "accept-ranges": "bytes",
  });
  if (match[1] && Number(match[1]) > 0 && seekDelay > 0) {
    setTimeout(() => void pipeMaybeSlow(req, res, fs.createReadStream(file, { start, end }), throttle), seekDelay);
    return;
  }
  void pipeMaybeSlow(req, res, fs.createReadStream(file, { start, end }), throttle);
}

function listen(server, port) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, HOST, () => {
      server.off("error", reject);
      resolve(server.address().port);
    });
  });
}

function close(server) {
  return new Promise((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
}

async function start(options = {}) {
  const media = options.media || makeMedia(options);
  const hlsJs = options.hlsJsPath || path.join(__dirname, "..", "..", "node_modules", "hls.js", "dist", "hls.min.js");
  const mseAvailable = fs.existsSync(hlsJs);
  const failCounts = new Map();
  let appOrigin = "";
  let iframeOrigin = "";
  let mediaOrigin = "";
  const throttle = options.slowBytesPerSecond || 0;
  const openCounts = {};
  const expiry = { denied: false };
  const noteOpen = (pathname) => {
    const category = classifyOpen(pathname);
    if (!category) return;
    openCounts[category] = (openCounts[category] || 0) + 1;
    if (typeof options.onOpen === "function") {
      try { options.onOpen(category); } catch { /* counting never breaks serving */ }
    }
  };
  const expiryPlaylist = () => {
    const token = expiry.denied ? "new" : "old";
    const lines = ["#EXTM3U", "#EXT-X-VERSION:3", "#EXT-X-TARGETDURATION:2", "#EXT-X-MEDIA-SEQUENCE:0"];
    for (let i = 0; i < 3; i += 1) {
      lines.push("#EXTINF:2.000000,", "segment" + i + ".ts?token=" + token);
    }
    lines.push("#EXT-X-ENDLIST", "");
    return lines.join("\n");
  };
  const mediaServer = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://" + req.headers.host);
    noteOpen(url.pathname);
    if (options.playlistDelayMs && url.pathname === "/split/video.m3u8") {
      await new Promise((resolve) => setTimeout(resolve, options.playlistDelayMs));
    }
    const referer = String(req.headers.referer || "");
    const cors = { "access-control-allow-origin": "*" };
    if (url.pathname === "/fixture.mp4") return serveRange(req, res, media.mp4, throttle, Number(options.slowSeekDelayMs) || 0);
    if (url.pathname === "/fixture.webm" && media.webm) return serveFile(req, res, media.webm, cors, throttle);
    if (url.pathname === "/expiry/index.m3u8") {
      return res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl", ...cors }).end(expiryPlaylist());
    }
    const expirySegment = /^\/expiry\/segment(\d+)\.ts$/.exec(url.pathname);
    if (expirySegment) {
      if (url.searchParams.get("token") !== "new") {
        expiry.denied = true;
        return res.writeHead(403, cors).end("expired segment token");
      }
      const file = safeFile(media.root, "/split/video_00" + expirySegment[1] + ".ts");
      return serveFile(req, res, file, cors, throttle);
    }
    if ((url.pathname.startsWith("/dash/") && url.pathname !== "/dash/widevine.mpd")
        || url.pathname.startsWith("/deep/")) {
      return serveFile(req, res, safeFile(media.root, url.pathname.slice(1)), cors, throttle);
    }
    if (url.pathname === "/dash/widevine.mpd") {
      res.writeHead(200, { "content-type": "application/dash+xml", ...cors }).end("<?xml version=\"1.0\"?><MPD><Period><AdaptationSet><ContentProtection schemeIdUri=\"urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed\"/></AdaptationSet></Period></MPD>");
      return;
    }
    if (url.pathname === "/expired-token.m3u8") return res.writeHead(403, cors).end("expired token");
    if (url.pathname === "/forbidden-after/1024") {
      const seen = failCounts.get(url.pathname) || 0;
      failCounts.set(url.pathname, seen + 1);
      if (seen > 0 || req.headers.range) return res.writeHead(403, { "x-fixture-after-bytes": "1024", ...cors }).end("forbidden after 1024 bytes");
      const body = Buffer.alloc(1024, "x");
      return res.writeHead(206, { "content-type": "video/mp2t", "content-length": body.length, "content-range": "bytes 0-1023/2048", "x-fixture-after-bytes": "1024", ...cors }).end(body);
    }
    if (url.pathname.startsWith("/hls/")) {
      if (!referer.startsWith(appOrigin) && !referer.startsWith(iframeOrigin)) return res.writeHead(403, cors).end("referer required");
      return serveFile(req, res, safeFile(media.root, url.pathname.slice(1)), cors, throttle);
    }
    if (url.pathname.startsWith("/preview/") || url.pathname.startsWith("/split/")) return serveFile(req, res, safeFile(media.root, url.pathname.slice(1)), cors, throttle);
    res.writeHead(404, cors).end("not found");
  });
  const iframeServer = http.createServer((req, res) => {
    if (req.url !== "/player.html") return res.writeHead(404).end("not found");
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end("<!doctype html><video controls src=\"" + mediaOrigin + "/fixture.mp4\"></video>");
  });
  const appServer = http.createServer((req, res) => {
    const url = new URL(req.url, "http://" + req.headers.host);
    if (url.pathname === "/media/hls/master.m3u8") {
      req.url = "/hls/master.m3u8";
      req.headers.referer = req.headers.referer || appOrigin + "/";
      mediaServer.emit("request", req, res);
      return;
    }
    if (url.pathname === "/iframe.html") return res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end("<!doctype html><iframe src=\"" + iframeOrigin + "/player.html\"></iframe>");
    if (url.pathname === "/roundtrip.html") {
      return res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
        .end('<!doctype html><title>Round trip</title><video controls src="' + mediaOrigin + '/fixture.mp4"></video>');
    }
    if (url.pathname === "/two-videos.html") return res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end("<!doctype html><video src=\"/media/hls/master.m3u8\"></video><video src=\"" + mediaOrigin + "/fixture.mp4\"></video>");
    if (url.pathname === "/mse.html" && mseAvailable) return res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end("<!doctype html><script src=\"/hls.js\"></script><video id=\"v\"></video><script>const h=new Hls();h.loadSource('/media/hls/master.m3u8');h.attachMedia(v)</script>");
    if (url.pathname === "/hls.js" && mseAvailable) return serveFile(req, res, hlsJs);
    if (url.pathname === "/captions.vtt") {
      return res.writeHead(200, { "content-type": "text/vtt; charset=utf-8" })
        .end("WEBVTT\n\n00:00.000 --> 00:04.000\nFixture dialogue line\n");
    }
    if (url.pathname === "/direct.html") {
      return res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
        .end("<!doctype html><title>Direct</title><video id=\"v\" controls preload=\"auto\" src=\"" + mediaOrigin + "/fixture.mp4\"></video>");
    }
    if (url.pathname === "/webm.html") {
      return res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
        .end("<!doctype html><title>WebM</title><video id=\"v\" controls preload=\"auto\" src=\"" + mediaOrigin + "/fixture.webm\"></video>");
    }
    if (url.pathname === "/dash.html") {
      return res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
        .end("<!doctype html><title>DASH</title><video id=\"v\" controls preload=\"none\" src=\"" + mediaOrigin + "/dash/manifest.mpd\"></video>");
    }
    if (url.pathname === "/protected.html") {
      return res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
        .end("<!doctype html><title>Protected</title><video id=\"v\" controls preload=\"none\" src=\"" + mediaOrigin + "/dash/widevine.mpd\"></video>");
    }
    if (url.pathname === "/split.html") {
      return res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
        .end("<!doctype html><title>Split</title><video id=\"v\" controls muted preload=\"auto\" src=\"" + mediaOrigin + "/split/video.m3u8\"></video>");
    }
    if (url.pathname === "/caption.html") {
      return res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
        .end("<!doctype html><title>Caption</title><video id=\"v\" controls preload=\"auto\" src=\"" + mediaOrigin + "/fixture.mp4\"><track kind=\"captions\" label=\"English\" srclang=\"en\" src=\"/captions.vtt\" default></video>");
    }
    if (url.pathname === "/shadow.html") {
      return res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
        .end("<!doctype html><title>Shadow</title><svg width=\"16\" height=\"16\"><circle cx=\"8\" cy=\"8\" r=\"7\"/></svg>"
          + "<div id=\"host\"></div><script>const r=document.getElementById('host').attachShadow({mode:'closed'});"
          + "const v=document.createElement('video');v.id='v';v.controls=true;v.preload='auto';v.src='"
          + mediaOrigin + "/fixture.mp4';r.appendChild(v);window.v=v;</script>");
    }
    if (url.pathname === "/mse-manual.html") {
      return res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
        .end("<!doctype html><title>MSE manual</title><video id=\"v\" controls muted></video>");
    }
    res.writeHead(404).end("not found");
  });
  const mediaPort = await listen(mediaServer, options.mediaPort || 0);
  const iframePort = await listen(iframeServer, options.iframePort || 0);
  const appPort = await listen(appServer, options.appPort || 0);
  appOrigin = "http://" + HOST + ":" + appPort;
  iframeOrigin = "http://" + HOST + ":" + iframePort;
  mediaOrigin = "http://" + HOST + ":" + mediaPort;
  return {
    appOrigin, iframeOrigin, mediaOrigin, media, mseAvailable, servers: [appServer, iframeServer, mediaServer],
    openCounts: () => ({ ...openCounts }),
    urls: {
      master: mediaOrigin + "/hls/master.m3u8", mp4: mediaOrigin + "/fixture.mp4", preview: mediaOrigin + "/preview/preview.m3u8",
      splitVideo: mediaOrigin + "/split/video.m3u8", splitAudio: mediaOrigin + "/split/audio.m3u8", dash: mediaOrigin + "/dash/widevine.mpd",
      webm: mediaOrigin + "/fixture.webm", dashClear: mediaOrigin + "/dash/manifest.mpd",
      deep: mediaOrigin + "/deep/index.m3u8", expiry: mediaOrigin + "/expiry/index.m3u8",
      expired: mediaOrigin + "/expired-token.m3u8", failAfter: mediaOrigin + "/forbidden-after/1024",
      iframe: appOrigin + "/iframe.html", player: iframeOrigin + "/player.html", twoVideos: appOrigin + "/two-videos.html", mse: appOrigin + "/mse.html",
      directPage: appOrigin + "/direct.html", webmPage: appOrigin + "/webm.html", dashPage: appOrigin + "/dash.html",
      protectedPage: appOrigin + "/protected.html", splitPage: appOrigin + "/split.html", captionPage: appOrigin + "/caption.html",
      shadowPage: appOrigin + "/shadow.html", mseManualPage: appOrigin + "/mse-manual.html", roundtripPage: appOrigin + "/roundtrip.html",
    },
  };
}

async function stop(fixture) {
  if (!fixture || !Array.isArray(fixture.servers)) return;
  for (const server of fixture.servers) {
    try { server.closeAllConnections?.(); } catch { /* already closed */ }
  }
  await Promise.all(fixture.servers.map(close));
}

module.exports = { HOST, start, stop, classifyOpen };
