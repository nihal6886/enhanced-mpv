"use strict";

// WP-24: planned-launch event plumbing extracted from launchPlanned.
// Sanitizing stays in protocol.sanitizeEvent (injected); this module owns
// only the bounded history, ordered emission, and terminal dedupe.

const MAX_LAUNCH_HISTORY = 256;

function createLaunchEvents({ sanitizeEvent, emit, now } = {}) {
  const sanitize = typeof sanitizeEvent === "function" ? sanitizeEvent : (event) => event;
  const emitFrame = typeof emit === "function" ? emit : () => {};
  const clock = typeof now === "function" ? now : Date.now;
  const historyArr = [];
  let finished = false;
  let failedSent = false;
  let terminalResult = null;

  function record(clean) {
    historyArr.push(clean);
    while (historyArr.length > MAX_LAUNCH_HISTORY) historyArr.shift();
    try { emitFrame(clean); } catch { /* a closed port must not stop playback */ }
    return clean;
  }

  function send(name, data) {
    if (name === "failed" && failedSent) return null;
    let clean = null;
    try {
      clean = sanitize({ event: name, ...(data || {}) });
    } catch { return null; }
    if (!clean) return null;
    if (clean.event === "failed") {
      failedSent = true;
      finished = true;
    }
    void clock;
    return record(clean);
  }

  function finish(result) {
    if (finished) return false;
    finished = true;
    terminalResult = result || null;
    if (result && result.ok === false && !failedSent) {
      send("failed", {
        code: result.code,
        reason: result.error || result.reason,
        stderrTail: result.stderrTail,
      });
    }
    return true;
  }

  return {
    send,
    history: () => historyArr,
    finish,
    isFinished: () => finished,
    result: () => terminalResult,
  };
}

module.exports = { createLaunchEvents, MAX_LAUNCH_HISTORY };
