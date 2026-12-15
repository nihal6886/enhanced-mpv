"use strict";

// WP-19: acknowledged transport controls. One mutator in flight, eight
// queued; unsent seeks within 75 ms collapse to the last (predecessors
// SUPERSEDED). Every apply rechecks revision, epoch, ownership and phase
// before dispatch and again before confirming; success requires observed
// state (mirror or one scoped readback) — never the IPC reply alone.

const CONTROL_OPS = new Set(["pause", "mute", "position", "rate", "volume",
  "audio", "caption", "quality", "return"]);
const CACHE_LIMIT = 32;
const CACHE_TTL_MS = 10000;
const QUEUE_LIMIT = 8;
const SEEK_COLLAPSE_MS = 75;
const ORDINARY_DEADLINE_MS = 800;
const SEEK_DEADLINE_MS = 2500;
const CONFIRM_POLL_MS = 25;
const READBACK_AT_MS = 100;
const TRACK_CONFIRM_MS = 2000;
const TRACK_ROLLBACK_MS = 800;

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

function validId(value) {
  return typeof value === "string" && /^[A-Za-z0-9._:-]{1,64}$/.test(value);
}

function delay(clk, ms) {
  return new Promise((resolve) => { clk.setTimeout(resolve, ms); });
}

function createControls(deps = {}) {
  const scope = deps.scope || {};
  const session = scope.session || null;
  const mirror = deps.mirror || null;
  const clk = normalizeClock(deps.now);
  const startReturn = typeof deps.startReturn === "function" ? deps.startReturn : null;
  const scopeEpoch = Number.isSafeInteger(Number(scope.epoch)) ? Number(scope.epoch) : 1;

  let closed = false;
  let busy = false;
  let returnInFlight = false;
  const queue = [];
  const cache = new Map();

  function reply(requestId, ok, code, data) {
    return { reply: "bridgeControl", requestId, ok, code, data: data === undefined ? null : data };
  }

  function ownEpoch() {
    try {
      const snap = mirror && typeof mirror.read === "function" ? mirror.read() : null;
      return snap && Number.isSafeInteger(Number(snap.epoch)) ? Number(snap.epoch) : scopeEpoch;
    } catch {
      return scopeEpoch;
    }
  }

  async function ownsNow() {
    try {
      if (typeof scope.owns === "function") return Boolean(await scope.owns());
      const current = session && typeof session.currentLoad === "function"
        ? session.currentLoad() : null;
      return Boolean(current && current.loaded && current.id != null);
    } catch {
      return false;
    }
  }

  function validateValue(op, value) {
    if (op === "return") return value === null;
    if (op === "caption") {
      return value === null || (Number.isSafeInteger(value) && value >= 0);
    }
    if (op === "audio" || op === "quality") {
      return Number.isSafeInteger(value) && value >= 0;
    }
    if (op === "pause" || op === "mute") return typeof value === "boolean";
    if (op === "position") return Number.isFinite(Number(value)) && Number(value) >= 0;
    if (op === "rate") {
      const n = Number(value);
      return Number.isFinite(n) && n > 0 && n <= 16;
    }
    if (op === "volume") {
      const n = Number(value);
      return Number.isFinite(n) && n >= 0 && n <= 1;
    }
    return false;
  }

  function pruneCache() {
    const now = clk.now();
    for (const [id, entry] of cache) {
      if (entry.settled && now >= entry.expiresAt) cache.delete(id);
    }
    while (cache.size > CACHE_LIMIT) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  }

  function payloadKey(msg) {
    return JSON.stringify([
      msg.op, msg.value, msg.revision, msg.epoch ?? null, msg.attemptId ?? null,
    ]);
  }

  function satisfied(snap, op, value) {
    if (!snap) return false;
    if (op === "pause") return snap.paused === value;
    if (op === "mute") return snap.muted === value;
    if (op === "rate") return Number.isFinite(Number(snap.rate)) &&
      Math.abs(Number(snap.rate) - Number(value)) <= 0.01;
    if (op === "volume") return Number.isFinite(Number(snap.volume)) &&
      Math.abs(Number(snap.volume) - Number(value)) <= 0.01;
    if (op === "position") return Number.isFinite(Number(snap.position)) &&
      Math.abs(Number(snap.position) - Number(value)) <= 0.45 && snap.seeking === false;
    return false;
  }

  function readbackProp(op) {
    return { pause: "pause", mute: "mute", rate: "speed", volume: "volume", position: "time-pos" }[op];
  }

  function readbackSatisfies(op, value, data) {
    if (op === "volume") return Number.isFinite(Number(data)) &&
      Math.abs(Number(data) / 100 - Number(value)) <= 0.01;
    if (op === "position") return Number.isFinite(Number(data)) &&
      Math.abs(Number(data) - Number(value)) <= 0.45;
    return satisfied({ paused: data, muted: data, rate: data }, op, value);
  }

  // WP-20 track operations: dispatch one set_property, confirm by observed
  // selection (plus samplerate when audible, decoded height for quality
  // while playing), and roll back once on failure — only on the same entry
  // with no intervening manual change.
  async function runTrackJob(job, snap0) {
    const { msg } = job;
    const requestId = msg.requestId;
    const op = msg.op;
    const tracks = Array.isArray(snap0.tracks) ? snap0.tracks : [];
    const choices = Array.isArray(snap0.choices) ? snap0.choices : [];
    const selectionOf = (snap) => (op === "audio" ? snap.aid ?? null
      : op === "caption" ? snap.sid ?? null : snap.vid ?? null);
    const oldSel = selectionOf(snap0);
    let command;
    let choice = null;
    if (op === "audio") {
      if (!tracks.some((t) => t.kind === "audio" && t.id === msg.value)) {
        return reply(requestId, false, "TRACK_GONE", null);
      }
      command = ["set_property", "aid", msg.value];
    } else if (op === "caption") {
      if (msg.value === null) {
        command = ["set_property", "sid", "no"];
      } else {
        if (!tracks.some((t) => t.kind === "sub" && t.id === msg.value)) {
          return reply(requestId, false, "TRACK_GONE", null);
        }
        command = ["set_property", "sid", msg.value];
      }
    } else {
      choice = choices.find((c) => c.id === msg.value) || null;
      if (!choice) return reply(requestId, false, "QUALITY_UNAVAILABLE", null);
      command = ["set_property", "vid", msg.value];
    }
    const changedVid = op === "quality" && msg.value !== oldSel;
    const discardPending = () => {
      try {
        if (mirror && typeof mirror.discardPendingRenderedChange === "function") {
          mirror.discardPendingRenderedChange();
        }
      } catch { /* no pending surface */ }
    };
    const failReply = (code) => { discardPending(); return reply(requestId, false, code, null); };
    if (changedVid) {
      // WP-20 B2: subscribe/arm in the mirror before dispatch so the first
      // playback-restart after the observed switch clears the flag.
      try {
        if (mirror && typeof mirror.armPendingRenderedChange === "function") {
          mirror.armPendingRenderedChange(msg.value);
        }
      } catch { /* confirmation still decides */ }
    }
    const startedAt = clk.now();
    try { await session.send(command, 500); } catch { /* confirmation decides */ }
    const satisfied = (snap) => {
      if (op === "audio") return snap.aid === msg.value;
      if (op === "caption") return msg.value === null ? snap.sid == null : snap.sid === msg.value;
      if (snap.vid !== msg.value) return false;
      if (snap.paused === true) {
        // Paused confirmation: the selected video track's metadata height
        // must match the choice; Snapshot.height stays as observed.
        return choice.height > 0 && Array.isArray(snap.tracks) &&
          snap.tracks.some((t) => t.kind === "video" && t.selected === true &&
            t.id === msg.value && t.height === choice.height);
      }
      return snap.height === choice.height;
    };
    let samplerateCheckedAt = -Infinity;
    for (;;) {
      if (ownEpoch() !== scopeEpoch || !(await ownsNow())) {
        return failReply("SUPERSEDED");
      }
      const snap = mirror.read();
      if (satisfied(snap)) {
        if (op !== "audio" || snap.muted === true) {
          if (changedVid) {
            try {
              if (mirror && typeof mirror.confirmPendingRenderedChange === "function") {
                mirror.confirmPendingRenderedChange(msg.value);
              }
            } catch { /* fall through with the latest snapshot */ }
            return reply(requestId, true, "OK", { state: mirror.read() });
          }
          return reply(requestId, true, "OK", { state: snap });
        }
        if (clk.now() - samplerateCheckedAt >= 100) {
          samplerateCheckedAt = clk.now();
          try {
            const rb = await session.send(["get_property", "audio-params/samplerate"], 300);
            if (rb && rb.error === "success" && Number(rb.data) > 0) {
              return reply(requestId, true, "OK", { state: snap });
            }
          } catch { /* keep observing until the deadline */ }
        }
      }
      if (clk.now() - startedAt >= TRACK_CONFIRM_MS) break;
      await delay(clk, CONFIRM_POLL_MS);
    }
    const failureCode = op === "quality" ? "QUALITY_UNAVAILABLE" : "NOT_CONFIRMED";
    if (ownEpoch() !== scopeEpoch || !(await ownsNow())) {
      return failReply("SUPERSEDED");
    }
    const currentSel = selectionOf(mirror.read());
    const intervening = currentSel !== msg.value && currentSel !== oldSel;
    if (intervening || (op === "quality" && oldSel == null)) {
      return failReply("TRACK_ROLLBACK");
    }
    const prop = op === "audio" ? "aid" : op === "caption" ? "sid" : "vid";
    const restoreValue = op === "quality" ? oldSel : (oldSel ?? "no");
    try { await session.send(["set_property", prop, restoreValue], 500); } catch { /* below decides */ }
    const rollbackStart = clk.now();
    for (;;) {
      if (ownEpoch() !== scopeEpoch || !(await ownsNow())) {
        return failReply("TRACK_ROLLBACK");
      }
      if (selectionOf(mirror.read()) === oldSel) {
        return failReply(failureCode);
      }
      if (clk.now() - rollbackStart >= TRACK_ROLLBACK_MS) {
        return failReply("TRACK_ROLLBACK");
      }
      await delay(clk, CONFIRM_POLL_MS);
    }
  }

  // WP-22: browser return is one transaction owned by the host handoff
  // session (index wires deps.startReturn). The original request resolves
  // only on its outcome; controls stay frozen behind the one mutator.
  async function runReturnJob(requestId) {
    if (!startReturn) return reply(requestId, false, "RETURN_REFUSED", null);
    let outcome = null;
    try {
      outcome = await startReturn({
        requestId, epoch: scopeEpoch,
        attemptId: scope.attemptId ?? null, launchId: scope.launchId ?? null,
      });
    } catch {
      outcome = { outcome: "timeout", code: "RETURN_TIMEOUT" };
    }
    if (outcome && outcome.outcome === "applied") {
      return reply(requestId, true, "OK", { state: mirror.read() });
    }
    const code = outcome && typeof outcome.code === "string" ? outcome.code
      : outcome && outcome.outcome === "busy" ? "RETURN_BUSY"
        : outcome && outcome.outcome === "uncertain" ? "RETURN_UNCERTAIN"
          : outcome && outcome.outcome === "timeout" ? "RETURN_TIMEOUT"
            : "RETURN_REFUSED";
    return reply(requestId, false, code, null);
  }

  async function runJob(job) {
    const { msg } = job;
    const requestId = msg.requestId;
    const finish = (result) => {
      if (msg.op === "return") returnInFlight = false;
      const entry = cache.get(requestId);
      if (entry) {
        entry.settled = true;
        entry.result = result;
        entry.expiresAt = clk.now() + CACHE_TTL_MS;
      }
      job.resolve(result);
    };
    try {
      // Admission recheck before dispatch.
      const snap0 = mirror && typeof mirror.read === "function" ? mirror.read() : null;
      if (!snap0 || snap0.phase !== "playing") {
        return finish(reply(requestId, false, "CONFLICT", null));
      }
      if (ownEpoch() !== scopeEpoch) {
        return finish(reply(requestId, false, "SUPERSEDED", null));
      }
      if (!(await ownsNow())) {
        return finish(reply(requestId, false, "SUPERSEDED", null));
      }
      if (msg.op === "return") {
        return finish(await runReturnJob(requestId));
      }
      if (msg.op === "audio" || msg.op === "caption" || msg.op === "quality") {
        return finish(await runTrackJob(job, snap0));
      }
      if (msg.op === "position") {
        const duration = Number(snap0.duration);
        if (scope.feeder === true || snap0.seekable !== true ||
            (Number.isFinite(duration) && duration > 0 && Number(msg.value) > duration)) {
          return finish(reply(requestId, false, "UNSEEKABLE", null));
        }
      }
      let command;
      if (msg.op === "pause") command = ["set_property", "pause", msg.value];
      else if (msg.op === "mute") command = ["set_property", "mute", msg.value];
      else if (msg.op === "rate") command = ["set_property", "speed", Number(msg.value)];
      else if (msg.op === "volume") command = ["set_property", "volume", Number(msg.value) * 100];
      else command = ["seek", String(Number(msg.value)), "absolute+exact"];
      const startedAt = clk.now();
      try {
        await session.send(command, 500);
      } catch { /* confirmation below decides; never replay the send */ }
      const deadlineMs = msg.op === "position" ? SEEK_DEADLINE_MS : ORDINARY_DEADLINE_MS;
      let readbackDone = false;
      for (;;) {
        if (ownEpoch() !== scopeEpoch || !(await ownsNow())) {
          return finish(reply(requestId, false, "SUPERSEDED", null));
        }
        const snap = mirror.read();
        if (satisfied(snap, msg.op, msg.value)) {
          return finish(reply(requestId, true, "OK", { state: snap }));
        }
        if (!readbackDone && clk.now() - startedAt >= READBACK_AT_MS) {
          readbackDone = true;
          try {
            const rb = await session.send(["get_property", readbackProp(msg.op)], 300);
            if (rb && rb.error === "success" && readbackSatisfies(msg.op, msg.value, rb.data)) {
              return finish(reply(requestId, true, "OK", { state: mirror.read() }));
            }
          } catch { /* keep observing until the deadline */ }
        }
        if (clk.now() - startedAt >= deadlineMs) {
          return finish(reply(requestId, false, "NOT_CONFIRMED", null));
        }
        await delay(clk, CONFIRM_POLL_MS);
      }
    } catch {
      return finish(reply(requestId, false, "NOT_CONFIRMED", null));
    }
  }

  function pump() {
    if (busy || closed) return;
    const job = queue.shift();
    if (!job) return;
    busy = true;
    void runJob(job).then(() => {
      busy = false;
      pump();
    }, () => {
      busy = false;
      pump();
    });
  }

  function apply(msg) {
    if (!msg || typeof msg !== "object") {
      return Promise.resolve(reply("invalid", false, "BAD_MESSAGE", null));
    }
    const requestId = msg.requestId;
    if (!validId(requestId)) {
      return Promise.resolve(reply("invalid", false, "BAD_MESSAGE", null));
    }
    if (!CONTROL_OPS.has(msg.op) || !validateValue(msg.op, msg.value) ||
        !Number.isSafeInteger(Number(msg.revision)) || Number(msg.revision) < 0) {
      return Promise.resolve(reply(requestId, false, "BAD_MESSAGE", null));
    }
    if (msg.attemptId != null && scope.attemptId != null && msg.attemptId !== scope.attemptId) {
      return Promise.resolve(reply(requestId, false, "BAD_MESSAGE", null));
    }
    if (msg.epoch != null && Number(msg.epoch) !== scopeEpoch) {
      return Promise.resolve(reply(requestId, false, "SUPERSEDED", null));
    }
    if (closed) {
      return Promise.resolve(reply(requestId, false, "SUPERSEDED", null));
    }
    pruneCache();
    const key = payloadKey(msg);
    const cached = cache.get(requestId);
    if (cached) {
      if (cached.key !== key) {
        return Promise.resolve(reply(requestId, false, "BAD_MESSAGE", null));
      }
      return cached.settled ? Promise.resolve(cached.result) : cached.promise;
    }
    // WP-23: a new return never queues behind another mutator.
    if (msg.op === "return" && busy) {
      return Promise.resolve(reply(requestId, false, "RETURN_BUSY", null));
    }
    const snap = mirror && typeof mirror.read === "function" ? mirror.read() : null;
    if (!snap || snap.phase !== "playing") {
      return Promise.resolve(reply(requestId, false, "CONFLICT", null));
    }
    if (Number(msg.revision) < Number(snap.revision || 0)) {
      return Promise.resolve(reply(requestId, false, "CONFLICT", null));
    }
    if (msg.op === "return" && returnInFlight) {
      return Promise.resolve(reply(requestId, false, "RETURN_BUSY", null));
    }
    if (queue.length >= QUEUE_LIMIT) {
      return Promise.resolve(reply(requestId, false, "BUSY", null));
    }
    let resolveJob = null;
    const promise = new Promise((resolve) => { resolveJob = resolve; });
    const job = { msg, resolve: resolveJob, enqueuedAt: clk.now() };
    cache.set(requestId, {
      key, promise, settled: false, result: null, expiresAt: clk.now() + CACHE_TTL_MS,
    });
    if (msg.op === "return") returnInFlight = true;
    pruneCache();
    if (msg.op === "position") {
      const waitingSeek = queue.find((queued) => queued.msg.op === "position" &&
        clk.now() - queued.enqueuedAt <= SEEK_COLLAPSE_MS);
      if (waitingSeek) {
        const superseded = reply(waitingSeek.msg.requestId, false, "SUPERSEDED", null);
        const entry = cache.get(waitingSeek.msg.requestId);
        if (entry) {
          entry.settled = true;
          entry.result = superseded;
          entry.expiresAt = clk.now() + CACHE_TTL_MS;
        }
        waitingSeek.resolve(superseded);
        queue.splice(queue.indexOf(waitingSeek), 1);
      }
    }
    queue.push(job);
    pump();
    return promise;
  }

  function close() {
    if (closed) return;
    closed = true;
    returnInFlight = false;
    try {
      if (mirror && typeof mirror.discardPendingRenderedChange === "function") {
        mirror.discardPendingRenderedChange();
      }
    } catch { /* no pending surface */ }
    while (queue.length) {
      const job = queue.shift();
      const result = reply(job.msg.requestId, false, "SUPERSEDED", null);
      const entry = cache.get(job.msg.requestId);
      if (entry) {
        entry.settled = true;
        entry.result = result;
        entry.expiresAt = clk.now() + CACHE_TTL_MS;
      }
      job.resolve(result);
    }
  }

  return { apply, close };
}

module.exports = {
  createControls,
  CONTROL_OPS,
  CACHE_LIMIT,
  CACHE_TTL_MS,
  QUEUE_LIMIT,
  SEEK_COLLAPSE_MS,
  ORDINARY_DEADLINE_MS,
  SEEK_DEADLINE_MS,
  TRACK_CONFIRM_MS,
  TRACK_ROLLBACK_MS,
};
