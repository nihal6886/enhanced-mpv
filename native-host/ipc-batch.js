"use strict";

// One persistent mpv JSON-IPC session. A planned launch used to open a fresh
// named pipe / Unix socket for every get_property, sub-add and audio-add; this
// session keeps one connection and pipelines independent commands in a single
// write, demultiplexing replies by request_id. Event messages (file-loaded,
// property-change) are forwarded instead of being mistaken for a reply.

const net = require("net");
const path = require("path");

const DEFAULT_TIMEOUT_MS = 500;

function defaultConnect(target) {
  return process.platform === "win32" ? net.connect(target) : net.connect({ path: target });
}

function samePlaylistPath(actual, expected) {
  if (actual === expected) return true;
  return process.platform === "win32" && typeof actual === "string" &&
    path.isAbsolute(actual) && path.isAbsolute(expected) &&
    path.normalize(actual).toLowerCase() === path.normalize(expected).toLowerCase();
}

async function readPlaylistEntry(send, expected) {
  const reply = await send(["get_property", "playlist"], DEFAULT_TIMEOUT_MS);
  const entry = Array.isArray(reply?.data) ? reply.data[expected.index] : null;
  if (reply?.error !== "success" || !Number.isSafeInteger(entry?.id) || entry.playing !== true ||
      !samePlaylistPath(entry.filename, expected.url) || expected.previousIds?.has(entry.id) ||
      (expected.entryId != null && expected.entryId !== entry.id)) return null;
  return entry.id;
}

async function pollLoadedEntry(send, expected, entryId) {
  const position = await send(["get_property", "time-pos"], DEFAULT_TIMEOUT_MS);
  return position?.error === "success" && Number.isFinite(position.data) &&
    await readPlaylistEntry(send, expected) === entryId;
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
  let startedEntryId = null;
  let loadedEntryId = null;
  let endedEntryId = null;
  let loadGeneration = 0;

  const emit = (name, message) => {
    if (name === "start-file") {
      loadGeneration += 1;
      startedEntryId = message.playlist_entry_id ?? null;
      loadedEntryId = null;
    } else if (name === "file-loaded") {
      const id = message.playlist_entry_id ?? startedEntryId;
      // An ID-less notification proves nothing and must never erase an
      // identity the scoped poll already published for this load.
      if (id != null && (startedEntryId == null || id === startedEntryId)) loadedEntryId = id;
    } else if (name === "end-file" &&
        (startedEntryId == null || message.playlist_entry_id == null || message.playlist_entry_id === startedEntryId)) {
      loadGeneration += 1;
      endedEntryId = message.playlist_entry_id ?? startedEntryId ?? loadedEntryId;
      startedEntryId = loadedEntryId = null;
    }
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
    startedEntryId = null;
    loadedEntryId = null;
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
  async function ownsFileLoad(expected) {
    if (closed) return false;
    const generation = loadGeneration;
    try {
      const id = await readPlaylistEntry(send, expected);
      if (id == null || (startedEntryId == null && id === endedEntryId) ||
          closed || generation !== loadGeneration) return false;
      if (startedEntryId != null && (startedEntryId !== id || loadedEntryId !== id)) return false;
      return true;
    } catch {
      return false;
    }
  }

  function waitForScopedLoad(timeoutMs, expected) {
    return new Promise((resolve) => {
      let settled = false;
      let checking = false;
      let poll;
      const finish = (loaded) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearTimeout(poll);
        offClose();
        offFileLoaded();
        resolve(loaded);
      };
      const check = async () => {
        if (checking || settled) return;
        checking = true;
        clearTimeout(poll);
        try {
          const generation = loadGeneration;
          const id = await readPlaylistEntry(send, expected);
          if (id == null) return;
          const eventConfirmed = loadedEntryId === id;
          // Late-connection poll: only with no observed start and no
          // conflicting current identity. The double playlist read plus a
          // finite time-pos (pollLoadedEntry) is the confirmation; an
          // observed start still requires its matching file-loaded above.
          const pollConfirmed = !eventConfirmed && startedEntryId == null &&
            loadedEntryId == null && id !== endedEntryId &&
            await pollLoadedEntry(send, expected, id);
          if (!eventConfirmed && !pollConfirmed) return;
          if (settled || closed || generation !== loadGeneration) return;
          if (pollConfirmed) {
            // No conflicting identity may have appeared during the poll.
            if (startedEntryId != null ||
                (loadedEntryId != null && loadedEntryId !== id)) return;
            // Publish synchronously before resolving: the scope rechecks
            // session.currentLoad() in the same generation right after the
            // wait, so the proof must already be visible there.
            loadedEntryId = id;
          }
          expected.entryId = id;
          finish(true);
        } catch {
          finish(false);
        } finally {
          checking = false;
          if (!settled) poll = setTimeout(check, 50);
        }
      };
      const timer = setTimeout(() => finish(false), timeoutMs);
      const offClose = onEvent("close", () => finish(false));
      const offFileLoaded = onEvent("file-loaded", check);
      void check();
    });
  }

  function waitForFileLoadedEvent(timeoutMs = 2000, expected) {
    if (closed) return Promise.resolve(false);
    if (expected) return waitForScopedLoad(timeoutMs, expected);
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

  function currentLoad() {
    return {
      id: loadedEntryId ?? startedEntryId,
      generation: loadGeneration,
      loaded: loadedEntryId != null && (startedEntryId == null || loadedEntryId === startedEntryId),
    };
  }

  return {
    target,
    send,
    batchSend,
    onEvent,
    waitForFileLoadedEvent,
    ownsFileLoad,
    currentLoad,
    close,
    get closed() { return closed; },
    get pendingCount() { return pending.size; },
  };
}

module.exports = { openIpcSession, readPlaylistEntry, pollLoadedEntry };
