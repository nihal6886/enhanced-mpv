"use strict";

// Card S5: prepare. A hint (candidate captured, popup opened) makes the host
// spawn a short-lived detached worker that probes the top three candidates and
// parses their playlists. The worker keeps headers and URLs in memory only.
// On disk we keep hashes, kind, variant metadata, verdict and expiry.

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { spawn } = require("child_process");
const { defaultCacheDir, atomicWriteJson, readJsonSafe } = require("./resolve-cache");
const { verifyCandidates, synthesizeMaster, splitAudioFor, isSignedManifestCandidate,
  sweepSynthesizedMasters, SYNTHESIZED_MASTER_TTL_MS } = require("./stream-plan");
const { synthesizedMasterPath } = require("./protocol");
const { parseTokenExpiryMs } = require("./token-horizon");

const PREPARE_TTL_MS = 60 * 1000;
const PREPARE_TIMEOUT_MS = 1500;
const MAX_PREPARED = 3;
const MAX_CACHE_FILES = 64;

function prepareCacheDir(options = {}) {
  if (options.cacheDir) return options.cacheDir;
  if (options.env && options.env.ENHANCED_MPV_PREPARE_DIR) return options.env.ENHANCED_MPV_PREPARE_DIR;
  return path.join(defaultCacheDir(options.env, options.platform, options.homedir, options.tmpdir), "prepare");
}

function urlHash(url) {
  return crypto.createHash("sha256").update(String(url || "")).digest("hex").slice(0, 32);
}

function entryFile(cacheDir, hash) {
  return path.join(cacheDir, String(hash) + ".json");
}

function cleanReason(reason) {
  return String(reason || "").slice(0, 60);
}

function synthesizedTtl(options = {}) {
  const ttl = Number(options.synthesizedMasterTtlMs);
  return Number.isFinite(ttl) && ttl > 0 ? ttl : SYNTHESIZED_MASTER_TTL_MS;
}

// A cache entry may point at a generated master in os.tmpdir(). The path is
// the only URL-free part of synthesis, so it can live on disk; every read and
// delete still goes through the protocol's tmpdir/name gate.
function removeSynthesizedMaster(entry) {
  const localPath = entry && entry.synthesizedMaster && entry.synthesizedMaster.localPath;
  const safe = synthesizedMasterPath(localPath);
  if (!safe) return;
  try { fs.unlinkSync(safe); } catch { /* already gone */ }
}

function preparedSynthesizedPath(entry, now) {
  const record = entry && entry.synthesizedMaster;
  const safe = synthesizedMasterPath(record && record.localPath);
  if (!safe) return "";
  const expiresAt = Number(record.expiresAt) || 0;
  if (expiresAt > 0 && expiresAt <= now) {
    removeSynthesizedMaster(entry);
    return "";
  }
  return fs.existsSync(safe) ? safe : "";
}

// A cached entry whose synthesized master was swept out of os.tmpdir() is a
// miss, not a playable hit: buildPlan would otherwise prefer a local file mpv
// can no longer open. An entry without a synthesized master is always live.
function isEntryLive(entry, fsImpl = fs) {
  const record = entry && entry.synthesizedMaster;
  if (!record) return true;
  const safe = synthesizedMasterPath(record.localPath);
  if (!safe) return false;
  try {
    return Boolean(fsImpl && typeof fsImpl.existsSync === "function" && fsImpl.existsSync(safe));
  } catch {
    return false;
  }
}

function deletePreparedEntry(cacheDir, url) {
  try { fs.unlinkSync(entryFile(cacheDir, urlHash(url))); } catch { /* already gone */ }
}

// A prepared plan belongs to the page (and the token) that produced it. When
// that page navigates away, drop the JSON entry and the temp master it points
// at so a later click re-probes instead of promoting a superseded manifest.
function invalidatePrepared(urls = [], options = {}) {
  const cacheDir = prepareCacheDir(options);
  let removed = 0;
  for (const url of Array.isArray(urls) ? urls : []) {
    if (typeof url !== "string" || !url) continue;
    const entry = readJsonSafe(entryFile(cacheDir, urlHash(url)));
    if (entry) removeSynthesizedMaster(entry);
    deletePreparedEntry(cacheDir, url);
    removed += 1;
  }
  return removed;
}

function verdictFor(result) {
  if (!result) return "failed";
  if (result.ok) return "playable";
  if (result.reason === "DRM protected") return "drm";
  if (result.reason === "probe timeout") return "timeout";
  if (result.reason === "unsafe URL") return "unsafe";
  return "unplayable";
}

// Non-secret projection of a probe result. Never includes a URL, a header or a
// query string: signed URLs and cookies stay in the worker's memory.
function entryFromProbe(result, options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const parsed = result && result.parsed;
  const ttlMs = Number.isFinite(options.ttlMs) && options.ttlMs > 0 ? options.ttlMs : PREPARE_TTL_MS;
  const variants = parsed && Array.isArray(parsed.variants)
    ? parsed.variants.slice(0, 24).map((variant) => ({
      height: Number(variant.height) || 0,
      width: Number(variant.width) || 0,
      bandwidth: Number(variant.bandwidth) || 0,
      urlHash: variant.url ? urlHash(variant.url) : "",
    }))
    : [];
  const synthesized = result && result.synthesizedMaster;
  const synthesizedPath = synthesizedMasterPath(synthesized && synthesized.localPath);
  const synthesizedExpiresAt = Number(synthesized && synthesized.expiresAt) || 0;
  // A cached plan is only useful while its signed URL is alive. Cap the TTL
  // five seconds before the token's own expiry so a click never picks an entry
  // that mpv would receive as a 403.
  const candidateUrl = result && result.candidate && result.candidate.url;
  const expiryMs = parseTokenExpiryMs(candidateUrl, now);
  const tokenCapMs = expiryMs == null ? Infinity : expiryMs - 5000;
  // A prepared plan pins one variant and one audio sibling. Remember which, so
  // a later click at another height or with another paired track re-probes
  // instead of playing a master the page no longer wants.
  const targetHeight = Number(result && result.targetHeight) || Number(options.targetHeight) || 0;
  const pairedAudio = (result && result.candidate && result.candidate.audioUrl) ||
    (Array.isArray(synthesized && synthesized.audioUrls) ? synthesized.audioUrls[0] : "") || "";
  return {
    urlHash: urlHash(candidateUrl),
    targetHeight,
    audioUrlHash: pairedAudio ? urlHash(pairedAudio) : "",
    createdAt: now,
    expiresAt: Math.min(now + ttlMs, tokenCapMs),
    verdict: verdictFor(result),
    reason: cleanReason(result && result.reason),
    status: Number(result && result.status) || 0,
    kind: String((result && result.kind) || "").slice(0, 40),
    variants,
    duration: Number(parsed && parsed.duration) || 0,
    live: Boolean(parsed && parsed.live),
    drm: Boolean((result && result.drm) || (parsed && parsed.drm)),
    // Relay routing decisions do not depend on the URL, so they must survive the
    // cache: a warm hit that dropped them played the ad pod and the disguised
    // segment straight to mpv.
    disguisedSegment: Boolean(result && result.disguisedSegment),
    ssaiAds: Boolean(result && result.ssaiAds),
    elapsedMs: Math.max(0, Number(result && result.elapsedMs) || 0),
    ...(synthesizedPath && synthesizedExpiresAt > 0
      ? { synthesizedMaster: {
        localPath: synthesizedPath,
        expiresAt: synthesizedExpiresAt,
        // URL-free embedding verdict: did the worker-written master embed audio?
        embeddedAudio: Array.isArray(synthesized && synthesized.audioUrls)
          ? Boolean(synthesized.audioUrls.length)
          : Boolean(synthesized && synthesized.localPath),
      } }
      : {}),
  };
}

function prunePrepared(cacheDir, now = Date.now()) {
  let names;
  try {
    names = fs.readdirSync(cacheDir);
  } catch {
    return;
  }
  const kept = [];
  for (const name of names) {
    if (!name.endsWith(".json") || name.includes(".tmp.")) continue;
    const file = path.join(cacheDir, name);
    const entry = readJsonSafe(file);
    if (!entry || !(Number(entry.expiresAt) > now)) {
      removeSynthesizedMaster(entry);
      try { fs.unlinkSync(file); } catch { /* best effort */ }
      continue;
    }
    kept.push(file);
  }
  if (kept.length <= MAX_CACHE_FILES) return;
  kept.sort((a, b) => fs.statSync(a).mtimeMs - fs.statSync(b).mtimeMs);
  for (const file of kept.slice(0, kept.length - MAX_CACHE_FILES)) {
    removeSynthesizedMaster(readJsonSafe(file));
    try { fs.unlinkSync(file); } catch { /* best effort */ }
  }
}

function writePrepared(result, options = {}) {
  const cacheDir = prepareCacheDir(options);
  const entry = entryFromProbe(result, options);
  if (!entry.urlHash) return null;
  const target = entryFile(cacheDir, entry.urlHash);
  const previous = readJsonSafe(target);
  const previousPath = previous && previous.synthesizedMaster && previous.synthesizedMaster.localPath;
  const nextPath = entry.synthesizedMaster && entry.synthesizedMaster.localPath;
  if (previousPath && previousPath !== nextPath) removeSynthesizedMaster(previous);
  atomicWriteJson(target, entry);
  prunePrepared(cacheDir, entry.createdAt);
  return entry;
}

function readPrepared(url, options = {}) {
  const cacheDir = prepareCacheDir(options);
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const entry = readJsonSafe(entryFile(cacheDir, urlHash(url)));
  if (!entry || typeof entry !== "object") return null;
  if (!(Number(entry.expiresAt) > now)) {
    removeSynthesizedMaster(entry);
    return null;
  }
  if (!isEntryLive(entry)) {
    removeSynthesizedMaster(entry);
    deletePreparedEntry(cacheDir, url);
    return null;
  }
  return entry;
}

function isPreparedFresh(url, options = {}) {
  return Boolean(readPrepared(url, options));
}

function hlsBitrateCap(variants, currentHeight, maxHeight) {
  const list = (Array.isArray(variants) ? variants : []).filter((variant) => variant && variant.bandwidth > 0);
  if (!list.length) return 0;
  const cap = Number(maxHeight) > 0 ? Number(maxHeight) : 0;
  const target = Number(currentHeight) > 0 ? Number(currentHeight) : 0;
  const allowed = (cap ? list.filter((variant) => !variant.height || variant.height <= cap) : list.slice());
  if (!allowed.length) {
    // The cap is below every rung: take the smallest stream that exists.
    const lowest = list.slice().sort((a, b) => (a.bandwidth || 0) - (b.bandwidth || 0))[0];
    return Math.max(1, Math.round(Number(lowest && lowest.bandwidth) || 0));
  }
  const choices = allowed;
  const pick = target
    ? choices.slice().sort((a, b) => Math.abs((a.height || 0) - target) - Math.abs((b.height || 0) - target))[0]
    : choices.slice().sort((a, b) => (b.bandwidth || 0) - (a.bandwidth || 0))[0];
  return Math.max(1, Math.round(Number(pick && pick.bandwidth) || 0));
}

function tooShortPreview(entry, intent) {
  const pageDuration = Number(intent.duration || (intent.nowPlaying && intent.nowPlaying.duration)) || 0;
  const streamDuration = Number(entry && entry.duration) || 0;
  return pageDuration > 60 && streamDuration > 0 && streamDuration < pageDuration * 0.2;
}

// Fresh prepare entries as probe results. They are handed to buildPlan, which
// remains the only plan builder, so a warm click walks the same ladder as a
// cold one instead of a reduced copy.
function preparedResults(intent = {}, prefs = {}, options = {}) {
  const candidates = (Array.isArray(intent.candidates) ? intent.candidates : [])
    .filter((candidate) => candidate && typeof candidate.url === "string" && candidate.url)
    .slice(0, MAX_PREPARED);
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const readOptions = options.now === now ? options : { ...options, now };
  const currentHeight = Number(intent.currentHeight) || Number(intent.nowPlaying && intent.nowPlaying.height) || 0;
  const results = [];
  for (const candidate of candidates) {
    const entry = readPrepared(candidate.url, readOptions);
    if (!entry || entry.verdict !== "playable") continue;
    // A synthesized/hls-media master fixes one rendition: a 720p plan must not
    // answer a 1080p click, and a plan paired to another audio sibling must not
    // answer a request whose candidate carries a different one.
    const entryHeight = Number(entry.targetHeight) || 0;
    const pinnedVariant = entry.kind === "hls-synthesized" || entry.kind === "hls-media";
    if (currentHeight > 0 && pinnedVariant && entryHeight > 0 && entryHeight !== currentHeight) continue;
    const wantedAudioHash = candidate.audioUrl ? urlHash(candidate.audioUrl) : "";
    if (entry.audioUrlHash && wantedAudioHash && entry.audioUrlHash !== wantedAudioHash) continue;
    if (tooShortPreview(entry, intent)) continue;
    const master = entry.kind === "hls-master" && Array.isArray(entry.variants) && entry.variants.length > 0;
    const synthesizedLocalPath = preparedSynthesizedPath(entry, now);
    results.push({
      candidate,
      ok: true,
      reason: "prepared",
      kind: entry.kind || "stream",
      headers: (candidate && candidate.headers) || {},
      parsed: null,
      live: entry.live === true,
      effectiveUrl: candidate.url,
      status: 200,
      prepared: true,
      completedAt: Number(entry.createdAt) || now,
      // A master plays as-is: mpv picks the variant, capped by cached metadata.
      hlsBitrate: master ? hlsBitrateCap(entry.variants, currentHeight, prefs.maxHeight) : 0,
      ...(entry.disguisedSegment === true ? { disguisedSegment: true } : {}),
      ...(entry.ssaiAds === true ? { ssaiAds: true } : {}),
      ...(synthesizedLocalPath ? { synthesizedLocalPath, synthesizedMaster: entry.synthesizedMaster || null } : {}),
    });
  }
  return results;
}

// The worker verifies the same candidate the click will promote and writes the
// local master ahead of time. The cache only stores the tmpdir path and its
// expiry; the master itself keeps the signed video/audio/subtitle URIs.
function synthesizePreparedMaster(result, intent, raceResults, options) {
  if (options.verifiedPrimary === false) return null;
  if (!result || !result.ok || !result.candidate || !result.candidate.url) return null;
  const kind = String(result.kind || result.candidate.kind || "").toLowerCase();
  if (!/^hls-(?:media|video-only)$/.test(kind)) return null;
  const audio = splitAudioFor(result, intent, raceResults);
  const candidateAudio = !audio && result.candidate.audioUrl
    ? {
      url: result.candidate.audioUrl,
      language: "",
      name: "",
      headers: result.candidate.audioHeaders || result.candidate.headers || {},
    }
    : null;
  const subs = Array.isArray(intent.subs) ? intent.subs
    : Array.isArray(intent.subtitles) ? intent.subtitles
      : Array.isArray(intent.tracks) ? intent.tracks : [];
  const entry = {
    url: result.candidate.url,
    sourceUrl: result.candidate.url,
    kind,
    effectiveUrl: result.effectiveUrl || result.candidate.url,
    headers: result.headers || result.candidate.headers || {},
    audioFiles: audio ? [audio] : candidateAudio ? [candidateAudio] : [],
    subs,
  };
  return synthesizeMaster(entry, intent, {
    ...options,
    manifestText: result.manifestText,
    synthesizedMasterTtlMs: synthesizedTtl(options),
  });
}

async function prepareIntent(intent = {}, _prefs = {}, options = {}) {
  const candidates = (Array.isArray(intent.candidates) ? intent.candidates : [])
    .filter((candidate) => candidate && typeof candidate.url === "string" && candidate.url)
    .slice(0, MAX_PREPARED);
  if (!candidates.length) return { ok: true, prepared: 0, skipped: true };
  // A tokenized manifest with captured browser headers is handed straight to
  // mpv; probing it here would spend the signature before the click.
  const probeable = candidates.filter((candidate) => !isSignedManifestCandidate(candidate));
  if (!probeable.length) {
    return { ok: true, prepared: 0, skipped: true, reason: "signed manifest (probe skipped)" };
  }
  const startedAt = Date.now();
  const now = Number.isFinite(options.now) ? options.now : startedAt;
  if (options.forceRefresh !== true && probeable.every((candidate) => {
    const cached = readPrepared(candidate.url, { ...options, now });
    return cached && cached.verdict === "playable";
  })) {
    return { ok: true, prepared: 0, skipped: true, reused: probeable.length, elapsedMs: Date.now() - startedAt };
  }
  const budget = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : PREPARE_TIMEOUT_MS;
  const { createReadBudget } = require("./read-policy");
  const readBudget = createReadBudget(typeof options.now === "function" ? options.now : Date.now);
  const race = await (options.probeRace || verifyCandidates)(probeable, {
    ...(options.probe ? { probe: options.probe } : {}),
    fetch: options.fetch,
    timeoutMs: budget,
    raceBudgetMs: budget,
    speculative: true,
    readBudget,
  }).finally(() => readBudget.close());
  const ttlMs = synthesizedTtl(options);
  let synthesized = 0;
  for (const result of race.results) {
    const master = synthesizePreparedMaster(result, intent, race.results, options);
    if (master) {
      result.synthesizedMaster = {
        localPath: master.localPath,
        expiresAt: now + ttlMs,
        ...(Array.isArray(master.embeddedAudioUrls) && master.embeddedAudioUrls.length
          ? { audioUrls: master.embeddedAudioUrls }
          : {}),
      };
      synthesized += 1;
    }
  }
  const targetHeight = Number(intent.currentHeight) ||
    Number(intent.nowPlaying && intent.nowPlaying.height) || 0;
  const writeOptions = targetHeight > 0 ? { ...options, now, targetHeight } : { ...options, now };
  const written = [];
  for (const result of race.results) {
    const entry = writePrepared(result, writeOptions);
    if (entry) written.push(entry.verdict);
    else if (result.synthesizedMaster) removeSynthesizedMaster(result);
  }
  return {
    ok: true,
    prepared: written.length,
    playable: written.filter((verdict) => verdict === "playable").length,
    synthesized,
    elapsedMs: Date.now() - startedAt,
  };
}

async function runPrepareWorkerFromArgv(argv = process.argv, stdin = process.stdin, deps = {}) {
  const dirIndex = argv.indexOf("--cache-dir");
  const cacheDir = dirIndex >= 0 ? argv[dirIndex + 1] : "";
  const payload = await readStdinJson(stdin, deps);
  const planMessage = payload && typeof payload === "object" ? payload : {};
  const validate = deps.validateLaunchPlan || require("./protocol").validateLaunchPlan;
  const validated = validate({ action: "launchPlan", intent: planMessage.intent, prefs: planMessage.prefs }, {
    allowLoopback: planMessage.allowLoopback === true,
  });
  if (!validated.ok) return { ok: false, error: validated.error };
  const planOptions = planMessage.planOptions && typeof planMessage.planOptions === "object"
    ? planMessage.planOptions : {};
  // A previous hover may have written a master the click never used.
  sweepSynthesizedMasters({ synthesizedMasterTtlMs: planOptions.synthesizedMasterTtlMs });
  const result = await prepareIntent(validated.intent, validated.prefs, {
    ...planOptions,
    ...deps,
    cacheDir: cacheDir || undefined,
    allowLoopback: validated.allowLoopback,
  });
  // The worker writes nothing to stdout: native messaging owns that stream.
  return result;
}

function readStdinJson(stream, deps = {}) {
  if (deps.payload) return Promise.resolve(deps.payload);
  return new Promise((resolve) => {
    let raw = "";
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      try { resolve(JSON.parse(raw)); } catch { resolve(null); }
    };
    stream.setEncoding("utf8");
    stream.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 1024 * 1024) finish();
    });
    stream.on("end", finish);
    stream.on("error", finish);
    // A parent that dies without closing stdin must not leave a worker behind.
    setTimeout(finish, Number(deps.stdinTimeoutMs) || 5000).unref?.();
  });
}

function spawnPrepareWorker(intent, prefs, options = {}) {
  const cacheDir = prepareCacheDir(options);
  const spawnFn = options.spawn || spawn;
  const payload = JSON.stringify({
    intent,
    prefs,
    allowLoopback: options.allowLoopback === true,
    planOptions: {
      verifiedPrimary: options.verifiedPrimary,
      verifySegmentFetch: options.verifySegmentFetch,
      synthesizedMasterTtlMs: options.synthesizedMasterTtlMs,
    },
  });
  const isNodeExec = /[\\/]node(?:\.exe)?$/i.test(process.execPath);
  const workerArgs = [__filename, "--prepare-worker", "--cache-dir", cacheDir];
  const command = isNodeExec ? [process.execPath, ...workerArgs] : workerArgs;
  const child = spawnFn(process.execPath, workerArgs, {
    detached: true,
    stdio: ["pipe", "ignore", "ignore"],
    windowsHide: true,
    env: options.env || process.env,
  });
  try {
    if (child.stdin) {
      child.stdin.on("error", () => {});
      child.stdin.end(payload);
    }
  } catch {
    // the worker exits on its own stdin timeout
  }
  if (typeof child.unref === "function") child.unref();
  return { workerPid: child.pid || null, command };
}

if (require.main === module && process.argv.includes("--prepare-worker")) {
  runPrepareWorkerFromArgv(process.argv)
    .then((result) => process.exit(result && result.ok === false ? 1 : 0))
    .catch(() => process.exit(1));
}

module.exports = {
  PREPARE_TTL_MS,
  PREPARE_TIMEOUT_MS,
  MAX_PREPARED,
  prepareCacheDir,
  urlHash,
  entryFile,
  entryFromProbe,
  isEntryLive,
  invalidatePrepared,
  writePrepared,
  readPrepared,
  isPreparedFresh,
  prunePrepared,
  hlsBitrateCap,
  preparedResults,
  prepareIntent,
  runPrepareWorkerFromArgv,
  spawnPrepareWorker,
};
