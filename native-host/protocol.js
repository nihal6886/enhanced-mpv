"use strict";

const os = require("os");
const path = require("path");
const { hasBrowserCues, hasInlineVtt } = require("./vtt-converter");
const { PLAYER_ARCHETYPES } = require("../browser-extension/shared/player-taxonomy.js");

const MAX_MESSAGE = 1024 * 1024;
const SYNTHESIZED_MASTER_RE = /^enhanced-mpv-[A-Za-z0-9_-]+\.m3u8$/;

function cleanPlanSubtitle(raw, options = {}) {
  const { isSafePlanUrl, sanitizeHeaderValue } = require("./sanitizer");
  if (!raw || typeof raw !== "object") return null;
  const rawUrl = raw.url || raw.src;
  const inline = hasBrowserCues(raw);
  const urlPolicy = { allowLoopback: options.allowLoopback === true };
  if (!inline && (typeof rawUrl !== "string" || !isSafePlanUrl(rawUrl, urlPolicy))) return null;
  const kind = String(raw.kind || "subtitles").toLowerCase();
  if (!/^(subtitles|captions|vtt|srt|ass|ssa|dfxp|ttml)$/.test(kind)) return null;
  return {
    url: String(rawUrl),
    kind,
    ...(hasInlineVtt(raw) ? { inlineVtt: raw.inlineVtt } : {}),
    ...(raw.selected === true ? { selected: true } : {}),
    language: cleanText(raw.language || raw.srclang, 20),
    label: cleanText(raw.label || raw.name, 80),
    headers: cleanHeaders(raw.headers, sanitizeHeaderValue),
  };
}

function isYoutubePageUrl(value) {
  try {
    const host = new URL(String(value || "")).hostname.toLowerCase();
    return host === "youtu.be" || /(^|\.)youtube(?:-nocookie)?\.com$/.test(host);
  } catch {
    return false;
  }
}

function encodeMessage(obj) {
  const json = Buffer.from(JSON.stringify(obj), "utf8");
  if (json.length > MAX_MESSAGE) {
    throw new Error("native message too large");
  }
  const header = Buffer.alloc(4);
  header.writeUInt32LE(json.length, 0);
  return Buffer.concat([header, json]);
}

function createFramer(onMessage, onError) {
  let buf = Buffer.alloc(0);
  let expected = null;

  function push(chunk) {
    if (!chunk || chunk.length === 0) return;
    buf = Buffer.concat([buf, chunk]);
    while (true) {
      if (expected === null) {
        if (buf.length < 4) return;
        expected = buf.readUInt32LE(0);
        buf = buf.subarray(4);
        if (expected === 0 || expected > MAX_MESSAGE) {
          const err = new Error("invalid native message length: " + expected);
          expected = null;
          buf = Buffer.alloc(0);
          if (onError) onError(err);
          return;
        }
      }
      if (buf.length < expected) return;
      const body = buf.subarray(0, expected);
      buf = buf.subarray(expected);
      expected = null;
      try {
        onMessage(JSON.parse(body.toString("utf8")));
      } catch (err) {
        if (onError) onError(err);
      }
    }
  }

  return { push, MAX_MESSAGE };
}

async function readExact(stream, n) {
  const chunks = [];
  let got = 0;
  while (got < n) {
    const chunk = stream.read(n - got);
    if (chunk) {
      chunks.push(chunk);
      got += chunk.length;
      continue;
    }
    await new Promise((resolve, reject) => {
      const onReadable = () => {
        cleanup();
        resolve();
      };
      const onEnd = () => {
        cleanup();
        reject(new Error("stdin closed"));
      };
      const onErr = (e) => {
        cleanup();
        reject(e);
      };
      const cleanup = () => {
        stream.off("readable", onReadable);
        stream.off("end", onEnd);
        stream.off("error", onErr);
      };
      stream.once("readable", onReadable);
      stream.once("end", onEnd);
      stream.once("error", onErr);
    });
  }
  return Buffer.concat(chunks, n);
}

// Card S4a: launch-port events. The host emits these on the connectNative port;
// they carry no header values, cookies or tokens.
const HOST_EVENTS = new Set(["caption-request", "caption-unavailable", "handoff", "planned", "started", "first-frame", "failover", "failed", "ended", "quality", "bridge-stage", "readiness", "bridge-state", "return-start", "bridge-reset"]);
const BRIDGE_STAGES = new Set([
  "received", "plan", "spawn", "loaded", "seekSent", "seekSettled", "audioReady",
  "captionReady", "motion", "revealed", "ended", "renewal",
  "gesture", "discovery", "hold", "sent", "revealAck", "returned",
]);
const BRIDGE_STAGE_CODES = new Set([
  "OK", "BAD_MESSAGE", "UNSUPPORTED", "NOT_READY", "STALE_OWNER", "WRONG_PHASE",
  "BUSY", "TIMEOUT", "CANCELLED", "HOST_DISCONNECTED", "LIMIT", "IPC_ERROR",
  "UNAVAILABLE", "BAD_PLAN", "BAD_URL", "NO_PLAYABLE_STREAM", "PLAN_NO_FRAME",
  "LAUNCH_FAILED", "LAUNCH_SUPERSEDED", "MPV_NOT_FOUND", "HANDOFF_CANCELLED",
  "HOST_TIMEOUT", "HOST_ERROR", "DRM", "EXPIRED",
  "RENEWED", "INDEX_MISS", "PARENT_EXPIRED", "TIMELINE_CHANGED", "RENEW_DENIED",
  "UPSTREAM_FAILED",
  "AUDIO_MISSING", "SEEK_UNSETTLED", "NO_MOTION", "SCRIPT_MISMATCH",
  "CONFLICT", "UNSEEKABLE", "NOT_CONFIRMED", "SUPERSEDED",
  "TRACK_GONE", "QUALITY_UNAVAILABLE", "TRACK_ROLLBACK",
  "RETURN_BUSY", "OUT_OF_RANGE", "RETURN_REFUSED", "RETURN_TIMEOUT", "RETURN_UNCERTAIN",
  "SOURCE_CHANGED", "RETRY_EXHAUSTED", "PORT_LOST", "CONTROL_LOST", "RECOVERED",
]);
const END_CAUSES = new Set(["eof", "quit", "error", "host-lost"]);
// Sanitized termination attribution for failed/ended events: closed enums
// plus bounded integers only, so no URL, credential or stderr text can ride
// along in diagnostics.
const TERMINATION_INITIATORS = new Set([
  "mpv", "host-idle-quit", "host-stall-timeout", "host-retire", "handoff-cancel", "host-exit", "spawn-error",
]);
const TERMINATION_RUNG_REASONS = new Set([
  "", "pre-load-stall", "health", "no-audio", "http-error", "timeout", "exit-before-frame", "load-error", "other",
]);
const MAX_LADDER = 3;

function cleanText(value, max = 300) {
  return String(value == null ? "" : value).replace(/[\0\r\n]/g, " ").slice(0, max);
}

function finite(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

// Bridge (V2) identities are short ASCII tokens: request and attempt ids.
function validBridgeId(value) {
  return typeof value === "string" && /^[A-Za-z0-9._:-]{1,64}$/.test(value);
}

// WP-09 candidate evidence is a freshness hint only; malformed shapes drop
// the field entirely and the candidate falls back to normal planning.
function cleanEvidence(raw) {
  if (!raw || typeof raw !== "object") return null;
  if (!Number.isInteger(Number(raw.ageMs)) || Number(raw.ageMs) < 0) return null;
  if (raw.status !== 200 && raw.status !== 206) return null;
  if (!Number.isInteger(Number(raw.qualityEpoch)) || Number(raw.qualityEpoch) < 0) return null;
  if (!["response", "element", "graph"].includes(raw.origin)) return null;
  return {
    ageMs: Number(raw.ageMs),
    status: raw.status,
    advancing: raw.advancing === true,
    paired: raw.paired === true,
    qualityEpoch: Number(raw.qualityEpoch),
    origin: raw.origin,
  };
}

// mpv stderr lines are already redacted by the host; this only bounds and
// normalizes them so a failure event can carry an explanation safely.
function cleanStderrTail(value) {
  return (Array.isArray(value) ? value : []).slice(-8)
    .map((line) => cleanText(line, 300))
    .filter(Boolean);
}

// Per-rung outcome for a failed launch: index/kind/status only. The ladder's
// URLs never leave the host, so no signed link can leak through diagnostics.
function cleanRungs(value) {
  return (Array.isArray(value) ? value : []).slice(0, MAX_LADDER + 1).map((rung) => {
    const status = Number(rung && rung.httpStatus);
    return {
      index: finite(rung && rung.index) ?? 0,
      kind: cleanText(rung && rung.kind, 24),
      played: rung && rung.played === true,
      failed: rung && rung.failed === true,
      httpStatus: Number.isInteger(status) && status >= 100 && status <= 599 ? status : null,
      phase: rung && (rung.phase === "manifest" || rung.phase === "segment") ? rung.phase : "",
      reason: cleanText(rung && rung.reason, 60),
    };
  });
}

function cleanTermination(value) {
  if (!value || typeof value !== "object") return null;
  const exitCode = finite(value.exitCode);
  const elapsedMs = finite(value.elapsedMs);
  return {
    exitCode: exitCode !== null && Number.isInteger(exitCode) ? exitCode : null,
    signal: typeof value.signal === "string" && /^[A-Z][A-Z0-9]{0,15}$/.test(value.signal)
      ? value.signal : null,
    elapsedMs: elapsedMs !== null && elapsedMs >= 0
      ? Math.floor(Math.min(elapsedMs, 86400000)) : null,
    initiator: TERMINATION_INITIATORS.has(value.initiator) ? value.initiator : "mpv",
    rungReason: TERMINATION_RUNG_REASONS.has(value.rungReason)
      ? value.rungReason : (value.rungReason ? "other" : ""),
  };
}

function cleanHeaders(headers, sanitizeHeaderValue) {
  const out = {};
  if (!headers || typeof headers !== "object") return out;
  for (const [name, value] of Object.entries(headers)) {
    const key = String(name).replace(/[^\w-]/g, "");
    if (!key || /^(host|connection|content-length|range)$/i.test(key)) continue;
    const clean = sanitizeHeaderValue(value);
    if (clean) out[key] = clean;
  }
  return out;
}

// Normalizes an outbound host event. Unknown events and unknown fields are
// dropped; URLs must pass the plan URL policy (loopback needs an explicit flag).
function sanitizeEvent(event, options = {}) {
  if (!event || typeof event !== "object") return null;
  const name = String(event.event || "");
  if (!HOST_EVENTS.has(name)) return null;
  const { isSafePlanUrl } = require("./sanitizer");
  const out = { event: name };
  // Every event of one launch shares an id so a superseded session's late event
  // cannot overwrite the current one in the extension.
  if (typeof event.launchId === "string" && /^[A-Za-z0-9._:-]{1,64}$/.test(event.launchId)) {
    out.launchId = event.launchId;
  }
  // WP-18/WP-20/WP-22: one strict snapshot projection shared by bridge-state
  // events and the return-start state. Nothing beyond these fields survives.
  const cleanSnapshotState = (s) => {
    if (!s || typeof s !== "object" || !Number.isSafeInteger(Number(s.seq)) || Number(s.seq) < 1) {
      return null;
    }
    const uintOrNull = (v) => (v == null || v === "" || !Number.isSafeInteger(Number(v)) ||
      Number(v) < 0 ? null : Number(v));
    const numOrNull = (v) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : null);
    return {
      launchId: typeof s.launchId === "string" && /^[A-Za-z0-9._:-]{1,64}$/.test(s.launchId) ? s.launchId : null,
      attemptId: typeof s.attemptId === "string" && /^[A-Za-z0-9._:-]{1,64}$/.test(s.attemptId) ? s.attemptId : null,
      epoch: uintOrNull(s.epoch) ?? 0,
      seq: Number(s.seq),
      revision: uintOrNull(s.revision) ?? 0,
      phase: ["aligning", "playing", "returning", "recovering", "detached"].includes(s.phase) ? s.phase : "aligning",
      position: numOrNull(s.position),
      duration: numOrNull(s.duration),
      paused: s.paused === true,
      seeking: s.seeking === true,
      buffering: s.buffering === true,
      rate: Number.isFinite(Number(s.rate)) && Number(s.rate) > 0 ? Number(s.rate) : 1,
      muted: s.muted === true,
      volume: Number.isFinite(Number(s.volume)) ? Math.min(1, Math.max(0, Number(s.volume))) : 1,
      aid: uintOrNull(s.aid),
      sid: uintOrNull(s.sid),
      vid: uintOrNull(s.vid),
      height: uintOrNull(s.height),
      seekable: s.seekable === true,
      pendingRenderedChange: s.pendingRenderedChange === true,
      tracks: (Array.isArray(s.tracks) ? s.tracks : []).slice(0, 32).flatMap((t) => {
        if (!t || typeof t !== "object") return [];
        const id = uintOrNull(t.id);
        if (id == null || !["audio", "sub", "video"].includes(t.kind)) return [];
        return [{
          id,
          kind: t.kind,
          language: typeof t.language === "string" && t.language.length <= 20
            ? t.language : "und",
          height: uintOrNull(t.height),
          selected: t.selected === true,
          external: t.external === true,
        }];
      }),
      choices: (Array.isArray(s.choices) ? s.choices : []).slice(0, 12).flatMap((c) => {
        if (!c || typeof c !== "object") return [];
        const id = uintOrNull(c.id);
        const height = uintOrNull(c.height);
        if (id == null || height == null || height <= 0) return [];
        return [{ id, height, aid: uintOrNull(c.aid) }];
      }),
    };
  };
  if (name === "planned") {
    const primary = event.primary;
    const kind = primary && typeof primary === "object" ? cleanText(primary.kind, 40) : "";
    // A synthesized primary's url is a local os.tmpdir() master; surface its
    // remote sourceUrl in planned events so diagnostics keep the kind without
    // ever leaking a local filesystem path.
    const url = primary && typeof primary === "object"
      ? (kind === "hls-synthesized" ? (primary.sourceUrl || primary.effectiveUrl || "") : primary.url)
      : "";
    out.primary = url && isSafePlanUrl(url, options)
      ? { url: String(url), kind }
      : null;
    out.fallbackCount = Math.max(0, Math.min(MAX_LADDER, Number(event.fallbackCount) || 0));
    out.reasons = (Array.isArray(event.reasons) ? event.reasons : []).slice(0, 6).map((r) => cleanText(r, 200));
  } else if (name === "started") {
    out.pid = finite(event.pid);
    if (Number.isInteger(event.frameId) && event.frameId >= 0) out.frameId = event.frameId;
    // Only a host-internal retry says so; a planned player keeps the old shape.
    if (event.thin === true) out.thin = true;
    // A launch served by a pre-warmed standby player, so the extension can
    // tell a warm reveal from a cold start.
    if (event.standbyReused === true) out.standbyReused = true;
  } else if (name === "handoff") {
    if (!["recovered", "committed", "position", "unlocked", "cancelled", "return-request", "return"].includes(event.stage)) return null;
    out.stage = event.stage;
    if (event.stage === "position" || event.stage === "return") {
      if (!Number.isFinite(event.position) || event.position < 0) return null;
      out.position = event.position;
      if (event.advancing === true) out.advancing = true;
      if (event.stage === "return" && Number.isFinite(event.rate) && event.rate > 0 && event.rate <= 16) out.rate = event.rate;
      if (event.stage === "return" && typeof event.paused === "boolean") out.paused = event.paused;
    }
  } else if (name === "readiness") {
    // WP-16: sanitized marks only — epoch/entry identity, one stage, one
    // position. Nothing else from the Lua marker survives.
    if (!["armed", "motion", "audioReady", "ready", "timeout"].includes(event.stage)) return null;
    if (!Number.isFinite(event.epoch) || !Number.isFinite(event.entryId)) return null;
    if (!Number.isFinite(event.position) || event.position < 0) return null;
    out.epoch = Math.trunc(Number(event.epoch));
    out.entryId = Math.trunc(Number(event.entryId));
    out.stage = event.stage;
    out.position = Number(event.position);
  } else if (name === "bridge-state") {
    // WP-18: whitelisted snapshot only (shared strict projection above).
    const cleaned = cleanSnapshotState(event.state);
    if (!cleaned) return null;
    out.state = cleaned;
  } else if (name === "return-start") {
    // WP-22: host-owned identity + returnId + the same strict snapshot.
    const cleaned = cleanSnapshotState(event.state);
    if (!cleaned) return null;
    if (typeof event.returnId !== "string" || !/^[A-Za-z0-9._:-]{1,64}$/.test(event.returnId)) {
      return null;
    }
    out.attemptId = typeof event.attemptId === "string" &&
      /^[A-Za-z0-9._:-]{1,64}$/.test(event.attemptId) ? event.attemptId : null;
    out.epoch = Number.isSafeInteger(Number(event.epoch)) && Number(event.epoch) >= 0
      ? Number(event.epoch) : cleaned.epoch;
    out.returnId = event.returnId;
    out.state = cleaned;
  } else if (name === "bridge-reset") {
    // WP-23: identity + previous/new epochs + one closed recovery code.
    const code = ["SOURCE_CHANGED", "RETRY_EXHAUSTED", "PORT_LOST", "CONTROL_LOST", "RECOVERED"]
      .includes(event.code) ? event.code : null;
    if (!code) return null;
    const epoch = Number.isSafeInteger(Number(event.epoch)) && Number(event.epoch) >= 1
      ? Number(event.epoch) : null;
    const previousEpoch = Number.isSafeInteger(Number(event.previousEpoch)) &&
      Number(event.previousEpoch) >= 0 ? Number(event.previousEpoch) : null;
    if (epoch == null || previousEpoch == null || epoch !== previousEpoch + 1) return null;
    out.attemptId = typeof event.attemptId === "string" &&
      /^[A-Za-z0-9._:-]{1,64}$/.test(event.attemptId) ? event.attemptId : null;
    out.epoch = epoch;
    out.previousEpoch = previousEpoch;
    out.code = code;
    out.returnable = event.returnable === true;
  } else if (name === "first-frame") {
    out.ms = Math.max(0, finite(event.ms) || 0);
  } else if (name === "failover") {
    out.from = finite(event.from);
    out.to = finite(event.to);
    if (event.handoffEligible === true) out.handoffEligible = true;
    if (event.pageFallback === true) out.pageFallback = true;
    out.reason = cleanText(event.reason || "error", 120);
    out.position = Math.max(0, finite(event.position) || 0);
    out.stderrTail = cleanStderrTail(event.stderrTail);
  } else if (name === "failed") {
    out.reason = cleanText(event.reason || "launch failed", 200);
    out.code = cleanText(event.code || "LAUNCH_FAILED", 40);
    out.stderrTail = cleanStderrTail(event.stderrTail);
    if (event.thin === true) out.thin = true;
    if (Array.isArray(event.rungs)) out.rungs = cleanRungs(event.rungs);
    const termination = cleanTermination(event.termination);
    if (termination) out.termination = termination;
  } else if (name === "ended") {
    out.code = finite(event.code);
    // Why the player is gone: a disconnect must never look like a clean eof.
    out.cause = END_CAUSES.has(event.cause) ? String(event.cause) : "";
    if (event.thin === true) out.thin = true;
    const termination = cleanTermination(event.termination);
    if (termination) out.termination = termination;
  } else if (name === "quality") {
    out.height = finite(event.height);
    out.bitrate = finite(event.bitrate);
  } else if (name === "caption-request") {
    if (validBridgeId(event.requestId)) out.requestId = event.requestId;
    if (event.mode === "cues-only") out.mode = "cues-only";
    if (validBridgeId(event.attemptId)) out.attemptId = event.attemptId;
  } else if (name === "bridge-stage") {
    // Closed-enum milestone frame: unknown stages drop the frame, unknown
    // codes collapse to UNAVAILABLE, and no other field survives.
    if (!BRIDGE_STAGES.has(event.stage)) return null;
    out.stage = event.stage;
    const ms = finite(event.ms);
    out.ms = ms !== null && ms > 0 ? Math.floor(ms) : 0;
    out.code = BRIDGE_STAGE_CODES.has(event.code) ? event.code : "UNAVAILABLE";
    if (validBridgeId(event.attemptId)) out.attemptId = event.attemptId;
    out.epoch = Number.isInteger(event.epoch) && event.epoch >= 1 ? event.epoch : 1;
  }
  return out;
}

// A synthesized master is the only local-file entry a plan may carry. Accept
// exactly `enhanced-mpv-*.m3u8` under os.tmpdir(); resolve lexically so a
// traversal, a URL, or a lookalike path elsewhere can never pass. The resolved
// path is never included in an error: diagnostics stay path-free.
function synthesizedMasterPath(raw) {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!value || value.length > 4096 || /[\0\r\n]/.test(value)) return "";
  if (value.startsWith("-")) return "";
  let resolved;
  let tmpRoot;
  try {
    resolved = path.resolve(value);
    tmpRoot = path.resolve(os.tmpdir());
  } catch {
    return "";
  }
  if (!SYNTHESIZED_MASTER_RE.test(path.basename(resolved))) return "";
  const relative = path.relative(tmpRoot, resolved);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return "";
  // Windows paths are case-insensitive; keep the containment check honest on
  // both sides without rejecting a temp dir whose casing differs from Temp.
  const fold = (item) => (process.platform === "win32" ? item.toLowerCase() : item);
  const rootPrefix = fold(tmpRoot.endsWith(path.sep) ? tmpRoot : tmpRoot + path.sep);
  if (!fold(resolved).startsWith(rootPrefix)) return "";
  return resolved;
}

// Validates an inbound launchPlan message. Returns normalized intent, prefs,
// an optional explicit ladder, and whether loopback (fixture) URLs are allowed.
function validateLaunchPlan(msg, options = {}) {
  const { isSafePlanUrl, sanitizeHeaderValue } = require("./sanitizer");
  if (!msg || typeof msg !== "object") return { ok: false, error: "invalid plan message" };
  const allowLoopback = options.allowLoopback === true || msg.allowLoopback === true;
  const urlPolicy = { allowLoopback };
  // An inbound message may opt into loopback for its own fixture candidates, but
  // that flag must never let a page point subtitle or page URLs at this machine.
  const strictUrlPolicy = { allowLoopback: options.allowLoopback === true };
  // A negotiated plan carries its bridge identity at the top level. Any other
  // shape is a version disagreement and rejects the whole plan before work.
  if (msg.bridge !== undefined) {
    const bridge = msg.bridge && typeof msg.bridge === "object" ? msg.bridge : null;
    if (!bridge || bridge.version !== 2 || !validBridgeId(bridge.attemptId)) {
      return { ok: false, error: "unsupported bridge version" };
    }
    if (bridge.selection !== undefined) {
      const sel = bridge.selection;
      if (!sel || typeof sel !== "object" ||
          !Number.isInteger(sel.frameId) || sel.frameId < 0 ||
          !Number.isInteger(sel.route) || sel.route < 1 ||
          !Number.isInteger(sel.qualityEpoch) || sel.qualityEpoch < 0) {
        return { ok: false, error: "unsupported bridge version" };
      }
    }
    if (bridge.preMs !== undefined &&
        (!Number.isInteger(bridge.preMs) || bridge.preMs < 0 || bridge.preMs > 16000)) {
      return { ok: false, error: "unsupported bridge version" };
    }
  }

  // Page tracks and late tracks share this URL, cue and header sanitizer.
  const subEntry = (raw) => cleanPlanSubtitle(raw, strictUrlPolicy);
  const audioEntry = (raw) => {
    if (!raw || typeof raw !== "object" || !isSafePlanUrl(raw.url, urlPolicy)) return null;
    return {
      url: String(raw.url),
      language: cleanText(raw.language, 20),
      name: cleanText(raw.name || raw.label, 80),
      headers: cleanHeaders(raw.headers, sanitizeHeaderValue),
    };
  };
  // An explicit ladder entry keeps everything the planner put on it: dropping
  // sourceUrl/audioFiles/subs/effectiveUrl here made a host-built ladder play a
  // different stream than the one that was probed.
  const entry = (raw) => {
    if (!raw || typeof raw !== "object") return null;
    const kind = cleanText(raw.kind || "stream", 40).toLowerCase();
    const start = finite(raw.start);
    const height = finite(raw.height);
    // A generated local master has no remote URL to validate; its only allowed
    // path is a host-created file inside os.tmpdir(). Ignore any raw.url so a
    // remote URL can never masquerade as the primary.
    if (kind === "hls-synthesized") {
      const localPath = synthesizedMasterPath(raw.localPath);
      if (!localPath) return null;
      // sourceUrl is the remote manifest the master wraps. It is only used for
      // a thin retry; the planned player itself must open localPath.
      const sourceUrl = typeof raw.sourceUrl === "string" && isSafePlanUrl(raw.sourceUrl, urlPolicy)
        ? String(raw.sourceUrl) : "";
      return {
        url: localPath,
        localPath,
        sourceUrl,
        effectiveUrl: "",
        audioUrl: "",
        audioHeaders: {},
        kind,
        title: cleanText(raw.title, 300),
        headers: cleanHeaders(raw.headers, sanitizeHeaderValue),
        start: start && start > 0 ? Math.min(start, 86400) : 0,
        height: height && height > 0 ? height : 0,
        audioFiles: [],
        subs: [],
      };
    }
    if (!isSafePlanUrl(raw.url, urlPolicy)) return null;
    const sourceUrl = typeof raw.sourceUrl === "string" && isSafePlanUrl(raw.sourceUrl, urlPolicy)
      ? String(raw.sourceUrl) : "";
    const effectiveUrl = typeof raw.effectiveUrl === "string" && isSafePlanUrl(raw.effectiveUrl, urlPolicy)
      ? String(raw.effectiveUrl) : "";
    const audioUrl = typeof raw.audioUrl === "string" && isSafePlanUrl(raw.audioUrl, urlPolicy)
      ? String(raw.audioUrl) : "";
    return {
      url: String(raw.url),
      sourceUrl,
      effectiveUrl,
      audioUrl,
      audioHeaders: cleanHeaders(raw.audioHeaders, sanitizeHeaderValue),
      kind,
      title: cleanText(raw.title, 300),
      // Split-audio pairing prefers the page's active language and a same-name
      // track, so a candidate keeps both across the protocol boundary.
      language: cleanText(raw.language, 40),
      name: cleanText(raw.name, 120),
      isVideoOnly: raw.isVideoOnly === true,
      headers: cleanHeaders(raw.headers, sanitizeHeaderValue),
      start: start && start > 0 ? Math.min(start, 86400) : 0,
      height: height && height > 0 ? height : 0,
      audioFiles: (Array.isArray(raw.audioFiles) ? raw.audioFiles : []).map(audioEntry).filter(Boolean).slice(0, 20),
      subs: (Array.isArray(raw.subs) ? raw.subs : []).map(subEntry).filter(Boolean).slice(0, 20),
      // A browser-captured manifest body lets the planner answer without an HTTP
      // probe. It is bounded here and never written to disk or logs.
      manifestBody: typeof raw.manifestBody === "string" && raw.manifestBody.length > 0 &&
        raw.manifestBody.length <= 262144 ? raw.manifestBody : "",
      // Liveness and probe verdicts decide whether the host may skip the
      // click-time probe race, so they have to survive sanitizing.
      liveBoosted: raw.liveBoosted === true,
      verified: raw.verified === true,
      ...(cleanEvidence(raw.evidence) ? { evidence: cleanEvidence(raw.evidence) } : {}),
      ...(raw.readEvidence && typeof raw.readEvidence === "object" &&
        Number.isInteger(Number(raw.readEvidence.fullResponses)) && Number(raw.readEvidence.fullResponses) >= 0 &&
        Number.isInteger(Number(raw.readEvidence.ageMs)) && Number(raw.readEvidence.ageMs) >= 0
        ? {
          readEvidence: {
            fullResponses: Number(raw.readEvidence.fullResponses),
            complete: raw.readEvidence.complete === true,
            ageMs: Number(raw.readEvidence.ageMs),
          },
        } : {}),
      ...(Array.isArray(raw.childReads) ? {
        childReads: raw.childReads.slice(0, 2).filter((child) =>
          child && typeof child.url === "string" && child.url && isSafePlanUrl(child.url, urlPolicy) &&
          Number.isInteger(Number(child.fullResponses)) && Number(child.fullResponses) >= 0 &&
          Number.isInteger(Number(child.ageMs)) && Number(child.ageMs) >= 0)
          .map((child) => ({
            url: String(child.url),
            fullResponses: Number(child.fullResponses),
            complete: child.complete === true,
            ageMs: Number(child.ageMs),
          })),
      } : {}),
    };
  };

  const rawIntent = msg.intent && typeof msg.intent === "object" ? msg.intent : {};
  const now = rawIntent.nowPlaying && typeof rawIntent.nowPlaying === "object" ? rawIntent.nowPlaying : {};
  const candidates = (Array.isArray(rawIntent.candidates) ? rawIntent.candidates : [])
    .slice(0, 50)
    .map((c) => {
      const clean = entry(c);
      if (!clean) return null;
      const score = finite(c.staticScore);
      return { ...clean, frameId: finite(c.frameId), staticScore: score === null ? 0 : score };
    })
    .filter(Boolean);

  const rawSubs = Array.isArray(rawIntent.subs) ? rawIntent.subs
    : Array.isArray(rawIntent.subtitles) ? rawIntent.subtitles
      : Array.isArray(rawIntent.tracks) ? rawIntent.tracks : [];
  const subs = rawSubs.map(subEntry).filter(Boolean).slice(0, 20);

  const pending = rawIntent.pendingCaption;
  const pendingCaption = rawIntent.requestSelectedCues === true && !subs.some((sub) => sub.selected) &&
    typeof pending?.url === "string" && pending.url.startsWith("blob:") && pending.url.length <= 2048
    ? { url: pending.url, language: cleanText(pending.language, 20), label: cleanText(pending.label, 80), selected: true } : null;
  const intent = {
    pageUrl: isSafePlanUrl(rawIntent.pageUrl, strictUrlPolicy) ? String(rawIntent.pageUrl) : "",
    tabId: finite(rawIntent.tabId),
    pendingCaption,
    requestSelectedCues: rawIntent.requestSelectedCues === true && (Boolean(pendingCaption) || subs.some((sub) => sub.selected)),
    allowLateSubtitles: rawIntent.allowLateSubtitles === true && subs.length === 0 &&
      !isYoutubePageUrl(rawIntent.pageUrl) &&
      !candidates.some((candidate) => /(^|\.)googlevideo\.com$/i.test((() => {
        try { return new URL(candidate.url).hostname; } catch { return ""; }
      })())),
    playerArchetype: PLAYER_ARCHETYPES.includes(rawIntent.playerArchetype) ? rawIntent.playerArchetype : "unknown",
    // The planned launch names its window after this, not after the temp master.
    title: cleanText(rawIntent.title, 300),
    candidates,
    subs,
    currentTime: Math.max(0, finite(rawIntent.currentTime) || 0),
    duration: Math.max(0, finite(rawIntent.duration) || 0),
    nowPlaying: {
      height: finite(now.height) || 0,
      duration: finite(now.duration) || 0,
      currentTime: Math.max(0, finite(now.currentTime) || 0),
      subLang: cleanText(now.subLang, 20),
    },
  };
  const rawPrefs = msg.prefs && typeof msg.prefs === "object" ? msg.prefs : {};
  const maxHeight = finite(rawPrefs.maxHeight);
  const prefs = { maxHeight: maxHeight && maxHeight > 0 ? maxHeight : 0 };
  const ladder = (Array.isArray(msg.ladder) ? msg.ladder : [])
    .map(entry)
    .filter(Boolean)
    .slice(0, MAX_LADDER);
  if (!ladder.length && !candidates.length) return { ok: false, error: "no usable candidates" };
  return { ok: true, allowLoopback, intent, prefs, ladder };
}

// WP-05 relay authority: a loopback URL may appear only at the exact
// host-generated lease endpoints in the single progressive primary (and its
// paired audio / handoffSource). Any other loopback position — extra
// candidates, ladder rungs, subtitles, or headers — rejects the whole plan.
function bindRelay(msg, lease) {
  const fail = { ok: false, code: "BAD_RELAY" };
  if (!msg || typeof msg !== "object") return fail;
  const { isLoopbackUrl } = require("./sanitizer");
  const isLoop = (u) => typeof u === "string" && u.length > 0 && isLoopbackUrl(u);
  const videoUrl = lease && typeof lease.videoRelayUrl === "string" ? lease.videoRelayUrl : null;
  const audioUrl = lease && typeof lease.audioRelayUrl === "string" && lease.audioRelayUrl
    ? lease.audioRelayUrl : null;
  const exactVideo = (u) => videoUrl !== null && u === videoUrl;
  const exactAudio = (u) => audioUrl !== null && u === audioUrl;
  const candidates = Array.isArray(msg.intent?.candidates) ? msg.intent.candidates : [];
  const ladder = Array.isArray(msg.ladder) ? msg.ladder : [];
  const headerLoopback = (headers) => headers && typeof headers === "object" &&
    Object.values(headers).some((v) => typeof v === "string" && /127\.0\.0\.1|localhost|\[::1\]/i.test(v));

  for (let i = 1; i < candidates.length; i++) {
    if (isLoop(candidates[i]?.url) || isLoop(candidates[i]?.audioUrl)) return fail;
  }
  for (let i = 1; i < ladder.length; i++) {
    if (isLoop(ladder[i]?.url)) return fail;
    for (const audio of Array.isArray(ladder[i]?.audioFiles) ? ladder[i].audioFiles : []) {
      if (isLoop(audio?.url)) return fail;
    }
  }
  for (const sub of Array.isArray(msg.intent?.subs) ? msg.intent.subs : []) {
    if (isLoop(sub?.url)) return fail;
  }
  for (const candidate of [...candidates, ...ladder]) {
    if (headerLoopback(candidate?.headers) || headerLoopback(candidate?.audioHeaders)) return fail;
    for (const sub of Array.isArray(candidate?.subs) ? candidate.subs : []) {
      if (isLoop(sub?.url)) return fail;
    }
  }
  const primary = candidates[0] || ladder[0] || null;
  if (primary && isLoop(primary.url) && !exactVideo(primary.url)) return fail;
  if (primary && isLoop(primary.audioUrl) && !exactAudio(primary.audioUrl)) return fail;
  const ladderPrimary = ladder[0] || null;
  if (ladderPrimary && isLoop(ladderPrimary.url) && !exactVideo(ladderPrimary.url)) return fail;
  for (const audio of Array.isArray(ladderPrimary?.audioFiles) ? ladderPrimary.audioFiles : []) {
    if (isLoop(audio?.url) && !exactAudio(audio.url)) return fail;
  }
  if (isLoop(msg.handoffSource) && !exactVideo(msg.handoffSource)) return fail;

  // Reconstruct the permitted positions host-side from the lease itself.
  const copy = { ...msg };
  if (lease && exactVideo(primary?.url)) {
    if (copy.intent && Array.isArray(copy.intent.candidates) && copy.intent.candidates[0]) {
      copy.intent = { ...copy.intent, candidates: copy.intent.candidates.map((c, i) =>
        i === 0 ? { ...c, url: videoUrl, ...(exactAudio(c.audioUrl) ? { audioUrl } : {}) } : c) };
    }
    if (Array.isArray(copy.ladder) && copy.ladder[0]) {
      copy.ladder = copy.ladder.map((e, i) => (i === 0 ? { ...e, url: videoUrl } : e));
    }
    if (isLoop(copy.handoffSource)) copy.handoffSource = videoUrl;
  }
  return { ok: true, msg: copy };
}

module.exports = {
  encodeMessage,
  createFramer,
  readExact,
  MAX_MESSAGE,
  HOST_EVENTS,
  MAX_LADDER,
  cleanText,
  cleanHeaders,
  cleanPlanSubtitle,
  isYoutubePageUrl,
  sanitizeEvent,
  synthesizedMasterPath,
  validateLaunchPlan,
  validBridgeId,
  BRIDGE_STAGES,
  BRIDGE_STAGE_CODES,
  bindRelay,
  cleanEvidence,
};
