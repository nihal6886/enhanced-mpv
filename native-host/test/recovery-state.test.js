"use strict";

// WP-23 recovery ledger: pure state machine over injected snapshots. No mpv,
// no network; the clock is a mutable counter.

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { createRecovery } = require("../recovery-state");

const SOURCE = "https://cdn.test/movie.mp4";
const snap = (over = {}) => ({
  epoch: 1, seq: 1, revision: 1, phase: "playing",
  position: 30, duration: 60, paused: true, seeking: false, buffering: false,
  rate: 1.5, muted: false, volume: 0.8, aid: 1, sid: null, vid: 1,
  height: 180, seekable: true, sourceKey: SOURCE,
  tracks: [
    { id: 1, kind: "audio", language: "en", height: null, selected: true, external: false },
    { id: 2, kind: "audio", language: "es", height: null, selected: false, external: false },
    { id: 4, kind: "sub", language: "es", height: null, selected: false, external: false },
    { id: 1, kind: "video", language: "und", height: 720, selected: true, external: false },
  ],
  choices: [{ id: 1, height: 720, aid: 1 }],
  ...over,
});

function makeRecovery(extra = {}) {
  let t = 0;
  const scopes = [];
  const recovery = createRecovery({
    now: () => t,
    closeScope: (info) => scopes.push(info),
    ...extra,
  });
  return { recovery, scopes, tick: (ms) => { t += ms; } };
}

const rung = (key, sourceKey = SOURCE, over = {}) => ({ key, sourceKey, ...over });

describe("recovery state", () => {
  it("same source recovery preserves explicit subtitle off and paused state", () => {
    const { recovery } = makeRecovery();
    recovery.checkpoint(snap());
    const decision = recovery.advance("failover", rung("1:" + SOURCE));
    assert.equal(decision.allowed, true);
    assert.equal(decision.code, "RECOVERED");
    assert.equal(decision.epoch, 2);
    assert.equal(decision.returnable, true);
    assert.equal(decision.restore.sid, null, "explicit subtitle off is preserved");
    assert.equal(decision.restore.paused, true);
    const restore = recovery.restoreFor(snap({ epoch: 2, position: 4 }));
    assert.equal(restore.sid, null);
    assert.equal(restore.captionOff, true, "off is explicit, not unknown");
    assert.equal(restore.paused, true);
    assert.equal(restore.position, 30);
    assert.equal(restore.rate, 1.5);
  });

  it("a stale reply cannot select audio on the new entry", () => {
    const { recovery } = makeRecovery();
    recovery.checkpoint(snap());
    const decision = recovery.advance("failover", rung("1:" + SOURCE));
    assert.equal(decision.epoch, 2);
    // A checkpoint stamped with the old epoch is ignored entirely.
    recovery.checkpoint(snap({ epoch: 1, aid: 2, position: 99 }));
    // A stale-epoch snapshot cannot consume the restore.
    assert.equal(recovery.restoreFor(snap({ epoch: 1 })), null);
    // The new entry renumbered its audio tracks: en is now id 9, es id 7.
    const restore = recovery.restoreFor(snap({
      epoch: 2,
      tracks: [
        { id: 7, kind: "audio", language: "es", height: null, selected: false, external: false },
        { id: 9, kind: "audio", language: "en", height: null, selected: true, external: false },
        { id: 3, kind: "video", language: "und", height: 720, selected: true, external: false },
      ],
    }));
    assert.equal(restore.aid, 9, "audio remaps by unique language, never by stale id");
    assert.equal(restore.position, 30, "stale checkpoint position never lands");
  });

  it("an offered cut never migrates to another rung", () => {
    const { recovery } = makeRecovery();
    recovery.checkpoint(snap());
    const first = recovery.advance("failover", rung("1:" + SOURCE));
    const second = recovery.advance("failover", rung("2:" + SOURCE));
    assert.equal(first.epoch, 2);
    assert.equal(second.epoch, 3);
    assert.equal(recovery.restoreFor(snap({ epoch: 2 }), "1:" + SOURCE), null,
      "the first offer is superseded");
    assert.equal(recovery.restoreFor(snap({ epoch: 3 }), "1:" + SOURCE), null,
      "the restore does not migrate across rungs");
    const restore = recovery.restoreFor(snap({ epoch: 3 }), "2:" + SOURCE);
    assert.equal(restore.position, 30);
    assert.equal(restore.epoch, 3);
  });

  it("a manual playlist change revokes return", () => {
    const { recovery } = makeRecovery();
    recovery.checkpoint(snap());
    const decision = recovery.advance("entry-changed", rung(
      "9:https://cdn.test/other.mp4", "https://cdn.test/other.mp4"));
    assert.equal(decision.code, "SOURCE_CHANGED");
    assert.equal(decision.restore, null);
    assert.equal(decision.returnable, false, "return authority is revoked");
    assert.equal(recovery.restoreFor(snap({ epoch: decision.epoch })), null);
  });

  it("a rendered fallback receives zero failovers", () => {
    const { recovery } = makeRecovery();
    recovery.checkpoint(snap());
    recovery.advance("failover", rung("0:" + SOURCE));
    recovery.advance("failover", rung("1:" + SOURCE));
    assert.equal(recovery.failoverCount("0:" + SOURCE), 1);
    recovery.markRendered("1:" + SOURCE);
    recovery.advance("failover", rung("2:" + SOURCE));
    assert.equal(recovery.failoverCount("1:" + SOURCE), 0,
      "the rung that actually rendered is credited with zero failovers");
  });

  it("a dead port resolves all pending controls", () => {
    const { recovery, scopes } = makeRecovery();
    recovery.checkpoint(snap());
    recovery.advance("failover", rung("1:" + SOURCE));
    assert.equal(recovery.finish("PORT_LOST"), true);
    assert.equal(recovery.finish("PORT_LOST"), false, "terminal finish is once-only");
    assert.equal(recovery.restoreFor(snap({ epoch: 2 })), null,
      "the pending restore is discarded with the port");
    const after = recovery.advance("failover", rung("2:" + SOURCE));
    assert.equal(after.allowed, false);
    assert.equal(after.code, "PORT_LOST");
    assert.ok(scopes.some((s) => s.finished === "PORT_LOST"),
      "finish closes the scope exactly once");
  });

  it("control-lost during an in-flight return does not advance or close scope", () => {
    let returnActive = true;
    const { recovery, scopes } = makeRecovery({ isReturnActive: () => returnActive });
    recovery.checkpoint(snap());
    const suppressed = recovery.advance("control-lost", rung("1:" + SOURCE));
    assert.equal(suppressed.allowed, false);
    assert.equal(suppressed.code, "CONTROL_LOST");
    assert.equal(suppressed.epoch, 1, "epoch is not advanced by a return's own exit");
    assert.equal(scopes.length, 0, "closeScope (and its failReturn) never fires");
    // The return then completes on its own terms at the same epoch.
    assert.equal(recovery.advance("failover", rung("1:" + SOURCE)).epoch, 2);
    assert.equal(scopes.at(-1).reason, "failover", "failover still closes scope");
    // A genuine loss with no return in flight still surfaces CONTROL_LOST.
    returnActive = false;
    const lost = recovery.advance("control-lost", rung("1:" + SOURCE));
    assert.equal(lost.epoch, 3);
    assert.equal(lost.code, "CONTROL_LOST");
    assert.equal(scopes.at(-1).reason, "control-lost");
  });

  it("three distinct rungs and one page grant cap recovery", () => {
    const { recovery } = makeRecovery();
    recovery.checkpoint(snap());
    assert.equal(recovery.advance("failover", rung("0:a")).allowed, true);
    assert.equal(recovery.advance("failover", rung("1:b", "https://cdn.test/b.mp4")).allowed, true);
    assert.equal(recovery.advance("failover", rung("2:c", "https://cdn.test/c.mp4")).allowed, true);
    const fourth = recovery.advance("failover", rung("3:d", "https://cdn.test/d.mp4"));
    assert.equal(fourth.allowed, false);
    assert.equal(fourth.code, "RETRY_EXHAUSTED");

    const page = makeRecovery();
    page.recovery.checkpoint(snap());
    const firstPage = page.recovery.advance("failover", rung("p:page", SOURCE, { isPage: true }));
    // The page grant belongs to its rung identity: a second page use is spent.
    const secondPage = page.recovery.advance("failover", rung("p2:page", SOURCE, { isPage: true }));
    assert.equal(firstPage.allowed, true);
    assert.equal(secondPage.allowed, false);
    assert.equal(secondPage.code, "RETRY_EXHAUSTED");
  });
});
