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
        entry.timer = timers.setTimeout(function () {
          if (pending.delete(requestId)) resolve(errorReply(action, requestId, "TIMEOUT"));
        }, timeout);
        if (entry.timer && typeof entry.timer.unref === "function") entry.timer.unref();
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

  return Object.freeze({ createClient, createTrace, sendOwned, MAX_OUTSTANDING });
});
