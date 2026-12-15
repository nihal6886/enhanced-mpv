"use strict";
// This file intentionally has no browser or Node dependencies: it is loaded
// with importScripts by the extension worker and required directly by tests.
(function exposeBridgeSession(root, factory) {
  const api = factory();
  root.EnhancedMpvBridge = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof globalThis === "undefined" ? this : globalThis, function makeBridgeSession() {
  var MAX_OUTSTANDING = 16;
  var ID_RE = /^[A-Za-z0-9._:-]{1,64}$/;

  function isId(value) {
    return typeof value === "string" && ID_RE.test(value);
  }

  function errorReply(action, requestId, code) {
    return { reply: action, requestId, ok: false, code, data: null };
  }

  function createClient(port, clock) {
    if (!port || typeof port.postMessage !== "function" || !port.onMessage ||
        typeof port.onMessage.addListener !== "function") {
      throw new TypeError("bridge client requires a native port");
    }
    var timers = clock && typeof clock.setTimeout === "function" ? clock : globalThis;
    var now = clock && typeof clock.now === "function" ? clock.now : Date.now;
    var pending = new Map();
    var seq = 0;
    var disposed = false;
    var claimed = false;

    function nextId() {
      seq += 1;
      return "req-" + seq;
    }

    function settle(requestId, reply) {
      var entry = pending.get(requestId);
      if (!entry) return false;
      pending.delete(requestId);
      if (entry.timer) {
        try { timers.clearTimeout(entry.timer); } catch { /* already fired */ }
        entry.timer = null;
      }
      entry.resolve(reply);
      return true;
    }

    function failAll(code) {
      var ids = Array.from(pending.keys());
      for (var i = 0; i < ids.length; i++) {
        var entry = pending.get(ids[i]);
        if (entry) settle(ids[i], errorReply(entry.action, ids[i], code));
      }
    }

    function onMessage(msg) {
      if (disposed || !msg || typeof msg !== "object") return;
      var requestId = msg.requestId;
      if (!isId(requestId)) return;
      var entry = pending.get(requestId);
      if (!entry) return; // uncorrelatable replies never settle anything
      var malformed = typeof msg.reply !== "string" || typeof msg.ok !== "boolean" ||
        typeof msg.code !== "string" ||
        !(msg.data === null || (msg.data !== undefined && typeof msg.data === "object"));
      if (malformed) {
        settle(requestId, errorReply(entry.action, requestId, "BAD_MESSAGE"));
        return;
      }
      if (msg.reply !== entry.action) return;
      if (entry.claim && !msg.ok) {
        settle(requestId, { reply: msg.reply, requestId, ok: msg.ok, code: msg.code, data: msg.data });
        try { port.disconnect(); } catch { /* already closed */ }
        return;
      }
      settle(requestId, { reply: msg.reply, requestId, ok: msg.ok, code: msg.code, data: msg.data });
    }

    function onDisconnect() {
      if (disposed) return;
      failAll("HOST_DISCONNECTED");
    }

    // Listeners are registered before the caller posts anything.
    port.onMessage.addListener(onMessage);
    if (port.onDisconnect && typeof port.onDisconnect.addListener === "function") {
      port.onDisconnect.addListener(onDisconnect);
    }

    function request(action, fields, ms) {
      var requestId = nextId();
      var timeout = Number.isFinite(ms) && ms > 0 ? ms : 500;
      if (disposed) return Promise.resolve(errorReply(action, requestId, "HOST_DISCONNECTED"));
      if (pending.size >= MAX_OUTSTANDING) {
        return Promise.resolve(errorReply(action, requestId, "BUSY"));
      }
      return new Promise(function (resolve) {
        var entry = { action, resolve, timer: null, claim: false };
        pending.set(requestId, entry);
        // Deliberately ref'd: an awaited request must keep the loop alive
        // until it settles, or Node drains with the promise still pending.
        entry.timer = timers.setTimeout(function () {
          if (pending.delete(requestId)) resolve(errorReply(action, requestId, "TIMEOUT"));
        }, timeout);
        try {
          port.postMessage(Object.assign({}, fields || {}, { action, requestId }));
        } catch {
          settle(requestId, errorReply(action, requestId, "HOST_DISCONNECTED"));
        }
      });
    }

    function claim(plan) {
      if (disposed || claimed || !plan || typeof plan !== "object") return;
      claimed = true;
      var requestId = nextId();
      pending.set(requestId, {
        action: typeof plan.action === "string" ? plan.action : "launchPlan",
        resolve: function () {},
        timer: null,
        claim: true,
      });
      try {
        port.postMessage(Object.assign({}, plan, { requestId }));
      } catch {
        pending.delete(requestId);
        try { port.disconnect(); } catch { /* already closed */ }
      }
    }

    function dispose() {
      if (disposed) return;
      disposed = true;
      try {
        if (port.onMessage && typeof port.onMessage.removeListener === "function") {
          port.onMessage.removeListener(onMessage);
        }
      } catch { /* already closed */ }
      try {
        if (port.onDisconnect && typeof port.onDisconnect.removeListener === "function") {
          port.onDisconnect.removeListener(onDisconnect);
        }
      } catch { /* already closed */ }
      failAll("HOST_DISCONNECTED");
    }

    void now;
    return { request, claim, dispose };
  }

  var HOST_STAGES = ["received", "plan", "spawn", "loaded", "seekSent", "seekSettled",
    "audioReady", "captionReady", "motion", "revealed", "ended"];
  var BROWSER_STAGES = ["gesture", "discovery", "hold", "sent", "revealAck", "returned"];
  var TRACE_CODES = new Set(["OK", "BAD_MESSAGE", "UNSUPPORTED", "NOT_READY", "STALE_OWNER",
    "WRONG_PHASE", "BUSY", "TIMEOUT", "CANCELLED", "HOST_DISCONNECTED", "LIMIT", "IPC_ERROR",
    "UNAVAILABLE", "BAD_PLAN", "BAD_URL", "NO_PLAYABLE_STREAM", "PLAN_NO_FRAME",
    "LAUNCH_FAILED", "LAUNCH_SUPERSEDED", "MPV_NOT_FOUND", "HANDOFF_CANCELLED",
    "HOST_TIMEOUT", "HOST_ERROR", "DRM", "EXPIRED"]);

  // Same bounded trace contract as the host helper (native-host/bridge-trace.js).
  function createTrace(nowFn) {
    var clock = typeof nowFn === "function" ? nowFn : Date.now;
    var startedAt = clock();
    var marks = [];
    var seen = new Set();
    return {
      mark: function (stage, code) {
        if (HOST_STAGES.indexOf(stage) < 0 && BROWSER_STAGES.indexOf(stage) < 0) return;
        if (seen.has(stage) || marks.length >= 32) return;
        seen.add(stage);
        var elapsed = Math.round(Number(clock()) - Number(startedAt));
        marks.push({
          stage,
          ms: Number.isFinite(elapsed) && elapsed > 0 ? elapsed : 0,
          code: TRACE_CODES.has(code || "OK") ? (code || "OK") : "UNAVAILABLE",
        });
      },
      snapshot: function () {
        return marks.map(function (m) { return { stage: m.stage, ms: m.ms, code: m.code }; });
      },
    };
  }

  // Document-bound targeted dispatch (WP-04): K = {tabId,frameId,doc,route,
  // attemptId}. The frame and tab come only from K; a reply whose doc/route
  // disagree with K is a changed generation and is never acted on.
  function sendOwned(K, msg, ms) {
    var fail = function (code, value) { return { ok: false, code, value: value || null }; };
    if (!K || !Number.isInteger(K.tabId) || !Number.isInteger(K.frameId)) {
      return Promise.resolve(fail("FRAME_UNKNOWN"));
    }
    var tabs = (typeof globalThis !== "undefined" && globalThis.chrome && globalThis.chrome.tabs) || null;
    if (!tabs || typeof tabs.sendMessage !== "function") return Promise.resolve(fail("FRAME_UNKNOWN"));
    var timeout = Number.isFinite(ms) && ms > 0 ? ms : 250;
    var payload = Object.assign({}, msg || {});
    if (K.doc) payload.doc = K.doc;
    if (Number.isInteger(K.route)) payload.route = K.route;
    if (K.attemptId) payload.attemptId = K.attemptId;
    var timer = null;
    var timedOut = new Promise(function (resolve) {
      timer = setTimeout(function () { resolve(fail("FRAME_UNKNOWN")); }, timeout);
      if (timer && typeof timer.unref === "function") timer.unref();
    });
    var call = (async function () {
      try {
        return await tabs.sendMessage(K.tabId, payload, { frameId: K.frameId });
      } catch {
        return null;
      }
    })();
    return Promise.race([call, timedOut]).then(function (reply) {
      if (timer) { clearTimeout(timer); timer = null; }
      if (!reply || typeof reply !== "object") return fail("FRAME_UNKNOWN");
      if (K.doc && reply.doc && reply.doc !== K.doc) return fail("FRAME_CHANGED");
      if (Number.isInteger(K.route) && reply.route != null && reply.route !== K.route) {
        return fail("FRAME_CHANGED");
      }
      if (reply.protected === true) return fail("DRM", reply);
      if (reply.ok === false) return fail("NO_PLAYER", reply);
      return { ok: true, code: "OK", value: reply };
    });
  }

  // Whole-append assembly (WP-06), identical semantics to the host copy in
  // native-host/mse-relay.js. See that file for the contract.
  function decodeBase64(text) {
    if (typeof Buffer !== "undefined") return new Uint8Array(Buffer.from(text, "base64"));
    var bin = atob(text);
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function createAppendQueue(options) {
    var opts = options || {};
    var pushFn = typeof opts.push === "function" ? opts.push : function () { return { status: "accepted" }; };
    var clock = typeof opts.now === "function" ? opts.now : Date.now;
    var ordered = opts.ordered === true;
    var cancelled = false;
    var cancelCode = "MSE_GAP";
    var inFlight = 0;
    var queuedBytes = 0;
    var kinds = {
      video: { next: 1, assemblies: new Map() },
      audio: { next: 1, assemblies: new Map() },
    };
    function reply(part, ok, code, status) {
      return {
        reply: "relayPart",
        requestId: part && part.requestId !== undefined ? part.requestId : null,
        ok, code,
        data: { append: part && part.append != null ? part.append : null,
          index: part && part.index != null ? part.index : null, status },
      };
    }
    function clearAll() {
      for (var k in kinds) kinds[k].assemblies.clear();
      queuedBytes = 0;
    }
    function cancelCodeFor(reason) {
      var value = reason && typeof reason === "object" ? (reason.code || reason.reason) : reason;
      return value === "MSE_CLOCK" || value === "clock" ? "MSE_CLOCK" : "MSE_GAP";
    }
    function cancelGeneration(reason) {
      var code = cancelCodeFor(reason);
      if (!cancelled || code === "MSE_CLOCK") cancelCode = code;
      cancelled = true;
      clearAll();
    }
    function sweep() {
      if (cancelled) return;
      var t = clock();
      for (var k in kinds) {
        var st = kinds[k];
        st.assemblies.forEach(function (asm, append) {
          if (t - asm.firstSeen > 1000) {
            queuedBytes = Math.max(0, queuedBytes - asm.bytes);
            st.assemblies.delete(append);
            cancelled = true;
          }
        });
      }
    }
    function bytesEqual(a, b) {
      if (a.length !== b.length) return false;
      for (var i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
      return true;
    }
    async function deliver(kind, st, asm, triggerPart) {
      var total = 0;
      for (var i = 0; i < asm.count; i++) total += asm.parts.get(i).length;
      var buffer = new Uint8Array(total);
      var off = 0;
      for (var j = 0; j < asm.count; j++) { buffer.set(asm.parts.get(j), off); off += asm.parts.get(j).length; }
      inFlight += 1;
      var result;
      try {
        result = await pushFn({ kind, append: asm.append, index: triggerPart.index, count: asm.count }, buffer);
      } catch { result = { status: "dropped" }; }
      inFlight -= 1;
      st.assemblies.delete(asm.append);
      queuedBytes = Math.max(0, queuedBytes - asm.bytes);
      if (ordered) st.next = asm.append + 1;
      var status = result && result.status === "accepted" ? "accepted"
        : result && result.status === "closed" ? "closed" : "dropped";
      if (status !== "accepted") cancelGeneration();
      return status;
    }
    async function accept(part) {
      if (cancelled) return reply(part, false, cancelCode, "dropped");
      sweep();
      if (cancelled) return reply(part, false, cancelCode, "dropped");
      var valid = part && typeof part === "object" &&
        (part.kind === "video" || part.kind === "audio") &&
        Number.isInteger(part.append) && part.append >= 1 &&
        Number.isInteger(part.count) && part.count >= 1 && part.count <= 32 &&
        Number.isInteger(part.index) && part.index >= 0 && part.index < part.count &&
        typeof part.dataBase64 === "string" && part.dataBase64.length > 0 &&
        /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(part.dataBase64);
      if (!valid) return reply(part, false, "MSE_GAP", "dropped");
      var buf = decodeBase64(part.dataBase64);
      if (buf.length > 256 * 1024) return reply(part, false, "MSE_PRESSURE", "dropped");
      var st = kinds[part.kind];
      if (ordered && part.append < st.next) return reply(part, false, "MSE_GAP", "dropped");
      var asm = st.assemblies.get(part.append);
      if (!asm) {
        asm = { append: part.append, count: part.count, parts: new Map(), bytes: 0, firstSeen: clock() };
        st.assemblies.set(part.append, asm);
      }
      if (asm.count !== part.count) { cancelGeneration(); return reply(part, false, "MSE_GAP", "dropped"); }
      var existing = asm.parts.get(part.index);
      if (existing) {
        if (bytesEqual(existing, buf)) return reply(part, true, "OK", "buffered");
        cancelGeneration();
        return reply(part, false, "MSE_GAP", "dropped");
      }
      if (asm.bytes + buf.length > 8 * 1024 * 1024 || queuedBytes + buf.length > 8 * 1024 * 1024) {
        st.assemblies.delete(part.append);
        queuedBytes = Math.max(0, queuedBytes - asm.bytes);
        return reply(part, false, "MSE_PRESSURE", "dropped");
      }
      asm.parts.set(part.index, buf);
      asm.bytes += buf.length;
      queuedBytes += buf.length;
      if (asm.parts.size < asm.count) {
        return reply(part, true, part.append === 1 ? "MSE_INIT" : "OK", "buffered");
      }
      if (ordered && part.append !== st.next) return reply(part, true, "OK", "buffered");
      var finalStatus = null;
      for (;;) {
        var current = st.assemblies.get(ordered ? st.next : part.append);
        if (!current || current.parts.size < current.count) break;
        if (inFlight >= 4) {
          st.assemblies.delete(current.append);
          queuedBytes = Math.max(0, queuedBytes - current.bytes);
          return reply(part, false, "MSE_PRESSURE", "dropped");
        }
        var status = await deliver(part.kind, st, current, part);
        if (current.append === part.append) finalStatus = status;
        if (status !== "accepted") break;
        if (!ordered) break;
      }
      if (finalStatus === "accepted") return reply(part, true, "OK", "accepted");
      if (finalStatus === "closed") return reply(part, false, "CANCELLED", "closed");
      if (finalStatus === "dropped") return reply(part, false, "MSE_PRESSURE", "dropped");
      return reply(part, true, "OK", "buffered");
    }
    // close("MSE_CLOCK") marks a clock cancellation; plain close() stays MSE_GAP.
    function close(reason) { cancelGeneration(reason); }
    return { accept, close };
  }

  // WP-18 observed-state cache: one snapshot for the current owner only. A
  // former epoch can never win again, even with a higher sequence; within
  // an epoch only a strictly higher seq may replace the cached snapshot,
  // so an old command reply cannot roll back a newer observation.
  var STATE_STALE_MS = 3500;
  var STATE_EXTRAPOLATE_MS = 500;
  function acceptStateSnapshot(cache, message, nowMs) {
    if (!message || message.event !== "bridge-state") return cache || null;
    var state = message.state;
    if (!state || typeof state !== "object") return cache || null;
    // WP-20 B2: preserve the host-owned pending flag; missing/malformed is false.
    state.pendingRenderedChange = state.pendingRenderedChange === true;
    var launchId = typeof message.launchId === "string" ? message.launchId : state.launchId;
    if (typeof launchId !== "string" || !launchId) return cache || null;
    var epoch = Number(state.epoch);
    var seq = Number(state.seq);
    if (!Number.isSafeInteger(epoch) || !Number.isSafeInteger(seq) || seq < 1) return cache || null;
    var now = Number.isFinite(nowMs) ? nowMs : Date.now();
    if (!cache || cache.launchId !== launchId) {
      return { launchId: launchId, epoch: epoch, seq: seq, state: state, receivedAt: now };
    }
    if (epoch < cache.epoch) return cache;
    if (epoch === cache.epoch && seq <= cache.seq) return cache;
    return { launchId: launchId, epoch: epoch, seq: seq, state: state, receivedAt: now };
  }
  // WP-23: accept a bridge-reset only for the bound epoch advancing by one.
  // Returns {accepted, returnable, epoch, cache} where cache is the cleared
  // sentinel for the new epoch (or the untouched cache when rejected).
  function acceptBridgeReset(cache, message, nowMs) {
    var rejected = { accepted: false, returnable: false, epoch: cache ? cache.epoch : null, cache: cache || null };
    if (!message || message.event !== "bridge-reset") return rejected;
    var epoch = Number(message.epoch);
    var previousEpoch = Number(message.previousEpoch);
    if (!Number.isSafeInteger(epoch) || !Number.isSafeInteger(previousEpoch) ||
        epoch !== previousEpoch + 1) return rejected;
    var launchId = typeof message.launchId === "string" ? message.launchId
      : (cache ? cache.launchId : null);
    if (cache && cache.launchId !== launchId) return rejected;
    if (cache && cache.epoch !== previousEpoch) return rejected;
    var now = Number.isFinite(nowMs) ? nowMs : Date.now();
    return {
      accepted: true,
      returnable: message.returnable === true,
      epoch: epoch,
      cache: { launchId: launchId, epoch: epoch, seq: 0, state: null, receivedAt: now },
    };
  }
  function stateSnapshotAgeMs(cache, nowMs) {
    if (!cache || !cache.state) return null;
    var now = Number.isFinite(nowMs) ? nowMs : Date.now();
    return Math.max(0, now - cache.receivedAt);
  }
  function freshStateSnapshot(cache, nowMs) {
    var age = stateSnapshotAgeMs(cache, nowMs);
    return age != null && age <= STATE_STALE_MS ? cache.state : null;
  }
  function extrapolateStatePosition(cache, nowMs) {
    if (!cache || !cache.state) return null;
    var state = cache.state;
    var pos = Number.isFinite(state.position) ? state.position : null;
    if (pos == null) return null;
    var now = Number.isFinite(nowMs) ? nowMs : Date.now();
    var age = now - cache.receivedAt;
    if (state.paused || state.seeking || state.phase !== "playing" || age > STATE_EXTRAPOLATE_MS) {
      return pos;
    }
    var rate = Number.isFinite(state.rate) && state.rate > 0 ? state.rate : 1;
    var extrapolated = pos + rate * (age / 1000);
    if (Number.isFinite(state.duration) && state.duration > 0) {
      extrapolated = Math.min(extrapolated, state.duration);
    }
    return extrapolated;
  }

  return Object.freeze({
    createClient, createTrace, createAppendQueue, sendOwned, MAX_OUTSTANDING,
    acceptStateSnapshot, acceptBridgeReset, stateSnapshotAgeMs, freshStateSnapshot, extrapolateStatePosition,
    STATE_STALE_MS, STATE_EXTRAPOLATE_MS,
  });
});
