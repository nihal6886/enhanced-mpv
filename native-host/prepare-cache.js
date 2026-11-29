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
const { probeRace } = require("./stream-plan");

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
  return {
    urlHash: urlHash(result && result.candidate && result.candidate.url),
    createdAt: now,
    expiresAt: now + ttlMs,
    verdict: verdictFor(result),
    reason: cleanReason(result && result.reason),
    status: Number(result && result.status) || 0,
    kind: String((result && result.kind) || "").slice(0, 40),
    variants,
    duration: Number(parsed && parsed.duration) || 0,
    live: Boolean(parsed && parsed.live),
    drm: Boolean((result && result.drm) || (parsed && parsed.drm)),
    elapsedMs: Math.max(0, Number(result && result.elapsedMs) || 0),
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
      try { fs.unlinkSync(file); } catch { /* best effort */ }
      continue;
    }
    kept.push(file);
  }
  if (kept.length <= MAX_CACHE_FILES) return;
  kept.sort((a, b) => fs.statSync(a).mtimeMs - fs.statSync(b).mtimeMs);
  for (const file of kept.slice(0, kept.length - MAX_CACHE_FILES)) {
    try { fs.unlinkSync(file); } catch { /* best effort */ }
  }
}

function writePrepared(result, options = {}) {
  const cacheDir = prepareCacheDir(options);
  const entry = entryFromProbe(result, options);
  if (!entry.urlHash) return null;
  atomicWriteJson(entryFile(cacheDir, entry.urlHash), entry);
  prunePrepared(cacheDir, entry.createdAt);
  return entry;
}

function readPrepared(url, options = {}) {
  const cacheDir = prepareCacheDir(options);
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const entry = readJsonSafe(entryFile(cacheDir, urlHash(url)));
  if (!entry || typeof entry !== "object") return null;
  if (!(Number(entry.expiresAt) > now)) return null;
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

// Builds the same plan shape buildPlan returns, but only from fresh prepare
// entries. Returns null when anything needed is missing so the caller falls
// back to the probe race.
function planFromPrepared(intent = {}, prefs = {}, options = {}) {
  const candidates = (Array.isArray(intent.candidates) ? intent.candidates : [])
    .filter((candidate) => candidate && typeof candidate.url === "string" && candidate.url)
    .slice(0, MAX_PREPARED);
  const usable = [];
  for (const candidate of candidates) {
    const entry = readPrepared(candidate.url, options);
    if (!entry || entry.verdict !== "playable") continue;
    if (tooShortPreview(entry, intent)) continue;
    usable.push({ candidate, entry });
  }
  if (!usable.length) return null;
  const currentTime = Number(intent.currentTime) > 0 ? Number(intent.currentTime) : 0;
  const currentHeight = Number(intent.currentHeight) || Number(intent.nowPlaying && intent.nowPlaying.height) || 0;
  const entries = usable.map(({ candidate, entry }) => {
    const master = entry.kind === "hls-master" && entry.variants.length > 0;
    return {
      // A master can be played as-is: mpv picks the variant, and the cached
      // variant metadata caps it without a second network round trip.
      url: candidate.url,
      sourceUrl: candidate.url,
      kind: entry.kind || "stream",
      headers: (candidate && candidate.headers) || {},
      start: entry.live || currentTime <= 0 ? null : currentTime,
      hlsBitrate: master ? hlsBitrateCap(entry.variants, currentHeight, prefs.maxHeight) : 0,
      prepared: true,
    };
  });
  return {
    primary: entries[0],
    fallbacks: entries.slice(1),
    mpvOptions: {
      headers: entries[0].headers,
      start: entries[0].start,
      hlsBitrate: entries[0].hlsBitrate,
    },
    subs: [],
    audioFiles: [],
    reasons: [],
    probes: [],
    prepared: true,
  };
}

async function prepareIntent(intent = {}, _prefs = {}, options = {}) {
  const candidates = (Array.isArray(intent.candidates) ? intent.candidates : [])
    .filter((candidate) => candidate && typeof candidate.url === "string" && candidate.url)
    .slice(0, MAX_PREPARED);
  if (!candidates.length) return { ok: true, prepared: 0, skipped: true };
  const startedAt = Date.now();
  const budget = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : PREPARE_TIMEOUT_MS;
  const race = await (options.probeRace || probeRace)(candidates, {
    ...(options.probe ? { probe: options.probe } : {}),
    fetch: options.fetch,
    timeoutMs: budget,
    raceBudgetMs: budget,
  });
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const written = [];
  for (const result of race.results) {
    const entry = writePrepared(result, { ...options, now });
    if (entry) written.push(entry.verdict);
  }
  return {
    ok: true,
    prepared: written.length,
    playable: written.filter((verdict) => verdict === "playable").length,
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
  const result = await prepareIntent(validated.intent, validated.prefs, {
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
  const payload = JSON.stringify({ intent, prefs, allowLoopback: options.allowLoopback === true });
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
  writePrepared,
  readPrepared,
  isPreparedFresh,
  prunePrepared,
  hlsBitrateCap,
  planFromPrepared,
  prepareIntent,
  runPrepareWorkerFromArgv,
  spawnPrepareWorker,
};
