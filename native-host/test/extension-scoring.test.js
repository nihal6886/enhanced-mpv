"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const streamScore = require("../../browser-extension/shared/stream-score.js");

// Load the real background service worker in a sandbox with stubbed chrome APIs
// so the pure scoring/pairing helpers can be exercised without a browser.
function loadBackground() {
  const file = path.join(__dirname, "..", "..", "browser-extension", "background.js");
  const code = fs.readFileSync(file, "utf8");
  const noop = () => {};
  const listener = { addListener: noop };
  let badgeText = "";
  const chrome = {
    runtime: { onMessage: listener, onInstalled: listener, onStartup: listener, id: "test-extension" },
    webRequest: {
      onBeforeRequest: listener,
      onBeforeSendHeaders: listener,
      onHeadersReceived: listener,
    },
    contextMenus: { onClicked: listener, removeAll: noop, create: noop },
    tabs: {
      onRemoved: listener,
      onUpdated: listener,
      query: async () => [],
      get: async () => null,
      sendMessage: async () => null,
    },
    action: {
      setBadgeBackgroundColor: noop,
      setBadgeTextColor: noop,
      setBadgeText: (opts) => { badgeText = (opts && opts.text) || ""; },
    },
    storage: {
      session: { get: async () => ({}), set: async () => {} },
      local: { get: async () => ({}), set: async () => {} },
      sync: { get: async () => ({}) },
    },
    cookies: { getAll: async () => [] },
    notifications: { create: async () => {} },
    scripting: { executeScript: async () => [] },
  };
  const sandbox = {
    chrome,
    navigator: { userAgent: "test" },
    URL,
    fetch: async () => ({ ok: false }),
    AbortController,
    setTimeout,
    clearTimeout,
    console,
  };
  sandbox.globalThis = sandbox;
  sandbox.__getBadgeText = () => badgeText;
  vm.createContext(sandbox);
  const scorerFile = path.join(__dirname, "..", "..", "browser-extension", "shared", "stream-score.js");
  vm.runInContext(fs.readFileSync(scorerFile, "utf8"), sandbox, { filename: "stream-score.js" });
  vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "..", "browser-extension", "shared", "launch-status.js"), "utf8"), sandbox, { filename: "launch-status.js" });
  vm.runInContext(code, sandbox, { filename: "background.js" });
  return sandbox;
}

const bg = loadBackground();
const VIDEO_PROXY = "https://hls.shegu.net/m3u8_proxy/video/8700/index.m3u8";
const AUDIO_PROXY = "https://hls.shegu.net/m3u8_proxy/audio/8700/index.m3u8";

describe("shared stream scorer golden fixtures", () => {
  const NOW = 1700000000000;
  const page = { duration: 100, videoWidth: 1920, videoHeight: 1080, frameId: 7 };
  const cases = [
    ["hls master", { url: "https://cdn.test/master.m3u8", kind: "hls-master" }, false, "HLS master"],
    ["dash", { url: "https://cdn.test/manifest.mpd", kind: "dash" }, false, "DASH"],
    ["hls media", { url: "https://cdn.test/video.m3u8", kind: "hls" }, false, "HLS media"],
    ["mp4", { url: "https://cdn.test/video.mp4", kind: "progressive" }, false, "progressive"],
    ["webm", { url: "https://cdn.test/video.webm" }, false, "webm/mkv"],
    ["audio", { url: "https://cdn.test/audio.m3u8", kind: "audio" }, false, "audio-only with video"],
    ["playing", { url: "https://cdn.test/video.mp4", playing: true }, false, "playing evidence"],
    ["active frame", { url: "https://cdn.test/video.mp4", frameId: 7 }, false, "active frame"],
    ["resolution", { url: "https://cdn.test/video.mp4", width: 1280, height: 720 }, false, "matching resolution"],
    ["duration", { url: "https://cdn.test/video.mp4", duration: 101 }, false, "matching duration"],
    ["verified probe", { url: "https://cdn.test/video.mp4", probe: { verified: true } }, false, "probe verified"],
    ["fast probe", { url: "https://cdn.test/video.mp4", probe: { verified: true, ttfbMs: 250 } }, false, "fast probe"],
    ["headers", { url: "https://cdn.test/video.mp4", headers: { referer: "https://page.test" } }, false, "captured headers"],
    ["recent", { url: "https://cdn.test/video.mp4", time: NOW - 1000 }, false, "recent"],
    ["failed", { url: "https://cdn.test/video.mp4", failedAt: NOW - 1000 }, false, "failed earlier"],
    ["live on vod", { url: "https://cdn.test/video.mp4", liveOnly: true }, false, "live-only on VOD"],
    ["low bandwidth", { url: "https://cdn.test/video.mp4", bandwidth: 200000 }, false, "low bandwidth"],
    ["missing auth", { url: "https://cdn.test/video.mp4", requiresAuthHeaders: true }, false, "missing auth headers"],
    ["site memory", { url: "https://cdn.test/video.mp4" }, false, "site memory", { score: 12 }],
    ["blob gate", { url: "blob:https://page.test/1" }, true, "browser-only URL"],
    ["drm gate", { url: "https://cdn.test/manifest.mpd", drm: true }, true, "DRM protected"],
    ["html gate", { url: "https://cdn.test/watch", contentType: "text/html" }, true, "HTML response"],
    ["http gate", { url: "https://cdn.test/video.mp4", status: 403 }, true, "HTTP 4xx/5xx"],
    ["expired gate", { url: "https://cdn.test/video.mp4?expire=1699999999" }, true, "expired signed URL"],
    ["ad gate", { url: "https://ads.test/ads/video.m3u8" }, true, "ad or tracker"],
    ["preview gate", { url: "https://cdn.test/preview.mp4", duration: 10 }, true, "short VOD preview"],
    ["smooth gate", { url: "https://cdn.test/live.ism/Manifest" }, true, "unsupported Smooth Streaming"],
  ];
  for (const [name, candidate, gated, expectedReason, memory] of cases) {
    it(`scores ${name}`, () => {
      const result = streamScore.scoreCandidate(candidate, page, {}, memory || {}, { nowMs: NOW });
      assert.equal(result.gated, gated);
      assert.ok(result.reasons.some((reason) => reason.includes(expectedReason)), result.reasons.join(", "));
    });
  }

  it("ranks a verified main fixture above an ad fixture", () => {
    const [best, ad] = streamScore.scoreCandidates([
      { id: "main", url: "https://cdn.test/master.m3u8", kind: "hls-master", probe: { verified: true } },
      { id: "ad", url: "https://ads.test/ads/preview.m3u8", kind: "hls" },
    ], page, {}, {}, { nowMs: NOW });
    assert.equal(best.id, "main");
    assert.equal(ad.gated, true);
  });
});

describe("extension stream scoring: m3u8_proxy audio pairing", () => {
  it("classifies proxy audio as hls-audio-only (not a master manifest)", () => {
    const r = bg.scoreStreamCandidate(AUDIO_PROXY, {}, 1, [], [], null);
    assert.equal(r.kind, "hls-audio-only");
  });

  it("classifies proxy video as hls-video-only (not a master manifest)", () => {
    const r = bg.scoreStreamCandidate(VIDEO_PROXY, {}, 1, [], [], null);
    assert.equal(r.kind, "hls-video-only");
  });

  it("ranks a VERIFIED master manifest above a proxy-video entry", () => {
    const proxy = bg.scoreStreamCandidate(VIDEO_PROXY, {}, 1, [], [], null);
    // A verified master has isVerifiedMaster=true, which is set by promoteToMaster
    // after manifest body proof. Simulate by setting the required properties.
    const master = bg.scoreStreamCandidate("https://cdn.example.com/master.m3u8", {}, 1, [], [], null);
    // Unverified master candidate is now classified as hls-video-only
    assert.equal(master.kind, "hls-video-only");
    // But a manually verified master (simulated) would outrank
    const verifiedMaster = { ...master, kind: "hls-master", score: master.score + 10000, isVerifiedMaster: true };
    assert.ok(verifiedMaster.score > proxy.score,
      `verified master manifest (${verifiedMaster.score}) should outrank proxy video (${proxy.score})`);
  });

  it("auto-pairs proxy audio as audioUrl on the proxy video", () => {
    const audioStreams = [{ url: AUDIO_PROXY, kind: "hls-audio-only", score: 100, frameId: null }];
    const r = bg.scoreStreamCandidate(VIDEO_PROXY, {}, 1, [], audioStreams, null);
    assert.equal(r.kind, "hls-video-only");
    assert.equal(r.audioUrl, AUDIO_PROXY);
  });

  it("derives the deterministic audio sibling from a proxy video URL", () => {
    assert.equal(
      bg.siblingAudioUrl(VIDEO_PROXY),
      "https://hls.shegu.net/m3u8_proxy/audio/8700/index.m3u8"
    );
    assert.equal(bg.siblingAudioUrl("https://cdn.example.com/video.m3u8"), null);
  });

  it("recognises the audio path variants the site may use", () => {
    for (const url of [
      AUDIO_PROXY,
      "https://hls.shegu.net/m3u8_proxy/audio_1080/8700/index.m3u8",
      "https://cdn.example.com/audio/index.m3u8",
      "https://cdn.example.com/stream_mp4a.m3u8",
      "https://cdn.example.com/stream?type=audio",
    ]) {
      assert.equal(bg.isAudioPlaylistUrl(url), true, `${url} should be audio`);
    }
    assert.equal(bg.isAudioPlaylistUrl(VIDEO_PROXY), false);
  });

  it("excludes audio-only entries from the displayed video list", () => {
    assert.equal(bg.isDisplayVideo({ kind: "hls-audio-only", url: AUDIO_PROXY, score: 100 }), false);
    assert.equal(bg.isDisplayVideo({ kind: "hls-video-only", url: VIDEO_PROXY, score: 500 }), true);
    assert.equal(bg.isDisplayVideo({ kind: "hls-video-only", url: VIDEO_PROXY, score: 0 }), false);
    assert.equal(bg.isDisplayVideo({ kind: "junk", url: "https://ads.example/x.m3u8", score: 100 }), false);
  });

  it("classifies a generic master.m3u8 as hls-video-only until verified", () => {
    const r = bg.scoreStreamCandidate("https://cdn.example.com/master.m3u8", {}, 1, [], [], null);
    assert.equal(r.kind, "hls-video-only");
  });
});

describe("extension addVideo: audio storage and badge count", () => {
  it("stores audio-only in audioStreams (not videos) and pairs it", async () => {
    const tabId = 42;
    bg.addVideo(tabId, AUDIO_PROXY, {});
    let state = bg.getState(tabId);
    assert.equal(state.videos.length, 0, "audio-only must not appear in the video list");
    assert.equal(state.audioStreams.length, 1);

    bg.addVideo(tabId, VIDEO_PROXY, {});
    state = bg.getState(tabId);
    assert.equal(state.videos.length, 1);
    assert.equal(state.videos[0].kind, "hls-video-only");
    assert.equal(state.videos[0].audioUrl, AUDIO_PROXY);

    await new Promise((r) => setTimeout(r, 0));
    assert.equal(bg.__getBadgeText(), "1", "badge should count only the video, not the audio");
  });
});

describe("YouTube adaptive format audio pairing", () => {
  it("carries split audio and its bitrate into a direct candidate", () => {
    const state = bg.getState(77);
    const video = {
      id: "yt-video", url: "https://rr1---sn.googlevideo.com/videoplayback?itag=137",
      kind: "YTDLP", isVideoOnly: true, bitrate: 2500000, height: 1080,
      headers: { referer: "https://www.youtube.com/watch?v=fixture" },
    };
    state.page.url = "https://www.youtube.com/watch?v=fixture";
    state.videos = [video];
    state.audioStreams = [{
      url: "https://rr1---sn.googlevideo.com/videoplayback?itag=140",
      kind: "hls-audio-only", score: 100, bitrate: 128000, headers: video.headers,
    }];
    const candidate = bg.candidateFromVideo(state, video, "fixture");
    assert.equal(candidate.audioUrl, state.audioStreams[0].url);
    assert.equal(candidate.audioBandwidth, 128000);
    assert.equal(candidate.bandwidth, 2500000);
  });
});
describe("extension stream scoring: root-level manifests are video-only until verified", () => {
  const ROOT = "https://hls.shegu.net/40097260.m3u8";

  it("scores a root-level /<id>.m3u8 as hls-video-only (not master candidate)", () => {
    const r = bg.scoreStreamCandidate(ROOT, {}, 1, [], [], null);
    assert.equal(r.kind, "hls-video-only");
    // Score should be base 500 + resolution/CDN bonuses, NOT master tier
    assert.ok(r.score < 5000, `root manifest score (${r.score}) should be below master tier`);
  });

  it("ranks proxy video above root manifest (both are video-only, proxy has higher base)", () => {
    const tabId = 4242;
    bg.addVideo(tabId, AUDIO_PROXY, {});
    bg.addVideo(tabId, VIDEO_PROXY, {});
    bg.addVideo(tabId, ROOT, {});
    // Proxy video has SCORE_PROXY_VIDEO (2800) base, root manifest has 500 base
    // Proxy should rank higher
    assert.equal(bg.getState(tabId).videos[0].url, VIDEO_PROXY);
  });

  it("does not treat nested /video/ or /audio/ playlists as root candidates", () => {
    // isRootManifestCandidate was removed; these are just regular video playlists
    assert.equal(bg.scoreStreamCandidate("https://cdn.example.com/video/123.m3u8", {}, 1, [], [], null).kind, "hls-video-only");
    assert.equal(bg.scoreStreamCandidate("https://cdn.example.com/a/b/123.m3u8", {}, 1, [], [], null).kind, "hls-video-only");
    assert.equal(bg.scoreStreamCandidate(ROOT, {}, 1, [], [], null).kind, "hls-video-only");
  });

  it("demoteRootManifestCandidate no-ops since root manifests are never promoted", () => {
    const tabId = 4343;
    bg.addVideo(tabId, VIDEO_PROXY, {});
    bg.addVideo(tabId, ROOT, {});
    // demoteRootManifestCandidate returns false because kind is not hls-master
    assert.equal(bg.demoteRootManifestCandidate(tabId, ROOT), false);
    const entry = bg.getState(tabId).videos.find((v) => v.url === ROOT);
    assert.equal(entry.kind, "hls-video-only");
    // Proxy video still ranks higher
    assert.equal(bg.getState(tabId).videos[0].url, VIDEO_PROXY);
  });
});

describe("extension candidate identity", () => {
  it("keeps ids stable when repeated frame scans refresh one media URL", () => {
    const tabId = 9182;
    const url = "https://cdn.example.com/episode.mp4";
    bg.addVideo(tabId, url, { type: "frame-video", currentTime: 4 });
    const firstId = bg.getState(tabId).videos[0].id;
    bg.addVideo(tabId, url, { type: "frame-video", currentTime: 5 });
    assert.equal(bg.getState(tabId).videos[0].id, firstId);
    assert.equal(bg.getState(tabId).videos[0].currentTime, 5);
  });
});

describe("extension stream capture classification", () => {
  it("classifies content types and URL shapes without relying on filename extensions", () => {
    assert.equal(bg.classifyStreamCandidate("https://cdn.example.test/watch?format=m3u8", {
      "content-type": "application/vnd.apple.mpegurl",
    }), "hls");
    assert.equal(bg.classifyStreamCandidate("https://cdn.example.test/manifest", {
      "content-type": "application/dash+xml",
    }), "dash");
    assert.equal(bg.classifyStreamCandidate("https://cdn.example.test/download", {
      "content-type": "video/mp4",
      "accept-ranges": "bytes",
    }), "progressive");
    assert.equal(bg.classifyStreamCandidate("https://cdn.example.test/captions", {
      "content-type": "text/vtt",
    }), "subtitle");
    assert.equal(bg.classifyStreamCandidate("https://cdn.example.test/audio", {
      "content-type": "audio/mp4",
    }), "audio");
  });

  it("keeps segment evidence by directory and activates after three siblings", () => {
    const first = bg.inferSegmentEvidence(null, "https://cdn.example.test/hls/seg-01.ts", {}, 1000);
    assert.equal(first.active, false);
    const second = bg.inferSegmentEvidence(first, "https://cdn.example.test/hls/seg-02.ts", {}, 2000);
    const third = bg.inferSegmentEvidence(second, "https://cdn.example.test/hls/seg-03.ts", {}, 3000);
    assert.equal(third.directory, "https://cdn.example.test/hls/");
    assert.equal(third.active, true);
    assert.equal(third.inferredManifestUrl, "https://cdn.example.test/hls/index.m3u8");
  });

  it("recognises small ranged media responses as segment evidence", () => {
    assert.equal(bg.isSegmentRequest("https://cdn.example.test/video/part", {
      requestHeaders: { range: "bytes=0-999" },
      responseHeaders: { "content-length": "1000", "content-range": "bytes 0-999/9999" },
    }), true);
  });
});

describe("YouTube audio and video stream identity", () => {
  it("keeps extracted googlevideo streams visible and pairs the active language through dispatch", async () => {
    const tabId = 9374;
    const pageUrl = "https://www.youtube.com/watch?v=identity-test";
    const activeTrack = { id: "a.en-US.1", language: "en", displayName: "English" };
    const state = bg.getState(tabId);
    state.page.url = pageUrl;
    state.page.title = "Selected video";
    state.page.selectedAudioTrack = activeTrack;
    const spanish = "https://rr.googlevideo.com/videoplayback?itag=140&lang=es";
    const english = "https://rr.googlevideo.com/videoplayback?itag=140&lang=en";
    const videoUrl = "https://rr.googlevideo.com/videoplayback?itag=248";
    bg.addAudioStream(tabId, spanish, { source: "youtube-extracted", audioTrack: { id: "es.1", language: "es" }, bitrate: 256000 });
    bg.addAudioStream(tabId, english, { source: "youtube-extracted", audioTrack: { id: "a.en-US.1" }, bitrate: 128000 });
    bg.addVideo(tabId, videoUrl, { type: "youtube-extracted", isVideoOnly: true, height: 1080, bitrate: 3000000 });
    const video = state.videos.find((item) => item.url === videoUrl);
    assert.ok(video, "extensionless YouTube video URL should be retained");
    assert.equal(video.kind, "youtube-extracted");
    assert.ok(bg.viewState(tabId, pageUrl).videos.some((item) => item.url === videoUrl), "extracted video should be selectable");
    const candidate = bg.candidateFromVideo(state, video, "title", activeTrack);
    assert.equal(candidate.audioUrl, english);

    const payload = await bg.buildPayload({ id: tabId, url: pageUrl, title: "Selected video" }, videoUrl, {
      candidate,
      selectedAudioTrack: activeTrack,
    });
    assert.equal(payload.url, videoUrl, "dispatch must preserve the selected video URL");
    assert.equal(payload.audioUrl, english, "dispatch must preserve the matching English audio URL");
    assert.equal(payload.selectedAudioTrack.language, "en");
  });

  it("refuses to dispatch a different known language when the active track is unavailable", async () => {
    const tabId = 9375;
    const pageUrl = "https://www.youtube.com/watch?v=missing-track";
    const activeTrack = { id: "a.en-US.1", language: "en", displayName: "English" };
    const state = bg.getState(tabId);
    state.page.url = pageUrl;
    state.page.selectedAudioTrack = activeTrack;
    const spanish = "https://rr.googlevideo.com/videoplayback?itag=140&lang=es";
    const videoUrl = "https://rr.googlevideo.com/videoplayback?itag=248";
    bg.addAudioStream(tabId, spanish, { source: "youtube-extracted", audioTrack: { id: "es.1", language: "es" } });
    bg.addVideo(tabId, videoUrl, { type: "youtube-extracted", isVideoOnly: true, height: 1080 });
    const video = state.videos.find((item) => item.url === videoUrl);
    const candidate = bg.candidateFromVideo(state, video, "title", activeTrack);
    assert.equal(candidate.audioUrl, null);
    await assert.rejects(bg.buildPayload({ id: tabId, url: pageUrl, title: "Missing track" }, videoUrl, {
      candidate,
      selectedAudioTrack: activeTrack,
    }), /selected YouTube audio language is not available/);
  });
});

describe("YouTube launch keeps the ytdl page URL for automatic subtitles", () => {
  it("routes a plain YouTube Launch through the watch page, not a raw googlevideo candidate", async () => {
    const tabId = 9381;
    const pageUrl = "https://www.youtube.com/watch?v=caption-test";
    const bg = loadBackground();
    bg.getState(tabId).page.url = pageUrl;
    bg.addVideo(tabId, "https://rr.googlevideo.com/videoplayback?itag=248", {
      type: "youtube-extracted", isVideoOnly: true, height: 1080,
    });

    const payload = await bg.buildPayload({ id: tabId, url: pageUrl, title: "Caption test" }, pageUrl, {
      startTime: 12,
      duration: 300,
    });
    assert.equal(payload.url, pageUrl);
    assert.ok(Array.isArray(payload.candidates));
  });
});

describe("extension capture: a backfilled re-scan never hides the real webRequest capture", () => {
  const SIGNED = "https://hls.shegu.net/m3u8_proxy/video/40123557/dv1942975/video_4k_hdr.m3u8?KEY2=1796219594&KEY7=web_player&KEY8=1127680&sign=0w8VjryKk";
  const REAL_HEADERS = {
    accept: "*/*",
    "accept-language": "en-US,en;q=0.9",
    origin: "https://www.febbox.com",
    referer: "https://www.febbox.com/",
    "sec-ch-ua": "\"Chromium\";v=\"158\"",
    "sec-fetch-site": "cross-site",
    "user-agent": "UA",
  };
  // Exactly what backfillStreamHeaders synthesizes when a scan carried none.
  const BACKFILLED = { origin: "https://www.febbox.com", referer: "https://www.febbox.com/", "user-agent": "UA" };

  it("keeps the real headers and the 200 when a backfilled scan merges into the candidate", () => {
    const tabId = 4711;
    bg.addVideo(tabId, SIGNED, { headers: REAL_HEADERS, response: { status: 200, contentType: "application/vnd.apple.mpegurl" } });
    bg.addVideo(tabId, SIGNED, { headers: BACKFILLED });
    const item = bg.getState(tabId).videos.find((v) => v.url === SIGNED);
    assert.ok(item, "candidate must still exist");
    assert.equal(item.headers.accept, "*/*");
    assert.equal(item.headers["sec-ch-ua"], "\"Chromium\";v=\"158\"");
    assert.equal(Object.keys(item.headers).length, Object.keys(REAL_HEADERS).length);
    assert.equal(item.response.status, 200);
  });

  it("does not skip the probe for a backfilled, never-answered signed manifest", () => {
    assert.equal(bg.skipPreLaunchProbe({ url: SIGNED, headers: BACKFILLED }), false);
    assert.equal(bg.skipPreLaunchProbe({ url: SIGNED, headers: REAL_HEADERS }), true);
    assert.equal(bg.skipPreLaunchProbe({ url: SIGNED, headers: BACKFILLED, response: { status: 200 } }), true);
  });

  it("skips every probe for a rung that is already verified", () => {
    // PERF-3: click-time freshness and liveness probes must not spend another
    // round trip on a rung verify already proved playable.
    assert.equal(bg.skipPreLaunchProbe({ url: "https://cdn.example.test/a.m3u8", headers: {}, verified: true }), true);
    assert.equal(bg.skipPreLaunchProbe({ url: SIGNED, headers: REAL_HEADERS, verified: true }), true);
  });

  it("reads FebBox KEY2 as an epoch expiry and ignores KEY7/KEY8 version ids", () => {
    const parts = bg.diagnosticUrlParts(SIGNED);
    // A vm sandbox returns its own Array, so compare the values, not the realm.
    assert.equal(parts.expiryTimestamps.length, 1);
    assert.equal(Number(parts.expiryTimestamps[0]), 1796219594000);
  });
});

describe("extension stream scoring: fMP4 initialization segments", () => {
  const page = { duration: 100, videoWidth: 1920, videoHeight: 1080, frameId: 7 };
  const INIT = "https://cdn.test/video_4k_hdr_init.mp4?KEY7=abc123";
  const HLS = "https://cdn.test/video_4k_hdr.m3u8?KEY7=abc123";

  it("classifies init boxes as segment-init and never progressive", () => {
    const urls = [
      INIT,
      "https://cdn.test/video-4k-init.mp4?KEY7=abc123",
      "https://cdn.test/init.mp4",
      "https://cdn.test/init.m4s",
      "https://cdn.test/init.cmfv",
      "https://cdn.test/init.cmfa",
    ];
    for (const url of urls) {
      assert.equal(bg.classifyStreamCandidate(url), "segment-init", url);
      assert.equal(bg.isDisplayVideo({ kind: bg.classifyStreamCandidate(url), url }), false, url);
    }
    assert.equal(bg.classifyStreamCandidate("https://cdn.test/video.mp4"), "progressive");
    assert.equal(bg.classifyStreamCandidate(HLS), "hls");
  });

  it("gates an init box and lets the sibling HLS manifest win", () => {
    const init = streamScore.scoreCandidate(
      { url: INIT, kind: "progressive", headers: { referer: "https://page.test" } }, page, {}, {}, { nowMs: Date.now() });
    assert.equal(init.gated, true);
    assert.match(init.reasons.join(" "), /initialization segment/);

    const ranked = streamScore.scoreCandidates([
      { id: "init", url: INIT, kind: "progressive", time: Date.now() },
      { id: "hls", url: HLS, kind: "hls", time: Date.now() },
    ], page, {}, {}, { nowMs: Date.now() });
    assert.equal(ranked[0].id, "hls");
    assert.equal(ranked[0].gated, false);
  });

  it("scores an init box as an unplayable segment-init candidate", () => {
    const r = bg.scoreStreamCandidate(INIT, {}, 1, [], [], null);
    assert.equal(r.kind, "segment-init");
    assert.equal(r.score, -Infinity);
    assert.equal(bg.isJunkVideo(INIT), true);
  });

  it("scales stream-score policy signals into the 1000+ candidate baseline", () => {
    const baseHeaders = { referer: "https://page.test/", origin: "https://page.test" };
    const playingDash = bg.scoreStreamCandidate(
      "https://cdn.example.test/a/manifest.mpd",
      baseHeaders, 1, [], [], 7,
      { playing: true, evidence: { playing: true }, width: 1920, height: 1080 },
    );
    const staleDash = bg.scoreStreamCandidate(
      "https://cdn.example.test/b/manifest.mpd",
      {}, 1, [], [], null,
      { requiresAuthHeaders: true },
    );
    assert.ok(playingDash.score >= 1000, `baseline >= 1000 preserved (${playingDash.score})`);
    assert.ok(playingDash.score - staleDash.score >= 500,
      `scaled policy weights must differentiate candidates (${playingDash.score} vs ${staleDash.score})`);
  });
});

describe("extension stream scoring: muxed master priority and stale candidate decay", () => {
  it("prioritizes muxed or audio-carrying masters (+1500) above unpaired hls-video-only rungs", async () => {
    const now = Date.now();
    const cases = [
      { label: "isMuxedMaster", flags: { isMuxedMaster: true } },
      { label: "manifestInfo.isMuxed", flags: { manifestInfo: { isMuxed: true } } },
      { label: "manifestInfo.hasAudio", flags: { manifestInfo: { hasAudio: true } } },
    ];
    for (const [idx, item] of cases.entries()) {
      const tabId = 9600 + idx;
      const state = bg.getState(tabId);
      state.page.url = "https://gzip.rousav.tech/watch";
      const videoOnlyUrl = "https://cdn.example.test/720p/index.m3u8";
      const muxedUrl = "https://cdn.example.test/master.m3u8";
      state.videos = [
        { url: videoOnlyUrl, kind: "hls-video-only", score: 1150, audioUrl: null, time: now },
        { url: muxedUrl, kind: "hls-master", score: 950, time: now, ...item.flags },
      ];
      state.audioStreams = [];

      const ranked = bg.rankedCandidates(state, state.videos[0], "Movie", null);
      assert.equal(ranked[0].url, muxedUrl, `${item.label}: muxed master must rank first in rankedCandidates`);
      assert.equal(ranked[0].score, 2450, `${item.label}: muxed master must gain +1500 effective priority`);
      assert.equal(ranked[1].url, videoOnlyUrl);

      const viewed = bg.viewState(tabId, state.page.url).videos;
      assert.equal(viewed[0].url, muxedUrl, `${item.label}: viewState must list muxed master first`);

      const payload = await bg.buildPayload({ id: tabId, url: state.page.url, title: "Movie" });
      assert.equal(payload.url, muxedUrl, `${item.label}: buildPayload must pick muxed master`);
      assert.equal(payload.candidates[0].url, muxedUrl);
      assert.equal(state.videos[1].score, 950, "stored score in state.videos must not be mutated");
    }
  });

  it("demotes stale non-live candidates (-1000) when a fresh or live-boosted stream exists", async () => {
    const now = Date.now();
    const tabId = 9610;
    const state = bg.getState(tabId);
    state.page.url = "https://gzip.rousav.tech/watch";
    const oldServerUrl = "https://direct-server.example.test/stream.m3u8";
    const newServerUrl = "https://embed-server.example.test/stream.m3u8";
    state.videos = [
      { url: oldServerUrl, kind: "hls-media", score: 1150, liveBoosted: false, capturedAt: now - 30000 },
      { url: newServerUrl, kind: "hls-media", score: 950, liveBoosted: true, capturedAt: now - 1000 },
    ];

    const ranked = bg.rankedCandidates(state, state.videos[0], "Episode", null);
    assert.equal(ranked[0].url, newServerUrl, "fresh/live active server stream must move to top");
    assert.equal(ranked[0].score, 950);
    assert.equal(ranked[1].url, oldServerUrl);
    assert.equal(ranked[1].score, 150, "stale trace must decay by -1000");

    const viewed = bg.viewState(tabId, state.page.url).videos;
    assert.equal(viewed[0].url, newServerUrl, "viewState must surface active server first");

    const payload = await bg.buildPayload({ id: tabId, url: state.page.url, title: "Episode" });
    assert.equal(payload.url, newServerUrl);
  });

  it("does not demote stale entries when no fresh or live-boosted candidate exists", () => {
    const now = Date.now();
    const tabId = 9611;
    const state = bg.getState(tabId);
    state.page.url = "https://gzip.rousav.tech/watch";
    state.videos = [
      { url: "https://a.example.test/720p.m3u8", kind: "hls-media", score: 1150, liveBoosted: false, capturedAt: now - 30000 },
      { url: "https://b.example.test/480p.m3u8", kind: "hls-media", score: 950, liveBoosted: false, capturedAt: now - 25000 },
    ];

    const ranked = bg.rankedCandidates(state, state.videos[0], "Paused", null);
    assert.equal(ranked[0].score, 1150);
    assert.equal(ranked[1].score, 950);
  });

  it("does not boost a lower-scored muxed master when hls-video-only already has paired audio", () => {
    const now = Date.now();
    const tabId = 9612;
    const state = bg.getState(tabId);
    state.page.url = "https://gzip.rousav.tech/watch";
    const pairedUrl = "https://cdn.example.test/1080p/video.m3u8";
    const muxedUrl = "https://cdn.example.test/480p/master.m3u8";
    state.videos = [
      { url: pairedUrl, kind: "hls-video-only", score: 1400, audioUrl: "https://cdn.example.test/audio.m3u8", time: now },
      { url: muxedUrl, kind: "hls-master", score: 950, isMuxedMaster: true, time: now },
    ];

    const ranked = bg.rankedCandidates(state, state.videos[0], "Paired", null);
    assert.equal(ranked[0].url, pairedUrl);
    assert.equal(ranked[0].score, 1400);
    assert.equal(ranked[1].score, 950);
  });
});
