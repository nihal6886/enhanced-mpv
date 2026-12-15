"use strict";

// WP-24: launch-status projection and reduction extracted from
// background.js. Pure: the former free variables (diagnosticUrlParts,
// diagnosticStderrTail) arrive by explicit dependency, and mutable storage
// plus popup delivery stay in the worker edge. Loaded before the worker in
// both packaging orders; background.js keeps same-name proxies.

(function exposeLaunchStatus(root, factory) {
  const api = factory();
  root.EnhancedMpvLaunchStatus = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof globalThis === "undefined" ? this : globalThis, function makeLaunchStatus() {
  const MAX_LAUNCH_EVENTS = 64;
  const LAUNCH_EVENT_NAMES = new Set(["caption-unavailable", "planned", "started", "first-frame", "failover", "quality", "failed", "ended"]);

  function create(deps = {}) {
    const diagnosticUrlParts = typeof deps.diagnosticUrlParts === "function"
      ? deps.diagnosticUrlParts : () => ({});
    const diagnosticStderrTail = typeof deps.diagnosticStderrTail === "function"
      ? deps.diagnosticStderrTail : (value) => value;

    function launchStatusBase(planMessage) {
      const intent = (planMessage && planMessage.intent) || {};
      const at = Date.now();
      return {
        state: "planning",
        tabId: Number.isInteger(intent.tabId) ? intent.tabId : null,
        startedAt: at,
        updatedAt: at,
        firstFrameMs: null,
        failoverCount: 0,
        planned: null,
        quality: null,
        error: null,
        code: null,
        events: [],
      };
    }

    // Normalizes one host event into a status patch. URLs are reduced to
    // host/path-shape/parameter-name parts so the stored status is safe to copy
    // into diagnostics.
    function launchStatusEvent(event, at) {
      const time = Number.isFinite(Number(at)) ? Number(at) : Date.now();
      const out = { event: String(event.event), at: time };
      if (typeof event.launchId === "string" && /^[A-Za-z0-9._:-]{1,64}$/.test(event.launchId)) {
        out.launchId = event.launchId;
      }
      if (event.event === "planned") {
        const primary = event.primary && typeof event.primary === "object" ? event.primary : null;
        out.primary = primary ? {
          kind: String(primary.kind || "").slice(0, 40),
          ...(primary.url ? diagnosticUrlParts(primary.url) : {}),
        } : null;
        out.fallbackCount = Math.max(0, Number(event.fallbackCount) || 0);
        out.reasons = (Array.isArray(event.reasons) ? event.reasons : []).slice(0, 6).map((r) => String(r).slice(0, 200));
      } else if (event.event === "started") {
        out.pid = Number.isFinite(Number(event.pid)) ? Number(event.pid) : null;
        out.thin = event.thin === true;
      } else if (event.event === "first-frame") {
        out.ms = Math.max(0, Number(event.ms) || 0);
      } else if (event.event === "failover") {
        out.from = Number.isFinite(Number(event.from)) ? Number(event.from) : null;
        out.to = Number.isFinite(Number(event.to)) ? Number(event.to) : null;
        out.reason = String(event.reason || "error").slice(0, 120);
        out.position = Math.max(0, Number(event.position) || 0);
        out.stderrTail = diagnosticStderrTail(event.stderrTail);
      } else if (event.event === "quality") {
        out.height = Number.isFinite(Number(event.height)) ? Number(event.height) : null;
        out.bitrate = Number.isFinite(Number(event.bitrate)) ? Number(event.bitrate) : null;
      } else if (event.event === "failed") {
        out.reason = String(event.reason || "launch failed").slice(0, 200);
        out.code = String(event.code || "LAUNCH_FAILED").slice(0, 40);
        out.stderrTail = diagnosticStderrTail(event.stderrTail);
        out.thin = event.thin === true;
      } else if (event.event === "ended") {
        // A session that ends without a known exit code (thin fallback / port
        // disconnect) must stay null, not become 0 via Number(null).
        out.code = event.code === null || event.code === undefined ? null
          : (Number.isFinite(Number(event.code)) ? Number(event.code) : null);
        out.thin = event.thin === true;
      }
      return out;
    }

    function applyLaunchEvent(status, event, at) {
      const base = status && typeof status === "object" ? status : launchStatusBase();
      if (!event || typeof event !== "object" || !LAUNCH_EVENT_NAMES.has(event.event)) return base;
      const detail = launchStatusEvent(event, at);
      // A late event from a superseded launch (the user clicked again, or a slow
      // host answered after the port was replaced) must not move the live status.
      // Only a new planned event may switch the session id.
      const knownId = typeof base.launchId === "string" ? base.launchId : "";
      if (detail.launchId && knownId && detail.launchId !== knownId && detail.event !== "planned") {
        return base;
      }
      const next = {
        ...base,
        updatedAt: detail.at,
        events: [...(Array.isArray(base.events) ? base.events : []), detail].slice(-MAX_LAUNCH_EVENTS),
      };
      if (detail.launchId) next.launchId = detail.launchId;
      if (["planned", "ended", "failed", "failover"].includes(detail.event)) next.canReturn = false;
      if (detail.event === "planned") {
        next.state = "planned";
        next.planned = {
          kind: (detail.primary && detail.primary.kind) || "",
          fallbackCount: detail.fallbackCount,
          reasons: detail.reasons,
          primary: detail.primary,
        };
      } else if (detail.event === "started") {
        if (next.state !== "failed") next.state = "starting";
        if (detail.thin) next.thinFallback = true;
      } else if (detail.event === "caption-unavailable") {
        next.captionUnavailable = true;
      } else if (detail.event === "first-frame") {
        if (next.state !== "failed") next.state = "playing";
        next.firstFrameMs = detail.ms;
      } else if (detail.event === "failover") {
        if (next.state !== "failed") next.state = "failover";
        next.failoverCount = (Number(next.failoverCount) || 0) + 1;
        next.lastFailover = { from: detail.from, to: detail.to, reason: detail.reason };
        if (detail.stderrTail.length) next.stderrTail = detail.stderrTail;
      } else if (detail.event === "quality") {
        next.quality = { height: detail.height, bitrate: detail.bitrate };
      } else if (detail.event === "failed") {
        next.state = "failed";
        next.error = detail.reason;
        next.code = detail.code;
        if (detail.thin) next.thinFallback = true;
        if (detail.stderrTail.length) next.stderrTail = detail.stderrTail;
      } else if (detail.event === "ended") {
        // A player that closes without ever rendering a frame did not play: it is
        // a failure, not a clean end (the host's 403 ladder used to land here).
        const played = Number(next.firstFrameMs) > 0;
        if (next.state !== "failed") {
          if (!played && next.state !== "ended") {
            next.state = "failed";
            if (!next.error) next.error = "the player closed without rendering a frame";
            if (!next.code) next.code = "PLAN_NO_FRAME";
          } else {
            next.state = "ended";
          }
        }
        if (detail.thin) next.thinFallback = true;
        next.exitCode = detail.code;
      }
      return next;
    }

    return { launchStatusBase, launchStatusEvent, applyLaunchEvent };
  }

  return Object.freeze({ create });
});
