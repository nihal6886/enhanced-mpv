"use strict";

const { isLoopbackUrl } = require("./sanitizer");
const { needsHeaderRelay } = require("./stream-relay");

// One launch, one promise per request identity. A socket resolving after
// close belongs to this launch and is immediately retired.
function createAudioRelays(start, stop) {
  const pending = new Map();
  const owned = new Set();
  let closed = false;
  function release(id) {
    try { stop(id); } catch { /* already closed */ }
  }
  async function open(audio) {
    const result = await start(audio.url, audio.headers);
    if (result?.token) {
      if (closed || !result.relayUrl) release(result.token);
      else owned.add(result.token);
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
    close() {
      closed = true;
      pending.clear();
      for (const id of owned) release(id);
      owned.clear();
    },
  };
}

module.exports = { createAudioRelays };
