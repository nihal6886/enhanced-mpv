"use strict";

// One negotiated V2 session per native port (WP-02). The host creates a port
// context for its stdin stream, dispatches bridgeHello before the legacy
// handler, and lets exactly one plan claim the port. Replies are the shared
// R shape {reply,requestId,ok,code,data}; lifecycle events and the legacy
// terminal result keep flowing untouched through the normal emit path.

const { validBridgeId, sanitizeEvent, bindRelay } = require("./protocol");
const { startMseStreamRelay, createAppendQueue } = require("./mse-relay");
const { createResolveLease } = require("./resolve-lease");
const resolveCache = require("./resolve-cache");

const BRIDGE_FEATURES = ["events", "trace", "mse2", "flow", "ready2", "state2"];
const PLAN_ACTIONS = new Set(["launchPlan", "launchHandoff"]);
const RELAY_UNCLAIMED_MS = 5000;
const RELAY_MAX_INIT_BYTES = 128 * 1024;

function validateRelayTracks(tracks) {
  if (!Array.isArray(tracks) || tracks.length < 1 || tracks.length > 2) return null;
  let video = 0;
  let audio = 0;
  const out = [];
  for (const t of tracks) {
    if (!t || typeof t !== "object") return null;
    const kind = t.kind;
    if (kind !== "video" && kind !== "audio") return null;
    if (kind === "video") video++; else audio++;
    const mime = t.mime;
    if (typeof mime !== "string" || mime.length > 128 || !/^[\x20-\x7e]+$/.test(mime)) return null;
    if (!mime.startsWith(kind + "/")) return null;
    if (typeof t.initBase64 !== "string") return null;
    if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(t.initBase64)) return null;
    const buf = Buffer.from(t.initBase64, "base64");
    if (buf.length > RELAY_MAX_INIT_BYTES) return null;
    if (buf.toString("base64") !== t.initBase64) return null;
    out.push({ kind, mime, initBase64: t.initBase64 });
  }
  if (video !== 1 || audio > 1) return null;
  return out;
}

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
  const startRelay = typeof deps.startRelay === "function" ? deps.startRelay : startMseStreamRelay;
  let resolveLease = null;
  function getResolveLease() {
    if (!resolveLease && typeof deps.resolvePage === "function") {
      resolveLease = createResolveLease({
        resolve: deps.resolvePage, now, abort: deps.abortResolve,
      });
    }
    return resolveLease;
  }
  let disposed = false;
  let negotiatedAt = null;
  let claimedAttemptId = null;
  let lease = null;
  let primeRequested = false;

  function closeLease() {
    if (!lease) return;
    const current = lease;
    lease = null;
    if (current.timer) clearTimeout(current.timer);
    try { current.queue?.close(); } catch { /* already closed */ }
    try { current.relay.close(); } catch { /* already closed */ }
  }

  function leaseFor(attemptId) {
    if (!lease || lease.attemptId !== attemptId) return null;
    return { attemptId: lease.attemptId, videoRelayUrl: lease.videoRelayUrl, audioRelayUrl: lease.audioRelayUrl };
  }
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
    if (action === "warmPage") {
      if (!validBridgeId(msg.requestId)) {
        return emit(replyTo("warmPage", "invalid", false, "BAD_MESSAGE", null));
      }
      const lease = getResolveLease();
      const height = msg.height === undefined ? 0 : msg.height;
      const track = msg.selectedAudioTrack ?? null;
      const trackOk = track === null || (typeof track === "object" && !Array.isArray(track) &&
        Object.keys(track).every((k) => k === "id" || k === "language" || k === "isDefault") &&
        (track.id === undefined || validBridgeId(track.id)) &&
        (track.language === undefined ||
          (typeof track.language === "string" && track.language.length <= 20)) &&
        (track.isDefault === undefined || typeof track.isDefault === "boolean"));
      if (!lease || typeof msg.pageUrl !== "string" || !resolveCache.prewarmKey(msg.pageUrl) ||
          !Number.isInteger(height) || height < 0 || height > 8640 || !trackOk) {
        return emit(replyTo("warmPage", msg.requestId, false,
          lease ? "BAD_MESSAGE" : "UNSUPPORTED", null));
      }
      const started = await lease.start({
        pageUrl: msg.pageUrl, selectedAudioTrack: track, height,
        holderId: msg.holderId ?? "shared", requestId: msg.requestId,
      });
      return emit(started);
    }
    if (action === "primePlayer") {
      if (!validBridgeId(msg.requestId)) {
        return emit(replyTo("primePlayer", "invalid", false, "BAD_MESSAGE", null));
      }
      if (typeof deps.primePlayer !== "function") {
        return emit(replyTo("primePlayer", msg.requestId, false, "UNSUPPORTED", null));
      }
      let state = "skipped";
      try { state = await deps.primePlayer(); } catch { state = "skipped"; }
      if (!["starting", "idle", "skipped"].includes(state)) state = "skipped";
      if (state !== "skipped") primeRequested = true;
      return emit(replyTo("primePlayer", msg.requestId, true, "OK", { state }));
    }
    if (action === "bridgeControl") {
      if (!validBridgeId(msg.requestId)) {
        return emit(replyTo("bridgeControl", "invalid", false, "BAD_MESSAGE", null));
      }
      if (!Number.isSafeInteger(Number(msg.revision)) || !Number.isSafeInteger(Number(msg.epoch)) ||
          typeof msg.op !== "string" || !("value" in msg) ||
          (msg.attemptId != null && !validBridgeId(msg.attemptId))) {
        return emit(replyTo("bridgeControl", msg.requestId, false, "BAD_MESSAGE", null));
      }
      if (typeof deps.bridgeControl !== "function") {
        return emit(replyTo("bridgeControl", msg.requestId, false, "UNSUPPORTED", null));
      }
      if (claimedAttemptId !== null && msg.attemptId != null &&
          msg.attemptId !== claimedAttemptId) {
        return emit(replyTo("bridgeControl", msg.requestId, false, "SUPERSEDED", null));
      }
      const result = await deps.bridgeControl(msg).catch(() => null);
      if (!result || typeof result !== "object") {
        return emit(replyTo("bridgeControl", msg.requestId, false, "NOT_CONFIRMED", null));
      }
      let data = result.data === undefined ? null : result.data;
      // WP-20 B2: reply snapshots get the same strict projection as
      // bridge-state events, including pendingRenderedChange (default false).
      if (data && typeof data === "object" && data.state && typeof data.state === "object") {
        const clean = sanitizeEvent({ event: "bridge-state", state: data.state });
        const state = clean && clean.state ? clean.state
          : { ...data.state, pendingRenderedChange: data.state.pendingRenderedChange === true };
        data = { ...data, state };
      }
      return emit(replyTo("bridgeControl", result.requestId || msg.requestId,
        result.ok === true, typeof result.code === "string" ? result.code : "NOT_CONFIRMED",
        data));
    }
    if (action === "finishReturn") {
      // WP-22: browser-to-host transaction finish {...I,returnId,outcome}.
      if (!validBridgeId(msg.requestId) || !validBridgeId(msg.returnId) ||
          (msg.outcome !== "applied" && msg.outcome !== "rejected") ||
          (msg.attemptId != null && !validBridgeId(msg.attemptId)) ||
          (msg.epoch != null && !Number.isSafeInteger(Number(msg.epoch)))) {
        return emit(replyTo("finishReturn", validBridgeId(msg.requestId) ? msg.requestId : "invalid",
          false, "BAD_MESSAGE", null));
      }
      if (typeof deps.finishReturn !== "function") {
        return emit(replyTo("finishReturn", msg.requestId, false, "UNSUPPORTED", null));
      }
      if (claimedAttemptId !== null && msg.attemptId != null &&
          msg.attemptId !== claimedAttemptId) {
        return emit(replyTo("finishReturn", msg.requestId, false, "SUPERSEDED", null));
      }
      const result = await deps.finishReturn(msg).catch(() => null);
      if (!result || typeof result !== "object") {
        return emit(replyTo("finishReturn", msg.requestId, false, "RETURN_UNCERTAIN", null));
      }
      return emit(replyTo("finishReturn", msg.requestId, result.ok === true,
        typeof result.code === "string" ? result.code : "RETURN_REFUSED", null));
    }
    if (action === "dropWarm") {
      if (!validBridgeId(msg.requestId)) {
        return emit(replyTo("dropWarm", "invalid", false, "BAD_MESSAGE", null));
      }
      getResolveLease()?.leave(msg.holderId ?? "shared");
      return emit(replyTo("dropWarm", msg.requestId, true, "OK", { state: "skipped" }));
    }
    if (action === "relayPart") {
      if (!validBridgeId(msg.requestId)) {
        return emit(replyTo("relayPart", "invalid", false, "BAD_MESSAGE", null));
      }
      if (!lease || lease.attemptId !== msg.attemptId) {
        return emit(replyTo("relayPart", msg.requestId, false, "BAD_RELAY", null));
      }
      if (!lease.queue) {
        const activeLease = lease;
        activeLease.queue = createAppendQueue({
          ordered: true,
          push: (meta, buffer) => ({ status: activeLease.relay.pushAppend(meta.kind, buffer) }),
        });
      }
      return emit(await lease.queue.accept(msg));
    }
    if (action === "mseChunk") {
      // Checked-lease data plane until WP-06 flow wiring: only the exact
      // lease attempt may feed its relay, on this same port.
      if (lease && lease.attemptId === msg.attemptId && typeof msg.dataBase64 === "string" && msg.dataBase64) {
        try {
          lease.relay.pushChunk(msg.kind === "audio" ? "audio" : "video",
            Buffer.from(msg.dataBase64, "base64"));
        } catch { /* a bad slice never breaks the port */ }
      }
      return null;
    }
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
      const features = BRIDGE_FEATURES.slice();
      if (typeof deps.resolvePage === "function") features.push("resolve2");
      if (typeof deps.primePlayer === "function") features.push("prime2");
      if (typeof deps.bridgeControl === "function") features.push("control2", "tracks2", "return2");
      return emit(replyTo("bridgeHello", msg.requestId, true, "OK", {
        version: 2,
        features,
      }));
    }
    if (action === "relayOpen") {
      if (!validBridgeId(msg.requestId)) {
        return emit(replyTo("relayOpen", "invalid", false, "BAD_MESSAGE", null));
      }
      if (!validBridgeId(msg.attemptId)) {
        return emit(replyTo("relayOpen", msg.requestId, false, "BAD_RELAY", null));
      }
      if (lease) return emit(replyTo("relayOpen", msg.requestId, false, "BUSY", null));
      const tracks = validateRelayTracks(msg.tracks);
      if (!tracks) return emit(replyTo("relayOpen", msg.requestId, false, "BAD_RELAY", null));
      let relay;
      try {
        relay = await startRelay({ tracks });
      } catch {
        return emit(replyTo("relayOpen", msg.requestId, false, "UNAVAILABLE", null));
      }
      if (disposed) {
        try { relay.close(); } catch { /* already closed */ }
        return null;
      }
      lease = {
        attemptId: msg.attemptId,
        relay,
        videoRelayUrl: relay.videoRelayUrl || "",
        audioRelayUrl: relay.audioRelayUrl || null,
        claimed: false,
        timer: null,
      };
      const opening = lease;
      lease.timer = setTimeout(() => {
        if (lease === opening && !opening.claimed) closeLease();
      }, RELAY_UNCLAIMED_MS);
      if (lease.timer && typeof lease.timer.unref === "function") lease.timer.unref();
      return emit(replyTo("relayOpen", msg.requestId, true, "OK", {
        videoRelayUrl: lease.videoRelayUrl,
        audioRelayUrl: lease.audioRelayUrl,
      }));
    }
    if (action === "relayClose") {
      if (!validBridgeId(msg.requestId)) {
        return emit(replyTo("relayClose", "invalid", false, "BAD_MESSAGE", null));
      }
      if (!lease || lease.attemptId !== msg.attemptId) {
        return emit(replyTo("relayClose", msg.requestId, false, "BAD_RELAY", null));
      }
      closeLease();
      return emit(replyTo("relayClose", msg.requestId, true, "OK", null));
    }
    if (PLAN_ACTIONS.has(action) && msg.bridge !== undefined) {
      const bridge = msg.bridge && typeof msg.bridge === "object" ? msg.bridge : null;
      if (!bridge || bridge.version !== 2 || !validBridgeId(bridge.attemptId)) {
        return emit(replyTo(action, msg.requestId, false, "UNSUPPORTED", null));
      }
      const attemptLease = leaseFor(bridge.attemptId);
      if (!bindRelay(msg, attemptLease).ok) {
        return emit(replyTo(action, msg.requestId, false, "BAD_RELAY", null));
      }
      if (attemptLease && lease) {
        lease.claimed = true;
        if (lease.timer) { clearTimeout(lease.timer); lease.timer = null; }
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

  async function takeWarm(input, ms) {
    const activeLease = getResolveLease();
    if (!activeLease) return { state: "miss", entry: null };
    return activeLease.take(input, ms);
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    // Last subscriber gone (port EOF/disconnect): cancel the prime it asked for.
    if (primeRequested && typeof deps.primeCancel === "function") {
      try { deps.primeCancel(); } catch { /* already closed */ }
    }
    try { resolveLease?.close(); } catch { /* already closed */ }
    closeLease();
    try {
      close();
    } catch {
      // already closed
    }
  }

  return { receive, claim, dispose, leaseFor, takeWarm };
}

module.exports = { createBridgePort };
