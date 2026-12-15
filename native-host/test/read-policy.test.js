"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const taxonomy = require("../../browser-extension/shared/player-taxonomy.js");
const {
  classifyRead, createReadBudget, budgetKeyFor, matchingChildTarget,
} = require("../read-policy");
const { buildPlan, manifestResultFromBody, probeCandidate } = require("../stream-plan");

const VOD_BODY = "#EXTM3U\n#EXT-X-TARGETDURATION:4\n" +
  "#EXTINF:4,\nseg0.ts\n#EXTINF:4,\nseg1.ts\n#EXTINF:4,\nseg2.ts\n#EXT-X-ENDLIST\n";
const VOD_BASE = "https://cdn.example.test/show/index.m3u8";
const SEG1 = "https://cdn.example.test/show/seg1.ts";

function fakeResponse({ body = "", status = 200, headers = {}, url = "" } = {}) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
  return {
    status, url, headers: new Headers(headers), body: null,
    arrayBuffer: async () => Uint8Array.from(buf).buffer,
  };
}

function createBackgroundHarness() {
  const file = path.join(__dirname, "..", "..", "browser-extension", "background.js");
  const code = fs.readFileSync(file, "utf8");
  const noop = () => {};
  const emptyListener = { addListener: noop };
  const chrome = {
    runtime: {
      id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", lastError: null,
      onMessage: emptyListener, onInstalled: emptyListener, onStartup: emptyListener,
      sendMessage: async () => ({ ok: true }),
      connectNative: () => ({
        posted: [], disconnected: false,
        onMessage: { addListener: noop }, onDisconnect: { addListener: noop },
        postMessage: noop, disconnect: noop,
      }),
      sendNativeMessage: (_host, payload, cb) => cb({ ok: true, code: "OK", config: {} }),
    },
    webRequest: { onBeforeRequest: emptyListener, onBeforeSendHeaders: emptyListener, onHeadersReceived: emptyListener },
    contextMenus: { onClicked: emptyListener, removeAll: noop, create: noop },
    tabs: {
      onRemoved: emptyListener, onUpdated: emptyListener,
      query: async () => [], get: async () => null, sendMessage: async () => null,
    },
    action: { setBadgeBackgroundColor: noop, setBadgeTextColor: noop, setBadgeText: noop },
    storage: {
      session: { get: async () => ({}), set: async () => {}, remove: async () => {} },
      local: { get: async () => ({}), set: async () => {}, remove: async () => {} },
      sync: { get: async () => ({ extension: {} }) },
    },
    cookies: { getAll: async () => [] },
    notifications: { create: async () => {} },
    scripting: { executeScript: async () => [] },
  };
  const sandbox = {
    chrome, navigator: { userAgent: "test-agent" }, TextEncoder, URL, Headers,
    fetch: async () => { throw new Error("unexpected fetch"); },
    AbortController, AbortSignal, setTimeout, clearTimeout,
    console: { log: noop, warn: noop, error: noop },
  };
  sandbox.globalThis = sandbox;
  sandbox.EnhancedMpvTaxonomy = taxonomy;
  vm.createContext(sandbox);
  const shared = path.join(__dirname, "..", "..", "browser-extension", "shared");
  for (const name of ["token-horizon.js", "browser-subtitles.js", "bridge-session.js", "intent-policy.js", "launch-status.js"]) {
    vm.runInContext(fs.readFileSync(path.join(shared, name), "utf8"), sandbox, { filename: name });
  }
  vm.runInContext(code, sandbox, { filename: file });
  return { bg: sandbox };
}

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

  it("a proven EXTINF-matched child makes the read repeatable", () => {
    assert.equal(matchingChildTarget(VOD_BODY, VOD_BASE, 5), SEG1);
    assert.equal(matchingChildTarget(VOD_BODY, VOD_BASE, 0), "https://cdn.example.test/show/seg0.ts");
    const candidate = {
      url: VOD_BASE, kind: "hls-media", headers: {}, manifestBody: VOD_BODY,
      startTime: 5, expiresAt: Date.now() + 60000,
      childReads: [{ url: SEG1, fullResponses: 2, complete: true, ageMs: 10 }],
    };
    assert.equal(classifyRead(candidate, {}), "repeatable");
    // In doubt, omit: wrong target, too few completes, sensitive headers,
    // duplicate rows and a missing ENDLIST all stay consume.
    assert.equal(classifyRead({
      ...candidate,
      childReads: [{ url: "https://cdn.example.test/show/seg2.ts", fullResponses: 2, complete: true, ageMs: 10 }],
    }, {}), "consume");
    assert.equal(classifyRead({
      ...candidate,
      childReads: [{ url: SEG1, fullResponses: 1, complete: true, ageMs: 10 }],
    }, {}), "consume");
    assert.equal(classifyRead({ ...candidate, headers: { Cookie: "s=v" } }, {}), "consume");
    const dupBody = VOD_BODY.replace("seg2.ts", "seg1.ts");
    assert.equal(matchingChildTarget(dupBody, VOD_BASE, 5), null);
    assert.equal(classifyRead({ ...candidate, manifestBody: dupBody }, {}), "consume");
    assert.equal(matchingChildTarget(VOD_BODY.replace("#EXT-X-ENDLIST", ""), VOD_BASE, 5), null);
    assert.equal(classifyRead({
      ...candidate, manifestBody: VOD_BODY.replace("#EXT-X-ENDLIST", ""),
    }, {}), "consume");
  });

  it("child evidence is consumed only after the validated playlist and exact headers match", async () => {
    const playlist = "#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\nseg0.ts\n#EXTINF:4,\nseg1.ts\n#EXT-X-ENDLIST\n";
    const base = {
      url: VOD_BASE, kind: "hls-media", startTime: 5,
      headers: { Referer: "https://page.test/" },
      childReads: [{ url: SEG1, fullResponses: 2, complete: true, ageMs: 10 }],
    };
    const matched = await probeCandidate(base, {
      fetch: async (u) => fakeResponse({ body: playlist, url: u, headers: { "content-type": "application/vnd.apple.mpegurl" } }),
    });
    assert.equal(matched.ok, true);
    assert.equal(matched.childTarget, SEG1);
    // A cross-origin redirect strips Cookie, so the validated fetch no
    // longer used the candidate's exact headers: no child is consumed.
    let redirects = 0;
    const mismatched = await probeCandidate({
      url: "https://a.test/show/index.m3u8", kind: "hls-media", startTime: 5,
      headers: { Referer: "https://page.test/", Cookie: "s=v" },
      childReads: [{ url: "https://b.test/show/seg1.ts", fullResponses: 2, complete: true, ageMs: 10 }],
    }, {
      fetch: async (u) => {
        redirects++;
        if (redirects === 1) {
          return {
            status: 302, url: u,
            headers: new Headers({ location: "https://b.test/show/index.m3u8" }),
            body: { cancel: async () => {} },
          };
        }
        return fakeResponse({ body: playlist, url: u, headers: { "content-type": "application/vnd.apple.mpegurl" } });
      },
    });
    assert.equal(mismatched.ok, true);
    assert.equal(mismatched.childTarget, undefined);
    const wrongChild = await probeCandidate({
      ...base,
      childReads: [{ url: "https://cdn.example.test/show/seg0.ts", fullResponses: 2, complete: true, ageMs: 10 }],
    }, {
      fetch: async (u) => fakeResponse({ body: playlist, url: u, headers: { "content-type": "application/vnd.apple.mpegurl" } }),
    });
    assert.equal(wrongChild.ok, true);
    assert.equal(wrongChild.childTarget, undefined);
  });

  it("the browser producer attaches only a proven matching child", () => {
    const h = createBackgroundHarness();
    const state = h.bg.getState(42);
    const candidate = { url: VOD_BASE, frameId: 2, startTime: 5 };
    assert.equal(h.bg.childReadsForCandidate(state, candidate, VOD_BODY), null,
      "no observations yet: omit");
    const full = { status: 200, contentLength: 1234, contentRange: "" };
    h.bg.recordChildReadObservation(42, SEG1, { status: 206, contentLength: 10, contentRange: "bytes 0-9/99" }, 2);
    assert.equal(h.bg.childReadsForCandidate(state, candidate, VOD_BODY), null,
      "a partial response never counts as complete");
    h.bg.recordChildReadObservation(42, SEG1, full, 2);
    assert.equal(h.bg.childReadsForCandidate(state, candidate, VOD_BODY), null,
      "one complete response is not independently proven");
    h.bg.recordChildReadObservation(42, SEG1, full, 2);
    const reads = h.bg.childReadsForCandidate(state, candidate, VOD_BODY);
    assert.equal(reads.length, 1);
    assert.equal(reads[0].url, SEG1);
    assert.equal(reads[0].fullResponses, 2);
    assert.equal(reads[0].complete, true);
    state.qualityEpoch = 9;
    assert.equal(h.bg.childReadsForCandidate(state, candidate, VOD_BODY), null,
      "a stale generation never attaches");
  });
});
