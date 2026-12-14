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

  return Object.freeze({ createClient, MAX_OUTSTANDING });
});
