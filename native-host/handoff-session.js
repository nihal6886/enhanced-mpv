"use strict";

// One fresh mpv belongs to one launch port. Only the browser acknowledgment
// releases the startup watchdog. A refused return leaves the same owner armed.
// WP-22: the V2 browser return is a reversible transaction owned here —
// enter returning once, allocate returnId, run the 4500 ms host watchdog
// from the Lua pause, accept applied only for the live matching returnId,
// and confirm only after the return-accepted marker plus child exit.
// The aligning watchdog runs from player creation, after any extraction
// join (8500 ms for YouTube) has already happened, so it stays well above
// that budget and the browser port timeout can outlive both.
const ALIGNING_TIMEOUT_MS = 12000;
const RETURN_BEGIN_TIMEOUT_MS = 2000;
const RETURN_HOST_WATCHDOG_MS = 4500;
const RETURN_CONFIRM_MS = 700;

function normalizeClock(clock) {
  if (typeof clock === "function") {
    return {
      now: clock,
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (id) => clearTimeout(id),
    };
  }
  const c = clock && typeof clock === "object" ? clock : {};
  return {
    now: typeof c.now === "function" ? () => c.now() : Date.now,
    setTimeout: typeof c.setTimeout === "function"
      ? (fn, ms) => c.setTimeout(fn, ms) : (fn, ms) => setTimeout(fn, ms),
    clearTimeout: typeof c.clearTimeout === "function"
      ? (id) => c.clearTimeout(id) : (id) => clearTimeout(id),
  };
}

function createHandoffSession(send, kill, options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  const clk = normalizeClock(opts.clock || opts.now || null);
  const onReturnSettled = typeof opts.onReturnSettled === "function"
    ? opts.onReturnSettled : null;
  let phase = "aligning";
  let returnCounter = 0;
  let txn = null;
  const timer = clk.setTimeout(cancel, ALIGNING_TIMEOUT_MS);
  function close() {
    clk.clearTimeout(timer);
    phase = "closed";
    if (txn) settleTxn("refused", "RETURN_REFUSED");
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
  function clearTxnTimers(target) {
    for (const key of ["beginTimer", "watchdogTimer", "confirmTimer"]) {
      if (target[key] != null) { clk.clearTimeout(target[key]); target[key] = null; }
    }
  }
  function settleTxn(outcome, code) {
    if (!txn) return false;
    const finished = txn;
    txn = null;
    clearTxnTimers(finished);
    const info = { returnId: finished.returnId, outcome, code };
    if (typeof finished.settle === "function") {
      try { finished.settle(info); } catch { /* waiter already gone */ }
    }
    if (typeof finished.finishResolve === "function") {
      const resolveFinish = finished.finishResolve;
      finished.finishResolve = null;
      resolveFinish(outcome === "applied" ? { ok: true, code: "OK" }
        : outcome === "uncertain" ? { ok: false, code: "RETURN_UNCERTAIN" }
          : outcome === "rejected" ? { ok: true, code: "OK" }
            : { ok: false, code });
    }
    if (onReturnSettled) {
      try { onReturnSettled(info); } catch { /* observer only */ }
    }
    return true;
  }
  function settleWithRestore(target, code, outcome) {
    const begun = target.stage === "begun";
    settleTxn(outcome, code);
    if (begun) {
      phase = "playing";
      void command("returnFailed");
    }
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
    currentPhase() { return phase; },
    currentReturn() {
      return txn ? { returnId: txn.returnId, stage: txn.stage } : null;
    },
    beginReturnTxn(onSettle) {
      if (phase !== "playing" || txn) return null;
      returnCounter += 1;
      txn = {
        returnId: "return-" + returnCounter,
        stage: "beginning",
        settle: typeof onSettle === "function" ? onSettle : null,
        finishResolve: null,
        accepted: false,
        beginTimer: null,
        watchdogTimer: null,
        confirmTimer: null,
      };
      const target = txn;
      txn.beginTimer = clk.setTimeout(() => {
        if (txn === target && txn.stage === "beginning") {
          settleTxn("timeout", "RETURN_TIMEOUT");
        }
      }, RETURN_BEGIN_TIMEOUT_MS);
      return { returnId: txn.returnId };
    },
    markReturnBegun() {
      if (!txn || txn.stage !== "beginning") return false;
      if (txn.beginTimer != null) { clk.clearTimeout(txn.beginTimer); txn.beginTimer = null; }
      txn.stage = "begun";
      const target = txn;
      txn.watchdogTimer = clk.setTimeout(() => {
        if (txn === target && txn.stage === "begun") {
          settleWithRestore(target, "RETURN_TIMEOUT", "timeout");
        }
      }, RETURN_HOST_WATCHDOG_MS);
      return true;
    },
    failReturn(returnId, code) {
      if (!txn || txn.returnId !== returnId) return false;
      const target = txn;
      settleWithRestore(target, code,
        code === "RETURN_TIMEOUT" ? "timeout" : "refused");
      return true;
    },
    async finishReturnTxn(returnId, outcome) {
      if (!txn || txn.returnId !== returnId || txn.stage !== "begun") {
        return { ok: false, code: "RETURN_REFUSED" };
      }
      if (outcome === "rejected") {
        const target = txn;
        if (target.watchdogTimer != null) {
          clk.clearTimeout(target.watchdogTimer);
          target.watchdogTimer = null;
        }
        phase = "playing";
        await command("returnFailed");
        if (txn === target) settleTxn("rejected", "RETURN_REFUSED");
        return { ok: true, code: "OK" };
      }
      if (outcome === "applied") {
        const target = txn;
        if (target.watchdogTimer != null) {
          clk.clearTimeout(target.watchdogTimer);
          target.watchdogTimer = null;
        }
        target.stage = "applied";
        const done = new Promise((resolve) => { target.finishResolve = resolve; });
        target.confirmTimer = clk.setTimeout(() => {
          if (txn === target && txn.stage === "applied") {
            settleTxn("uncertain", "RETURN_UNCERTAIN");
          }
        }, RETURN_CONFIRM_MS);
        await command("returnAccepted");
        return done;
      }
      return { ok: false, code: "RETURN_REFUSED" };
    },
    onReturnAcceptedMarker(entryId, epoch) {
      if (!txn || txn.stage !== "applied") return false;
      txn.accepted = true;
      txn.acceptedEntryId = entryId;
      txn.acceptedEpoch = epoch;
      return true;
    },
    onChildExit() {
      if (!txn) return;
      if (txn.stage === "applied" && txn.accepted) settleTxn("applied", "OK");
      else if (txn.stage === "applied") settleTxn("uncertain", "RETURN_UNCERTAIN");
      else settleTxn("refused", "RETURN_REFUSED");
    },
    async control({ op, position, muted, volume }) {
      if (op === "cancel" && (phase === "aligning" || phase === "committed")) {
        cancel();
        return true;
      }
      if (op === "finish" && phase === "committed") {
        clk.clearTimeout(timer);
        phase = "playing";
        return true;
      }
      if (op === "beginReturn" && phase === "playing") return command(op);
      if (phase === "returning" && (op === "returned" || op === "returnFailed" ||
          op === "returnAccepted")) {
        if (op !== "returnAccepted") phase = "playing";
        return command(op);
      }
      if (phase !== "aligning" || !["align", "commit", "loader"].includes(op) ||
          !Number.isFinite(position) || position < 0) return false;
      return command(op, String(position), muted === true ? "yes" : "no",
        String(Number.isFinite(volume) ? Math.max(0, Math.min(1, volume)) : 1));
    },
  };
}

module.exports = {
  createHandoffSession,
  ALIGNING_TIMEOUT_MS,
  RETURN_BEGIN_TIMEOUT_MS,
  RETURN_HOST_WATCHDOG_MS,
  RETURN_CONFIRM_MS,
};
