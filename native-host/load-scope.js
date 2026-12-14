"use strict";

// One cancellable load identity per rung (WP-14). A scope binds one
// playlist entry in one session generation: it remembers exactly one
// loaded() promise, pins its epoch once the load lands, routes dependent
// commands through owns() before and after every await, and cancels as
// soon as the session advances to another load or the scope is disposed.
// No mutation may be issued from a stale scope.

function loadError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function createLoadScope(options = {}) {
  const session = options.session || null;
  const expected = options.expected || {};
  const now = typeof options.now === "function" ? options.now : Date.now;
  let disposed = false;
  let loadedPromise = null;
  let loadedValue = false;
  let loadedAtMs = null;
  const cleanups = new Set();
  const disposeCallbacks = new Set();
  const controller = new AbortController();
  const baseGeneration = () => {
    try {
      const current = session && typeof session.currentLoad === "function"
        ? session.currentLoad() : null;
      return current && Number.isSafeInteger(current.generation) ? current.generation : 0;
    } catch { return 0; }
  };
  let pinnedEpoch = Number.isSafeInteger(options.epoch) ? options.epoch : null;
  const baseGen = baseGeneration();

  function currentMatches(current) {
    if (!current) return false;
    if (pinnedEpoch != null) {
      if (current.generation !== pinnedEpoch) return false;
    } else if (!(current.generation >= baseGen)) {
      return false;
    }
    if (expected.entryId != null && current.id != null && current.id !== expected.entryId) return false;
    return true;
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    try { controller.abort(); } catch { /* already aborted */ }
    for (const cleanup of [...cleanups]) {
      try { cleanup(); } catch { /* best effort */ }
    }
    cleanups.clear();
    for (const fn of [...disposeCallbacks]) {
      try { fn(); } catch { /* best effort */ }
    }
    disposeCallbacks.clear();
  }

  function onDispose(fn) {
    if (typeof fn !== "function") return () => {};
    if (disposed) {
      try { fn(); } catch { /* best effort */ }
      return () => {};
    }
    disposeCallbacks.add(fn);
    return () => disposeCallbacks.delete(fn);
  }

  if (options.signal && typeof options.signal.addEventListener === "function") {
    const onAbort = () => dispose();
    if (options.signal.aborted) dispose();
    else {
      options.signal.addEventListener("abort", onAbort, { once: true });
      cleanups.add(() => {
        try { options.signal.removeEventListener("abort", onAbort); } catch { /* best effort */ }
      });
    }
  }

  // A new loadfile (or close) supersedes this scope: cancel its callbacks
  // before any dependent command can be routed through it again.
  if (session && typeof session.onEvent === "function") {
    const offStart = session.onEvent("start-file", () => {
      if (disposed) return;
      try {
        const current = typeof session.currentLoad === "function" ? session.currentLoad() : null;
        if (current && pinnedEpoch != null && current.generation !== pinnedEpoch) dispose();
      } catch { /* listener errors never break the session */ }
    });
    const offEnd = session.onEvent("end-file", () => {
      if (!disposed && pinnedEpoch != null) dispose();
    });
    const offClose = session.onEvent("close", () => dispose());
    for (const off of [offStart, offEnd, offClose]) {
      if (typeof off === "function") cleanups.add(off);
    }
  }

  async function owns() {
    if (disposed || controller.signal.aborted) return false;
    try {
      if (!session) return false;
      if (typeof session.currentLoad === "function") {
        const current = session.currentLoad();
        if (!current || !current.loaded || !currentMatches(current)) return false;
        if (typeof session.ownsFileLoad === "function") {
          const ownedAgain = await session.ownsFileLoad(expected);
          if (!ownedAgain) return false;
          const again = session.currentLoad();
          if (!again || !again.loaded || !currentMatches(again)) return false;
        }
        return true;
      }
      if (typeof session.ownsFileLoad === "function") {
        return Boolean(await session.ownsFileLoad(expected));
      }
      // Minimal sessions expose only the scoped wait: its resolution is
      // the ownership evidence this scope has.
      return loadedValue;
    } catch {
      return false;
    }
  }

  function loaded(ms) {
    if (loadedPromise) return loadedPromise;
    const timeoutMs = Number.isFinite(Number(ms)) && Number(ms) > 0 ? Number(ms) : 9000;
    loadedPromise = (async () => {
      if (disposed || !session || typeof session.waitForFileLoadedEvent !== "function") return false;
      try {
        const waited = session.waitForFileLoadedEvent(timeoutMs, expected);
        const aborted = new Promise((resolve) => {
          controller.signal.addEventListener("abort", () => resolve(false), { once: true });
        });
        const ok = await Promise.race([waited, aborted]);
        if (!ok || disposed || controller.signal.aborted) return false;
        let current = null;
        if (typeof session.currentLoad === "function") {
          current = session.currentLoad();
          if (!current || !current.loaded || !currentMatches(current)) return false;
          if (!(await owns())) return false;
          current = session.currentLoad();
          if (!current || !current.loaded || !currentMatches(current)) return false;
        }
        if (current) pinnedEpoch = current.generation;
        loadedValue = true;
        loadedAtMs = now();
        return true;
      } catch {
        return false;
      }
    })();
    return loadedPromise;
  }

  async function send(command, timeoutMs) {
    if (disposed || controller.signal.aborted || !(await owns())) {
      throw loadError("LOAD_CHANGED", "load changed before send");
    }
    if (!session || typeof session.send !== "function") {
      throw loadError("LOAD_CHANGED", "no ipc session for load");
    }
    let reply;
    try {
      reply = await session.send(command, timeoutMs);
    } catch (err) {
      if (err && /timeout/i.test(String(err.message || err))) {
        throw loadError("LOAD_TIMEOUT", "load command timed out");
      }
      if (disposed || controller.signal.aborted) {
        throw loadError("LOAD_CHANGED", "load changed during send");
      }
      throw err;
    }
    if (disposed || controller.signal.aborted || !(await owns())) {
      throw loadError("LOAD_CHANGED", "load changed during send");
    }
    return reply;
  }

  return {
    loaded,
    owns,
    send,
    onDispose,
    dispose,
    get disposed() { return disposed; },
    get epoch() { return pinnedEpoch; },
    get loadedAt() { return loadedAtMs; },
  };
}

module.exports = { createLoadScope };
