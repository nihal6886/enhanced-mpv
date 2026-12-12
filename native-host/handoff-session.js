"use strict";

// One fresh mpv belongs to one launch port. Only the browser acknowledgment
// releases the startup watchdog. A refused return leaves the same owner armed.
function createHandoffSession(send, kill) {
  let phase = "aligning";
  const timer = setTimeout(cancel, 12000);
  function close() {
    clearTimeout(timer);
    phase = "closed";
  }
  function cancel() {
    if (phase !== "aligning" && phase !== "committed") return;
    close();
    kill();
  }
  async function command(...args) {
    const result = await send(["script-message", "enhanced-mpv-handoff", ...args]);
    return result?.error === "success";
  }
  return {
    close, cancel,
    markCommitted() {
      if (phase === "aligning") phase = "committed";
    },
    requestReturn() {
      if (phase !== "playing") return false;
      phase = "returning";
      return true;
    },
    async control({ op, position, muted, volume }) {
      if (op === "cancel" && (phase === "aligning" || phase === "committed")) {
        cancel();
        return true;
      }
      if (op === "finish" && phase === "committed") {
        clearTimeout(timer);
        phase = "playing";
        return true;
      }
      if (op === "beginReturn" && phase === "playing") return command(op);
      if (phase === "returning" && (op === "returned" || op === "returnFailed")) {
        phase = "playing";
        return command(op);
      }
      if (phase !== "aligning" || !["align", "commit", "loader"].includes(op) ||
          !Number.isFinite(position) || position < 0) return false;
      return command(op, String(position), muted === true ? "yes" : "no",
        String(Number.isFinite(volume) ? Math.max(0, Math.min(1, volume)) : 1));
    },
  };
}

module.exports = { createHandoffSession };
