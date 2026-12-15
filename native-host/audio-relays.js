"use strict";

const { isLoopbackUrl } = require("./sanitizer");
const { needsHeaderRelay } = require("./stream-relay");

// One launch, one promise per request identity. A socket resolving after
// close belongs to this launch and is immediately retired.
function createAudioRelays(start, stop) {
  const pending = new Map();
  const owned = new Map();
  const releasedUrls = new Set();
  let closed = false;
  function release(id) {
    try { stop(id); } catch { /* already closed */ }
  }
  async function open(audio) {
    const result = await start(audio.url, audio.headers);
    if (result?.token) {
      if (closed || releasedUrls.has(audio.url) || !result.relayUrl) release(result.token);
      else owned.set(result.token, audio.url);
    }
    return typeof result === "string" ? result : result?.relayUrl;
  }
  return {
    async prepare(audio, promoted) {
      if (closed || isLoopbackUrl(audio.url) || !needsHeaderRelay(audio.headers, promoted)) return audio;
      const key = JSON.stringify([audio.url, audio.headers]);
      if (!pending.has(key)) pending.set(key, open(audio).catch(() => null));
      const url = await pending.get(key);
      return url && !closed ? { ...audio, url } : audio;
    },
    // Release one audio identity (WP-14 load release): its pending prepare
    // is forgotten (a late resolution retires its token via releasedUrls)
    // and any relay token it opened is stopped without touching siblings.
    release(url) {
      releasedUrls.add(url);
      for (const pendingKey of [...pending.keys()]) {
        try {
          const parsed = JSON.parse(pendingKey);
          if (parsed && parsed[0] === url) pending.delete(pendingKey);
        } catch { /* opaque key */ }
      }
      for (const [id, ownedUrl] of [...owned]) {
        if (ownedUrl === url) {
          owned.delete(id);
          release(id);
        }
      }
    },
    close() {
      closed = true;
      pending.clear();
      for (const id of owned.keys()) release(id);
      owned.clear();
    },
  };
}

module.exports = { createAudioRelays };
