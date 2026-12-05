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
const STORE_VERSION = 1;
const MAX_HOSTS = 256;
const GAMMA = 0.9;
const EXPLORATION = 0.65;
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
  return { version: STORE_VERSION, seq: 0, hosts: {} };
}

function sanitizeArmStats(raw) {
  const pulls = Number(raw && raw.pulls);
  const reward = Number(raw && raw.reward);
  if (!Number.isFinite(pulls) || pulls < 0) return null;
  if (!Number.isFinite(reward)) return null;
  return { pulls: round(Math.max(0, pulls)), reward: round(reward) };
}

function sanitizeHost(raw) {
  const node = { lastUsed: 0, arms: {} };
  const lastUsed = Number(raw && raw.lastUsed);
  if (Number.isFinite(lastUsed) && lastUsed > 0) node.lastUsed = Math.floor(lastUsed);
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

function loadStore(file = storePath()) {
  let parsed = null;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return emptyStore();
  }
  if (!parsed || typeof parsed !== "object") return emptyStore();
  const store = emptyStore();
  const seq = Number(parsed.seq);
  if (Number.isFinite(seq) && seq > 0) store.seq = Math.floor(seq);
  const hosts = parsed.hosts && typeof parsed.hosts === "object" ? parsed.hosts : {};
  for (const [rawName, rawHost] of Object.entries(hosts)) {
    const hostname = normalizeHostname(rawName);
    // Only canonical hostnames are stored. Anything else in the file is
    // ignored instead of being trusted or rewritten.
    if (!hostname || hostname !== rawName) continue;
    store.hosts[hostname] = sanitizeHost(rawHost);
    if (store.hosts[hostname].lastUsed > store.seq) {
      store.seq = store.hosts[hostname].lastUsed;
    }
  }
  trimHosts(store);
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

function rewardFor(outcome = {}) {
  const firstFrame = outcome.firstFrame === true || outcome.firstFrame === 1;
  let reward = 0;
  if (firstFrame) {
    const rawMs = Number(outcome.firstFrameMs);
    const firstFrameMs = Number.isFinite(rawMs) && rawMs > 0 ? rawMs : 0;
    reward = 1 - 0.5 * Math.min(1, firstFrameMs / 4000);
  }
  if (outcome.audioOk === false) reward -= 0.4;
  return round(Math.max(-0.4, Math.min(1, reward)));
}

// Rank only the arms that can actually be used for this origin. With no
// history every arm has the same UCB value, so the caller's order is kept.
function rankArms(hostname, availableArms) {
  const hostnameKey = normalizeHostname(hostname);
  const available = (Array.isArray(availableArms) ? availableArms : ARMS)
    .map((arm) => String(arm || ""))
    .filter((arm, index, list) => ARM_SET.has(arm) && list.indexOf(arm) === index);
  if (!hostnameKey || available.length === 0) return available;
  const store = loadStore();
  const node = store.hosts[hostnameKey];
  const total = totalPulls(node);
  return available
    .map((arm, index) => ({
      arm,
      index,
      score: ucbScore(node && node.arms && node.arms[arm], total),
    }))
    .sort((a, b) => (b.score - a.score) || (a.index - b.index))
    .map((item) => item.arm);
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
  storePath,
  normalizeHostname,
  rewardFor,
  rankArms,
  recordOutcome,
  armForEntry,
  hostnameForEntry,
  hostnameForPlan,
};
