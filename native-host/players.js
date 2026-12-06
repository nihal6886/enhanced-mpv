"use strict";

// One player registry for every launch path. Before this file the host tracked
// a thin player in player.json, the legacy stack in mpv.pid and a planned child
// only in a local variable, so a window could outlive the session that owned it.
// Every launch now takes a file lock, retires the players it is not reusing, and
// records itself here; the pid/pipe pair is the only identity that matters.

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const { configDir, ensureDir } = require("./config");
const { isWindows } = require("./platform");

const REGISTRY_FILE = "players.json";
const MAX_LAUNCHES = 8;
const LOCK_STALE_MS = 15000;
const DEFAULT_LOCK_TIMEOUT_MS = 4000;
const DEFAULT_RETIRE_TIMEOUT_MS = 1500;
const RETIRE_POLL_MS = 50;

function registryPath(deps = {}) {
  return deps.registryFile || path.join(configDir(), REGISTRY_FILE);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeLaunch(raw) {
  if (!raw || typeof raw !== "object") return null;
  const pid = Number(raw.pid);
  const pipe = typeof raw.pipe === "string" ? raw.pipe : "";
  if (!Number.isInteger(pid) || pid <= 0 || !pipe) return null;
  const id = typeof raw.id === "string" && raw.id ? raw.id : pipe;
  return {
    id,
    pid,
    pipe,
    kind: typeof raw.kind === "string" ? raw.kind.slice(0, 20) : "thin",
    pageUrl: typeof raw.pageUrl === "string" ? raw.pageUrl.slice(0, 2000) : "",
    startedAt: typeof raw.startedAt === "string" ? raw.startedAt : "",
  };
}

function readRegistry(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    const launches = Array.isArray(raw && raw.launches) ? raw.launches : [];
    return { launches: launches.map(normalizeLaunch).filter(Boolean).slice(-MAX_LAUNCHES) };
  } catch {
    return { launches: [] };
  }
}

function writeRegistry(file, registry) {
  ensureDir(path.dirname(file));
  const tmp = file + ".tmp." + process.pid;
  const safe = { launches: (registry.launches || []).map(normalizeLaunch).filter(Boolean).slice(-MAX_LAUNCHES) };
  fs.writeFileSync(tmp, JSON.stringify(safe, null, 2), { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, file);
}

// A launch must never wait forever: a crashed host can leave its lock behind, so
// a stale lock is broken rather than respected.
async function withLock(file, fn, deps = {}) {
  const lockFile = file + ".lock";
  const timeoutMs = Number.isFinite(Number(deps.lockTimeoutMs))
    ? Math.max(0, Number(deps.lockTimeoutMs)) : DEFAULT_LOCK_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  let fd = null;
  while (fd === null) {
    try {
      fd = fs.openSync(lockFile, "wx");
    } catch (error) {
      if (error && error.code !== "EEXIST") throw error;
      let stale = false;
      try {
        const stat = fs.statSync(lockFile);
        stale = Date.now() - stat.mtimeMs > LOCK_STALE_MS;
      } catch {
        continue; // the lock disappeared between open and stat
      }
      if (stale || Date.now() >= deadline) {
        try { fs.unlinkSync(lockFile); } catch { /* someone else broke it */ }
        continue;
      }
      await sleep(25);
    }
  }
  try {
    try { fs.writeSync(fd, String(process.pid)); } catch { /* best effort */ }
    return await fn();
  } finally {
    try { fs.closeSync(fd); } catch { /* already closed */ }
    try { fs.unlinkSync(lockFile); } catch { /* already removed */ }
  }
}

function defaultAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return Boolean(error && error.code === "EPERM");
  }
}

function isLive(entry, deps = {}) {
  if (!entry || !entry.pipe) return false;
  const alive = deps.isProcessAlive || defaultAlive;
  if (!alive(entry.pid)) return false;
  if (typeof deps.processLooksLikeMpv === "function" && !deps.processLooksLikeMpv(entry.pid)) return false;
  return true;
}

function killPid(pid, deps = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  const sync = deps.spawnSync || spawnSync;
  try {
    if (isWindows()) {
      // /T takes the whole tree so a wrapper cannot leave the real mpv behind.
      sync("taskkill", ["/F", "/T", "/PID", String(pid)], { windowsHide: true, timeout: 3000 });
    } else {
      process.kill(pid, "SIGKILL");
    }
  } catch {
    // The process may already be gone.
  }
}

async function retireLaunch(entry, deps = {}) {
  if (!isLive(entry, deps)) return false;
  killPid(entry.pid, deps);
  const alive = deps.isProcessAlive || defaultAlive;
  const timeoutMs = Number.isFinite(Number(deps.retireTimeoutMs))
    ? Math.max(0, Number(deps.retireTimeoutMs)) : DEFAULT_RETIRE_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!alive(entry.pid)) return true;
    await sleep(RETIRE_POLL_MS);
  }
  return !alive(entry.pid);
}

// Drops dead records and retires every live player that is not kept.
async function retireAll(registry, deps = {}) {
  const keep = new Set(deps.keepIds || []);
  const kept = [];
  for (const entry of registry.launches) {
    if (keep.has(entry.id)) {
      kept.push(entry);
      continue;
    }
    if (isLive(entry, deps)) await retireLaunch(entry, deps);
  }
  registry.launches = kept;
  return registry;
}

function newestLive(registry, deps = {}) {
  const live = registry.launches.filter((entry) => isLive(entry, deps));
  if (!live.length) return null;
  return live.reduce((best, entry) =>
    (Date.parse(entry.startedAt) || 0) >= (Date.parse(best.startedAt) || 0) ? entry : best,
    live[0]);
}

// A pre-warmed, idling player is the only launch a click may reuse instead of
// spawning: its pipe is already up, so a loadfile over IPC skips the cold
// mpv start. Dead records and real launches are never handed back here.
function findStandby(registry, deps = {}) {
  const launches = registry && Array.isArray(registry.launches) ? registry.launches : [];
  const standbys = launches.filter((entry) => entry.kind === "standby" && isLive(entry, deps));
  if (!standbys.length) return null;
  return standbys.reduce((best, entry) =>
    (Date.parse(entry.startedAt) || 0) >= (Date.parse(best.startedAt) || 0) ? entry : best,
    standbys[0]);
}

function recordLaunch(registry, launch) {
  const clean = normalizeLaunch(launch);
  if (!clean) return null;
  registry.launches = registry.launches.filter((entry) => entry.id !== clean.id);
  registry.launches.push(clean);
  if (registry.launches.length > MAX_LAUNCHES) {
    registry.launches = registry.launches.slice(-MAX_LAUNCHES);
  }
  return clean;
}

function updateLaunch(registry, id, patch = {}) {
  const index = registry.launches.findIndex((entry) => entry.id === id);
  if (index === -1) return null;
  registry.launches[index] = { ...registry.launches[index], ...patch, id };
  return registry.launches[index];
}

function removeLaunch(registry, id) {
  registry.launches = registry.launches.filter((entry) => entry.id !== id);
  return registry;
}

// Synchronous best effort for process exit: the host cannot await a taskkill.
function killOnExit(file, pid) {
  try {
    const registry = readRegistry(file);
    const entry = registry.launches.find((item) => item.pid === pid);
    if (entry) killPid(entry.pid);
  } catch {
    // Never let cleanup throw during exit.
  }
}

module.exports = {
  REGISTRY_FILE,
  registryPath,
  readRegistry,
  writeRegistry,
  withLock,
  isLive,
  killPid,
  retireLaunch,
  retireAll,
  newestLive,
  findStandby,
  recordLaunch,
  updateLaunch,
  removeLaunch,
  killOnExit,
};
