"use strict";

const http = require("node:http");
const crypto = require("node:crypto");

const MSE_MAX_QUEUED_BYTES = 16 * 1024 * 1024;
const MSE_IDLE_TIMEOUT_MS = 30000;

// Last-resort relay for a DRM-free MediaSource player whose segments never
// appear as sniffable manifests. The extension pushes coded chunks here and mpv
// opens the loopback URL as a progressive stream. A bounded queue bridges startup.
// The init buffer is separate and survives every reader disconnect.
function startMseStreamRelay(options = {}, runtime = {}) {
  const now = runtime.now || Date.now;
  const createServer = runtime.createServer || http.createServer;
  const schedule = runtime.setInterval || setInterval;
  const cancel = runtime.clearInterval || clearInterval;
  const token = crypto.randomBytes(12).toString("hex");
  const tracks = Array.isArray(options.tracks) ? options.tracks : [];
  const videoTrack = tracks.find((t) => t && t.kind === "video") || null;
  const audioTrack = tracks.find((t) => t && t.kind === "audio") || null;
  function channel(track, mime) {
    const init = typeof track?.initBase64 === "string" ? track.initBase64 : "";
    return {
      mime: track?.mime || mime,
      initBuffer: Buffer.from(init, "base64"),
      queue: [], queuedBytes: 0, res: null, ended: false,
    };
  }
  const channels = { video: channel(videoTrack, "video/mp4"), audio: channel(audioTrack, "audio/mp4") };

  let closed = false;
  let lastActivity = now();
  const server = createServer((req, res) => {
    lastActivity = now();
    const parts = String(req.url || "").split("?")[0].split("/").filter(Boolean);
    if (parts[0] !== token || (parts[1] !== "video" && parts[1] !== "audio")) {
      res.writeHead(404);
      res.end("Not found");
      return;
    }
    const ch = channels[parts[1]];
    if (ch.res && !ch.res.writableEnded) {
      try { ch.res.end(); } catch { /* ignore */ }
    }
    res.writeHead(200, {
      "Content-Type": ch.mime,
      "Cache-Control": "no-store",
    });
    ch.res = res;
    if (ch.initBuffer.length && !res.writableEnded) {
      res.write(ch.initBuffer);
    }
    for (const chunk of ch.queue) {
      if (!res.writableEnded && (res.writableLength || 0) + chunk.length <= MSE_MAX_QUEUED_BYTES) res.write(chunk);
    }
    ch.queue = [];
    ch.queuedBytes = 0;
    if (ch.ended && !res.writableEnded) res.end();
    res.on("close", () => {
      if (ch.res === res) ch.res = null;
    });
  });

  const idleTimer = schedule(() => {
    if (now() - lastActivity > MSE_IDLE_TIMEOUT_MS) close();
  }, 5000);
  if (typeof idleTimer.unref === "function") idleTimer.unref();

  function pushChunk(kind, buf) {
    if (closed || !buf || !buf.length) return false;
    const ch = kind === "audio" ? channels.audio : channels.video;
    if (ch.ended) return false;
    lastActivity = now();
    if (buf.length > MSE_MAX_QUEUED_BYTES) return true;
    if (ch.res && !ch.res.writableEnded) {
      if ((Number(ch.res.writableLength) || 0) + buf.length > MSE_MAX_QUEUED_BYTES) {
        // Backpressure is not a closed relay: drop this excess chunk so a
        // paused player cannot grow memory without bound, and keep the socket
        // open for the chunks that arrive after playback resumes.
        return true;
      }
      ch.res.write(buf);
      return true;
    }
    while (ch.queuedBytes + buf.length > MSE_MAX_QUEUED_BYTES && ch.queue.length > 0) {
      const dropped = ch.queue.shift();
      ch.queuedBytes = Math.max(0, ch.queuedBytes - dropped.length);
    }
    ch.queue.push(buf);
    ch.queuedBytes += buf.length;
    return true;
  }

  function endStream() {
    for (const ch of [channels.video, channels.audio]) {
      ch.ended = true;
      if (closed) { ch.queue = []; ch.queuedBytes = 0; }
      if (ch.res && !ch.res.writableEnded) {
        try { ch.res.end(); } catch { /* ignore */ }
      }
    }
  }

  function close() {
    if (closed) return;
    closed = true;
    cancel(idleTimer);
    if (typeof options.onClose === "function") {
      try { options.onClose(token); } catch { /* ignore */ }
    }
    endStream();
    try {
      if (typeof server.closeAllConnections === "function") server.closeAllConnections();
      server.close();
    } catch { /* ignore */ }
  }

  return new Promise((resolve, reject) => {
    server.once("error", (err) => {
      cancel(idleTimer);
      reject(err);
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = addr && addr.port;
      const base = `http://127.0.0.1:${port}/${token}`;
      resolve({
        token,
        port,
        videoRelayUrl: videoTrack ? `${base}/video` : "",
        audioRelayUrl: audioTrack ? `${base}/audio` : "",
        pushChunk,
        endStream,
        close,
        isClosed: () => closed,
      });
    });
  });
}

module.exports = { startMseStreamRelay };
