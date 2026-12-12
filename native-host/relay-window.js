"use strict";

const { isSafePlanUrl } = require("./sanitizer");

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
function createRelayWindow(base, initial, read, now = Date.now, allowLoopback = false) {
  const controller = new AbortController();
  const warm = new Map();
  const started = now();
  let current = mediaWindow(initial, base, allowLoopback);
  let pending;
  let refreshed;
  let lastRefresh = -Infinity;
  const fetchBody = async (url, limit) => {
    const response = await read(url, limit, controller.signal);
    return response.statusCode === 200 && response.url === url ? response.body : null;
  };
  if (current.size) {
    const init = /^#EXT-X-MAP:URI="([^"]+)"\s*$/m.exec(initial)?.[1];
    const first = current.values().next().value;
    const targets = new Set([first.href]);
    if (init) {
      try {
        const url = new URL(init, base);
        if (url.origin === first.origin && isSafePlanUrl(url.href, { allowLoopback })) targets.add(url.href);
      } catch { /* let the demuxer handle a malformed map */ }
    }
    for (const url of targets) warm.set(url, fetchBody(url, 4 * 1024 * 1024).catch(() => null));
  }
  return {
    take(url) {
      const data = warm.get(url);
      warm.delete(url);
      return now() - started < 5000 ? data : null;
    },
    observe(text) {
      current = mediaWindow(text, base, allowLoopback);
      refreshed = null;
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
    close() { controller.abort(); warm.clear(); current.clear(); refreshed?.clear(); },
  };
}

module.exports = { createRelayWindow };
