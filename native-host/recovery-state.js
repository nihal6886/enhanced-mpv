"use strict";

// WP-23: one recovery ledger per launch. It checkpoints the latest settled
// authoritative snapshot, advances the epoch exactly once per failure
// (bridge-reset travels with the new epoch), caps distinct rungs at three
// including at most one owning-page grant, and produces a restore only for
// the rung/epoch that offered it — never for a stale reply, an exited
// child, or a sliding live window.

const RECOVERY_CODES = new Set([
  "SOURCE_CHANGED", "RETRY_EXHAUSTED", "PORT_LOST", "CONTROL_LOST", "RECOVERED",
]);
const MAX_DISTINCT_RUNGS = 3;

function createRecovery(options = {}) {
  const now = typeof options.now === "function" ? options.now : Date.now;
  const closeScope = typeof options.closeScope === "function" ? options.closeScope : null;
  const isReturnActive = typeof options.isReturnActive === "function" ? options.isReturnActive : null;
  let epoch = 1;
  let checkpointState = null;
  let pendingRestore = null;
  let currentKey = null;
  let finishedCode = null;
  let exhausted = false;
  let pageSeen = false;
  const seenKeys = new Set();
  const renderedKeys = new Set();
  const failovers = new Map();

  function copyState(state) {
    return {
      ...state,
      tracks: Array.isArray(state.tracks) ? state.tracks.map((t) => ({ ...t })) : [],
      choices: Array.isArray(state.choices) ? state.choices.map((c) => ({ ...c })) : [],
    };
  }

  function checkpoint(state) {
    if (finishedCode || !state || typeof state !== "object") return;
    if (state.epoch != null && Number(state.epoch) !== epoch) return;
    if (state.phase != null && state.phase !== "playing" && state.phase !== "returning") return;
    if (!Number.isFinite(Number(state.position))) return;
    checkpointState = copyState(state);
    checkpointState.epoch = epoch;
    checkpointState.sourceKey = state.sourceKey || state.source || null;
    checkpointState.checkpointedAt = now();
  }

  function advance(reason, rung) {
    if (finishedCode) {
      return {
        epoch, allowed: false, restore: null, code: finishedCode, returnable: false,
      };
    }
    // WP-23 fix: a deliberate return exit closes the owned session exactly
    // like a lost control. While a return transaction is in flight that
    // close must not advance the epoch, close the scope, or settle the
    // return as refused — the transaction's own exit confirmation decides.
    if (reason === "control-lost" && isReturnActive && isReturnActive()) {
      return {
        epoch, allowed: false, restore: null, code: "CONTROL_LOST", returnable: false,
      };
    }
    const previousEpoch = epoch;
    epoch += 1;
    if (closeScope) {
      try { closeScope({ epoch, previousEpoch, reason: reason || "failover" }); } catch { /* best effort */ }
    }
    if (exhausted) {
      return {
        epoch, allowed: false, restore: null, code: "RETRY_EXHAUSTED", returnable: false,
      };
    }
    const descriptor = rung && typeof rung === "object" ? rung : {};
    const key = descriptor.key != null ? String(descriptor.key) : String(reason || "rung");
    const sourceKey = descriptor.sourceKey != null ? String(descriptor.sourceKey) : key;
    if (!seenKeys.has(key)) {
      if (seenKeys.size >= MAX_DISTINCT_RUNGS) {
        exhausted = true;
        pendingRestore = null;
        return {
          epoch, allowed: false, restore: null, code: "RETRY_EXHAUSTED", returnable: false,
        };
      }
      seenKeys.add(key);
    }
    if (descriptor.isPage === true) {
      if (pageSeen) {
        exhausted = true;
        pendingRestore = null;
        return {
          epoch, allowed: false, restore: null, code: "RETRY_EXHAUSTED", returnable: false,
        };
      }
      pageSeen = true;
    }
    if (currentKey != null && currentKey !== key && !renderedKeys.has(currentKey)) {
      failovers.set(currentKey, (failovers.get(currentKey) || 0) + 1);
    }
    currentKey = key;
    if (reason === "control-lost") {
      pendingRestore = null;
      return {
        epoch, allowed: false, restore: null, code: "CONTROL_LOST", returnable: false,
      };
    }
    const sameSource = !checkpointState || !checkpointState.sourceKey ||
      checkpointState.sourceKey === sourceKey;
    if (!sameSource) {
      pendingRestore = null;
      return {
        epoch, allowed: true, restore: null, code: "SOURCE_CHANGED", returnable: false,
      };
    }
    if (!checkpointState) {
      pendingRestore = null;
      return {
        epoch, allowed: true, restore: null, code: "RECOVERED", returnable: false,
      };
    }
    pendingRestore = { epoch, key, state: copyState(checkpointState) };
    return {
      epoch,
      allowed: true,
      restore: copyState(checkpointState),
      code: "RECOVERED",
      returnable: true,
    };
  }

  function remapId(kind, oldId, newSnapshot, checkpointed) {
    if (oldId == null) return null;
    const oldMeta = (checkpointed.tracks || []).find((t) => t.kind === kind && t.id === oldId);
    const candidates = (Array.isArray(newSnapshot.tracks) ? newSnapshot.tracks : [])
      .filter((t) => t.kind === kind);
    if (oldMeta && candidates.some((t) => t.id === oldId) &&
        candidates.filter((t) => t.language === oldMeta.language).length === 1) {
      return oldId;
    }
    if (!oldMeta) return null;
    const byLanguage = candidates.filter((t) => t.language === oldMeta.language);
    return byLanguage.length === 1 ? byLanguage[0].id : null;
  }

  function restoreFor(snapshot, rungKey) {
    if (finishedCode || !pendingRestore || !snapshot || typeof snapshot !== "object") return null;
    if (snapshot.epoch != null && Number(snapshot.epoch) !== pendingRestore.epoch) return null;
    if (rungKey != null && String(rungKey) !== pendingRestore.key) return null;
    const duration = Number(snapshot.duration);
    if (!Number.isFinite(duration) || duration <= 0 || snapshot.seekable !== true) return null;
    const saved = pendingRestore.state;
    const position = Number(saved.position);
    if (!Number.isFinite(position) || position < 0 || position > duration) return null;
    const captionOff = saved.sid == null;
    const oldVideo = (saved.tracks || []).find((t) => t.kind === "video" && t.id === saved.vid);
    let vid = null;
    if (oldVideo && oldVideo.height != null) {
      const matches = (Array.isArray(snapshot.tracks) ? snapshot.tracks : [])
        .filter((t) => t.kind === "video" && t.height === oldVideo.height);
      if (matches.length === 1) vid = matches[0].id;
    }
    const restore = {
      ...copyState(saved),
      epoch: pendingRestore.epoch,
      position,
      duration,
      paused: saved.paused === true,
      rate: Number.isFinite(Number(saved.rate)) ? Number(saved.rate) : 1,
      muted: saved.muted === true,
      volume: Number.isFinite(Number(saved.volume)) ? Number(saved.volume) : 1,
      aid: remapId("audio", saved.aid, snapshot, saved),
      sid: captionOff ? null : remapId("sub", saved.sid, snapshot, saved),
      captionOff,
      vid,
      tracks: Array.isArray(snapshot.tracks) ? snapshot.tracks.map((t) => ({ ...t })) : [],
      choices: Array.isArray(snapshot.choices) ? snapshot.choices.map((c) => ({ ...c })) : [],
    };
    pendingRestore = null;
    return restore;
  }

  function markRendered(key) {
    const name = String(key);
    renderedKeys.add(name);
    failovers.set(name, 0);
    currentKey = name;
    if (!seenKeys.has(name) && seenKeys.size < MAX_DISTINCT_RUNGS) seenKeys.add(name);
  }

  function failoverCount(key) {
    return failovers.get(String(key)) || 0;
  }

  function finish(code) {
    if (finishedCode) return false;
    finishedCode = RECOVERY_CODES.has(code) ? code : "RETRY_EXHAUSTED";
    pendingRestore = null;
    if (closeScope) {
      try { closeScope({ epoch, finished: finishedCode }); } catch { /* best effort */ }
    }
    return true;
  }

  return {
    checkpoint,
    advance,
    restoreFor,
    markRendered,
    failoverCount,
    finish,
    currentEpoch: () => epoch,
    terminalCode: () => finishedCode,
  };
}

module.exports = { createRecovery, RECOVERY_CODES, MAX_DISTINCT_RUNGS };
