"use strict";
// This file intentionally has no browser or Node dependencies: it is loaded
// with importScripts by the extension worker and required directly by tests.
(function exposeIntentPolicy(root, factory) {
  const api = factory();
  root.EnhancedMpvIntent = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof globalThis === "undefined" ? this : globalThis, function makeIntentPolicy() {
  // One decision for every autonomous entry point (WP-07). Explicit clicks
  // are the only path that may work on a hidden/inactive tab; warming needs
  // an active, visible, unprotected tab with advancing playback (two samples
  // spanning 750 ms) or pointer intent under a true pointerPrewarm pref.
  function decide(input, prefs) {
    const i = input || {};
    const p = prefs || {};
    const active = i.active === true;
    const visible = i.visible !== false;
    const playing = i.playing === true;
    const advancedMs = Number.isFinite(Number(i.advancedMs)) ? Number(i.advancedMs) : 0;
    const hoverAgeMs = Number.isFinite(Number(i.hoverAgeMs)) ? Number(i.hoverAgeMs) : Infinity;
    const hoverIntent = hoverAgeMs <= 2000;
    const protectedMedia = i.protectedMedia === true;
    let level = "none";
    if (i.explicit === true) {
      level = "click";
    } else if (active && visible && !protectedMedia) {
      const warmByPlayback = playing && advancedMs >= 750;
      const warmByHover = hoverIntent && p.pointerPrewarm === true;
      if (warmByPlayback || warmByHover) level = "warm";
      else if (playing) level = "observe";
    }
    const extract = level === "click" || level === "warm"
      ? p.prepareStreams === true && !protectedMedia
      : false;
    const prime = level !== "none" && p.keepWarm === true && !protectedMedia &&
      (i.explicit === true || hoverIntent || (playing && advancedMs >= 750));
    return { level, extract: Boolean(extract), prime: Boolean(prime) };
  }

  // One warm lease globally; the same identity may not restart within
  // 5000 ms of its last start. Holders are tabs: releasing one holder never
  // cancels a lease another tab still shares.
  function createWarmLease(nowFn) {
    const now = typeof nowFn === "function" ? nowFn : Date.now;
    let active = null;
    const lastStartByIdentity = new Map();
    return {
      tryStart(identity, holderId) {
        if (typeof identity !== "string" || !identity) return false;
        const holder = holderId == null ? "tab" : String(holderId);
        if (active) {
          if (active.identity !== identity) return false;
          active.holders.add(holder);
          return true;
        }
        const last = lastStartByIdentity.get(identity);
        if (last !== undefined && now() - last < 5000) return false;
        lastStartByIdentity.set(identity, now());
        active = { identity, holders: new Set([holder]) };
        return true;
      },
      release(holderId) {
        if (!active) return;
        active.holders.delete(String(holderId));
        if (!active.holders.size) active = null;
      },
      isActive() { return active !== null; },
      identity() { return active ? active.identity : null; },
    };
  }

  return Object.freeze({ decide, createWarmLease });
});
