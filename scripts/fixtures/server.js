"use strict";

const fs = require("fs");
const http = require("http");
const path = require("path");
const { makeMedia } = require("./make-media");

const HOST = "127.0.0.1";
const MIME = {
  ".html": "text/html; charset=utf-8", ".mp4": "video/mp4", ".m3u8": "application/vnd.apple.mpegurl",
  ".mpd": "application/dash+xml", ".ts": "video/mp2t", ".js": "text/javascript; charset=utf-8",
};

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
  const mediaServer = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://" + req.headers.host);
    if (options.playlistDelayMs && url.pathname === "/split/video.m3u8") {
      await new Promise((resolve) => setTimeout(resolve, options.playlistDelayMs));
    }
    const referer = String(req.headers.referer || "");
    const cors = { "access-control-allow-origin": "*" };
    if (url.pathname === "/fixture.mp4") return serveRange(req, res, media.mp4, throttle, Number(options.slowSeekDelayMs) || 0);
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
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end("<!doctype html><video controls src=\"" + appOrigin + "/media/hls/master.m3u8\"></video>");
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
    urls: {
      master: mediaOrigin + "/hls/master.m3u8", mp4: mediaOrigin + "/fixture.mp4", preview: mediaOrigin + "/preview/preview.m3u8",
      splitVideo: mediaOrigin + "/split/video.m3u8", splitAudio: mediaOrigin + "/split/audio.m3u8", dash: mediaOrigin + "/dash/widevine.mpd",
      expired: mediaOrigin + "/expired-token.m3u8", failAfter: mediaOrigin + "/forbidden-after/1024",
      iframe: appOrigin + "/iframe.html", player: iframeOrigin + "/player.html", twoVideos: appOrigin + "/two-videos.html", mse: appOrigin + "/mse.html",
    },
  };
}

async function stop(fixture) {
  if (!fixture || !Array.isArray(fixture.servers)) return;
  await Promise.all(fixture.servers.map(close));
}

module.exports = { HOST, start, stop };
