"use strict";

// Real framed stdio driver for the native host (WP-01). The smoke case sends
// getConfig with a fragmented prefix followed by a coalesced parseFilename
// frame; disconnect sends two prefix bytes and then EOF. Both cases own the
// child, drain stderr without echoing it, and require exit 0 within 3 s of
// stdin EOF with no additional frames. Unit tests inject a fake spawnHost so
// no real process is ever spawned there.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

let isolation = null;
let protocol = null;

function ensureIsolation() {
  if (isolation) return isolation;
  const owned = [];
  if (!process.env.ENHANCED_MPV_CONFIG_DIR) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "empv-bridge-config-"));
    process.env.ENHANCED_MPV_CONFIG_DIR = dir;
    owned.push(dir);
  }
  if (!process.env.ENHANCED_MPV_CACHE_DIR) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "empv-bridge-cache-"));
    process.env.ENHANCED_MPV_CACHE_DIR = dir;
    owned.push(dir);
  }
  // Host modules are required only after both isolation variables are set.
  protocol = require("../../native-host/protocol");
  isolation = { owned };
  return isolation;
}

function cleanupIsolation() {
  if (!isolation) return;
  for (const dir of isolation.owned) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // best effort
    }
  }
  isolation = null;
}

// Injected-resolver adapter for the lease fixture: a real framed bridge-port
// lifecycle in a child process, with the resolver substituted in-process
// (never an environment bypass against the production host).
function defaultLeaseSpawnHost() {
  ensureIsolation();
  const portPath = JSON.stringify(path.join(__dirname, "../../native-host/bridge-port.js"));
  const protocolPath = JSON.stringify(path.join(__dirname, "../../native-host/protocol.js"));
  const script = [
    "const { createBridgePort } = require(" + portPath + ");",
    "const { createFramer, encodeMessage } = require(" + protocolPath + ");",
    "let resolveCalls = 0;",
    "let activeResolvers = 0;",
    "const write = (obj) => process.stdout.write(encodeMessage(obj));",
    "const port = createBridgePort({ send: write, close: () => {}, now: Date.now,",
    "  resolvePage: async () => { resolveCalls++; activeResolvers++;",
    "    try { await new Promise((r) => setTimeout(r, 30));",
    "      return { videoUrl: 'https://cdn.example.test/v.mp4', audioUrl: null, headers: {},",
    "        audioHeaders: {}, subtitles: [], expiresAtMs: Date.now() + 60000 }; }",
    "    finally { activeResolvers--; } } });",
    "const framer = createFramer(async (msg) => {",
    "  if (msg && msg.action === 'countResolve') { write({ count: resolveCalls }); return; }",
    "  if (msg && msg.action === 'takeWarm') {",
    "    const taken = await port.takeWarm({ pageUrl: msg.pageUrl, selectedAudioTrack: null,",
    "      height: 0, holderId: msg.holderId == null ? 'shared' : String(msg.holderId) }, 1000);",
    "    write({ claimId: msg.requestId, claimState: taken.state,",
    "      claimCode: taken.code || null, hasEntry: Boolean(taken.entry && taken.entry.videoUrl) });",
    "    return; }",
    "  await port.receive(msg);",
    "});",
    "process.stdin.on('data', (chunk) => framer.push(chunk));",
    "process.stdin.on('end', () => { port.dispose();",
    "  write({ resolversOwned: activeResolvers }); process.exit(0); });",
  ].join("\n");
  return spawn(process.execPath, ["-e", script], {
    env: {
      ...process.env,
      ENHANCED_MPV_CONFIG_DIR: process.env.ENHANCED_MPV_CONFIG_DIR,
      ENHANCED_MPV_CACHE_DIR: process.env.ENHANCED_MPV_CACHE_DIR,
    },
    windowsHide: true,
    shell: false,
    stdio: ["pipe", "pipe", "pipe"],
  });
}

// Injected launchThin adapter for the reuse fixture (WP-14): a real framed
// child driving production launchThin against a fresh temp registry and a
// locally generated MP4, reporting pid/pipe for each launch step.
function defaultReuseSpawnHost() {
  ensureIsolation();
  const indexPath = JSON.stringify(path.join(__dirname, "../../native-host/index.js"));
  const playersPath = JSON.stringify(path.join(__dirname, "../../native-host/players.js"));
  const launcherPath = JSON.stringify(path.join(__dirname, "../../native-host/mpv-launcher.js"));
  const protocolPath = JSON.stringify(path.join(__dirname, "../../native-host/protocol.js"));
  const script = [
    "const { launchThin } = require(" + indexPath + ");",
    "const players = require(" + playersPath + ");",
    "const { sendIpc } = require(" + launcherPath + ");",
    "const { encodeMessage } = require(" + protocolPath + ");",
    "const write = (obj) => process.stdout.write(encodeMessage(obj));",
    "const sleep = (ms) => new Promise((r) => setTimeout(r, ms));",
    "const registryFile = players.registryPath({});",
    "const base = process.env.EMP_REUSE_MP4;",
    "const deps = { registryFile };",
    "async function waitIpc(pipe) { const end = Date.now() + 15000;",
    "  while (Date.now() < end) { try { const r = await sendIpc(['get_property', 'pid'], pipe, 400);",
    "    if (r && r.error === 'success') return true; } catch {} await sleep(150); } return false; }",
    "async function main() {",
    "  const r1 = await launchThin({ action: 'launch', mode: 'play', url: base + '?launch=1' }, deps);",
    "  write({ step: 'launch1', ok: r1.ok === true, pid: r1.pid || null, pipe: r1.ipcPipe || null, reused: r1.reused === true });",
    "  if (!r1.ipcPipe || !(await waitIpc(r1.ipcPipe))) throw new Error('first player pipe never answered');",
    "  const r2 = await launchThin({ action: 'launch', mode: 'play', url: base + '?launch=2' }, deps);",
    "  write({ step: 'launch2', ok: r2.ok === true, pid: r2.pid || null, pipe: r2.ipcPipe || null, reused: r2.reused === true });",
    "  const beforeReply = await sendIpc(['get_property', 'playlist-count'], r1.ipcPipe, 500).catch(() => null);",
    "  const r3 = await launchThin({ action: 'launch', mode: 'queue', url: base + '?queue=1' }, deps);",
    "  write({ step: 'launch3', ok: r3.ok === true, pid: r3.pid || null, pipe: r3.ipcPipe || null, reused: r3.reused === true, queued: r3.queued === true });",
    "  await sleep(1000);",
    "  const afterReply = await sendIpc(['get_property', 'playlist-count'], r1.ipcPipe, 500).catch(() => null);",
    "  write({ step: 'counts', before: beforeReply ? Number(beforeReply.data) : null, after: afterReply ? Number(afterReply.data) : null });",
    "  await sendIpc(['quit'], r1.ipcPipe, 500).catch(() => {});",
    "  for (let i = 0; i < 50; i++) { try { process.kill(r1.pid, 0); } catch { break; } await sleep(100); }",
    "  const r4 = await launchThin({ action: 'launch', mode: 'play', url: base + '?launch=3' }, deps);",
    "  write({ step: 'launch4', ok: r4.ok === true, pid: r4.pid || null, pipe: r4.ipcPipe || null, reused: r4.reused === true });",
    "  const registry = players.readRegistry(registryFile);",
    "  write({ step: 'registry', pids: (registry.launches || []).map((l) => l.pid), pipes: (registry.launches || []).map((l) => l.pipe) });",
    "  if (r4.ipcPipe) { await waitIpc(r4.ipcPipe); await sendIpc(['quit'], r4.ipcPipe, 500).catch(() => {}); }",
    "  process.exit(0); }",
    "main().catch((err) => { write({ step: 'error', message: String((err && err.message) || err) }); process.exit(1); });",
  ].join("\n");
  return spawn(process.execPath, ["-e", script], {
    env: {
      ...process.env,
      ENHANCED_MPV_CONFIG_DIR: process.env.ENHANCED_MPV_CONFIG_DIR,
      ENHANCED_MPV_CACHE_DIR: process.env.ENHANCED_MPV_CACHE_DIR,
      EMP_REUSE_MP4: process.env.EMP_REUSE_MP4 || "",
    },
    windowsHide: true,
    shell: false,
    stdio: ["pipe", "pipe", "pipe"],
  });
}

// Injected prime adapter for the WP-17 fixture: a real framed child that
// primes one idle player through production startPrimePlayer, then claims
// it with a negotiated handoff launchPlanned against the fixture MP4.
function defaultPrimeSpawnHost() {
  ensureIsolation();
  const indexPath = JSON.stringify(path.join(__dirname, "../../native-host/index.js"));
  const launcherPath = JSON.stringify(path.join(__dirname, "../../native-host/mpv-launcher.js"));
  const protocolPath = JSON.stringify(path.join(__dirname, "../../native-host/protocol.js"));
  const mpvConfig = JSON.stringify(path.join(__dirname, "../../mpv-config"));
  const script = [
    "const { launchPlanned, startPrimePlayer, getPrimeHandle } = require(" + indexPath + ");",
    "const { sendIpc } = require(" + launcherPath + ");",
    "const { encodeMessage } = require(" + protocolPath + ");",
    "const write = (obj) => process.stdout.write(encodeMessage(obj));",
    "const sleep = (ms) => new Promise((r) => setTimeout(r, ms));",
    "const base = process.env.EMP_PRIME_MP4;",
    "async function main() {",
    "  const initial = await startPrimePlayer({ config: { keepWarm: true, mpvConfigDir: " + mpvConfig + " } });",
    "  const deadline = Date.now() + 10000;",
    "  let handle = getPrimeHandle();",
    "  while (Date.now() < deadline && (!handle || handle.state !== 'idle')) { await sleep(100); handle = getPrimeHandle(); }",
    "  if (!handle || handle.state !== 'idle') throw new Error('prime never idled');",
    "  const primePid = handle.pid; const primePipe = handle.pipe;",
    "  write({ step: 'prime', state: initial, idle: true, pid: primePid, pipe: primePipe });",
    "  let firstFrame = false; let startedPid = null;",
    "  const pending = launchPlanned({",
    "    action: 'launchHandoff', bridge: { version: 2, attemptId: 'prime-fix-1' }, handoffSource: base,",
    "    intent: { pageUrl: 'http://127.0.0.1:9000/watch', currentTime: 0, candidates: [{ url: base, kind: 'mp4', frameId: 0 }] },",
    "  }, (e) => { if (e.event === 'started') startedPid = e.pid || null; if (e.event === 'first-frame') firstFrame = true; },",
    "  { allowLoopback: true, config: { keepWarm: true, pageRung: false } });",
    "  const end = Date.now() + 12000;",
    "  while (Date.now() < end && !firstFrame) await sleep(100);",
    "  const pidReply = await sendIpc(['get_property', 'pid'], primePipe, 600).catch(() => null);",
    "  const playingPid = pidReply && pidReply.error === 'success' ? Number(pidReply.data) : null;",
    "  write({ step: 'playing', firstFrame, startedPid, playingPid, primePid });",
    "  await sendIpc(['quit'], primePipe, 600).catch(() => {});",
    "  const result = await pending;",
    "  write({ step: 'done', ok: result.ok === true, code: result.code || null });",
    "  process.exit(0); }",
    "main().catch((err) => { write({ step: 'error', message: String((err && err.message) || err) }); process.exit(1); });",
  ].join("\n");
  return spawn(process.execPath, ["-e", script], {
    env: {
      ...process.env,
      ENHANCED_MPV_CONFIG_DIR: process.env.ENHANCED_MPV_CONFIG_DIR,
      ENHANCED_MPV_CACHE_DIR: process.env.ENHANCED_MPV_CACHE_DIR,
      EMP_PRIME_MP4: process.env.EMP_PRIME_MP4 || "",
    },
    windowsHide: true,
    shell: false,
    stdio: ["pipe", "pipe", "pipe"],
  });
}

// Injected state adapter for the WP-18 fixture: a real framed child driving
// production launchPlanned against the fixture MP4, reporting the observed
// bridge-state sequence and paused-heartbeat stability.
function defaultStateSpawnHost() {
  ensureIsolation();
  const indexPath = JSON.stringify(path.join(__dirname, "../../native-host/index.js"));
  const launcherPath = JSON.stringify(path.join(__dirname, "../../native-host/mpv-launcher.js"));
  const protocolPath = JSON.stringify(path.join(__dirname, "../../native-host/protocol.js"));
  const playersPath = JSON.stringify(path.join(__dirname, "../../native-host/players.js"));
  const mpvConfig = JSON.stringify(path.join(__dirname, "../../mpv-config"));
  const script = [
    "const { launchPlanned } = require(" + indexPath + ");",
    "const { sendIpc } = require(" + launcherPath + ");",
    "const { encodeMessage } = require(" + protocolPath + ");",
    "const players = require(" + playersPath + ");",
    "const write = (obj) => process.stdout.write(encodeMessage(obj));",
    "const sleep = (ms) => new Promise((r) => setTimeout(r, ms));",
    "const base = process.env.EMP_STATE_MP4;",
    "async function main() {",
    "  const states = [];",
    "  const pending = launchPlanned({",
    "    action: 'launchHandoff', bridge: { version: 2, attemptId: 'state-fix-1' }, handoffSource: base,",
    "    intent: { pageUrl: 'http://127.0.0.1:9000/watch', currentTime: 0, candidates: [{ url: base, kind: 'mp4', frameId: 0 }] },",
    "  }, (e) => { if (e.event === 'bridge-state' && e.state) states.push(e.state); },",
    "  { allowLoopback: true, config: { keepWarm: false, pageRung: false }, extraMpvArgs: ['--config-dir=' + " + mpvConfig + "] });",
    "  const registryFile = players.registryPath({});",
    "  async function plannedPipe() {",
    "    const end = Date.now() + 10000;",
    "    while (Date.now() < end) {",
    "      const live = players.newestLive(players.readRegistry(registryFile));",
    "      if (live && live.pipe) return live.pipe;",
    "      await sleep(100); }",
    "    return null; }",
    "  const pipe = await plannedPipe();",
    "  if (!pipe) throw new Error('planned pipe never registered');",
    "  const end = Date.now() + 10000;",
    "  const positioned = () => states.map((s) => s.position).filter((p) => Number.isFinite(p));",
    "  while (Date.now() < end) {",
    "    const ps = positioned();",
    "    if (ps.length >= 2 && ps[ps.length - 1] > ps[0]) break;",
    "    await sleep(100); }",
    "  await sendIpc(['set_property', 'pause', true], pipe, 600).catch(() => {});",
    "  const pauseEnd = Date.now() + 8000;",
    "  let pausedSnaps = []; let pausedStable = false;",
    "  while (Date.now() < pauseEnd) {",
    "    pausedSnaps = states.filter((s) => s.paused === true);",
    "    if (pausedSnaps.length >= 2) {",
    "      const a = pausedSnaps[pausedSnaps.length - 2]; const b = pausedSnaps[pausedSnaps.length - 1];",
    "      if (b.seq > a.seq && b.position === a.position) { pausedStable = true; break; } }",
    "    await sleep(100); }",
    "  await sendIpc(['quit'], pipe, 600).catch(() => {});",
    "  const result = await pending;",
    "  const atDone = states.length;",
    "  await sleep(600);",
    "  write({ step: 'state', ok: result.ok === true, seqs: states.map((s) => s.seq),",
    "    revisions: states.map((s) => s.revision), positions: positioned(),",
    "    pausedStable, pausedCount: pausedSnaps.length, eventsAfterDone: states.length - atDone });",
    "  process.exit(0); }",
    "main().catch((err) => { write({ step: 'error', message: String((err && err.message) || err) }); process.exit(1); });",
  ].join("\n");
  return spawn(process.execPath, ["-e", script], {
    env: {
      ...process.env,
      ENHANCED_MPV_CONFIG_DIR: process.env.ENHANCED_MPV_CONFIG_DIR,
      ENHANCED_MPV_CACHE_DIR: process.env.ENHANCED_MPV_CACHE_DIR,
      EMP_STATE_MP4: process.env.EMP_STATE_MP4 || "",
    },
    windowsHide: true,
    shell: false,
    stdio: ["pipe", "pipe", "pipe"],
  });
}

// Injected controls adapter for the WP-19 fixture: a real framed child
// driving production launchPlanned + player-control against the fixture
// MP4, reading every applied property back over IPC.
function defaultControlsSpawnHost() {
  ensureIsolation();
  const indexPath = JSON.stringify(path.join(__dirname, "../../native-host/index.js"));
  const launcherPath = JSON.stringify(path.join(__dirname, "../../native-host/mpv-launcher.js"));
  const protocolPath = JSON.stringify(path.join(__dirname, "../../native-host/protocol.js"));
  const playersPath = JSON.stringify(path.join(__dirname, "../../native-host/players.js"));
  const mpvConfig = JSON.stringify(path.join(__dirname, "../../mpv-config"));
  const script = [
    "const { launchPlanned, getActiveControls } = require(" + indexPath + ");",
    "const { sendIpc } = require(" + launcherPath + ");",
    "const { encodeMessage } = require(" + protocolPath + ");",
    "const players = require(" + playersPath + ");",
    "const write = (obj) => process.stdout.write(encodeMessage(obj));",
    "const sleep = (ms) => new Promise((r) => setTimeout(r, ms));",
    "const base = process.env.EMP_CONTROLS_MP4;",
    "async function main() {",
    "  let lastState = null;",
    "  const pending = launchPlanned({",
    "    action: 'launchHandoff', bridge: { version: 2, attemptId: 'ctl-fix-1' }, handoffSource: base,",
    "    intent: { pageUrl: 'http://127.0.0.1:9000/watch', currentTime: 0, candidates: [{ url: base, kind: 'mp4', frameId: 0 }] },",
    "  }, (e) => { if (e.event === 'bridge-state' && e.state) lastState = e.state; },",
    "  { allowLoopback: true, config: { keepWarm: false, pageRung: false }, extraMpvArgs: ['--config-dir=' + " + mpvConfig + "] });",
    "  const registryFile = players.registryPath({});",
    "  let pipe = null; const pipeEnd = Date.now() + 10000;",
    "  while (Date.now() < pipeEnd && !pipe) {",
    "    const live = players.newestLive(players.readRegistry(registryFile));",
    "    if (live && live.pipe) pipe = live.pipe; else await sleep(100); }",
    "  if (!pipe) throw new Error('planned pipe never registered');",
    "  const readyEnd = Date.now() + 10000;",
    "  while (Date.now() < readyEnd && !(getActiveControls() && lastState && lastState.phase === 'playing')) await sleep(100);",
    "  const controls = getActiveControls();",
    "  if (!controls) throw new Error('controls never became active');",
    "  const results = []; let seq = 0;",
    "  async function applyAndRead(op, value, prop) {",
    "    seq++;",
    "    const baseState = lastState || {};",
    "    const result = await controls.apply({ requestId: 'ctl-' + seq, revision: baseState.revision ?? 0,",
    "      epoch: baseState.epoch ?? 1, attemptId: baseState.attemptId, op, value });",
    "    const rb = await sendIpc(['get_property', prop], pipe, 600).catch(() => null);",
    "    results.push({ op, ok: result.ok === true, code: result.code,",
    "      observed: rb && rb.error === 'success' ? rb.data : null });",
    "    await sleep(150); }",
    "  await applyAndRead('pause', true, 'pause');",
    "  await applyAndRead('position', 3, 'time-pos');",
    "  await applyAndRead('rate', 1.25, 'speed');",
    "  await applyAndRead('volume', 0.5, 'volume');",
    "  await applyAndRead('mute', true, 'mute');",
    "  await applyAndRead('pause', false, 'pause');",
    "  await sendIpc(['quit'], pipe, 600).catch(() => {});",
    "  const result = await pending;",
    "  write({ step: 'controls', ok: result.ok === true, results });",
    "  process.exit(0); }",
    "main().catch((err) => { write({ step: 'error', message: String((err && err.message) || err) }); process.exit(1); });",
  ].join("\n");
  return spawn(process.execPath, ["-e", script], {
    env: {
      ...process.env,
      ENHANCED_MPV_CONFIG_DIR: process.env.ENHANCED_MPV_CONFIG_DIR,
      ENHANCED_MPV_CACHE_DIR: process.env.ENHANCED_MPV_CACHE_DIR,
      EMP_CONTROLS_MP4: process.env.EMP_CONTROLS_MP4 || "",
    },
    windowsHide: true,
    shell: false,
    stdio: ["pipe", "pipe", "pipe"],
  });
}

// Injected tracks adapter for the WP-20 fixture: generates a two-audio-
// language MP4 with an embedded subtitle, serves it on loopback, then drives
// production controls against the real player.
function defaultTracksSpawnHost() {
  ensureIsolation();
  const indexPath = JSON.stringify(path.join(__dirname, "../../native-host/index.js"));
  const launcherPath = JSON.stringify(path.join(__dirname, "../../native-host/mpv-launcher.js"));
  const protocolPath = JSON.stringify(path.join(__dirname, "../../native-host/protocol.js"));
  const playersPath = JSON.stringify(path.join(__dirname, "../../native-host/players.js"));
  const mpvConfig = JSON.stringify(path.join(__dirname, "../../mpv-config"));
  const script = [
    "const fs = require('fs'); const os = require('os'); const path = require('path');",
    "const http = require('http'); const { spawnSync } = require('child_process');",
    "const { launchPlanned, getActiveControls } = require(" + indexPath + ");",
    "const { sendIpc } = require(" + launcherPath + ");",
    "const { encodeMessage } = require(" + protocolPath + ");",
    "const players = require(" + playersPath + ");",
    "const write = (obj) => process.stdout.write(encodeMessage(obj));",
    "const sleep = (ms) => new Promise((r) => setTimeout(r, ms));",
    "async function main() {",
    "  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'empv-tracks-'));",
    "  const srt = path.join(dir, 'subs.srt');",
    "  fs.writeFileSync(srt, '1\\n00:00:00,500 --> 00:00:02,000\\nHello tracks\\n\\n2\\n00:00:03,000 --> 00:00:05,000\\nSecond line\\n');",
    "  const mp4 = path.join(dir, 'two-audio.mp4');",
    "  const gen = spawnSync('ffmpeg', ['-hide_banner','-loglevel','error','-y',",
    "    '-f','lavfi','-i','testsrc2=size=320x180:rate=30',",
    "    '-f','lavfi','-i','sine=frequency=880:sample_rate=48000',",
    "    '-f','lavfi','-i','sine=frequency=660:sample_rate=48000',",
    "    '-i', srt, '-t','6','-map','0:v','-map','1:a','-map','2:a','-map','3:s',",
    "    '-c:v','libx264','-pix_fmt','yuv420p','-c:a','aac','-c:s','mov_text',",
    "    '-metadata:s:a:0','language=eng','-metadata:s:a:1','language=spa',",
    "    '-metadata:s:s:0','language=eng', mp4], { encoding: 'utf8', timeout: 60000 });",
    "  if (gen.status !== 0) throw new Error('ffmpeg generate failed: ' + String(gen.stderr || '').slice(0, 200));",
    "  const server = http.createServer((req, res) => {",
    "    const data = fs.readFileSync(mp4);",
    "    const m = /^bytes=(\\d*)-(\\d*)$/.exec(req.headers.range || '');",
    "    if (!m) { res.writeHead(200, {'content-type':'video/mp4','content-length':data.length}).end(data); return; }",
    "    const start = m[1] ? Number(m[1]) : 0; const end = m[2] ? Number(m[2]) : data.length - 1;",
    "    res.writeHead(206, {'content-type':'video/mp4','content-length':end-start+1,'content-range':'bytes '+start+'-'+end+'/'+data.length,'accept-ranges':'bytes'});",
    "    res.end(data.subarray(start, end + 1)); });",
    "  await new Promise((r) => server.listen(0, '127.0.0.1', r));",
    "  const base = 'http://127.0.0.1:' + server.address().port + '/two-audio.mp4';",
    "  let lastState = null;",
    "  const pending = launchPlanned({",
    "    action: 'launchHandoff', bridge: { version: 2, attemptId: 'tracks-fix-1' }, handoffSource: base,",
    "    intent: { pageUrl: 'http://127.0.0.1:9000/watch', currentTime: 0, candidates: [{ url: base, kind: 'mp4', frameId: 0 }] },",
    "  }, (e) => { if (e.event === 'bridge-state' && e.state) lastState = e.state; },",
    "  { allowLoopback: true, config: { keepWarm: false, pageRung: false }, extraMpvArgs: ['--config-dir=' + " + mpvConfig + "] });",
    "  const registryFile = players.registryPath({});",
    "  let pipe = null; const pipeEnd = Date.now() + 10000;",
    "  while (Date.now() < pipeEnd && !pipe) {",
    "    const live = players.newestLive(players.readRegistry(registryFile));",
    "    if (live && live.pipe) pipe = live.pipe; else await sleep(100); }",
    "  if (!pipe) throw new Error('planned pipe never registered');",
    "  const readyEnd = Date.now() + 10000;",
    "  while (Date.now() < readyEnd && !(getActiveControls() && lastState && lastState.phase === 'playing' && (lastState.tracks || []).filter((t) => t.kind === 'audio').length >= 2)) await sleep(100);",
    "  const controls = getActiveControls();",
    "  if (!controls) throw new Error('controls never became active');",
    "  const results = []; let seq = 0;",
    "  async function apply(op, value) {",
    "    seq++; const baseState = lastState || {};",
    "    const result = await controls.apply({ requestId: 'trk-' + seq, revision: baseState.revision ?? 0,",
    "      epoch: baseState.epoch ?? 1, attemptId: baseState.attemptId, op, value });",
    "    results.push({ op, value, ok: result.ok === true, code: result.code });",
    "    await sleep(200); return result; }",
    "  async function readback(prop) {",
    "    const rb = await sendIpc(['get_property', prop], pipe, 600).catch(() => null);",
    "    return rb && rb.error === 'success' ? rb.data : null; }",
    "  const audios = lastState.tracks.filter((t) => t.kind === 'audio').map((t) => t.id);",
    "  const subTrack = (lastState.tracks.find((t) => t.kind === 'sub') || {}).id ?? null;",
    "  await apply('audio', audios[1]);",
    "  const aidAfter = await readback('aid');",
    "  if (subTrack != null) await apply('caption', subTrack);",
    "  const sidAfter = await readback('sid');",
    "  await apply('caption', null);",
    "  const sidOff = await readback('sid');",
    "  await apply('pause', true);",
    "  const posBefore = await readback('time-pos');",
    "  await apply('audio', audios[0]);",
    "  const posAfter = await readback('time-pos');",
    "  const drift = Number.isFinite(Number(posBefore)) && Number.isFinite(Number(posAfter))",
    "    ? Math.abs(Number(posAfter) - Number(posBefore)) : null;",
    "  await apply('quality', 999);",
    "  await sendIpc(['quit'], pipe, 600).catch(() => {});",
    "  const result = await pending;",
    "  server.close();",
    "  write({ step: 'tracks', ok: result.ok === true, audios, subTrack, aidAfter,",
    "    sidAfter: sidAfter === 'no' || sidAfter === false ? null : sidAfter,",
    "    sidOff: sidOff === 'no' || sidOff === false ? null : sidOff,",
    "    drift, results });",
    "  fs.rmSync(dir, { recursive: true, force: true });",
    "  process.exit(0); }",
    "main().catch((err) => { write({ step: 'error', message: String((err && err.message) || err) }); process.exit(1); });",
  ].join("\n");
  return spawn(process.execPath, ["-e", script], {
    env: {
      ...process.env,
      ENHANCED_MPV_CONFIG_DIR: process.env.ENHANCED_MPV_CONFIG_DIR,
      ENHANCED_MPV_CACHE_DIR: process.env.ENHANCED_MPV_CACHE_DIR,
    },
    windowsHide: true,
    shell: false,
    stdio: ["pipe", "pipe", "pipe"],
  });
}

function defaultSpawnHost() {
  ensureIsolation();
  return spawn(process.execPath, [path.join(__dirname, "../../native-host/index.js")], {
    env: {
      ...process.env,
      ENHANCED_MPV_CONFIG_DIR: process.env.ENHANCED_MPV_CONFIG_DIR,
      ENHANCED_MPV_CACHE_DIR: process.env.ENHANCED_MPV_CACHE_DIR,
    },
    windowsHide: true,
    shell: false,
    stdio: ["pipe", "pipe", "pipe"],
  });
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runCase(name, options = {}) {
  if (name !== "smoke" && name !== "disconnect" && name !== "hello" && name !== "trace" && name !== "relay" && name !== "flow" && name !== "lease" && name !== "reuse" && name !== "prime" && name !== "state" && name !== "controls" && name !== "tracks") return { ok: false, code: "BAD_MESSAGE" };
  const spawnHost = typeof options.spawnHost === "function" ? options.spawnHost
    : (name === "lease" ? defaultLeaseSpawnHost : name === "reuse" ? defaultReuseSpawnHost
      : name === "prime" ? defaultPrimeSpawnHost : name === "state" ? defaultStateSpawnHost
        : name === "controls" ? defaultControlsSpawnHost
          : name === "tracks" ? defaultTracksSpawnHost : defaultSpawnHost);
  const now = typeof options.now === "function" ? options.now : Date.now;
  let deadlineMs = Number.isFinite(options.deadlineMs) && options.deadlineMs > 0
    ? options.deadlineMs : 10000;
  if ((name === "reuse" || name === "prime") && !options.deadlineMs) deadlineMs = 60000;
  ensureIsolation();
  let reuseFixture = null;
  const stopReuseFixture = async () => {
    if (!reuseFixture) return;
    const fixture = reuseFixture;
    reuseFixture = null;
    delete process.env.EMP_REUSE_MP4;
    try { await require("../fixtures/server").stop(fixture); } catch { /* best effort */ }
  };
  let primeFixture = null;
  let primeMediaRequests = 0;
  const stopPrimeFixture = async () => {
    if (!primeFixture) return;
    const fixture = primeFixture;
    primeFixture = null;
    delete process.env.EMP_PRIME_MP4;
    try { await require("../fixtures/server").stop(fixture); } catch { /* best effort */ }
  };
  if (name === "reuse" && typeof options.spawnHost !== "function") {
    reuseFixture = await require("../fixtures/server").start();
    process.env.EMP_REUSE_MP4 = reuseFixture.urls.mp4;
  }
  if (name === "prime" && typeof options.spawnHost !== "function") {
    primeFixture = await require("../fixtures/server").start();
    process.env.EMP_PRIME_MP4 = primeFixture.urls.mp4;
    primeFixture.servers[2].on("request", () => { primeMediaRequests++; });
  }
  let stateFixture = null;
  const stopStateFixture = async () => {
    if (!stateFixture) return;
    const fixture = stateFixture;
    stateFixture = null;
    delete process.env.EMP_STATE_MP4;
    try { await require("../fixtures/server").stop(fixture); } catch { /* best effort */ }
  };
  if (name === "state" && typeof options.spawnHost !== "function") {
    stateFixture = await require("../fixtures/server").start();
    process.env.EMP_STATE_MP4 = stateFixture.urls.mp4;
  }
  let controlsFixture = null;
  const stopControlsFixture = async () => {
    if (!controlsFixture) return;
    const fixture = controlsFixture;
    controlsFixture = null;
    delete process.env.EMP_CONTROLS_MP4;
    try { await require("../fixtures/server").stop(fixture); } catch { /* best effort */ }
  };
  if (name === "controls" && typeof options.spawnHost !== "function") {
    controlsFixture = await require("../fixtures/server").start();
    process.env.EMP_CONTROLS_MP4 = controlsFixture.urls.mp4;
  }
  const { createFramer, encodeMessage } = protocol;
  let child;
  try {
    child = spawnHost();
  } catch {
    await stopReuseFixture();
    await stopPrimeFixture();
    await stopStateFixture();
    await stopControlsFixture();
    return { ok: false, code: "HOST_DISCONNECTED" };
  }
  if (!child || !child.stdin || !child.stdout) {
    await stopReuseFixture();
    await stopPrimeFixture();
    await stopStateFixture();
    await stopControlsFixture();
    return { ok: false, code: "HOST_DISCONNECTED" };
  }

  const startedAt = now();
  const realStartedAt = Date.now();
  let timedOut = false;
  const deadlineTimer = setTimeout(() => { timedOut = true; }, deadlineMs);
  let exited = typeof child.exitCode === "number";
  let exitCode = exited ? child.exitCode : null;
  let disposed = false;
  const messages = [];
  let framedBytes = 0;
  let rawBytes = 0;
  let frameErrors = 0;

  const onExit = (code) => {
    exited = true;
    exitCode = typeof code === "number" ? code : null;
  };
  if (typeof child.once === "function") child.once("exit", onExit);
  else if (typeof child.on === "function") child.on("exit", onExit);
  if (child.stderr && typeof child.stderr.on === "function") {
    child.stderr.on("data", () => {});
  }
  const framer = createFramer((msg) => {
    messages.push(msg);
    try {
      framedBytes += encodeMessage(msg).length;
    } catch {
      frameErrors += 1;
    }
  }, () => { frameErrors += 1; });
  if (typeof child.stdout.on === "function") {
    child.stdout.on("data", (chunk) => {
      rawBytes += chunk.length;
      framer.push(chunk);
    });
  }

  function dispose() {
    if (disposed || exited) return;
    disposed = true;
    try {
      if (typeof child.kill === "function") child.kill("SIGKILL");
    } catch {
      // already gone
    }
    try {
      if (child.stdin && typeof child.stdin.destroy === "function") child.stdin.destroy();
    } catch {
      // already closed
    }
  }

  function deadlineExceeded() {
    return timedOut || now() - startedAt >= deadlineMs || Date.now() - realStartedAt >= deadlineMs;
  }

  async function waitUntil(predicate, timeoutMs) {
    const waitStart = Date.now();
    while (!predicate()) {
      if (deadlineExceeded()) return false;
      if (Date.now() - waitStart >= timeoutMs) return false;
      await delay(2);
    }
    return true;
  }

  async function waitForExit() {
    const remaining = Math.max(0, deadlineMs - (Date.now() - realStartedAt));
    const timeoutMs = Math.min(3000, remaining);
    const done = await waitUntil(() => exited, timeoutMs);
    if (!done) return false;
    // Let buffered stdout chunks land before the final frame accounting.
    await delay(0);
    return true;
  }

  try {
    if (name === "hello") {
      const helloFrame = (requestId, version) => encodeMessage({ action: "bridgeHello", requestId, version });
      const isHelloReply = (m, requestId) => m && m.reply === "bridgeHello" && m.requestId === requestId;
      child.stdin.write(helloFrame("hello-1", 2));
      if (!(await waitUntil(() => messages.length >= 1 || exited, deadlineMs)) || deadlineExceeded()) {
        dispose();
        return { ok: false, code: "TIMEOUT" };
      }
      if (exited && messages.length < 1) return { ok: false, code: "HOST_DISCONNECTED" };
      // A duplicate identical hello (same requestId) is idempotent.
      child.stdin.write(helloFrame("hello-1", 2));
      if (!(await waitUntil(() => messages.length >= 2 || exited, deadlineMs)) || deadlineExceeded()) {
        dispose();
        return { ok: false, code: "TIMEOUT" };
      }
      try {
        child.stdin.end();
      } catch {
        // stdin already closed
      }
      if (!(await waitForExit())) {
        dispose();
        return { ok: false, code: "TIMEOUT" };
      }
      if (exitCode !== 0) return { ok: false, code: "HOST_DISCONNECTED" };
      const [first, second] = messages;
      const negotiated = isHelloReply(first, "hello-1") && first.ok === true && first.code === "OK" &&
        first.data && first.data.version === 2 && Array.isArray(first.data.features) &&
        first.data.features.includes("events");
      if (!negotiated || !isHelloReply(second, "hello-1") || second.ok !== true ||
          JSON.stringify(second) !== JSON.stringify(first) || messages.length !== 2 ||
          frameErrors > 0 || rawBytes !== framedBytes) {
        return { ok: false, code: "BAD_MESSAGE" };
      }
      // Malformed version on a fresh child, then a clean EOF.
      let fresh;
      try {
        fresh = spawnHost();
      } catch {
        return { ok: false, code: "HOST_DISCONNECTED" };
      }
      if (!fresh || !fresh.stdin || !fresh.stdout) return { ok: false, code: "HOST_DISCONNECTED" };
      const freshMessages = [];
      let freshExited = typeof fresh.exitCode === "number";
      let freshExitCode = freshExited ? fresh.exitCode : null;
      const onFreshExit = (code) => {
        freshExited = true;
        freshExitCode = typeof code === "number" ? code : null;
      };
      if (typeof fresh.once === "function") fresh.once("exit", onFreshExit);
      else if (typeof fresh.on === "function") fresh.on("exit", onFreshExit);
      if (fresh.stderr && typeof fresh.stderr.on === "function") fresh.stderr.on("data", () => {});
      const freshFramer = createFramer((msg) => freshMessages.push(msg), () => {});
      if (typeof fresh.stdout.on === "function") {
        fresh.stdout.on("data", (chunk) => freshFramer.push(chunk));
      }
      const disposeFresh = () => {
        if (freshExited) return;
        try {
          if (typeof fresh.kill === "function") fresh.kill("SIGKILL");
        } catch {
          // already gone
        }
        try {
          if (fresh.stdin && typeof fresh.stdin.destroy === "function") fresh.stdin.destroy();
        } catch {
          // already closed
        }
      };
      fresh.stdin.write(helloFrame("hello-3", 3));
      const gotFresh = await waitUntil(() => freshMessages.length >= 1 || freshExited, 3000);
      try {
        fresh.stdin.end();
      } catch {
        // stdin already closed
      }
      const exitedFresh = await waitUntil(() => freshExited, 3000);
      if (!gotFresh || !exitedFresh) {
        disposeFresh();
        return { ok: false, code: deadlineExceeded() || !gotFresh ? "TIMEOUT" : "HOST_DISCONNECTED" };
      }
      if (freshExitCode !== 0) return { ok: false, code: "HOST_DISCONNECTED" };
      const rejected = freshMessages[0];
      if (freshMessages.length !== 1 || !isHelloReply(rejected, "hello-3") ||
          rejected.ok !== false || rejected.code !== "UNSUPPORTED" || rejected.data !== null) {
        return { ok: false, code: "BAD_MESSAGE" };
      }
      return { ok: true, code: "OK" };
    }
    if (name === "trace") {
      child.stdin.write(encodeMessage({ action: "bridgeHello", requestId: "trace-hello", version: 2 }));
      if (!(await waitUntil(() => messages.length >= 1 || exited, deadlineMs)) || deadlineExceeded()) {
        dispose();
        return { ok: false, code: "TIMEOUT" };
      }
      child.stdin.write(encodeMessage({
        action: "launchPlan",
        requestId: "trace-plan",
        requirePlan: true,
        bridge: { version: 2, attemptId: "trace-1", preMs: 0 },
        intent: { candidates: [] },
      }));
      const isTerminal = (m) => m && m.ok === false && m.code === "BAD_PLAN" && !m.event;
      if (!(await waitUntil(() => messages.some(isTerminal) || exited, deadlineMs)) || deadlineExceeded()) {
        dispose();
        return { ok: false, code: "TIMEOUT" };
      }
      try {
        child.stdin.end();
      } catch {
        // stdin already closed
      }
      if (!(await waitForExit())) {
        dispose();
        return { ok: false, code: "TIMEOUT" };
      }
      if (exitCode !== 0) return { ok: false, code: "HOST_DISCONNECTED" };
      const failed = messages.filter((m) => m && m.event === "failed");
      const terminals = messages.filter(isTerminal);
      const stages = messages.filter((m) => m && m.event === "bridge-stage");
      const serialized = JSON.stringify(messages);
      const cleanSummary = !serialized.includes("://") &&
        messages.every((m) => !Array.isArray(m.stderrTail) || m.stderrTail.length === 0) &&
        terminals.every((m) => !Array.isArray(m.command) || m.command.length === 0);
      if (failed.length !== 1 || failed[0].code !== "BAD_PLAN" || terminals.length !== 1 ||
          !stages.some((m) => m.stage === "plan" && m.code === "BAD_PLAN") ||
          !stages.some((m) => m.stage === "ended" && m.code === "BAD_PLAN") ||
          frameErrors > 0 || rawBytes !== framedBytes || !cleanSummary) {
        return { ok: false, code: "BAD_MESSAGE" };
      }
      // Early disconnect on a fresh child: hello, two prefix bytes, EOF.
      let fresh;
      try {
        fresh = spawnHost();
      } catch {
        return { ok: false, code: "HOST_DISCONNECTED" };
      }
      if (!fresh || !fresh.stdin || !fresh.stdout) return { ok: false, code: "HOST_DISCONNECTED" };
      const freshMessages = [];
      let freshExited = typeof fresh.exitCode === "number";
      let freshExitCode = freshExited ? fresh.exitCode : null;
      const onFreshExit = (code) => {
        freshExited = true;
        freshExitCode = typeof code === "number" ? code : null;
      };
      if (typeof fresh.once === "function") fresh.once("exit", onFreshExit);
      else if (typeof fresh.on === "function") fresh.on("exit", onFreshExit);
      if (fresh.stderr && typeof fresh.stderr.on === "function") fresh.stderr.on("data", () => {});
      const freshFramer = createFramer((msg) => freshMessages.push(msg), () => {});
      if (typeof fresh.stdout.on === "function") {
        fresh.stdout.on("data", (chunk) => freshFramer.push(chunk));
      }
      fresh.stdin.write(encodeMessage({ action: "bridgeHello", requestId: "trace-hello-2", version: 2 }));
      const gotHello = await waitUntil(() => freshMessages.length >= 1 || freshExited, 3000);
      fresh.stdin.write(encodeMessage({
        action: "launchPlan", requirePlan: true, intent: { candidates: [] },
      }).subarray(0, 2));
      try {
        fresh.stdin.end();
      } catch {
        // stdin already closed
      }
      const exitedFresh = await waitUntil(() => freshExited, 3000);
      if (!gotHello || !exitedFresh) {
        try { if (!freshExited && typeof fresh.kill === "function") fresh.kill("SIGKILL"); } catch { /* gone */ }
        return { ok: false, code: "TIMEOUT" };
      }
      if (freshExitCode !== 0) return { ok: false, code: "HOST_DISCONNECTED" };
      if (freshMessages.length !== 1 || freshMessages[0].reply !== "bridgeHello" || freshMessages[0].ok !== true) {
        return { ok: false, code: "BAD_MESSAGE" };
      }
      return { ok: true, code: "OK" };
    }
    if (name === "relay") {
      const replyFor = (requestId) => messages.find((m) => m && m.requestId === requestId && typeof m.reply === "string");
      child.stdin.write(encodeMessage({ action: "bridgeHello", requestId: "relay-hello", version: 2 }));
      if (!(await waitUntil(() => replyFor("relay-hello") || exited, deadlineMs)) || deadlineExceeded()) {
        dispose();
        return { ok: false, code: "TIMEOUT" };
      }
      const initBase64 = Buffer.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70]).toString("base64");
      child.stdin.write(encodeMessage({
        action: "relayOpen", requestId: "relay-open", attemptId: "relay-1",
        tracks: [{ kind: "video", mime: "video/mp4", initBase64 }],
      }));
      if (!(await waitUntil(() => replyFor("relay-open") || exited, deadlineMs)) || deadlineExceeded()) {
        dispose();
        return { ok: false, code: "TIMEOUT" };
      }
      const opened = replyFor("relay-open");
      const videoRelayUrl = opened && opened.data && typeof opened.data.videoRelayUrl === "string"
        ? opened.data.videoRelayUrl : "";
      if (!opened || opened.ok !== true || !/^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]+\/video$/.test(videoRelayUrl)) {
        return { ok: false, code: "BAD_MESSAGE" };
      }
      child.stdin.write(encodeMessage({
        action: "launchPlan", requestId: "relay-plan", requirePlan: true,
        bridge: { version: 2, attemptId: "relay-1" },
        intent: { candidates: [{ url: "http://127.0.0.1:9/nope.mp4", kind: "progressive", headers: {} }] },
      }));
      if (!(await waitUntil(() => replyFor("relay-plan") || exited, deadlineMs)) || deadlineExceeded()) {
        dispose();
        return { ok: false, code: "TIMEOUT" };
      }
      child.stdin.write(encodeMessage({ action: "relayClose", requestId: "relay-close-x", attemptId: "relay-other" }));
      if (!(await waitUntil(() => replyFor("relay-close-x") || exited, deadlineMs)) || deadlineExceeded()) {
        dispose();
        return { ok: false, code: "TIMEOUT" };
      }
      child.stdin.write(encodeMessage({ action: "relayClose", requestId: "relay-close", attemptId: "relay-1" }));
      if (!(await waitUntil(() => replyFor("relay-close") || exited, deadlineMs)) || deadlineExceeded()) {
        dispose();
        return { ok: false, code: "TIMEOUT" };
      }
      try {
        child.stdin.end();
      } catch {
        // stdin already closed
      }
      if (!(await waitForExit())) {
        dispose();
        return { ok: false, code: "TIMEOUT" };
      }
      if (exitCode !== 0) return { ok: false, code: "HOST_DISCONNECTED" };
      const wrongPlan = replyFor("relay-plan");
      const wrongClose = replyFor("relay-close-x");
      const closed = replyFor("relay-close");
      if (!wrongPlan || wrongPlan.code !== "BAD_RELAY" || wrongPlan.ok !== false ||
          !wrongClose || wrongClose.code !== "BAD_RELAY" ||
          !closed || closed.ok !== true || frameErrors > 0 || rawBytes !== framedBytes) {
        return { ok: false, code: "BAD_MESSAGE" };
      }
      const listenerClosed = await new Promise((resolve) => {
        const http = require("node:http");
        const req = http.get(videoRelayUrl, (res) => { res.resume(); resolve(false); });
        req.on("error", () => resolve(true));
        req.setTimeout(1000, () => { req.destroy(); resolve(false); });
      });
      if (!listenerClosed) return { ok: false, code: "BAD_MESSAGE" };
      return { ok: true, code: "OK" };
    }
    if (name === "flow") {
      const http = require("node:http");
      const replyFor = (requestId) => messages.find((m) => m && m.requestId === requestId && typeof m.reply === "string");
      const timed = (promise, ms) => Promise.race([
        promise, new Promise((resolve) => setTimeout(() => resolve(null), ms)),
      ]);
      child.stdin.write(encodeMessage({ action: "bridgeHello", requestId: "flow-hello", version: 2 }));
      if (!(await waitUntil(() => replyFor("flow-hello") || exited, deadlineMs)) || deadlineExceeded()) {
        dispose();
        return { ok: false, code: "TIMEOUT" };
      }
      const initBase64 = Buffer.from("INIT").toString("base64");
      child.stdin.write(encodeMessage({
        action: "relayOpen", requestId: "flow-open", attemptId: "flow-1",
        tracks: [{ kind: "video", mime: "video/mp4", initBase64 }],
      }));
      if (!(await waitUntil(() => replyFor("flow-open") || exited, deadlineMs)) || deadlineExceeded()) {
        dispose();
        return { ok: false, code: "TIMEOUT" };
      }
      const opened = replyFor("flow-open");
      const videoRelayUrl = opened?.data?.videoRelayUrl || "";
      if (!opened?.ok || !videoRelayUrl) return { ok: false, code: "BAD_MESSAGE" };
      const sendPart = (requestId, index, text) => {
        child.stdin.write(encodeMessage({
          action: "relayPart", requestId, attemptId: "flow-1", kind: "video",
          append: 1, index, count: 2, dataBase64: Buffer.from(text).toString("base64"),
        }));
      };
      sendPart("flow-p0", 0, "hello-");
      if (!(await waitUntil(() => replyFor("flow-p0") || exited, deadlineMs)) || deadlineExceeded()) {
        dispose();
        return { ok: false, code: "TIMEOUT" };
      }
      const firstChunk = await timed(new Promise((resolve) => {
        const req = http.get(videoRelayUrl, (res) => {
          res.once("data", (chunk) => { resolve(chunk); req.destroy(); });
        });
        req.on("error", () => resolve(null));
      }), 2000);
      if (!firstChunk || !firstChunk.toString().startsWith("INIT")) {
        return { ok: false, code: "BAD_MESSAGE" };
      }
      const second = await timed(new Promise((resolve) => {
        const chunks = [];
        const req = http.get(videoRelayUrl, (res) => {
          res.pause();
          resolve({ req, res, chunks });
        });
        req.on("error", () => resolve(null));
      }), 2000);
      if (!second) return { ok: false, code: "BAD_MESSAGE" };
      const secondDone = new Promise((resolve) => {
        second.res.on("data", (chunk) => second.chunks.push(chunk));
        second.res.on("end", () => resolve(Buffer.concat(second.chunks).toString()));
      });
      sendPart("flow-p1", 1, "world");
      if (!(await waitUntil(() => replyFor("flow-p1") || exited, deadlineMs)) || deadlineExceeded()) {
        try { second.req.destroy(); } catch { /* already gone */ }
        dispose();
        return { ok: false, code: "TIMEOUT" };
      }
      second.res.resume();
      child.stdin.write(encodeMessage({ action: "relayClose", requestId: "flow-close", attemptId: "flow-1" }));
      const received = await timed(secondDone, 2000);
      try {
        child.stdin.end();
      } catch {
        // stdin already closed
      }
      if (!(await waitForExit())) {
        dispose();
        return { ok: false, code: "TIMEOUT" };
      }
      if (exitCode !== 0) return { ok: false, code: "HOST_DISCONNECTED" };
      const p0 = replyFor("flow-p0");
      const p1 = replyFor("flow-p1");
      const closed = replyFor("flow-close");
      if (!p0 || p0.data?.status !== "buffered" || !p1 || p1.data?.status !== "accepted" ||
          !closed || closed.ok !== true || received !== "INIT" + "hello-" + "world" ||
          frameErrors > 0 || rawBytes !== framedBytes) {
        return { ok: false, code: "BAD_MESSAGE" };
      }
      return { ok: true, code: "OK" };
    }
    if (name === "lease") {
      const replyFor = (requestId) => messages.find((m) => m && m.requestId === requestId && typeof m.reply === "string");
      const pageMessage = (requestId, holderId) => encodeMessage({
        action: "warmPage", requestId, holderId,
        pageUrl: "https://www.youtube.com/watch?v=abcdefghijk",
        selectedAudioTrack: null, height: 0,
      });
      child.stdin.write(encodeMessage({ action: "bridgeHello", requestId: "lease-hello", version: 2 }));
      if (!(await waitUntil(() => replyFor("lease-hello") || exited, deadlineMs)) || deadlineExceeded()) {
        dispose();
        return { ok: false, code: "TIMEOUT" };
      }
      child.stdin.write(pageMessage("lease-w1", 1));
      if (!(await waitUntil(() => replyFor("lease-w1") || exited, deadlineMs)) || deadlineExceeded()) {
        dispose();
        return { ok: false, code: "TIMEOUT" };
      }
      child.stdin.write(pageMessage("lease-w2", 2));
      if (!(await waitUntil(() => replyFor("lease-w2") || exited, deadlineMs)) || deadlineExceeded()) {
        dispose();
        return { ok: false, code: "TIMEOUT" };
      }
      child.stdin.write(encodeMessage({ action: "countResolve", requestId: "lease-count-1" }));
      const gotCount = await waitUntil(
        () => messages.some((m) => m && typeof m.count === "number") || exited, deadlineMs);
      if (!gotCount || deadlineExceeded()) {
        dispose();
        return { ok: false, code: "TIMEOUT" };
      }
      await delay(120);
      child.stdin.write(pageMessage("lease-w3", 1));
      if (!(await waitUntil(() => replyFor("lease-w3") || exited, deadlineMs)) || deadlineExceeded()) {
        dispose();
        return { ok: false, code: "TIMEOUT" };
      }
      const claimMessage = (requestId, holderId) => encodeMessage({
        action: "takeWarm", requestId, holderId,
        pageUrl: "https://www.youtube.com/watch?v=abcdefghijk",
      });
      child.stdin.write(claimMessage("lease-claim-1", 1));
      if (!(await waitUntil(() => messages.some((m) => m && m.claimId === "lease-claim-1") || exited, deadlineMs)) || deadlineExceeded()) {
        dispose();
        return { ok: false, code: "TIMEOUT" };
      }
      child.stdin.write(claimMessage("lease-claim-2", 2));
      if (!(await waitUntil(() => messages.some((m) => m && m.claimId === "lease-claim-2") || exited, deadlineMs)) || deadlineExceeded()) {
        dispose();
        return { ok: false, code: "TIMEOUT" };
      }
      child.stdin.write(encodeMessage({ action: "dropWarm", requestId: "lease-d1", holderId: 1 }));
      child.stdin.write(encodeMessage({ action: "dropWarm", requestId: "lease-d2", holderId: 2 }));
      if (!(await waitUntil(() => replyFor("lease-d2") || exited, deadlineMs)) || deadlineExceeded()) {
        dispose();
        return { ok: false, code: "TIMEOUT" };
      }
      child.stdin.write(encodeMessage({ action: "countResolve", requestId: "lease-count-2" }));
      const gotCount2 = await waitUntil(
        () => messages.filter((m) => m && typeof m.count === "number").length >= 2 || exited, deadlineMs);
      try {
        child.stdin.end();
      } catch {
        // stdin already closed
      }
      await waitUntil(() => messages.some((m) => m && typeof m.resolversOwned === "number") || exited, deadlineMs);
      if (!(await waitForExit())) {
        dispose();
        return { ok: false, code: "TIMEOUT" };
      }
      if (exitCode !== 0) return { ok: false, code: "HOST_DISCONNECTED" };
      const counts = messages.filter((m) => m && typeof m.count === "number").map((m) => m.count);
      const hello = replyFor("lease-hello");
      const w1 = replyFor("lease-w1");
      const w2 = replyFor("lease-w2");
      const w3 = replyFor("lease-w3");
      const claim1 = messages.find((m) => m && m.claimId === "lease-claim-1");
      const claim2 = messages.find((m) => m && m.claimId === "lease-claim-2");
      const ownersAfterEof = messages.find((m) => m && typeof m.resolversOwned === "number");
      const claimOk = hello?.data?.features?.includes("resolve2") &&
        w1?.data?.state === "running" && w2?.data?.state === "running" &&
        w3?.data?.state === "ready" &&
        claim1?.claimState === "hit" && claim1?.hasEntry === true &&
        claim2?.claimState === "miss" &&
        ownersAfterEof?.resolversOwned === 0 &&
        replyFor("lease-d1")?.ok === true && replyFor("lease-d2")?.ok === true &&
        gotCount && gotCount2 && counts.length >= 2 && counts.every((c) => c === 1) &&
        frameErrors === 0 && rawBytes === framedBytes;
      if (!claimOk) return { ok: false, code: "BAD_MESSAGE" };
      return { ok: true, code: "OK" };
    }
    if (name === "prime") {
      try {
        const gotPrime = await waitUntil(
          () => messages.some((m) => m && m.step === "prime") ||
            messages.some((m) => m && m.step === "error") || exited, deadlineMs);
        const requestsAtPrime = primeMediaRequests;
        if (!gotPrime || deadlineExceeded()) {
          dispose();
          return { ok: false, code: "TIMEOUT" };
        }
        const gotDone = await waitUntil(
          () => messages.some((m) => m && m.step === "done") ||
            messages.some((m) => m && m.step === "error") || exited, deadlineMs);
        if (!gotDone || deadlineExceeded()) {
          dispose();
          return { ok: false, code: "TIMEOUT" };
        }
        if (!(await waitForExit())) {
          dispose();
          return { ok: false, code: "TIMEOUT" };
        }
        if (exitCode !== 0) return { ok: false, code: "HOST_DISCONNECTED" };
        const step = (name2) => messages.find((m) => m && m.step === name2);
        const primeStep = step("prime");
        const playing = step("playing");
        const done = step("done");
        const primeOk = primeStep && primeStep.idle === true &&
          Number.isInteger(primeStep.pid) &&
          playing && playing.firstFrame === true &&
          playing.playingPid === primeStep.pid && playing.primePid === primeStep.pid &&
          playing.startedPid === primeStep.pid &&
          done && done.ok === true &&
          requestsAtPrime === 0 &&
          frameErrors === 0 && rawBytes === framedBytes;
        if (!primeOk) return { ok: false, code: "BAD_MESSAGE" };
        return { ok: true, code: "OK" };
      } finally {
        await stopPrimeFixture();
      }
    }
    if (name === "state") {
      try {
        const gotState = await waitUntil(
          () => messages.some((m) => m && m.step === "state") ||
            messages.some((m) => m && m.step === "error") || exited, deadlineMs);
        if (!gotState || deadlineExceeded()) {
          dispose();
          return { ok: false, code: "TIMEOUT" };
        }
        if (!(await waitForExit())) {
          dispose();
          return { ok: false, code: "TIMEOUT" };
        }
        if (exitCode !== 0) return { ok: false, code: "HOST_DISCONNECTED" };
        const report = messages.find((m) => m && m.step === "state");
        const seqs = Array.isArray(report?.seqs) ? report.seqs : [];
        const positions = Array.isArray(report?.positions) ? report.positions : [];
        const monotone = seqs.length >= 3 && seqs[0] === 1 &&
          seqs.every((seq, i) => i === 0 || seq > seqs[i - 1]);
        const advancing = positions.length >= 2 &&
          positions.every((pos, i) => i === 0 || pos > positions[i - 1] || pos === positions[i - 1]) &&
          positions[positions.length - 1] > positions[0];
        const stateOk = report && report.ok === true && monotone && advancing &&
          report.revisions?.[0] === 1 && report.pausedStable === true &&
          report.eventsAfterDone === 0 &&
          frameErrors === 0 && rawBytes === framedBytes;
        if (!stateOk) return { ok: false, code: "BAD_MESSAGE" };
        return { ok: true, code: "OK" };
      } finally {
        await stopStateFixture();
      }
    }
    if (name === "controls") {
      try {
        const gotControls = await waitUntil(
          () => messages.some((m) => m && m.step === "controls") ||
            messages.some((m) => m && m.step === "error") || exited, deadlineMs);
        if (!gotControls || deadlineExceeded()) {
          dispose();
          return { ok: false, code: "TIMEOUT" };
        }
        if (!(await waitForExit())) {
          dispose();
          return { ok: false, code: "TIMEOUT" };
        }
        if (exitCode !== 0) return { ok: false, code: "HOST_DISCONNECTED" };
        const report = messages.find((m) => m && m.step === "controls");
        const one = (op) => (report?.results || []).find((r) => r.op === op);
        const pauses = (report?.results || []).filter((r) => r.op === "pause");
        const controlsOk = report && report.ok === true &&
          pauses.length === 2 && pauses[0].ok === true && pauses[0].observed === true &&
          pauses[1].ok === true && pauses[1].observed === false &&
          one("position")?.ok === true &&
          Number.isFinite(Number(one("position")?.observed)) &&
          Math.abs(Number(one("position").observed) - 3) <= 0.45 &&
          one("rate")?.ok === true && Math.abs(Number(one("rate").observed) - 1.25) <= 0.01 &&
          one("volume")?.ok === true && Math.abs(Number(one("volume").observed) / 100 - 0.5) <= 0.01 &&
          one("mute")?.ok === true && one("mute").observed === true &&
          frameErrors === 0 && rawBytes === framedBytes;
        if (!controlsOk) return { ok: false, code: "BAD_MESSAGE" };
        return { ok: true, code: "OK" };
      } finally {
        await stopControlsFixture();
      }
    }
    if (name === "tracks") {
      try {
        const gotTracks = await waitUntil(
          () => messages.some((m) => m && m.step === "tracks") ||
            messages.some((m) => m && m.step === "error") || exited, deadlineMs);
        if (!gotTracks || deadlineExceeded()) {
          dispose();
          return { ok: false, code: "TIMEOUT" };
        }
        if (!(await waitForExit())) {
          dispose();
          return { ok: false, code: "TIMEOUT" };
        }
        if (exitCode !== 0) return { ok: false, code: "HOST_DISCONNECTED" };
        const report = messages.find((m) => m && m.step === "tracks");
        const results = Array.isArray(report?.results) ? report.results : [];
        const byOp = (op) => results.find((r) => r.op === op);
        const qualityResult = results.find((r) => r.op === "quality");
        const tracksOk = report && report.ok === true &&
          Array.isArray(report.audios) && report.audios.length >= 2 &&
          report.aidAfter === report.audios[1] &&
          report.subTrack != null && report.sidAfter === report.subTrack &&
          (report.sidOff === null || report.sidOff === "no") &&
          Number.isFinite(Number(report.drift)) && Math.abs(Number(report.drift)) <= 0.45 &&
          qualityResult && qualityResult.ok === false &&
          qualityResult.code === "QUALITY_UNAVAILABLE" &&
          results.filter((r) => r.op === "audio").every((r) => r.ok === true) &&
          byOp("caption")?.ok === true &&
          frameErrors === 0 && rawBytes === framedBytes;
        if (!tracksOk) return { ok: false, code: "BAD_MESSAGE" };
        return { ok: true, code: "OK" };
      } finally {
        await stopControlsFixture();
      }
    }
    if (name === "reuse") {
      try {
        const gotRegistry = await waitUntil(
          () => messages.some((m) => m && m.step === "registry") ||
            messages.some((m) => m && m.step === "error") || exited, deadlineMs);
        if (!gotRegistry || deadlineExceeded()) {
          dispose();
          return { ok: false, code: "TIMEOUT" };
        }
        if (!(await waitForExit())) {
          dispose();
          return { ok: false, code: "TIMEOUT" };
        }
        if (exitCode !== 0) return { ok: false, code: "HOST_DISCONNECTED" };
        const step = (name2) => messages.find((m) => m && m.step === name2);
        const launch1 = step("launch1");
        const launch2 = step("launch2");
        const launch3 = step("launch3");
        const counts = step("counts");
        const launch4 = step("launch4");
        const registry = step("registry");
        const reuseOk = launch1?.ok === true && launch1?.reused === false &&
          Number.isInteger(launch1?.pid) && typeof launch1?.pipe === "string" &&
          launch2?.ok === true && launch2?.reused === true &&
          launch2?.pid === launch1?.pid && launch2?.pipe === launch1?.pipe &&
          launch3?.ok === true && launch3?.queued === true && launch3?.reused === true &&
          launch3?.pid === launch1?.pid &&
          Number.isFinite(counts?.before) && Number.isFinite(counts?.after) && counts.after > counts.before &&
          launch4?.ok === true && launch4?.reused === false &&
          Number.isInteger(launch4?.pid) && launch4?.pid !== launch1?.pid &&
          Array.isArray(registry?.pids) && registry.pids.includes(launch4.pid) &&
          Array.isArray(registry?.pipes) && registry.pipes.includes(launch4.pipe) &&
          frameErrors === 0 && rawBytes === framedBytes;
        if (!reuseOk) return { ok: false, code: "BAD_MESSAGE" };
        return { ok: true, code: "OK" };
      } finally {
        await stopReuseFixture();
      }
    }
    if (name === "smoke") {
      const configFrame = encodeMessage({ action: "getConfig" });
      child.stdin.write(configFrame.subarray(0, 2));
      await delay(0);
      if (deadlineExceeded()) {
        dispose();
        return { ok: false, code: "TIMEOUT" };
      }
      const filenameFrame = encodeMessage({ action: "parseFilename", filename: "fixture.mp4" });
      child.stdin.write(Buffer.concat([configFrame.subarray(2), filenameFrame]));
      const got = await waitUntil(() => messages.length >= 2 || exited, deadlineMs);
      if (!got || deadlineExceeded()) {
        dispose();
        return { ok: false, code: "TIMEOUT" };
      }
      if (exited && messages.length < 2) return { ok: false, code: "HOST_DISCONNECTED" };
      try {
        child.stdin.end();
      } catch {
        // stdin already closed
      }
      if (!(await waitForExit())) {
        dispose();
        return { ok: false, code: "TIMEOUT" };
      }
      if (exitCode !== 0) return { ok: false, code: "HOST_DISCONNECTED" };
      const configs = messages.filter((m) => m && typeof m.config === "object" && m.config !== null);
      const parsed = messages.filter((m) => m && m.parsed !== undefined);
      const wellFormed = messages.length === 2 && configs.length === 1 && parsed.length === 1
        && messages.every((m) => m && m.ok === true);
      if (!wellFormed || frameErrors > 0 || rawBytes !== framedBytes) {
        return { ok: false, code: "BAD_MESSAGE" };
      }
      return { ok: true, code: "OK" };
    }
    // disconnect: only two prefix bytes, then EOF.
    child.stdin.write(encodeMessage({ action: "getConfig" }).subarray(0, 2));
    try {
      child.stdin.end();
    } catch {
      // stdin already closed
    }
    if (!(await waitForExit())) {
      dispose();
      return { ok: false, code: "TIMEOUT" };
    }
    if (exitCode !== 0) return { ok: false, code: "HOST_DISCONNECTED" };
    if (messages.length !== 0 || rawBytes !== 0 || frameErrors > 0) {
      return { ok: false, code: "BAD_MESSAGE" };
    }
    return { ok: true, code: "OK" };
  } catch {
    dispose();
    return { ok: false, code: "HOST_DISCONNECTED" };
  } finally {
    clearTimeout(deadlineTimer);
    if (!exited) dispose();
  }
}

module.exports = { runCase };

if (require.main === module) {
  const name = process.argv[2];
  if ((name !== "smoke" && name !== "disconnect" && name !== "hello" && name !== "trace" && name !== "relay" && name !== "flow" && name !== "lease" && name !== "reuse" && name !== "prime" && name !== "state" && name !== "controls" && name !== "tracks") || process.argv.length !== 3) {
    console.error("usage: bridge-stdio-check.js smoke|disconnect|hello|trace|relay|flow|lease|reuse|prime|state|controls|tracks");
    process.exitCode = 2;
  } else {
    runCase(name, { deadlineMs: 10000 })
      .then((result) => {
        cleanupIsolation();
        if (result.ok) {
          console.log("PASS " + name);
        } else {
          console.error("FAIL " + name + " " + result.code);
          process.exitCode = 1;
        }
      })
      .catch(() => {
        cleanupIsolation();
        console.error("FAIL " + name + " HOST_DISCONNECTED");
        process.exitCode = 1;
      });
  }
}
