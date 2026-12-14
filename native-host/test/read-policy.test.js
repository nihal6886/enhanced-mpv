"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { classifyRead, createReadBudget, budgetKeyFor } = require("../read-policy");
const { buildPlan, manifestResultFromBody, probeCandidate } = require("../stream-plan");

const signedCandidate = {
  url: "https://cdn.example.test/show/master.m3u8?sign=fixture", kind: "hls-master", headers: {},
};

describe("read policy", () => {
  it("one use grants have zero speculative reads and one consumer", async () => {
    assert.equal(classifyRead(signedCandidate, {}), "consume");
    let fetches = 0;
    const speculative = await probeCandidate(signedCandidate, {
      speculative: true,
      fetch: async () => { fetches++; throw new Error("must not fetch"); },
    });
    assert.equal(speculative.ok, false);
    assert.equal(speculative.reason, "read policy");
    assert.equal(fetches, 0);
    const budget = createReadBudget(() => 1000);
    const key = budgetKeyFor(signedCandidate, {});
    assert.equal(budget.take(key), true);
    assert.equal(budget.take(key), false);
    budget.close();
  });

  it("a delayed loser cannot extend the 350 ms plan budget", () => {
    let now = 1000;
    const budget = createReadBudget(() => now);
    const candidate = { url: "https://cdn.example.test/a.mp4", kind: "mp4", headers: {} };
    assert.equal(budget.take(budgetKeyFor(candidate, {})), true);
    now += 351;
    assert.equal(budget.left(), 0);
    assert.equal(budget.take(budgetKeyFor({ ...candidate, url: "https://cdn.example.test/b.mp4" }, {})), false);
    budget.close();
  });

  it("audio proof cannot be borrowed across header sets", () => {
    const budget = createReadBudget(() => 1000);
    const base = { url: "https://cdn.example.test/audio.m3u8", kind: "hls-audio-only" };
    const keyA = budgetKeyFor({ ...base, headers: { Cookie: "a=1" } }, {});
    const keyB = budgetKeyFor({ ...base, headers: { Cookie: "b=2" } }, {});
    assert.notEqual(keyA, keyB);
    assert.equal(budget.take(keyA), true);
    assert.equal(budget.take(keyA), false);
    assert.equal(budget.take(keyB), true);
    budget.close();
    const credentialed = {
      ...base, headers: { Cookie: "session=fixture" },
      readEvidence: { fullResponses: 2, complete: true, ageMs: 10 },
      expiresAt: 9999999999000,
    };
    assert.equal(classifyRead(credentialed, {}), "consume");
  });

  it("XML declaration and protected MPD produce DRM", () => {
    const body = "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n" +
      "<MPD><Period><ContentProtection schemeIdUri=\"urn:uuid:edef8ba9-79d6-3286-808e-00b77c9d1b6c\"/></Period></MPD>";
    const result = manifestResultFromBody(
      { url: "https://cdn.example.test/manifest.mpd", manifestBody: body, headers: {} }, {});
    assert.ok(result);
    assert.equal(result.ok, false);
    assert.equal(result.reason, "DRM protected");
  });

  it("a complete browser manifest defeats stale prepared metadata", async () => {
    const staleUrl = "https://cdn.example.test/stale.mp4";
    const currentUrl = "https://cdn.example.test/current/index.m3u8";
    const manifestBody = "#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\nseg0.ts\n#EXTENDLIST\n";
    let probes = 0;
    const plan = await buildPlan(
      {
        pageUrl: "https://page.test/watch",
        candidates: [{
          url: currentUrl, kind: "hls-media", headers: {}, manifestBody,
          readEvidence: { fullResponses: 1, complete: true, ageMs: 10 },
        }],
      },
      {},
      {
        prepared: [{
          candidate: { url: staleUrl, kind: "mp4", headers: {} },
          ok: true, kind: "mp4", effectiveUrl: staleUrl, headers: {},
        }],
        fetchImpl: async () => { probes++; throw new Error("must not fetch"); },
      });
    assert.equal(probes, 0);
    assert.equal(plan.primary?.url, currentUrl);
  });
});
