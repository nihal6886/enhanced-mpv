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
  let claimed = false;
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
    claimed = true;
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
      lastActivity = now();
    });
  });

  const idleTimer = schedule(() => {
    // Idle cleanup applies only while no reader is attached; a claimed but
    // paused lease (reader connected, no flow) survives until its owner
    // closes it or the reader goes away and the idle window then lapses.
    const hasReader = [channels.video, channels.audio]
      .some((ch) => ch.res && !ch.res.writableEnded);
    if (!hasReader && now() - lastActivity > MSE_IDLE_TIMEOUT_MS) close();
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

  // Whole-append admission (WP-06): assemble-once semantics live in the
  // append queue; here a full channel drops the entire append and never
  // evicts a paused reader's queued bytes or the immutable init segment.
  function pushAppend(kind, buf) {
    if (closed) return "closed";
    if (!buf || !buf.length) return "dropped";
    const ch = kind === "audio" ? channels.audio : channels.video;
    if (ch.ended) return "dropped";
    lastActivity = now();
    if (ch.res && !ch.res.writableEnded) {
      if ((Number(ch.res.writableLength) || 0) + buf.length > MSE_MAX_QUEUED_BYTES) return "dropped";
      ch.res.write(buf);
      return "accepted";
    }
    if (ch.queuedBytes + buf.length > MSE_MAX_QUEUED_BYTES) return "dropped";
    ch.queue.push(buf);
    ch.queuedBytes += buf.length;
    return "accepted";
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
        pushAppend,
        endStream,
        close,
        isClosed: () => closed,
        isClaimed: () => claimed,
      });
    });
  });
}

const APPEND_MAX_SLICE_BYTES = 256 * 1024;
const APPEND_MAX_TOTAL_BYTES = 8 * 1024 * 1024;
const APPEND_WINDOW = 4;
const APPEND_EXPIRY_MS = 1000;

// Bounded whole-append assembly (WP-06), shared semantics with the browser
// bridge-session copy. Slices buffer until their append is complete; only a
// complete assembly is pushed (exactly once, in slice order). Conflicting
// duplicates, gaps past the expiry sweep, and order violations cancel the
// generation. With ordered:true (the host layer) appends deliver strictly
// in sequence per kind; the worker layer forwards completed assemblies in
// arrival order under a four-assembly in-flight window.
function createAppendQueue(options = {}) {
  const pushFn = typeof options.push === "function" ? options.push : () => ({ status: "accepted" });
  const clock = typeof options.now === "function" ? options.now : Date.now;
  const ordered = options.ordered === true;
  let cancelled = false;
  let cancelCode = "MSE_GAP";
  let inFlight = 0;
  let queuedBytes = 0;
  const kinds = {
    video: { next: 1, assemblies: new Map() },
    audio: { next: 1, assemblies: new Map() },
  };

  function reply(part, ok, code, status) {
    return {
      reply: "relayPart",
      requestId: part && part.requestId !== undefined ? part.requestId : null,
      ok,
      code,
      data: { append: part?.append ?? null, index: part?.index ?? null, status },
    };
  }

  function clearAll() {
    for (const st of Object.values(kinds)) st.assemblies.clear();
    queuedBytes = 0;
  }

  function sweep() {
    if (cancelled) return;
    const t = clock();
    for (const st of Object.values(kinds)) {
      for (const [append, asm] of st.assemblies) {
        if (t - asm.firstSeen > APPEND_EXPIRY_MS) {
          queuedBytes = Math.max(0, queuedBytes - asm.bytes);
          st.assemblies.delete(append);
          cancelled = true;
        }
      }
    }
  }

  function cancelCodeFor(reason) {
    const value = reason && typeof reason === "object" ? (reason.code || reason.reason) : reason;
    return value === "MSE_CLOCK" || value === "clock" ? "MSE_CLOCK" : "MSE_GAP";
  }

  function cancelGeneration(reason) {
    const code = cancelCodeFor(reason);
    if (!cancelled || code === "MSE_CLOCK") cancelCode = code;
    cancelled = true;
    clearAll();
  }

  async function deliver(kind, st, asm, triggerPart) {
    const buffer = Buffer.concat(
      Array.from({ length: asm.count }, (_, i) => asm.parts.get(i)));
    inFlight += 1;
    let result;
    try {
      result = await pushFn({ kind, append: asm.append, index: triggerPart.index, count: asm.count }, buffer);
    } catch {
      result = { status: "dropped" };
    }
    inFlight -= 1;
    st.assemblies.delete(asm.append);
    queuedBytes = Math.max(0, queuedBytes - asm.bytes);
    if (ordered) st.next = asm.append + 1;
    const status = result && result.status === "accepted" ? "accepted"
      : result && result.status === "closed" ? "closed" : "dropped";
    if (status !== "accepted") cancelGeneration();
    return status;
  }

  async function accept(part) {
    if (cancelled) return reply(part, false, cancelCode, "dropped");
    sweep();
    if (cancelled) return reply(part, false, cancelCode, "dropped");
    const validShape = part && typeof part === "object" &&
      (part.kind === "video" || part.kind === "audio") &&
      Number.isInteger(part.append) && part.append >= 1 &&
      Number.isInteger(part.count) && part.count >= 1 && part.count <= 32 &&
      Number.isInteger(part.index) && part.index >= 0 && part.index < part.count &&
      typeof part.dataBase64 === "string" && part.dataBase64.length > 0 &&
      /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(part.dataBase64);
    if (!validShape) return reply(part, false, "MSE_GAP", "dropped");
    const buf = Buffer.from(part.dataBase64, "base64");
    if (buf.length > APPEND_MAX_SLICE_BYTES || buf.toString("base64") !== part.dataBase64) {
      return reply(part, false, "MSE_PRESSURE", "dropped");
    }
    const st = kinds[part.kind];
    if (ordered && part.append < st.next) return reply(part, false, "MSE_GAP", "dropped");
    let asm = st.assemblies.get(part.append);
    if (!asm) {
      asm = { append: part.append, count: part.count, parts: new Map(), bytes: 0, firstSeen: clock() };
      st.assemblies.set(part.append, asm);
    }
    if (asm.count !== part.count) {
      cancelGeneration();
      return reply(part, false, "MSE_GAP", "dropped");
    }
    const existing = asm.parts.get(part.index);
    if (existing) {
      if (existing.equals(buf)) return reply(part, true, "OK", "buffered");
      cancelGeneration();
      return reply(part, false, "MSE_GAP", "dropped");
    }
    if (asm.bytes + buf.length > APPEND_MAX_TOTAL_BYTES ||
        queuedBytes + buf.length > APPEND_MAX_TOTAL_BYTES) {
      st.assemblies.delete(part.append);
      queuedBytes = Math.max(0, queuedBytes - asm.bytes);
      return reply(part, false, "MSE_PRESSURE", "dropped");
    }
    asm.parts.set(part.index, buf);
    asm.bytes += buf.length;
    queuedBytes += buf.length;
    if (asm.parts.size < asm.count) {
      const code = part.append === 1 ? "MSE_INIT" : "OK";
      return reply(part, true, code, "buffered");
    }
    if (ordered && part.append !== st.next) {
      return reply(part, true, "OK", "buffered");
    }
    let finalStatus = null;
    for (;;) {
      const current = st.assemblies.get(ordered ? st.next : part.append);
      if (!current || current.parts.size < current.count) break;
      if (inFlight >= APPEND_WINDOW) {
        st.assemblies.delete(current.append);
        queuedBytes = Math.max(0, queuedBytes - current.bytes);
        return reply(part, false, "MSE_PRESSURE", "dropped");
      }
      const status = await deliver(part.kind, st, current, part);
      if (current.append === part.append) finalStatus = status;
      if (status !== "accepted") break;
      if (!ordered) break;
    }
    if (finalStatus === "accepted") return reply(part, true, "OK", "accepted");
    if (finalStatus === "closed") return reply(part, false, "CANCELLED", "closed");
    if (finalStatus === "dropped") return reply(part, false, "MSE_PRESSURE", "dropped");
    return reply(part, true, "OK", "buffered");
  }

  // close("MSE_CLOCK") (or "clock") marks a clock/offset cancellation so
  // later parts answer MSE_CLOCK; a plain close() stays MSE_GAP.
  function close(reason) {
    cancelGeneration(reason);
  }

  return { accept, close };
}

module.exports = { startMseStreamRelay, createAppendQueue };
