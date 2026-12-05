"use strict";

// Split-audio race regressions: the winner's abort must never cancel a pending
// hls-audio-only pairing probe, an aborted audio probe is not a failed probe,
// and extensionless signed proxy manifests are detected as signed.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");

const { verifyCandidates, splitAudioFor, buildPlan, isSignedManifestCandidate } = require("../stream-plan");

const VIDEO_URL = "https://cdn.example.test/hls/v1080/index.m3u8";
const AUDIO_URL = "https://cdn.example.test/hls/audio/index.m3u8";
const HLS_TYPE = { "content-type": "application/vnd.apple.mpegurl" };
const MEDIA = Buffer.from("#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6.0,\nseg-0.ts\n#EXT-X-ENDLIST\n");

const HEADERS = {
  accept: "*/*",
  Referer: "https://page.example.test/watch",
  Origin: "https://page.example.test",
  "User-Agent": "Mozilla/5.0 TestBrowser/158",
};

function videoCandidate(overrides = {}) {
  return { url: VIDEO_URL, kind: "hls-video-only", staticScore: 3000, headers: { ...HEADERS }, ...overrides };
}

function audioCandidate(overrides = {}) {
  return { url: AUDIO_URL, kind: "hls-audio-only", staticScore: 100, headers: { ...HEADERS }, ...overrides };
}

function fakeResponse({ body = "", status = 200, headers = {}, url = "" } = {}) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
  return {
    status,
    url,
    headers: new Headers(headers),
    body: null,
    arrayBuffer: async () => Uint8Array.from(buf).buffer,
  };
}

// Like the real fetch, answers after `delayFor(url)` milliseconds and rejects
// with AbortError as soon as its signal aborts.
function respondLater(delayFor) {
  return (url, init = {}) => new Promise((resolve, reject) => {
    const signal = init.signal;
    if (signal && signal.aborted) {
      reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
      return;
    }
    const onAbort = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
    if (signal && typeof signal.addEventListener === "function") signal.addEventListener("abort", onAbort);
    setTimeout(() => {
      if (signal && typeof signal.removeEventListener === "function") signal.removeEventListener("abort", onAbort);
      if (/\.m3u8(?:$|[?#])/i.test(url)) {
        resolve(fakeResponse({ body: MEDIA, headers: HLS_TYPE, url }));
        return;
      }
      resolve(fakeResponse({ status: 206, body: Buffer.from([0x47]), headers: { "content-type": "video/mp2t" }, url }));
    }, Math.max(0, Number(delayFor(url)) || 0));
  });
}

test("a slow hls-audio-only probe survives the winner's race abort", async () => {
  const video = videoCandidate();
  const audio = audioCandidate();
  const race = await verifyCandidates([video, audio], {
    scoreGraceMs: 0,
    fetch: respondLater((url) => (/audio/i.test(url) ? 40 : 2)),
  });
  const audioResult = race.results.find((result) => result.ok && result.candidate.kind === "hls-audio-only");
  assert.ok(audioResult, "the 40 ms audio probe must still verify after the video winner aborted the race");
  const split = splitAudioFor(race.winner, { candidates: [video, audio] }, race.results);
  assert.ok(split, "split audio must survive the race");
  assert.equal(split.url, AUDIO_URL);
});

test("an audio probe cancelled by the pair-grace window is not a failed probe", async () => {
  const video = videoCandidate();
  const audio = audioCandidate();
  const race = await verifyCandidates([video, audio], {
    scoreGraceMs: 0,
    audioGraceMs: 40,
    fetch: respondLater((url) => (/audio/i.test(url) ? 5000 : 2)),
  });
  const audioResult = race.results.find((result) => result.candidate.url === AUDIO_URL);
  assert.ok(audioResult && !audioResult.ok, "the audio probe must have been cancelled by the pair-grace window");
  assert.equal(audioResult.reason, "probe aborted");
  const split = splitAudioFor(race.winner, { candidates: [video, audio] }, race.results);
  assert.ok(split, "an aborted audio probe must fall back to the captured candidate, not be marked failed");
  assert.equal(split.url, AUDIO_URL);
});

test("an extensionless signed proxy manifest counts as a signed manifest candidate", () => {
  const url = "https://hls.shegu.net/m3u8_proxy/video/abc123?KEY2=1796111259&sign=deadbeef";
  assert.equal(isSignedManifestCandidate({ url, kind: "hls-video-only", headers: { ...HEADERS } }), true);
  assert.equal(isSignedManifestCandidate({ url, kind: "progressive", headers: { ...HEADERS } }), false,
    "a non-HLS candidate with signed query params is not a manifest");
});

test("buildPlan synthesizes a master that embeds the paired audio when the audio probe lands late", async () => {
  const video = videoCandidate();
  const audio = audioCandidate();
  const plan = await buildPlan(
    { pageUrl: "https://page.example.test/watch", candidates: [video, audio] },
    {},
    {
      scoreGraceMs: 0,
      synthesizedMasterTtlMs: 0,
      fetch: respondLater((url) => (/audio/i.test(url) ? 40 : 2)),
    }
  );
  const localPath = plan.primary && plan.primary.localPath;
  try {
    assert.equal(plan.primary.kind, "hls-synthesized");
    const master = fs.readFileSync(localPath, "utf8");
    assert.match(master, new RegExp('TYPE=AUDIO.*URI="' + AUDIO_URL.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + '"'));
  } finally {
    if (localPath) {
      try { fs.unlinkSync(localPath); } catch { /* already gone */ }
    }
  }
});
