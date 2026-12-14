"use strict";

// One negotiated V2 session per native port (WP-02). The host creates a port
// context for its stdin stream, dispatches bridgeHello before the legacy
// handler, and lets exactly one plan claim the port. Replies are the shared
// R shape {reply,requestId,ok,code,data}; lifecycle events and the legacy
// terminal result keep flowing untouched through the normal emit path.

const { validBridgeId, sanitizeEvent } = require("./protocol");

const BRIDGE_FEATURES = ["events", "trace"];
const PLAN_ACTIONS = new Set(["launchPlan", "launchHandoff"]);

function replyTo(action, requestId, ok, code, data) {
  return {
    reply: action,
    requestId: validBridgeId(requestId) ? requestId : "invalid",
    ok,
    code,
    data: data === undefined ? null : data,
  };
}

function createBridgePort(deps = {}) {
  const send = typeof deps.send === "function" ? deps.send : () => {};
  const close = typeof deps.close === "function" ? deps.close : () => {};
  const now = typeof deps.now === "function" ? deps.now : Date.now;
  let disposed = false;
  let negotiatedAt = null;
  let claimedAttemptId = null;
  // Browser-side marks for this port: bounded, deduplicated by epoch+stage.
  const browserMarks = [];
  const browserMarkKeys = new Set();

  function emit(reply) {
    send(reply);
    return reply;
  }

  function claim(attemptId) {
    if (disposed || claimedAttemptId !== null || !validBridgeId(attemptId)) return false;
    claimedAttemptId = attemptId;
    return true;
  }

  async function receive(msg) {
    if (disposed || !msg || typeof msg !== "object") return null;
    if (msg.event === "bridge-stage") {
      const clean = sanitizeEvent(msg);
      if (clean) {
        const key = clean.epoch + ":" + clean.stage;
        if (!browserMarkKeys.has(key) && browserMarks.length < 32) {
          browserMarkKeys.add(key);
          browserMarks.push(clean);
        }
      }
      return null;
    }
    const action = msg.action;
    if (action === "bridgeHello") {
      if (!validBridgeId(msg.requestId)) {
        return emit(replyTo("bridgeHello", "invalid", false, "BAD_MESSAGE", null));
      }
      if (msg.version !== 2) {
        return emit(replyTo("bridgeHello", msg.requestId, false, "UNSUPPORTED", null));
      }
      // A duplicate identical hello is idempotent only before a claim.
      if (claimedAttemptId !== null) {
        return emit(replyTo("bridgeHello", msg.requestId, false, "BUSY", null));
      }
      if (negotiatedAt === null) negotiatedAt = now();
      return emit(replyTo("bridgeHello", msg.requestId, true, "OK", {
        version: 2,
        features: BRIDGE_FEATURES.slice(),
      }));
    }
    if (PLAN_ACTIONS.has(action) && msg.bridge !== undefined) {
      const bridge = msg.bridge && typeof msg.bridge === "object" ? msg.bridge : null;
      if (!bridge || bridge.version !== 2 || !validBridgeId(bridge.attemptId)) {
        return emit(replyTo(action, msg.requestId, false, "UNSUPPORTED", null));
      }
      if (!claim(bridge.attemptId)) {
        return emit(replyTo(action, msg.requestId, false, "BUSY", null));
      }
      // Claimed: the caller runs the legacy handler; events and the terminal
      // result still flow through the existing emit/writeOut path.
      return null;
    }
    // Legacy and later-WP actions are not replies; the caller routes them.
    return null;
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    try {
      close();
    } catch {
      // already closed
    }
  }

  return { receive, claim, dispose };
}

module.exports = { createBridgePort };
