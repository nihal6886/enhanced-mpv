"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const { buildPlan, splitAudioFor } = require("../stream-plan");

const VIDEO_URL = "https://cdn.example.test/hls/v1080/index.m3u8";
const AUDIO_URL = "https://cdn.example.test/hls/audio/index.m3u8";
const HEADERS = {
  accept: "*/*",
  Referer: "https://www.febbox.com/share/fixture",
  Origin: "https://www.febbox.com",
  "User-Agent": "Mozilla/5.0 TestBrowser/158",
};

function warmVideoCandidate(overrides = {}) {
  return {
    url: VIDEO_URL,
    kind: "hls-video-only",
    headers: { ...HEADERS },
    audioUrl: AUDIO_URL,
    audioHeaders: { ...HEADERS },
    ...overrides,
  };
}

function warmPreparedResult(overrides = {}) {
  return {
    candidate: warmVideoCandidate(),
    ok: true,
    reason: "prepared",
    kind: "hls-video-only",
    headers: { ...HEADERS },
    parsed: null,
    live: false,
    effectiveUrl: VIDEO_URL,
    status: 200,
    prepared: true,
    completedAt: Date.now(),
    hlsBitrate: 0,
    ...overrides,
  };
}

describe("warm prepared plan audio pairing", () => {
  it("pairs candidate.audioUrl on a warm prepared entry with no audio-only candidate", () => {
    const intent = { candidates: [warmVideoCandidate()] };
    const audio = splitAudioFor(warmPreparedResult(), intent, []);
    assert.ok(audio, "a video candidate carrying audioUrl must pair");
    assert.equal(audio.url, AUDIO_URL);
  });

  it("accepts a video-ish candidate that reports its kind differently but carries audioUrl", () => {
    const intent = { candidates: [{ url: VIDEO_URL, kind: "hls-media", headers: { ...HEADERS }, audioUrl: AUDIO_URL, audioHeaders: { ...HEADERS } }] };
    const audio = splitAudioFor(warmPreparedResult({ kind: "hls-media" }), intent, []);
    assert.ok(audio, "hls-media + explicit audioUrl must pair");
    assert.equal(audio.url, AUDIO_URL);
  });

  it("falls back to audio pairing when the prepared synthesized master is unusable", async () => {
    const plan = await buildPlan(
      {
        pageUrl: "https://www.febbox.com/share/fixture",
        currentTime: 42,
        candidates: [warmVideoCandidate()],
      },
      {},
      { verifiedPrimary: false, prepared: [warmPreparedResult({
        synthesizedLocalPath: "/definitely/not/the/temp/enhanced-mpv-unreadable.m3u8",
      })] }
    );

    assert.ok(plan.primary, "the warm entry must survive a missing synthesized master");
    assert.equal(plan.primary.audioFiles.length, 1);
    assert.equal(plan.primary.audioFiles[0].url, AUDIO_URL);
  });
});
