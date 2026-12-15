"use strict";

const { isSafePlanUrl } = require("./sanitizer");
const { indexVod, locate } = require("./hls-index");

// A refreshed signature is usable only for the same segment on the same
// timeline. Ambiguous byte ranges, encryption and substitutions stay with mpv.
function mediaWindow(text, base, allowLoopback) {
  const segments = new Map();
  if (!/^#EXTM3U\s/.test(text) || /#EXT-X-(?:BYTERANGE|KEY|DEFINE|SKIP):/.test(text)) return segments;
  const origin = new URL(base).origin;
  let sequence = Number(/^#EXT-X-MEDIA-SEQUENCE:(\d+)/m.exec(text)?.[1] || 0);
  let discontinuity = Number(/^#EXT-X-DISCONTINUITY-SEQUENCE:(\d+)/m.exec(text)?.[1] || 0);
  let duration;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line === "#EXT-X-DISCONTINUITY") discontinuity++;
    if (line.startsWith("#EXTINF:")) duration = Number(line.slice(8).split(",")[0]);
    if (!line || line.startsWith("#") || !duration) continue;
    const key = [sequence++, discontinuity, duration].join("/");
    duration = null;
    if (!Number.isSafeInteger(sequence)) break;
    let url;
    try { url = new URL(line, base); } catch { continue; }
    if (url.origin !== origin || !isSafePlanUrl(url.href, { allowLoopback })) continue;
    segments.set(key, url);
    if (segments.size >= 4096) break;
  }
  return segments;
}

// Single-use prefetch and single-flight refresh are scoped to one listener.
// No URL, response bytes or credentials cross launches.
function createRelayWindow(base, initial, read, now = Date.now, allowLoopback = false, options = {}) {
  const controller = new AbortController();
  const warm = new Map();
  const started = now();
  let current = mediaWindow(initial, base, allowLoopback);
  let pending;
  let pendingIndex = null;
  let refreshed;
  let lastRefresh = -Infinity;
  let generation = 0;
  let currentIndex = null;
  const adoptIndex = (text) => {
    const idx = text ? indexVod(text, base, { allowLoopback }) : null;
    if (idx) {
      currentIndex = idx;
      generation += 1;
    }
    return idx;
  };
  adoptIndex(initial);
  const targetSec = Number.isFinite(Number(options.targetSec)) && Number(options.targetSec) > 0
    ? Number(options.targetSec) : 0;
  const canWarm = typeof options.canWarm === "function" ? options.canWarm : () => false;
  const warmGateSupplied = typeof options.canWarm === "function";
  const warmAllowed = () => {
    try { return canWarm() === true; } catch { return false; }
  };
  // Parent-repeatability gate for renewal (WP-13 fix): an explicitly
  // supplied parentRepeatable/canRefresh predicate decides; otherwise a
  // supplied warm gate decides; otherwise a signed/opaque parent URL is
  // denied by default so its token is never spent on a speculative refresh.
  const parentRepeatable = typeof options.parentRepeatable === "function"
    ? options.parentRepeatable
    : typeof options.canRefresh === "function" ? options.canRefresh : null;
  const parentGateDenied = () => {
    if (parentRepeatable) {
      try { return parentRepeatable() !== true; } catch { return true; }
    }
    if (warmGateSupplied) {
      try { if (canWarm() !== true) return true; } catch { return true; }
    }
    try {
      const parsed = new URL(base);
      for (const key of parsed.searchParams.keys()) {
        if (/^(?:key\d*|sign|signature|token|expires?|expiry|expire|hdnts|policy|sig|auth|auth_key|hash)$/i.test(key)) {
          return true;
        }
      }
    } catch { return true; }
    return false;
  };
  const externalSignal = options.signal && typeof options.signal.addEventListener === "function"
    ? options.signal : null;
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort();
    else externalSignal.addEventListener("abort", () => controller.abort(), { once: true });
  }
  const fetchBody = async (url, limit) => {
    const response = await read(url, limit, controller.signal);
    return response.statusCode === 200 && response.url === url ? response.body : null;
  };
  const seed = (url) => {
    const entry = { claimed: false, settled: false, promise: null };
    entry.promise = fetchBody(url, 4 * 1024 * 1024)
      .catch(() => null)
      .then((body) => { entry.settled = true; return body; });
    warm.set(url, entry);
    return entry;
  };
  if (current.size) {
    const index = initial ? indexVod(initial, base, { allowLoopback }) : null;
    if (index) {
      // Indexed complete VOD (WP-12): seed only the independently reusable
      // target (and its matching map) — never the old automatic first
      // segment, and never unrelated segments. Two reads max, 4 MiB each,
      // 8 MiB total, each aborted after 800 ms, expiring after 5 s.
      if (warmAllowed()) {
        const at = locate(index, targetSec);
        if (at !== null) {
          const row = index.rows[at];
          const targets = [];
          if (row.map) targets.push(row.map);
          targets.push(row.url);
          let seededBytes = 0;
          for (const url of targets.slice(0, 2)) {
            const readController = new AbortController();
            const onAbort = () => readController.abort();
            controller.signal.addEventListener("abort", onAbort, { once: true });
            const timer = setTimeout(() => readController.abort(), 800);
            if (typeof timer.unref === "function") timer.unref();
            const entry = { claimed: false, settled: false, promise: null };
            entry.promise = (async () => {
              try {
                const response = await read(url, 4 * 1024 * 1024, readController.signal);
                const body = response.statusCode === 200 && response.url === url
                  ? response.body : null;
                if (body && seededBytes + body.length > 8 * 1024 * 1024) return null;
                if (body) seededBytes += body.length;
                return body;
              } catch { return null; } finally {
                clearTimeout(timer);
                controller.signal.removeEventListener("abort", onAbort);
                entry.settled = true;
              }
            })();
            warm.set(url, entry);
          }
        }
      }
    } else if (!warmGateSupplied || warmAllowed()) {
      // Legacy non-indexed initial bodies keep the first-segment warm, but
      // an explicitly denying canWarm gate (V2) means zero speculative
      // reads on unsupported/live text. Relay callers that pass no gate
      // keep the legacy warm; stream-relay passes () => true for legacy.
      const init = /^#EXT-X-MAP:URI="([^"]+)"\s*$/m.exec(initial)?.[1];
      const first = current.values().next().value;
      const targets = new Set([first.href]);
      if (init) {
        try {
          const url = new URL(init, base);
          if (url.origin === first.origin && isSafePlanUrl(url.href, { allowLoopback })) targets.add(url.href);
        } catch { /* let the demuxer handle a malformed map */ }
      }
      for (const url of targets) seed(url);
    }
  }
  return {
    take(url) {
      const entry = warm.get(url);
      if (!entry) return undefined;
      if (now() - started >= 5000) {
        warm.delete(url);
        return null;
      }
      if (entry.claimed && entry.settled) {
        warm.delete(url);
        return undefined;
      }
      // Concurrent full reads coalesce onto the seeded read; once it has
      // been claimed and settled it is single-use.
      entry.claimed = true;
      return entry.promise;
    },
    observe(text) {
      current = mediaWindow(text, base, allowLoopback);
      refreshed = null;
      adoptIndex(text);
    },
    generationNow() {
      return generation;
    },
    replacement(url) {
      return refreshed?.get(url) || url;
    },
    async renew(url) {
      if (controller.signal.aborted) return null;
      const matches = [...current].filter(([, item]) => item.href === url);
      if (matches.length !== 1) return null;
      if (!pending) {
        if (now() - lastRefresh < 1000) return null;
        lastRefresh = now();
        pending = fetchBody(base, 65536).then((body) => body && mediaWindow(body.toString("utf8"), base, allowLoopback))
          .catch(() => null).finally(() => { pending = null; });
      }
      const snapshot = current;
      const updates = await pending;
      if (controller.signal.aborted || current !== snapshot || !updates) return null;
      // Rotate the rest of this same playlist too. Consecutive segments
      // should not each have to discover the expired signature.
      const changes = new Map();
      const seen = new Set();
      for (const [index, item] of snapshot) {
        const next = updates.get(index);
        if (seen.has(item.href)) changes.delete(item.href);
        else if (next && next.pathname === item.pathname && next.href !== item.href) changes.set(item.href, next.href);
        seen.add(item.href);
      }
      refreshed = changes;
      return changes.get(url) || null;
    },
    // WP-13: classified renewal for one rejected resource. Only a byte-less
    // 401/403/410 on the current generation may spend the one shared,
    // rate-limited parent fetch; a partial body is never replayed.
    async renewChecked(input = {}) {
      const denied = { url: null, code: "RENEW_DENIED" };
      const { url, status, generation: gen, bytesSent } = input || {};
      if (![401, 403, 410].includes(status)) return denied;
      if (Number(bytesSent) > 0) return denied;
      if (controller.signal.aborted) return denied;
      if (gen != null && gen !== generation) return denied;
      if (typeof url !== "string" || !url) return denied;
      if (parentGateDenied()) return denied;
      if (currentIndex) {
        const row = currentIndex.rows.find((item) => item.url === url);
        if (!row) return { url: null, code: "INDEX_MISS" };
        if (!pendingIndex) {
          if (now() - lastRefresh < 1000) return denied;
          lastRefresh = now();
          pendingIndex = (async () => {
            const readController = new AbortController();
            const onAbort = () => readController.abort();
            controller.signal.addEventListener("abort", onAbort, { once: true });
            const timer = setTimeout(() => readController.abort(), 900);
            if (typeof timer.unref === "function") timer.unref();
            try {
              const response = await read(base, 1024 * 1024, readController.signal);
              if (controller.signal.aborted) return { code: "RENEW_DENIED" };
              if (!response || response.statusCode !== 200 || response.url !== base || !response.body) {
                return { code: "PARENT_EXPIRED" };
              }
              const text = response.body.toString("utf8");
              const idx = indexVod(text, base, { allowLoopback });
              if (!idx) return { code: "PARENT_EXPIRED" };
              return { code: "OK", index: idx, text };
            } catch {
              return { code: controller.signal.aborted ? "RENEW_DENIED" : "UPSTREAM_FAILED" };
            } finally {
              clearTimeout(timer);
              controller.signal.removeEventListener("abort", onAbort);
              pendingIndex = null;
            }
          })();
        }
        const fetched = await pendingIndex;
        if (!fetched || fetched.code === "RENEW_DENIED") return denied;
        if (fetched.code !== "OK") return { url: null, code: fetched.code };
        const identity = (item) => {
          let parsed;
          try { parsed = new URL(item.url); } catch { return ""; }
          return parsed.origin + parsed.pathname;
        };
        const mapIdentity = (map) => {
          if (!map) return "";
          try {
            const parsed = new URL(map);
            return parsed.origin + parsed.pathname;
          } catch { return map; }
        };
        const candidates = fetched.index.rows.filter((item) => item.seq === row.seq);
        const candidate = candidates.length === 1 ? candidates[0] : null;
        const duplicate = candidate &&
          fetched.index.rows.filter((item) => item.url === candidate.url).length > 1;
        if (!candidate || duplicate ||
            candidate.disc !== row.disc ||
            candidate.startUs !== row.startUs ||
            (candidate.endUs - candidate.startUs) !== (row.endUs - row.startUs) ||
            identity(candidate) !== identity(row) ||
            mapIdentity(candidate.map) !== mapIdentity(row.map) ||
            candidate.url === row.url) {
          return { url: null, code: "TIMELINE_CHANGED" };
        }
        currentIndex = fetched.index;
        generation += 1;
        current = mediaWindow(fetched.text, base, allowLoopback);
        refreshed = new Map([[row.url, candidate.url]]);
        return { url: candidate.url, code: "RENEWED" };
      }
      // Live rolling windows keep the existing exact overlap checks.
      const matches = [...current].filter(([, item]) => item.href === url);
      if (matches.length !== 1) return { url: null, code: "INDEX_MISS" };
      const renewed = await this.renew(url);
      return renewed
        ? { url: renewed, code: "RENEWED" }
        : { url: null, code: "PARENT_EXPIRED" };
    },
    close() { controller.abort(); warm.clear(); current.clear(); refreshed?.clear(); },
  };
}

module.exports = { createRelayWindow };
