"use strict";

// WP-17: one supervised idle prime player. The browser asks for a prime on
// real foreground intent; the host spawns mpv idle/hidden (no URL, no media
// request) and verifies idle-active on the prime's own session. A later
// negotiated handoff may claim it exactly once: arm ack within 120 ms, then
// one loadfile dispatch — a lost reply reconciles against the playlist for
// 300 ms and never re-dispatches. Any other outcome retires the prime and
// the caller falls back to a normal supervised spawn.

const IDLE_DEADLINE_MS = 1500;
const CLAIM_DEADLINE_MS = 10000;
const ARM_ACK_MS = 120;
const RECONCILE_MS = 300;
const IDLE_POLL_MS = 25;

function delay(ms) {
  // Stay ref'd: callers await this as their only settler (idle poll,
  // reconcile), and Node 20 drains an unref'd timer mid-await.
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

function isDirectEntry(entry) {
  if (!entry || typeof entry !== "object") return false;
  const url = String(entry.url || "");
  if (!url) return false;
  if (entry.kind === "youtube-extracted") return true;
  const kind = String(entry.kind || "").toLowerCase();
  if (kind === "page" || /hls|dash|m3u8|mpd/.test(kind)) return false;
  return /\.(mp4|webm|m4v|mov|mkv)([?#]|$)/i.test(url) ||
    kind === "mp4" || kind === "direct" || kind === "progressive";
}

function createPrime(deps = {}) {
  const spawn = typeof deps.spawn === "function" ? deps.spawn : null;
  const now = typeof deps.now === "function" ? deps.now : Date.now;
  const signal = deps.signal || null;
  const idleDeadlineMs = deps.idleDeadlineMs ?? IDLE_DEADLINE_MS;
  const claimDeadlineMs = deps.claimDeadlineMs ?? CLAIM_DEADLINE_MS;
  const armAckMs = deps.armAckMs ?? ARM_ACK_MS;
  const reconcileMs = deps.reconcileMs ?? RECONCILE_MS;

  let child = null;
  let session = null;
  let pipe = null;
  let pid = null;
  let state = "new";
  let exited = false;
  let claimTimer = null;
  let markerOff = null;

  const onAbort = () => close();
  if (signal && typeof signal.addEventListener === "function") {
    if (signal.aborted) {
      state = "closed";
    } else {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  }

  function close() {
    if (state === "closed") return;
    state = "closed";
    if (claimTimer) { clearTimeout(claimTimer); claimTimer = null; }
    if (markerOff) { try { markerOff(); } catch { /* already off */ } markerOff = null; }
    if (signal && typeof signal.removeEventListener === "function") {
      try { signal.removeEventListener("abort", onAbort); } catch { /* best effort */ }
    }
    try { session?.close?.(); } catch { /* already closed */ }
    try { child?.kill?.(); } catch { /* already gone */ }
  }

  async function start() {
    if (state !== "new" || !spawn || (signal && signal.aborted)) {
      if (state === "new") state = "closed";
      return false;
    }
    state = "starting";
    let spawned = null;
    try {
      spawned = await spawn();
    } catch {
      spawned = null;
    }
    if (!spawned || !spawned.child || !spawned.session) {
      state = "closed";
      return false;
    }
    child = spawned.child;
    session = spawned.session;
    pipe = spawned.pipe || null;
    pid = Number.isInteger(child.pid) ? child.pid : null;
    if (typeof child.once === "function") {
      child.once("exit", () => {
        exited = true;
        if (state !== "claimed") state = "closed";
        if (claimTimer) { clearTimeout(claimTimer); claimTimer = null; }
      });
    }
    if (signal && signal.aborted) { close(); return false; }
    // Verify PID and idle-active on the same session within the deadline.
    const deadline = now() + idleDeadlineMs;
    for (;;) {
      if (state === "closed" || exited) return false;
      try {
        const reply = await session.send(["get_property", "idle-active"], 200);
        if (reply && reply.error === "success" && reply.data === true) {
          state = "idle";
          claimTimer = setTimeout(() => close(), claimDeadlineMs);
          if (claimTimer && typeof claimTimer.unref === "function") claimTimer.unref();
          return true;
        }
      } catch { /* pipe not up yet: keep polling until the deadline */ }
      if (now() >= deadline) { close(); return false; }
      await delay(IDLE_POLL_MS);
    }
  }

  function claimEligibility(ctx) {
    const entry = ctx.entry || {};
    if (ctx.held !== true) return false;
    if (ctx.feeder === true || ctx.pageHook === true) return false;
    if (ctx.seek === true || ctx.deferredSeek === true) return false;
    if (Number.isInteger(ctx.fallbacks) && ctx.fallbacks > 0) return false;
    if (Array.isArray(ctx.fallbackEntries) && ctx.fallbackEntries.length > 0) return false;
    return isDirectEntry(entry);
  }

  async function claim(ctx = {}) {
    const ctxSignal = ctx.signal || null;
    const aborted = () => Boolean((signal && signal.aborted) ||
      (ctxSignal && ctxSignal.aborted));
    if (state !== "idle" || exited || aborted()) {
      if (state === "idle") close();
      return "cold";
    }
    if (!claimEligibility(ctx)) {
      close();
      return "cold";
    }
    const epoch = Number.isSafeInteger(Number(ctx.epoch)) ? Number(ctx.epoch) : 1;
    const rate = Number.isFinite(Number(ctx.rate)) && Number(ctx.rate) > 0 ? Number(ctx.rate) : 1;
    state = "arming";
    let ackResolve = null;
    const acked = new Promise((resolve) => { ackResolve = resolve; });
    if (typeof session.onMarker === "function") {
      markerOff = session.onMarker((marker) => {
        if (marker && marker.event === "prime-armed" && Number(marker.epoch) === epoch) {
          ackResolve(true);
        }
      });
    }
    const armJson = JSON.stringify({ epoch, held: true, rate, loader: false, rungs: [0] });
    let abortResolve = null;
    const abortedPromise = new Promise((resolve) => { abortResolve = resolve; });
    const onCtxAbort = () => abortResolve(true);
    if (ctxSignal && typeof ctxSignal.addEventListener === "function") {
      ctxSignal.addEventListener("abort", onCtxAbort, { once: true });
    }
    let ackOk = false;
    // Ref'd so a missing ack settles even with no other handle live; cleared
    // as soon as the race settles so a won ack leaves no timer behind.
    let ackTimer = null;
    const ackTimeout = new Promise((resolve) => {
      ackTimer = setTimeout(() => resolve(false), armAckMs);
    });
    try {
      await session.send(["script-message", "enhanced-mpv-arm", armJson], armAckMs);
      ackOk = await Promise.race([acked, ackTimeout, abortedPromise.then(() => false)]);
    } catch {
      ackOk = false;
    } finally {
      if (ackTimer) clearTimeout(ackTimer);
    }
    if (ctxSignal && typeof ctxSignal.removeEventListener === "function") {
      try { ctxSignal.removeEventListener("abort", onCtxAbort); } catch { /* best effort */ }
    }
    if (markerOff) { try { markerOff(); } catch { /* already off */ } markerOff = null; }
    if (!ackOk || exited || aborted()) {
      // Before dispatch a confirmed retirement permits a cold spawn.
      close();
      return "cold";
    }
    state = "armed";
    const url = String(ctx.entry.url || "");
    const options = ctx.loadfileOptions && typeof ctx.loadfileOptions === "object"
      ? ctx.loadfileOptions : {};
    try {
      if (Array.isArray(ctx.preCommands) && ctx.preCommands.length) {
        await session.batchSend(ctx.preCommands, 500);
      }
      if (aborted()) {
        // Cancelled after the arm but before dispatch: still a cold spawn.
        close();
        return "cold";
      }
      await session.send(["loadfile", url, "replace", -1, options],
        ctx.dispatchTimeoutMs ?? 1000);
      state = "claimed";
      if (claimTimer) { clearTimeout(claimTimer); claimTimer = null; }
      return "claimed";
    } catch {
      // Lost load reply: reconcile PID/playlist briefly; never dispatch twice.
      const deadline = now() + reconcileMs;
      while (now() < deadline) {
        if (exited || aborted()) break;
        try {
          const reply = await session.send(["get_property", "playlist"], 200);
          const list = Array.isArray(reply?.data) ? reply.data : [];
          const matches = list.filter((item) => item && item.filename === url);
          if (matches.length === 1) {
            state = "claimed";
            if (claimTimer) { clearTimeout(claimTimer); claimTimer = null; }
            return "claimed";
          }
        } catch { /* keep reconciling until the deadline */ }
        await delay(25);
      }
      close();
      return "uncertain";
    }
  }

  return {
    start,
    claim,
    close,
    get state() { return state; },
    get child() { return child; },
    get session() { return session; },
    get pipe() { return pipe; },
    get pid() { return pid; },
  };
}

module.exports = {
  createPrime, isDirectEntry, IDLE_DEADLINE_MS, CLAIM_DEADLINE_MS, ARM_ACK_MS, RECONCILE_MS,
};
