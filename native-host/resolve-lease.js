"use strict";

// One memory-only resolver lease per port (WP-08). A click joins the single
// in-flight extraction instead of waiting and then extracting again; results
// never touch disk on this path. Subscriber sets are worker memory only: the
// last subscriber leaving aborts the run, and a superseded run's late result
// is discarded by generation.

const UNCLAIMED_TTL_MS = 30000;
const EXPIRY_MARGIN_MS = 5000;
const EXIT_CONFIRM_MS = 400;

function audioKey(track) {
  if (!track || typeof track !== "object") return "default";
  const id = String(track.id || "").trim();
  const language = String(track.language || "").trim().toLowerCase();
  if (track.isDefault === true && !id) return "default";
  return id ? "id:" + id : language ? "lang:" + language : "default";
}

function identityKey(input) {
  return [
    String(input?.pageUrl || ""),
    Number(input?.height) || 0,
    audioKey(input?.selectedAudioTrack),
  ].join("|");
}

function entryExpiryMs(entry, completedAt) {
  const unclaimedCap = completedAt + UNCLAIMED_TTL_MS;
  let ms = 0;
  if (entry && Number.isFinite(Number(entry.expiresAtMs)) && Number(entry.expiresAtMs) > 0) {
    ms = Number(entry.expiresAtMs);
  } else if (entry && Number.isFinite(Number(entry.expiresAt)) && Number(entry.expiresAt) > 0) {
    const raw = Number(entry.expiresAt);
    ms = raw < 10000000000 ? raw * 1000 : raw;
  }
  return ms > 0 ? Math.min(unclaimedCap, ms - EXPIRY_MARGIN_MS) : unclaimedCap;
}

function createResolveLease(deps = {}) {
  const resolveFn = typeof deps.resolve === "function" ? deps.resolve : null;
  const now = typeof deps.now === "function" ? deps.now : Date.now;
  const abortFn = typeof deps.abort === "function" ? deps.abort : null;
  let generation = 0;
  let running = null;
  let ready = null;
  let failedKey = null;
  let terminating = null;

  function abortRun(run) {
    generation += 1;
    if (running === run) running = null;
    if (run.promise) {
      terminating = run;
      run.promise.then(() => { if (terminating === run) terminating = null; });
    }
    try { run.controller?.abort(); } catch { /* already aborted */ }
    try { abortFn?.(run.controller?.signal); } catch { /* abort is best effort */ }
  }

  // A cancelled join's child may ignore its signal: no independent fallback
  // may start until the resolver promise settles, and only within 400 ms.
  // Uncertain termination answers EXTRACT_BUSY instead of a plain miss.
  async function confirmExit(run) {
    if (!run || !run.promise) return true;
    let timer = null;
    const exited = await Promise.race([
      run.promise.then(() => true, () => true),
      new Promise((resolve) => { timer = setTimeout(() => resolve(false), EXIT_CONFIRM_MS); }),
    ]);
    if (timer) clearTimeout(timer);
    if (exited && terminating === run) terminating = null;
    return exited;
  }

  function busy() {
    return { state: "failed", code: "EXTRACT_BUSY", entry: null };
  }

  function start(input) {
    const requestId = input?.requestId ?? null;
    const reply = (state) => ({
      reply: "warmPage", requestId, ok: true, code: "OK", data: { state },
    });
    if (!resolveFn || !input || typeof input.pageUrl !== "string" || !input.pageUrl) {
      return Promise.resolve(reply("skipped"));
    }
    const key = identityKey(input);
    const holder = input.holderId == null ? "shared" : String(input.holderId);
    if (ready && ready.key === key && now() < ready.expiresAt) {
      ready.subscribers.add(holder);
      return Promise.resolve(reply("ready"));
    }
    if (running && running.key === key) {
      running.subscribers.add(holder);
      return Promise.resolve(reply("running"));
    }
    if (running) abortRun(running);
    ready = null;
    failedKey = null;
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    const run = {
      key, controller, gen: ++generation, subscribers: new Set([holder]), promise: null,
    };
    running = run;
    run.promise = (async () => {
      try {
        const entry = await resolveFn(input, controller ? controller.signal : undefined);
        if (run.gen !== generation) return;
        running = null;
        if (!entry || entry.overflow === true || entry.throttled === true) {
          failedKey = key;
          return;
        }
        const completedAt = now();
        ready = {
          key, entry, subscribers: new Set(run.subscribers),
          expiresAt: entryExpiryMs(entry, completedAt),
        };
      } catch {
        if (run.gen !== generation) return;
        running = null;
        failedKey = key;
      }
    })();
    return Promise.resolve(reply("running"));
  }

  async function take(input, ms) {
    const key = identityKey(input || {});
    const holder = input && input.holderId != null ? String(input.holderId) : "shared";
    if (ready && ready.key === key) {
      if (now() >= ready.expiresAt) {
        ready = null;
        return { state: "expired", entry: null };
      }
      const entry = ready.entry;
      ready = null;
      return { state: "hit", entry };
    }
    if (failedKey === key) return { state: "failed", entry: null };
    if (!running || running.key !== key) {
      if (terminating && !(await confirmExit(terminating))) return busy();
      return { state: "miss", entry: null };
    }
    running.subscribers.add(holder);
    const run = running;
    const timeoutMs = Number.isFinite(Number(ms)) && Number(ms) > 0 ? Number(ms) : 8500;
    let timer = null;
    const timedOut = await Promise.race([
      run.promise.then(() => false),
      new Promise((resolve) => { timer = setTimeout(() => resolve(true), timeoutMs); }),
    ]);
    if (timer) clearTimeout(timer);
    if (timedOut) {
      run.subscribers.delete(holder);
      if (!run.subscribers.size && running === run) {
        abortRun(run);
        if (!(await confirmExit(run))) return busy();
      }
      return { state: "miss", entry: null };
    }
    if (ready && ready.key === key) {
      if (now() >= ready.expiresAt) {
        ready = null;
        return { state: "expired", entry: null };
      }
      const entry = ready.entry;
      ready = null;
      return { state: "joined", entry };
    }
    if (failedKey === key) return { state: "failed", entry: null };
    return { state: "miss", entry: null };
  }

  function leave(holderId) {
    const holder = holderId == null ? "shared" : String(holderId);
    if (running) {
      running.subscribers.delete(holder);
      if (!running.subscribers.size) abortRun(running);
    }
    if (ready) ready.subscribers.delete(holder);
  }

  function invalidate(status) {
    if (status === 401 || status === 403 || status === 410) ready = null;
  }

  function close() {
    if (running) abortRun(running);
    else generation += 1;
    ready = null;
    failedKey = null;
  }

  return { start, take, leave, invalidate, close };
}

module.exports = { createResolveLease };
