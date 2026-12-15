"use strict";

// WP-16 host readiness gate. One decision per epoch: the load scope proves
// the IPC identity is still the armed load before any marker has an effect,
// the armed acknowledgement is awaited briefly (300 ms), a deferred seek is
// confirmed back into Lua, and the overall bound is 3000 ms from the arm
// (the load) or 1500 ms from a successful deferred seek, whichever is later.
// A timeout maps to exactly one of AUDIO_MISSING, SEEK_UNSETTLED or
// NO_MOTION. Markers for another epoch/entry, or after the decision, are
// inert.

const ARM_WAIT_MS = 300;
const READY_BOUND_MS = 3000;
const SEEK_SETTLE_MS = 1500;
const READINESS_STAGES = new Set(["armed", "motion", "audioReady", "ready", "timeout"]);

function createReadiness(deps = {}) {
  const scope = deps.scope || null;
  const now = typeof deps.now === "function" ? deps.now : Date.now;
  const send = typeof deps.send === "function" ? deps.send : null;
  let closed = false;
  let current = null;

  const ownsNow = async () => {
    if (!scope || typeof scope.owns !== "function") return true;
    try { return Boolean(await scope.owns()); } catch { return false; }
  };

  function timeoutCode(state) {
    if (state.audioRequired && !state.audioReadySeen) return "AUDIO_MISSING";
    if (state.seekRequired && !state.seekSettled) return "SEEK_UNSETTLED";
    return "NO_MOTION";
  }

  function settle(state, result) {
    if (state.decided) return;
    state.decided = true;
    state.result = result;
    for (const resolve of [...state.waiters]) resolve(result);
    state.waiters.clear();
    for (const resolve of [...state.armWaiters]) resolve(state.armedSeen);
    state.armWaiters.clear();
  }

  async function arm(epoch, entryId, options = {}) {
    if (closed) return false;
    const epochNum = Number(epoch);
    const entryNum = Number(entryId);
    if (!Number.isFinite(epochNum) || !Number.isFinite(entryNum)) return false;
    if (!(await ownsNow())) return false;
    const state = {
      epoch: epochNum,
      entryId: entryNum,
      target: Math.max(0, Number(options.target) || 0),
      audioRequired: options.audio === true || options.audio === "yes",
      seekRequired: options.seek === true || options.seek === "yes",
      armedSeen: false,
      motionSeen: false,
      audioReadySeen: false,
      seekSettled: false,
      seekSent: false,
      seekSentAtMs: null,
      armedAtMs: now(),
      decided: false,
      result: null,
      lastStage: null,
      lastPosition: 0,
      waiters: new Set(),
      armWaiters: new Set(),
    };
    current = state;
    if (send) {
      await send(["script-message", "enhanced-mpv-ready", String(state.epoch),
        String(state.entryId), String(state.target),
        state.audioRequired ? "yes" : "no", state.seekRequired ? "yes" : "no"]);
    }
    return true;
  }

  function onMarker(marker) {
    if (closed || !current || current.decided || !marker ||
        marker.event !== "readiness") return false;
    if (Number(marker.epoch) !== current.epoch ||
        Number(marker.entryId) !== current.entryId) return false;
    const stage = String(marker.stage || "");
    if (!READINESS_STAGES.has(stage)) return false;
    const state = current;
    // Recheck IPC identity before any effect; a stale scope drops the mark.
    (async () => {
      if (!(await ownsNow())) return;
      if (closed || current !== state || state.decided) return;
      state.lastStage = stage;
      if (Number.isFinite(Number(marker.position))) {
        state.lastPosition = Number(marker.position);
      }
      if (stage === "armed") {
        state.armedSeen = true;
        for (const resolve of [...state.armWaiters]) resolve(true);
        state.armWaiters.clear();
      } else if (stage === "motion") {
        state.motionSeen = true;
        if (state.seekRequired && state.seekSent) state.seekSettled = true;
      } else if (stage === "audioReady") {
        state.audioReadySeen = true;
        if (state.seekRequired && state.seekSent && state.motionSeen) {
          state.seekSettled = true;
        }
      } else if (stage === "ready") {
        settle(state, { ok: true, code: "OK" });
      } else if (stage === "timeout") {
        settle(state, { ok: false, code: timeoutCode(state) });
      }
    })().catch(() => {});
    return true;
  }

  function waitArmed(ms = ARM_WAIT_MS) {
    const state = current;
    if (!state || closed) return Promise.resolve(false);
    if (state.armedSeen) return Promise.resolve(true);
    if (state.decided) return Promise.resolve(false);
    const bound = Number.isFinite(Number(ms)) && Number(ms) > 0 ? Number(ms) : ARM_WAIT_MS;
    return new Promise((resolve) => {
      const done = (value) => { clearTimeout(timer); state.armWaiters.delete(done); resolve(value); };
      const timer = setTimeout(() => { state.armWaiters.delete(done); resolve(state.armedSeen); }, bound);
      if (timer && typeof timer.unref === "function") timer.unref();
      state.armWaiters.add(done);
    });
  }

  function wait(ms = READY_BOUND_MS) {
    const state = current;
    if (!state) return Promise.resolve({ ok: false, code: "NO_MOTION" });
    if (state.decided) return Promise.resolve(state.result);
    const bound = Number.isFinite(Number(ms)) && Number(ms) > 0 ? Number(ms) : READY_BOUND_MS;
    return new Promise((resolve) => {
      const done = (result) => { clearTimeout(timer); state.waiters.delete(done); resolve(result); };
      const onTimer = () => {
        const at = now();
        let deadline = state.armedAtMs + bound;
        if (state.seekSentAtMs != null) {
          deadline = Math.max(deadline, state.seekSentAtMs + SEEK_SETTLE_MS);
        }
        if (at < deadline) {
          timer = setTimeout(onTimer, Math.max(1, deadline - at));
          if (timer && typeof timer.unref === "function") timer.unref();
          return;
        }
        state.waiters.delete(done);
        settle(state, { ok: false, code: timeoutCode(state) });
        resolve(state.result);
      };
      let timer = setTimeout(onTimer, bound);
      if (timer && typeof timer.unref === "function") timer.unref();
      state.waiters.add(done);
    });
  }

  async function noteSeekSent() {
    const state = current;
    if (!state || closed || state.decided) return false;
    state.seekSent = true;
    state.seekSentAtMs = now();
    if (send) {
      await send(["script-message", "enhanced-mpv-seek-sent",
        String(state.epoch), String(state.entryId)]);
    }
    return true;
  }

  function snapshot() {
    if (!current) return null;
    const copy = { ...current };
    delete copy.waiters;
    delete copy.armWaiters;
    return copy;
  }

  function close() {
    if (closed) return;
    closed = true;
    if (current) settle(current, { ok: false, code: "CANCELLED" });
  }

  return { arm, onMarker, wait, waitArmed, noteSeekSent, snapshot, close };
}

module.exports = {
  createReadiness, ARM_WAIT_MS, READY_BOUND_MS, SEEK_SETTLE_MS, READINESS_STAGES,
};
