"use strict";

// One persistent mpv JSON-IPC session. A planned launch used to open a fresh
// named pipe / Unix socket for every get_property, sub-add and audio-add; this
// session keeps one connection and pipelines independent commands in a single
// write, demultiplexing replies by request_id. Event messages (file-loaded,
// property-change) are forwarded instead of being mistaken for a reply.

const net = require("net");

const DEFAULT_TIMEOUT_MS = 500;

function defaultConnect(target) {
  return process.platform === "win32" ? net.connect(target) : net.connect({ path: target });
}

function openIpcSession(target, deps = {}) {
  const connect = deps.connect || defaultConnect;
  const socket = connect(target);
  const pending = new Map();
  const batches = new Set();
  const listeners = new Map();
  let buffer = "";
  let closed = false;
  let requestSeq = 1000;

  const emit = (name, message) => {
    const set = listeners.get(name);
    if (set) for (const fn of [...set]) fn(message);
    const all = listeners.get("*");
    if (all) for (const fn of [...all]) fn(message);
  };

  const failBatch = (batch, error) => {
    if (batch.settled) return;
    batch.settled = true;
    clearTimeout(batch.timer);
    batches.delete(batch);
    for (const entry of batch.entries) pending.delete(entry.requestId);
    batch.reject(error);
  };

  const failAll = (error) => {
    if (closed) return;
    closed = true;
    for (const batch of [...batches]) failBatch(batch, error);
    emit("close", { event: "close", error: String((error && error.message) || error) });
  };

  socket.on("data", (chunk) => {
    buffer += chunk.toString("utf8");
    const lines = buffer.split("\n");
    buffer = lines.pop() || "";
    for (const line of lines) {
      if (!line.trim()) continue;
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      if (!message || typeof message !== "object") continue;
      if (message.request_id != null) {
        const entry = pending.get(message.request_id);
        if (!entry) continue;
        pending.delete(message.request_id);
        entry.batch.replies.set(message.request_id, message);
        if (entry.batch.replies.size === entry.batch.entries.length) {
          entry.batch.settled = true;
          clearTimeout(entry.batch.timer);
          batches.delete(entry.batch);
          entry.batch.resolve(entry.batch.entries.map((item) => entry.batch.replies.get(item.requestId)));
        }
        continue;
      }
      if (typeof message.event === "string") emit(message.event, message);
    }
  });
  socket.on("error", (error) => failAll(error));
  socket.on("close", () => failAll(new Error("ipc session closed")));

  function nextRequestId() {
    requestSeq = 1000 + ((requestSeq - 1000 + 1) % 1000000);
    return requestSeq;
  }

  function batchSend(commands, timeoutMs = DEFAULT_TIMEOUT_MS) {
    if (closed) return Promise.reject(new Error("ipc session closed"));
    const list = Array.isArray(commands) ? commands : [commands];
    if (!list.length) return Promise.resolve([]);
    return new Promise((resolve, reject) => {
      const batch = {
        entries: [], replies: new Map(), timer: null, settled: false, resolve, reject,
      };
      for (const command of list) {
        const requestId = nextRequestId();
        batch.entries.push({ requestId, command });
        pending.set(requestId, { batch });
      }
      // One write for the whole batch: mpv answers independently, and the
      // request_id map restores the caller's order even when replies race.
      const payload = batch.entries
        .map((entry) => JSON.stringify({ command: entry.command, request_id: entry.requestId }) + "\n")
        .join("");
      batches.add(batch);
      batch.timer = setTimeout(() => failBatch(batch, new Error("ipc timeout")), timeoutMs);
      try {
        socket.write(payload);
      } catch (error) {
        failBatch(batch, error);
      }
    });
  }

  function send(command, timeoutMs = DEFAULT_TIMEOUT_MS) {
    return batchSend([command], timeoutMs).then((replies) => replies[0]);
  }

  function onEvent(name, fn) {
    if (!listeners.has(name)) listeners.set(name, new Set());
    listeners.get(name).add(fn);
    return () => {
      const set = listeners.get(name);
      if (set) set.delete(fn);
    };
  }

  // Event-driven wait: subscribe first, then observe the two properties mpv
  // exposes for "a file is loaded". No polling backoff, no repeated socket
  // handshakes. Resolves false on timeout, never rejects.
  function waitForFileLoadedEvent(timeoutMs = 2000) {
    if (closed) return Promise.resolve(false);
    return new Promise((resolve) => {
      let idleActive = null;
      let filename = "";
      let settled = false;
      const cleanups = [];
      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        for (const cleanup of cleanups) cleanup();
        resolve(value);
      };
      const check = () => {
        if (idleActive === false && typeof filename === "string" && filename.length > 0) finish(true);
      };
      const timer = setTimeout(() => finish(false), timeoutMs);
      cleanups.push(onEvent("file-loaded", () => finish(true)));
      cleanups.push(onEvent("close", () => finish(false)));
      cleanups.push(onEvent("property-change", (message) => {
        if (message.id === 1 || message.name === "idle-active") idleActive = message.data;
        else if (message.id === 2 || message.name === "filename") filename = message.data;
        else return;
        check();
      }));
      batchSend([
        ["observe_property", 1, "idle-active"],
        ["observe_property", 2, "filename"],
      ], Math.min(timeoutMs, DEFAULT_TIMEOUT_MS)).catch(() => finish(false));
    });
  }

  function close() {
    if (closed) return;
    failAll(new Error("ipc session closed"));
    try { socket.end(); } catch { /* already gone */ }
    try { socket.destroy(); } catch { /* already gone */ }
  }

  return {
    target,
    send,
    batchSend,
    onEvent,
    waitForFileLoadedEvent,
    close,
    get closed() { return closed; },
    get pendingCount() { return pending.size; },
  };
}

module.exports = { openIpcSession };
