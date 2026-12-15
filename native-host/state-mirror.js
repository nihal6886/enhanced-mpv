"use strict";

// WP-18: continuous observed state. One mirror per owned load subscribes to
// fourteen mpv properties (ids 1901-1914), builds an initial snapshot from
// one batched read, then publishes complete snapshots: discrete changes
// coalesced over 25 ms, advancing time at most every 250 ms, and one
// heartbeat every 2 s while paused. seq increments on every output;
// revision only on discrete changes or discontinuous seeks. The mirror
// observes only — it never writes player state (WP-15 owns selection,
// WP-19/20 own controls).

const { projectTracks } = require("./track-choice");

const OBSERVED_PROPERTIES = [
  ["time-pos", "position"],
  ["duration", "duration"],
  ["pause", "paused"],
  ["seeking", "seeking"],
  ["paused-for-cache", "buffering"],
  ["speed", "rate"],
  ["mute", "muted"],
  ["volume", "volume"],
  ["aid", "aid"],
  ["sid", "sid"],
  ["vid", "vid"],
  ["height", "height"],
  ["seekable", "seekable"],
  ["track-list", null],
];
const OBSERVE_ID_BASE = 1901;
const PHASES = new Set(["aligning", "playing", "returning", "recovering", "detached"]);
const DISCRETE_COALESCE_MS = 25;
const TIME_EMIT_MS = 250;
const PAUSED_HEARTBEAT_MS = 2000;
const SAMPLE_TIMEOUT_MS = 500;

function normalizeClock(clock) {
  if (typeof clock === "function") {
    return {
      now: clock,
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (id) => clearTimeout(id),
    };
  }
  const c = clock && typeof clock === "object" ? clock : {};
  return {
    now: typeof c.now === "function" ? () => c.now() : Date.now,
    setTimeout: typeof c.setTimeout === "function"
      ? (fn, ms) => c.setTimeout(fn, ms) : (fn, ms) => setTimeout(fn, ms),
    clearTimeout: typeof c.clearTimeout === "function"
      ? (id) => c.clearTimeout(id) : (id) => clearTimeout(id),
  };
}

function numOrNull(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function uintOrNull(value) {
  if (typeof value === "string" && value.trim() !== "" && Number.isSafeInteger(Number(value))) {
    return Number(value);
  }
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function clamp01(n) {
  return Math.min(1, Math.max(0, n));
}

function createMirror(scope, emit, clock) {
  const session = scope && scope.session;
  const launchId = scope && typeof scope.launchId === "string" ? scope.launchId : null;
  const attemptId = scope && typeof scope.attemptId === "string" ? scope.attemptId : null;
  const epoch = scope && Number.isSafeInteger(Number(scope.epoch)) ? Number(scope.epoch) : 1;
  const clk = normalizeClock(clock);
  const emitFrame = typeof emit === "function" ? emit : () => true;

  const fields = {
    position: null,
    duration: null,
    paused: false,
    seeking: false,
    buffering: false,
    rate: 1,
    muted: false,
    volume: 1,
    aid: null,
    sid: null,
    vid: null,
    height: null,
    seekable: false,
    pendingRenderedChange: false,
    tracks: [],
    choices: [],
    phase: scope && PHASES.has(scope.phase) ? scope.phase : "aligning",
  };
  const fieldVersions = new Map();
  const offs = [];
  // WP-20 B2: a paused quality switch confirms the new vid + track metadata
  // before the frame renders; pendingRenderedChange tracks that render until
  // the first playback-restart after the observed switch.
  let pendingVid = null;
  let pendingOldVid = null;
  let pendingObserved = false;
  let pendingOff = null;
  let started = false;
  let closed = false;
  let seq = 0;
  let revision = 0;
  let lastEmitted = null;
  let lastEmittedAt = null;
  let lastEmittedKey = "";
  let lastPosition = null;
  let lastPositionAt = null;
  let coalesceTimer = null;
  let heartbeatTimer = null;
  let backedUp = false;

  function discreteKey() {
    return JSON.stringify([
      fields.phase, fields.duration, fields.paused, fields.seeking, fields.buffering,
      fields.rate, fields.muted, fields.volume, fields.aid, fields.sid, fields.vid,
      fields.height, fields.seekable, fields.pendingRenderedChange,
      fields.tracks, fields.choices,
    ]);
  }

  function snapshotNow() {
    return {
      launchId,
      attemptId,
      epoch,
      seq,
      revision,
      phase: fields.phase,
      position: fields.position,
      duration: fields.duration,
      paused: fields.paused,
      seeking: fields.seeking,
      buffering: fields.buffering,
      rate: fields.rate,
      muted: fields.muted,
      volume: fields.volume,
      aid: fields.aid,
      sid: fields.sid,
      vid: fields.vid,
      height: fields.height,
      seekable: fields.seekable,
      pendingRenderedChange: fields.pendingRenderedChange === true,
      tracks: fields.tracks.map((t) => ({ ...t })),
      choices: fields.choices.map((c) => ({ ...c })),
    };
  }

  function clearHeartbeat() {
    if (heartbeatTimer != null) { clk.clearTimeout(heartbeatTimer); heartbeatTimer = null; }
  }

  function scheduleHeartbeat() {
    clearHeartbeat();
    if (closed || !fields.paused) return;
    heartbeatTimer = clk.setTimeout(() => {
      heartbeatTimer = null;
      if (!closed && fields.paused) emitNow();
    }, PAUSED_HEARTBEAT_MS);
  }

  function emitNow() {
    if (closed) return false;
    const key = discreteKey();
    if (key !== lastEmittedKey) revision += 1;
    seq += 1;
    const snap = snapshotNow();
    lastEmitted = snap;
    lastEmittedKey = key;
    lastEmittedAt = clk.now();
    let accepted = true;
    try {
      accepted = emitFrame({ event: "bridge-state", state: snap, launchId }) !== false;
    } catch {
      accepted = false;
    }
    backedUp = !accepted;
    scheduleHeartbeat();
    return accepted;
  }

  function scheduleDiscrete() {
    if (closed || coalesceTimer != null) return;
    coalesceTimer = clk.setTimeout(() => {
      coalesceTimer = null;
      emitNow();
    }, DISCRETE_COALESCE_MS);
  }

  function removePendingListener() {
    if (pendingOff != null) {
      try { pendingOff(); } catch { /* already off */ }
      pendingOff = null;
    }
  }

  function clearPendingState() {
    pendingVid = null;
    pendingOldVid = null;
    pendingObserved = false;
    fields.pendingRenderedChange = false;
    removePendingListener();
  }

  function subscribePendingListener() {
    if (pendingOff != null || closed || !session ||
        typeof session.onEvent !== "function") return;
    const off = session.onEvent("playback-restart", () => {
      // Only the first restart after the observed switch clears; earlier
      // (stale) restarts, unpause alone and elapsed time never do.
      if (closed || pendingVid == null || !pendingObserved) return;
      const wasPending = fields.pendingRenderedChange === true;
      clearPendingState();
      if (wasPending) emitNow();
    });
    if (typeof off === "function") pendingOff = off;
  }

  function armPendingRenderedChange(vid) {
    if (closed || !Number.isSafeInteger(vid) || vid < 0) return false;
    const wasPending = fields.pendingRenderedChange === true;
    pendingVid = vid;
    pendingOldVid = fields.vid;
    pendingObserved = fields.vid === vid;
    fields.pendingRenderedChange = false;
    subscribePendingListener();
    if (wasPending) emitNow();
    return true;
  }

  function confirmPendingRenderedChange(vid) {
    if (closed || pendingVid !== vid) return false;
    pendingObserved = true;
    if (fields.pendingRenderedChange === true) return true;
    fields.pendingRenderedChange = true;
    // Publish with the confirmed selection before the control replies OK.
    emitNow();
    return true;
  }

  function discardPendingRenderedChange() {
    const wasPending = fields.pendingRenderedChange === true;
    const hadTarget = pendingVid != null;
    clearPendingState();
    if (wasPending && !closed) emitNow();
    return wasPending || hadTarget;
  }

  function tryTimeEmit() {
    if (closed || backedUp) return;
    if (fields.paused || fields.seeking) return;
    if (lastEmittedAt != null && clk.now() - lastEmittedAt < TIME_EMIT_MS) return;
    emitNow();
  }

  function applyValue(prop, value) {
    const entry = OBSERVED_PROPERTIES.find(([name]) => name === prop);
    if (!entry) return { changed: false, discontinuous: false, advancing: false };
    if (prop === "track-list") {
      // WP-20: project the whitelisted public metadata; a selection change
      // is discrete and therefore increments revision on the next emit.
      const before = JSON.stringify([fields.tracks, fields.choices]);
      const projected = projectTracks(Array.isArray(value) ? value : [], epoch);
      fields.tracks = projected.tracks;
      fields.choices = projected.choices;
      return {
        changed: JSON.stringify([fields.tracks, fields.choices]) !== before,
        discontinuous: false,
        advancing: false,
      };
    }
    if (!entry[1]) return { changed: false, discontinuous: false, advancing: false };
    const field = entry[1];
    const beforeKey = discreteKey();
    let discontinuous = false;
    let advancing = false;
    const now = clk.now();
    if (field === "position") {
      const pos = numOrNull(value);
      if (pos != null && lastPosition != null && lastPositionAt != null) {
        const expected = lastPosition + ((now - lastPositionAt) / 1000) * fields.rate;
        discontinuous = pos < lastPosition - 0.25 || Math.abs(pos - expected) > 1.0;
        advancing = pos > lastPosition;
      }
      fields.position = pos;
      if (pos != null) {
        lastPosition = pos;
        lastPositionAt = now;
      }
      if (fields.phase === "aligning" && advancing && !fields.seeking) fields.phase = "playing";
    } else if (field === "duration") {
      fields.duration = numOrNull(value);
    } else if (field === "paused" || field === "seeking" || field === "buffering" ||
        field === "muted" || field === "seekable") {
      fields[field] = value === true;
    } else if (field === "rate") {
      const n = Number(value);
      fields.rate = Number.isFinite(n) && n > 0 ? n : 1;
    } else if (field === "volume") {
      const n = Number(value);
      fields.volume = Number.isFinite(n) ? clamp01(n / 100) : 1;
    } else {
      fields[field] = uintOrNull(value);
    }
    if (field === "vid" && pendingVid != null && fields.vid != null) {
      if (fields.vid === pendingVid) {
        pendingObserved = true;
      } else if (fields.vid !== pendingOldVid) {
        // A superseding (manual or newer) selection discards the pending
        // target; a delayed report of the pre-switch vid does not.
        clearPendingState();
      }
    }
    return { changed: discreteKey() !== beforeKey, discontinuous, advancing };
  }

  async function start() {
    if (started || closed || !session ||
        typeof session.batchSend !== "function" || typeof session.onEvent !== "function") {
      return false;
    }
    started = true;
    // Subscribe before sampling so no transition is missed in between.
    for (let i = 0; i < OBSERVED_PROPERTIES.length; i++) {
      const [prop] = OBSERVED_PROPERTIES[i];
      const id = OBSERVE_ID_BASE + i;
      const off = session.onEvent("property-change", (message) => {
        if (closed || !message || typeof message !== "object") return;
        if (message.id !== id && message.name !== prop) return;
        fieldVersions.set(prop, (fieldVersions.get(prop) || 0) + 1);
        const { changed, discontinuous, advancing } = applyValue(prop, message.data);
        if (changed || discontinuous) scheduleDiscrete();
        else if (prop === "time-pos" && advancing) tryTimeEmit();
      });
      if (typeof off === "function") offs.push(off);
    }
    try {
      await session.batchSend(
        OBSERVED_PROPERTIES.map(([prop], i) => ["observe_property", OBSERVE_ID_BASE + i, prop]),
        SAMPLE_TIMEOUT_MS);
    } catch {
      close();
      return false;
    }
    const versionsAtSample = new Map(fieldVersions);
    try {
      const replies = await session.batchSend(
        OBSERVED_PROPERTIES.map(([prop]) => ["get_property", prop]), SAMPLE_TIMEOUT_MS);
      if (Array.isArray(replies)) {
        OBSERVED_PROPERTIES.forEach(([prop], i) => {
          // An observe update landed after sampling began: its newer value
          // wins over this older command reply.
          if (fieldVersions.get(prop) !== versionsAtSample.get(prop)) return;
          const reply = replies[i];
          if (reply && reply.error === "success") applyValue(prop, reply.data);
        });
      }
    } catch { /* defaults stand; the initial snapshot still goes out */ }
    if (closed) return false;
    emitNow();
    return true;
  }

  function read() {
    const snap = closed ? snapshotNow() : (lastEmitted || snapshotNow());
    return { ...snap, tracks: [...snap.tracks], choices: [...snap.choices] };
  }

  function setPhase(phase) {
    if (closed || !PHASES.has(phase) || fields.phase === phase) return;
    fields.phase = phase;
    scheduleDiscrete();
  }

  function close() {
    if (closed) return;
    closed = true;
    if (coalesceTimer != null) { clk.clearTimeout(coalesceTimer); coalesceTimer = null; }
    clearHeartbeat();
    clearPendingState();
    fields.phase = "detached";
    for (const off of offs.splice(0)) {
      try { off(); } catch { /* already off */ }
    }
    if (session && typeof session.send === "function") {
      for (let i = 0; i < OBSERVED_PROPERTIES.length; i++) {
        try {
          const sent = session.send(["unobserve_property", OBSERVE_ID_BASE + i], 200);
          if (sent && typeof sent.catch === "function") sent.catch(() => {});
        } catch { /* best effort */ }
      }
    }
  }

  return {
    start, read, setPhase, close,
    armPendingRenderedChange, confirmPendingRenderedChange, discardPendingRenderedChange,
  };
}

module.exports = {
  createMirror,
  OBSERVED_PROPERTIES,
  OBSERVE_ID_BASE,
  DISCRETE_COALESCE_MS,
  TIME_EMIT_MS,
  PAUSED_HEARTBEAT_MS,
};
