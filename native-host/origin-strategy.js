"use strict";

// Per-origin multi-armed bandit memory. The store only ever contains a
// canonical hostname, an arm name and two numbers per arm: no URL path, query,
// token or header value can reach this file. A missing or corrupt file is the
// same as an empty memory, and a write failure never fails a launch.

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { configDir, ensureDir } = require("./config");

const STORE_FILE = "origin-strategies.json";
// v2 added an archetype bucket (cdn|player) so a hostname with no history can
// start from what was learned about its CDN/player shape. v3 decays pre-fix v2
// host/archetype stats by 0.25x so stale silent-audio penalties fade cleanly
// while v1 stores still migrate intact.
const STORE_VERSION = 3;
const V2_PENALTY_DECAY = 0.25;
const MAX_HOSTS = 256;
const MAX_ARCHETYPES = 64;
const GAMMA = 0.9;
const EXPLORATION = 0.65;
const ARCHETYPE_PRIOR_STRENGTH = 2.0;
const COLD_START_PULLS = 3;
const SITE_MEMORY_MIN = -10;
const SITE_MEMORY_MAX = 20;
const ROUND_DIGITS = 6;
const MAX_HOSTNAME_LENGTH = 253;

const ARMS = Object.freeze([
  "synthesized-master",
  "ipc-audio-add",
  "direct-primary",
  "ytdl-page-rung",
]);
const ARM_SET = new Set(ARMS);

function storePath() {
  return path.join(configDir(), STORE_FILE);
}

function round(value) {
  const factor = 10 ** ROUND_DIGITS;
  return Math.round(Number(value) * factor) / factor;
}

// Accepts a bare hostname or any http(s) URL and keeps only the hostname. This
// is deliberately forgiving: an accidental URL at a call site still cannot put
// its path, query or credentials on disk.
function normalizeHostname(value) {
  const raw = String(value == null ? "" : value).trim().toLowerCase();
  if (!raw || raw.length > 2048) return "";
  let hostname = raw;
  try {
    if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) {
      const parsed = new URL(raw);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
      hostname = parsed.hostname;
    } else if (/[/?#@]/.test(raw) || raw.includes(":")) {
      hostname = new URL("https://" + raw).hostname;
    }
  } catch {
    return "";
  }
  hostname = String(hostname || "").replace(/\.$/, "");
  if (!hostname || hostname.length > MAX_HOSTNAME_LENGTH) return "";
  if (hostname.startsWith("[") && hostname.endsWith("]")) {
    return /^[0-9a-f:.]+$/.test(hostname.slice(1, -1)) ? hostname : "";
  }
  return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/.test(hostname)
    ? hostname
    : "";
}

function emptyStore() {
  return { version: STORE_VERSION, seq: 0, hosts: {}, archetypes: {} };
}

// A bucket key is `<cdn>|<player>`, each side a short canonical token. Anything
// that is not such a token is dropped, so a caller can never smuggle a hostname,
// path or query into the archetype bucket.
const ARCHETYPE_KEY_RE = /^[a-z0-9][a-z0-9._-]{0,60}\|[a-z0-9][a-z0-9._-]{0,60}$/;

function normalizeArchetypeKey(value) {
  const raw = String(value == null ? "" : value).trim().toLowerCase();
  return /^[a-z0-9][a-z0-9._-]{0,60}$/.test(raw) ? raw : "";
}

function archetypeKeyFor(context) {
  const source = context && typeof context === "object" ? context : {};
  const cdn = normalizeArchetypeKey(source.cdnArchetype);
  const player = normalizeArchetypeKey(source.playerArchetype);
  if (!cdn && !player) return "";
  return (cdn || "unknown") + "|" + (player || "unknown");
}

function sanitizeArmStats(raw) {
  const pulls = Number(raw && raw.pulls);
  const reward = Number(raw && raw.reward);
  if (!Number.isFinite(pulls) || pulls < 0) return null;
  if (!Number.isFinite(reward)) return null;
  return { pulls: round(Math.max(0, pulls)), reward: round(reward) };
}

function sanitizeHost(raw) {
  const node = { lastUsed: 0, observations: 0, arms: {} };
  const lastUsed = Number(raw && raw.lastUsed);
  if (Number.isFinite(lastUsed) && lastUsed > 0) node.lastUsed = Math.floor(lastUsed);
  // Raw launch count per host. Discounted pulls converge below 3, so the
  // cold-start decision cannot use them.
  const observations = Number(raw && raw.observations);
  if (Number.isFinite(observations) && observations > 0) node.observations = Math.floor(observations);
  const arms = raw && raw.arms && typeof raw.arms === "object" ? raw.arms : {};
  for (const arm of ARMS) {
    const stats = sanitizeArmStats(arms[arm]);
    if (stats) node.arms[arm] = stats;
  }
  return node;
}

// Oldest first. The store keeps at most MAX_HOSTS hostnames; a hand-edited or
// oversized file is trimmed on read as well.
function trimHosts(store) {
  const entries = Object.entries(store.hosts);
  if (entries.length <= MAX_HOSTS) return;
  entries.sort((a, b) => (Number(a[1].lastUsed) || 0) - (Number(b[1].lastUsed) || 0));
  const keep = new Set(entries.slice(entries.length - MAX_HOSTS).map(([hostname]) => hostname));
  for (const hostname of Object.keys(store.hosts)) {
    if (!keep.has(hostname)) delete store.hosts[hostname];
  }
}

function trimArchetypes(store) {
  const entries = Object.entries(store.archetypes || {});
  if (entries.length <= MAX_ARCHETYPES) return;
  entries.sort((a, b) => (Number(a[1].lastUsed) || 0) - (Number(b[1].lastUsed) || 0));
  const keep = new Set(entries.slice(entries.length - MAX_ARCHETYPES).map(([key]) => key));
  for (const key of Object.keys(store.archetypes)) {
    if (!keep.has(key)) delete store.archetypes[key];
  }
}

function decayNodeArms(node, factor) {
  if (!node || !node.arms || typeof node.arms !== "object") return;
  for (const arm of Object.keys(node.arms)) {
    const stats = node.arms[arm];
    if (!stats) continue;
    stats.pulls = round(Math.max(0, Number(stats.pulls) || 0) * factor);
    stats.reward = round((Number(stats.reward) || 0) * factor);
  }
}

function loadStore(file = storePath()) {
  let parsed = null;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return emptyStore();
  }
  if (!parsed || typeof parsed !== "object") return emptyStore();
  const store = emptyStore();
  const decayV2 = Number(parsed.version) === 2;
  const seq = Number(parsed.seq);
  if (Number.isFinite(seq) && seq > 0) store.seq = Math.floor(seq);
  const hosts = parsed.hosts && typeof parsed.hosts === "object" ? parsed.hosts : {};
  for (const [rawName, rawHost] of Object.entries(hosts)) {
    const hostname = normalizeHostname(rawName);
    // Only canonical hostnames are stored. Anything else in the file is
    // ignored instead of being trusted or rewritten.
    if (!hostname || hostname !== rawName) continue;
    const node = sanitizeHost(rawHost);
    if (decayV2) decayNodeArms(node, V2_PENALTY_DECAY);
    store.hosts[hostname] = node;
    if (node.lastUsed > store.seq) {
      store.seq = node.lastUsed;
    }
  }
  // v1 stores have no archetypes bucket; an invalid key is ignored rather than
  // trusted or rewritten.
  const archetypes = parsed.archetypes && typeof parsed.archetypes === "object" ? parsed.archetypes : {};
  for (const [rawKey, rawNode] of Object.entries(archetypes)) {
    if (!ARCHETYPE_KEY_RE.test(rawKey)) continue;
    const node = sanitizeHost(rawNode);
    if (decayV2) decayNodeArms(node, V2_PENALTY_DECAY);
    store.archetypes[rawKey] = node;
  }
  trimHosts(store);
  trimArchetypes(store);
  return store;
}

function saveStore(store, file = storePath()) {
  const dir = path.dirname(file);
  const tmp = file + ".tmp." + process.pid + "." + crypto.randomBytes(6).toString("hex");
  try {
    ensureDir(dir);
    fs.writeFileSync(tmp, JSON.stringify(store), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, file);
    return true;
  } catch {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {
      // best effort cleanup
    }
    return false;
  }
}

function touchHost(store, hostname) {
  store.seq += 1;
  let node = store.hosts[hostname];
  if (!node) {
    node = { lastUsed: store.seq, arms: {} };
    store.hosts[hostname] = node;
  } else {
    node.lastUsed = store.seq;
  }
  trimHosts(store);
  return node;
}

function touchArchetype(store, key) {
  const node = store.archetypes[key];
  if (!node) {
    store.archetypes[key] = { lastUsed: Date.now(), arms: {} };
  } else {
    node.lastUsed = Date.now();
  }
  trimArchetypes(store);
  return store.archetypes[key];
}

function totalPulls(node) {
  let total = 0;
  for (const arm of ARMS) {
    const pulls = Number(node && node.arms && node.arms[arm] && node.arms[arm].pulls);
    if (Number.isFinite(pulls) && pulls > 0) total += pulls;
  }
  return total;
}

function ucbScore(stats, total) {
  const pulls = Math.max(0, Number(stats && stats.pulls) || 0);
  const reward = Number(stats && stats.reward) || 0;
  return reward / (pulls + 1) +
    EXPLORATION * Math.sqrt(Math.log(total + 2) / (pulls + 1));
}

// Multi-objective reward: a frame, fast, with sound, on the first rung, at the
// requested resolution. Clamped to [-0.65, 1.15] so no single launch can
// dominate the discounted history.
function rewardFor(outcome = {}) {
  const firstFrame = outcome.firstFrame === true || outcome.firstFrame === 1;
  let reward = 0;
  if (firstFrame) {
    const rawMs = Number(outcome.firstFrameMs);
    const firstFrameMs = Number.isFinite(rawMs) && rawMs > 0 ? rawMs : 0;
    reward = 1 - 0.5 * Math.min(1, firstFrameMs / 4000);
  }
  if (outcome.audioOk === false) reward -= 0.45;
  const failovers = Number(outcome.failoverCount);
  if (Number.isFinite(failovers) && failovers > 0) reward -= 0.2;
  const targetHeight = Number(outcome.targetHeight);
  const actualHeight = Number(outcome.actualHeight);
  if (Number.isFinite(targetHeight) && targetHeight > 0 &&
      Number.isFinite(actualHeight) && actualHeight > 0) {
    reward += 0.15 * Math.min(1, actualHeight / targetHeight);
  }
  return round(Math.max(-0.65, Math.min(1.15, reward)));
}

// Rank only the arms that can actually be used for this origin. With no
// history every arm has the same UCB value, so the caller's order is kept.
// Cold-start blend: tau archetype observations weigh as much as the host's own
// pulls, so a brand-new hostname inherits what its CDN/player shape taught.
function blendedUcbScore(hostStats, archetypeStats, totalHostPulls) {
  const pulls = Math.max(0, Number(hostStats && hostStats.pulls) || 0);
  const reward = Number(hostStats && hostStats.reward) || 0;
  const archetypePulls = Math.max(0, Number(archetypeStats && archetypeStats.pulls) || 0);
  const archetypeMean = archetypePulls > 0
    ? (Number(archetypeStats && archetypeStats.reward) || 0) / archetypePulls
    : 0;
  const mean = (ARCHETYPE_PRIOR_STRENGTH * archetypeMean + reward) /
    (ARCHETYPE_PRIOR_STRENGTH + pulls);
  return mean + EXPLORATION * Math.sqrt(Math.log(totalHostPulls + 2) / (pulls + 1));
}

// Returns true when synthesized-master has net-negative reward on this host
// (or across its archetype during host cold-start), so stream-plan can stop
// pinning hls-synthesized to rung 0 and let rankArms() promote ipc-audio-add.
function hasSynthesizedFailureHistory(hostname, context) {
  const hostnameKey = normalizeHostname(hostname);
  if (!hostnameKey) return false;
  const store = loadStore();
  const node = store.hosts[hostnameKey];
  const hostArm = node && node.arms && node.arms["synthesized-master"];
  const hostPulls = Number(hostArm && hostArm.pulls) || 0;
  if (hostPulls > 0) {
    return (Number(hostArm.reward) || 0) / hostPulls < 0;
  }
  const archetypeKey = archetypeKeyFor(context);
  const archetypeNode = archetypeKey ? store.archetypes[archetypeKey] : null;
  const archArm = archetypeNode && archetypeNode.arms && archetypeNode.arms["synthesized-master"];
  const archPulls = Number(archArm && archArm.pulls) || 0;
  if (archPulls >= 1.5) {
    return (Number(archArm.reward) || 0) / archPulls < 0;
  }
  return false;
}

function rankArms(hostname, availableArms, context) {
  const hostnameKey = normalizeHostname(hostname);
  const available = (Array.isArray(availableArms) ? availableArms : ARMS)
    .map((arm) => String(arm || ""))
    .filter((arm, index, list) => ARM_SET.has(arm) && list.indexOf(arm) === index);
  if (!hostnameKey || available.length === 0) return available;
  const store = loadStore();
  const node = store.hosts[hostnameKey];
  const total = totalPulls(node);
  const archetypeKey = archetypeKeyFor(context);
  const archetypeNode = archetypeKey ? store.archetypes[archetypeKey] : null;
  const coldStart = (Number(node && node.observations) || 0) < COLD_START_PULLS;
  return available
    .map((arm, index) => ({
      arm,
      index,
      score: coldStart && archetypeNode
        ? blendedUcbScore(node && node.arms && node.arms[arm],
          archetypeNode.arms && archetypeNode.arms[arm], total)
        : ucbScore(node && node.arms && node.arms[arm], total),
    }))
    .sort((a, b) => (b.score - a.score) || (a.index - b.index))
    .map((item) => item.arm);
}

// Bounded host feedback for the extension's candidate scorer: an EMA of the
// discounted mean reward mapped onto the scorer's [-10, +20] site-memory band.
function siteMemoryScore(hostname) {
  const hostnameKey = normalizeHostname(hostname);
  if (!hostnameKey) return 0;
  const node = loadStore().hosts[hostnameKey];
  const pulls = totalPulls(node);
  if (!(pulls > 0)) return 0;
  let reward = 0;
  for (const arm of ARMS) reward += Number(node.arms[arm] && node.arms[arm].reward) || 0;
  const mean = Math.max(-1.15, Math.min(1.15, reward / pulls));
  const scaled = round(mean * (SITE_MEMORY_MAX / 1.15));
  return Math.max(SITE_MEMORY_MIN, Math.min(SITE_MEMORY_MAX, scaled));
}

// Discount every arm's history before adding this outcome, so a CDN that was
// fixed (or broken) recently outweighs its older record without ever throwing
// the history away. Pulls converge to 1 / (1 - GAMMA) = 10 per arm.
function recordOutcome(hostname, arm, outcome = {}) {
  const hostnameKey = normalizeHostname(hostname);
  const armKey = String(arm || "");
  if (!hostnameKey || !ARM_SET.has(armKey)) return null;
  const store = loadStore();
  const node = touchHost(store, hostnameKey);
  node.observations = (Number(node.observations) || 0) + 1;
  for (const key of Object.keys(node.arms)) {
    const stats = node.arms[key];
    stats.pulls = round(stats.pulls * GAMMA);
    stats.reward = round(stats.reward * GAMMA);
  }
  const stats = node.arms[armKey] || { pulls: 0, reward: 0 };
  const reward = rewardFor(outcome);
  stats.pulls = round(stats.pulls + 1);
  stats.reward = round(stats.reward + reward);
  node.arms[armKey] = stats;
  // The same outcome also teaches the (cdn|player) archetype bucket. The
  // context comes from the outcome itself, never from the URL.
  const archetypeKey = archetypeKeyFor(outcome);
  if (archetypeKey) {
    const archetypeNode = touchArchetype(store, archetypeKey);
    for (const key of Object.keys(archetypeNode.arms)) {
      const arm = archetypeNode.arms[key];
      arm.pulls = round(arm.pulls * GAMMA);
      arm.reward = round(arm.reward * GAMMA);
    }
    const archetypeStats = archetypeNode.arms[armKey] || { pulls: 0, reward: 0 };
    archetypeStats.pulls = round(archetypeStats.pulls + 1);
    archetypeStats.reward = round(archetypeStats.reward + reward);
    archetypeNode.arms[armKey] = archetypeStats;
  }
  const saved = saveStore(store);
  return {
    hostname: hostnameKey,
    arm: armKey,
    reward,
    pulls: stats.pulls,
    rewardSum: stats.reward,
    ucb: round(ucbScore(stats, totalPulls(node))),
    saved,
  };
}

function armForEntry(entry) {
  if (!entry || typeof entry !== "object") return "";
  const kind = String(entry.kind || "").toLowerCase();
  if (kind === "hls-synthesized" || kind === "hls-prepared") return "synthesized-master";
  if (kind === "page" || entry.type === "page") return "ytdl-page-rung";
  if ((kind === "hls-media" || kind === "hls-video-only") &&
      Array.isArray(entry.audioFiles) && entry.audioFiles.length > 0) {
    return "ipc-audio-add";
  }
  return "direct-primary";
}

function hostnameForEntry(entry) {
  if (!entry || typeof entry !== "object") return "";
  for (const value of [entry.effectiveUrl, entry.sourceUrl, entry.url]) {
    if (typeof value !== "string" || !value) continue;
    // Local synthesized masters live in the temp dir; their CDN identity is in
    // effectiveUrl/sourceUrl, not the file path.
    if (/^(?:file:|[a-z]:[\\/]|\/)/i.test(value)) continue;
    const hostname = normalizeHostname(value);
    if (hostname) return hostname;
  }
  return "";
}

function hostnameForPlan(plan) {
  if (!plan || typeof plan !== "object") return "";
  const entries = [plan.primary, ...(Array.isArray(plan.fallbacks) ? plan.fallbacks : [])];
  for (const entry of entries) {
    const hostname = hostnameForEntry(entry);
    if (hostname) return hostname;
  }
  return "";
}

module.exports = {
  ARMS,
  GAMMA,
  EXPLORATION,
  MAX_HOSTS,
  MAX_ARCHETYPES,
  STORE_VERSION,
  ARCHETYPE_PRIOR_STRENGTH,
  storePath,
  loadStore,
  normalizeHostname,
  normalizeArchetypeKey,
  archetypeKeyFor,
  rewardFor,
  hasSynthesizedFailureHistory,
  rankArms,
  siteMemoryScore,
  recordOutcome,
  armForEntry,
  hostnameForEntry,
  hostnameForPlan,
};
