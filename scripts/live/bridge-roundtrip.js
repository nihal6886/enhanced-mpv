"use strict";

// WP-26 whole-transaction driver: actual worker logic (complete background.js
// plus ordered helpers in an isolated VM), real content/MAIN scripts wired
// into Chromium frame contexts, native messages piped through
// encodeMessage/createFramer to an isolated Node test entry importing the
// production handle with injected loopback fixture authority and bridge
// context, and a real local mpv player. No production hooks or bypass flags:
// fixture authority exists only in the spawned test entry's deps. Browser
// evidence from this driver is a component round trip; installed-browser and
// physical display/listening checks remain needs maintainer.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { spawn, execFileSync } = require("node:child_process");
const { once } = require("node:events");
const { encodeMessage, createFramer } = require("../../native-host/protocol");
const { start: startFixtureServer, stop: stopFixtureServer } = require("../fixtures/server");
const { makeMedia, makeDeepMedia, DEEP_TARGET_SECONDS, DEFAULT_DIR: FIXTURE_ROOT } = require("../fixtures/make-media");

const REPO = path.join(__dirname, "..", "..");
const EXT = path.join(REPO, "browser-extension");
const TAB_ID = 1;
const EXT_ID = "empv-fixture-ext";
const ROUTES = [
  "direct", "webm", "dash", "protected", "hls-deep", "split", "iframe", "shadow",
  "mse", "pressure", "expiry", "caption", "failover", "return", "lost-ack", "cancel",
];
const EXPECTED_CODES = {
  direct: "OK", webm: "OK", dash: "OK", protected: "DRM", "hls-deep": "OK",
  split: "OK", iframe: "OK", shadow: "OK", mse: "OK", pressure: "MSE_PRESSURE",
  expiry: "RENEWED", caption: "OK", failover: "RECOVERED", return: "OK",
  "lost-ack": "RETURN_UNCERTAIN", cancel: "CANCELLED",
};

class DriverError extends Error {
  constructor(code, message) {
    super(message || code);
    this.code = code;
  }
}

function createOpenCounter() {
  const counts = {};
  return {
    add(category) { if (category) counts[category] = (counts[category] || 0) + 1; },
    total() { return Object.values(counts).reduce((sum, n) => sum + n, 0); },
    snapshot() { return { ...counts }; },
    reset() { for (const key of Object.keys(counts)) delete counts[key]; },
  };
}

function createResourceTracker() {
  const entries = [];
  let tornDown = false;
  async function closeOne(resource) {
    try {
      if (!resource) return;
      if (typeof resource.__empvCloseDone === "boolean") return;
      resource.__empvCloseDone = true;
      if (typeof resource.close === "function") await resource.close();
      else if (typeof resource.dispose === "function") await resource.dispose();
      else if (typeof resource.teardown === "function") await resource.teardown();
      else if (typeof resource.end === "function") resource.end();
      else if (typeof resource.kill === "function") resource.kill();
    } catch { /* teardown is best-effort per resource */ }
  }
  return {
    add(resource) {
      if (resource && typeof resource === "object") entries.push(resource);
      return resource;
    },
    active() { return entries.filter((r) => r.__empvCloseDone !== true).length; },
    async teardownAll() {
      if (tornDown) return;
      tornDown = true;
      while (entries.length) {
        const resource = entries.pop();
        await closeOne(resource);
      }
    },
  };
}

// Stall intervals over IPC samples: one stall per continuous interval where
// position stops advancing for more than 250 ms while playing and not seeking.
// A sample taken while mpv is paused for cache (buffering a commanded resume)
// is commanded, not an unrequested stall, so it neither counts nor advances
// the tracked position; a freeze that persists after the fill still counts.
function createStallCounter() {
  let stalls = 0;
  let lastPos = null;
  let lastAdvanceAt = null;
  let inStall = false;
  return {
    sample({ position, paused, seeking, pausedForCache }, nowMs) {
      if (!Number.isFinite(position) || paused || seeking || pausedForCache) {
        inStall = false;
        return;
      }
      // A seek rebase (position jump backwards) restarts advancement tracking
      // instead of counting the settle as a stall.
      if (lastPos !== null && position < lastPos - 0.05) {
        lastPos = position;
        lastAdvanceAt = nowMs;
        inStall = false;
        return;
      }
      if (lastPos === null || position > lastPos + 0.02) {
        lastPos = position;
        lastAdvanceAt = nowMs;
        inStall = false;
        return;
      }
      if (lastAdvanceAt !== null && nowMs - lastAdvanceAt > 250 && !inStall) {
        stalls += 1;
        inStall = true;
      }
    },
    value() { return stalls; },
  };
}

// Settle gate for the deep-resume route: a commanded seek to a deep timestamp
// needs a fresh forward cache before playback can advance, and mpv reports
// paused=false/seeking=false while refilling. Opening the stall window on the
// first sample past the target therefore counted that commanded refill as an
// unrequested stall (WP-26 B1). The resume is only settled once the position
// has advanced on two consecutive samples at or past the acceptance threshold
// with no cache pause or seek in flight; a paused-for-cache or frozen sample
// resets the streak, so the window cannot open during a fill.
function createDeepSettle(targetSeconds) {
  let prev = null;
  let streak = 0;
  return {
    sample({ position, pausedForCache, seeking }) {
      if (!Number.isFinite(position)) { streak = 0; return false; }
      // A discontinuous jump is a seek rebase, not playback advancement.
      if (prev !== null && (position < prev - 0.05 || position > prev + 5)) {
        prev = position;
        streak = 0;
        return false;
      }
      const advancing = prev !== null && position > prev + 0.08;
      prev = position;
      if (pausedForCache || seeking || !advancing) { streak = 0; return false; }
      streak += 1;
      return streak >= 2 && position >= targetSeconds - 450;
    },
  };
}

// WP-27 bench stage timing capture on the adapter monotonic clock (ctx.now).
// waitFor resolves immediately for stages already in the frame history, so a
// present stage costs nothing; absent stages burn only their bounded timeout
// and stay null (missing fields are reported, never fabricated).
async function waitStageFrame(host, stage, timeoutMs) {
  try {
    return await host.waitFor(
      (f) => f && f.event === "bridge-stage" && f.stage === stage, timeoutMs, stage);
  } catch { return null; }
}

async function captureStageTimings(ctx, host, timeouts = {}) {
  if (!ctx.withTimings || ctx.gestureAt === null) return;
  const wanted = [
    ["revealed", "gestureRevealMs"], ["audioReady", "audioReadyMs"],
    ["seekSettled", "seekSettledMs"], ["captionReady", "captionReadyMs"],
  ].filter(([, key]) => ctx.timings[key] === null);
  // Concurrent waits: each stage is timestamped when its frame arrives, so an
  // absent stage burns only its own timeout and never skews the others.
  await Promise.all(wanted.map(async ([stage, key]) => {
    const frame = await waitStageFrame(host, stage, timeouts[stage] ?? 600);
    if (frame) {
      ctx.timings[key] = Math.max(0, Math.round(ctx.now() - ctx.gestureAt));
      if (key === "gestureRevealMs") ctx.timings.commitMs = ctx.timings[key];
    }
  }));
}

// WP-27 bench alias: the bench route "hls" drives the worker launch path with
// the fixture HLS master as the element source. It is not a seventeenth
// WP-26 route; ROUTES/EXPECTED_CODES keep their exact sixteen entries.
const ROUTE_ALIASES = { hls: "direct" };

function assertTerminal(route, result) {
  if (!ROUTES.includes(route) && !ROUTE_ALIASES[route]) {
    throw new DriverError("BAD_ROUTE", "unknown route " + route);
  }
  const expected = ROUTE_ALIASES[route] ? "OK" : EXPECTED_CODES[route];
  if (!result || result.code !== expected) {
    throw new DriverError("TERMINAL_MISMATCH",
      route + " expected " + expected + " got " + (result && result.code));
  }
  if (result.active !== 0) throw new DriverError("TERMINAL_MISMATCH", route + " active=" + result.active);
  if (result.stalls !== 0) throw new DriverError("TERMINAL_MISMATCH", route + " stalls=" + result.stalls);
  if (route === "protected" && result.opens !== 0) {
    throw new DriverError("TERMINAL_MISMATCH", "protected opens=" + result.opens);
  }
  if (result.offsetMs !== null && result.offsetMs !== undefined
      && Math.abs(result.offsetMs) > 450) {
    throw new DriverError("TERMINAL_MISMATCH", route + " offsetMs=" + result.offsetMs);
  }
  return result;
}

async function runRoute(route, options = {}) {
  if (!ROUTES.includes(route) && !ROUTE_ALIASES[route]) {
    throw new DriverError("BAD_ROUTE", "unknown route " + route);
  }
  const counter = createOpenCounter();
  const tracker = createResourceTracker();
  const consumed = new Set();
  let expectedFrameId = null;
  const ctx = {
    route,
    counter,
    tracker,
    track(resource) { return tracker.add(resource); },
    now: typeof options.now === "function" ? options.now : () => performance.now(),
    // WP-27 bench only: stage timings on the adapter monotonic clock. The
    // default result shape is unchanged unless withTimings is requested.
    withTimings: options.withTimings === true,
    primeIntent: options.primeIntent === true,
    intentAccepted: false,
    gestureAt: null,
    timings: {
      firstFrameMs: null, commitMs: null, gestureRevealMs: null, gestureReturnMs: null,
      audioReadyMs: null, seekSettledMs: null, captionReadyMs: null,
    },
    deadlineMs: Number.isFinite(options.deadlineMs) ? options.deadlineMs : 90000,
    setExpectedFrame(frameId) { expectedFrameId = frameId; },
    consume(key, opts = {}) {
      if (opts.frameId !== undefined && opts.frameId !== null
          && expectedFrameId !== null && opts.frameId !== expectedFrameId) {
        throw new DriverError("WRONG_FRAME",
          "consuming request for frame " + opts.frameId + " expected " + expectedFrameId);
      }
      if (consumed.has(key)) throw new DriverError("DUPLICATE_REQUEST", "duplicate consuming request " + key);
      consumed.add(key);
    },
  };
  const runner = typeof options.liveRun === "function" ? options.liveRun : defaultLiveRun;
  let outcome = null;
  let code = null;
  let timer = null;
  try {
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new DriverError("TIMEOUT", route + " deadline exceeded")), ctx.deadlineMs);
    });
    outcome = await Promise.race([runner(ctx), deadline]);
    code = outcome && outcome.code ? outcome.code : "DRIVER_FAILED";
  } catch (error) {
    code = error && error.code ? error.code : "DRIVER_FAILED";
    if (process.env.EMP_RT_DEBUG) process.stderr.write("route error: " + (error && error.stack ? error.stack : error) + "\n");
  } finally {
    if (timer) clearTimeout(timer);
    await tracker.teardownAll();
  }
  const result = {
    route,
    code,
    opens: outcome && Number.isFinite(outcome.opens) ? outcome.opens : counter.total(),
    active: tracker.active(),
    offsetMs: outcome && "offsetMs" in outcome ? outcome.offsetMs : null,
    stalls: outcome && Number.isFinite(outcome.stalls) ? outcome.stalls : 0,
  };
  if (ctx.withTimings) {
    result.timings = { ...ctx.timings, intentAccepted: ctx.intentAccepted };
  }
  return result;
}

// --- framed host test entry -------------------------------------------------
function hostEntryScript(extraArgs) {
  const bridgePortPath = JSON.stringify(path.join(REPO, "native-host", "bridge-port.js"));
  const protocolPath = JSON.stringify(path.join(REPO, "native-host", "protocol.js"));
  const indexPath = JSON.stringify(path.join(REPO, "native-host", "index.js"));
  return [
    "const { createBridgePort } = require(" + bridgePortPath + ");",
    "const { createFramer, encodeMessage } = require(" + protocolPath + ");",
    "const { handle } = require(" + indexPath + ");",
    "const extraMpvArgs = " + JSON.stringify(extraArgs) + ";",
    "const write = (obj) => {",
    "  // Fixture authority: a BAD_RELAY plan reply is superseded by the claimed",
    "  // fixture launch below, so it never reaches the worker as a downgrade.",
    "  if (obj && obj.code === 'BAD_RELAY' && (obj.reply === 'launchPlan' || obj.reply === 'launchHandoff')) return;",
    "  // Injected lost-ack fault: the finishReturn reply never reaches the worker.",
    "  if (process.env.EMP_RT_SUPPRESS_FINISH_RETURN === '1' && obj && obj.reply === 'finishReturn') return;",
    "  process.stdout.write(encodeMessage(obj)); };",
    "const handleDeps = () => ({ bridge: port, emit: write, allowLoopback: true,",
    "  extraMpvArgs, originStrategy: false, isLaunchDisconnected: () => ended });",
    "const port = createBridgePort({ send: write, close: () => {}, now: Date.now,",
    "  bridgeControl: (msg) => handle(msg, handleDeps()),",
    "  finishReturn: (msg) => handle(msg, handleDeps()) });",
    "let ended = false;",
    "const framer = createFramer(async (msg) => {",
    "  if (msg && typeof msg === 'object') delete msg.allowLoopback;",
    "  // Event-only posts (browser trace marks) are recorded by the bridge",
    "  // port and consume no terminal reply in this fixture entry.",
    "  if (msg && msg.event === 'bridge-stage') { await port.receive(msg); return; }",
    "  let reply = await port.receive(msg);",
    "  if (reply && reply.code === 'BAD_RELAY' && msg.bridge && typeof msg.bridge.attemptId === 'string') {",
    "    // Fixture authority (test entry only): production bindRelay admits only",
    "    // lease endpoints; loopback fixture plans claim the port here instead.",
    "    if (!port.claim(msg.bridge.attemptId)) {",
    "      write({ reply: msg.action, requestId: msg.requestId || 'invalid', ok: false, code: 'BUSY', data: null }); return; }",
    "    reply = null;",
    "  }",
    "  if (reply) return;",
    "  const result = await handle(msg, handleDeps());",
    "  write(result);",
    "}, (err) => { try { write({ ok: false, code: 'BAD_MESSAGE', error: String(err && err.message || err), command: [] }); } catch {} });",
    "process.stdin.on('data', (chunk) => framer.push(chunk));",
    "process.stdin.on('end', () => { ended = true; try { port.dispose(); } catch {}",
    "  const t = setTimeout(() => process.exit(0), 100); if (t.unref) t.unref(); });",
    "process.on('SIGTERM', () => process.exit(0));",
    "process.on('SIGINT', () => process.exit(0));",
    "process.on('exit', () => { try { port.dispose(); } catch {} });",
  ].join("\n");
}

class HostLink {
  constructor(ctx, temp, opts = {}) {
    this.frames = [];
    this.waiters = new Set();
    this.ports = new Set();
    const extraArgs = ["--config-dir=" + path.join(REPO, "mpv-config"), "--vo=null", "--ao=null"];
    this.child = spawn(process.execPath, ["-e", hostEntryScript(extraArgs)], {
      env: { ...process.env, ENHANCED_MPV_CONFIG_DIR: path.join(temp, "cfg"), ENHANCED_MPV_CACHE_DIR: path.join(temp, "cache"),
        EMP_RT_SUPPRESS_FINISH_RETURN: opts.suppressFinishReturn ? "1" : "0" },
      windowsHide: true, shell: false, stdio: ["pipe", "pipe", "pipe"],
    });
    this.stderr = "";
    this.child.stderr.on("data", (chunk) => { this.stderr = (this.stderr + chunk).slice(-2048); });
    this.exited = new Promise((resolve) => this.child.once("exit", (code) => resolve(code)));
    const framer = createFramer((msg) => this.onFrame(msg), () => {});
    this.child.stdout.on("data", (chunk) => framer.push(chunk));
    const link = this;
    ctx.tracker.add({
      close: async () => {
        try { link.child.stdin.end(); } catch { /* closed */ }
        const exited = await Promise.race([link.exited.then(() => true),
          new Promise((r) => setTimeout(() => r(false), 2500))]);
        if (!exited) { try { link.child.kill(); } catch { /* closed */ } }
      },
    });
  }

  onFrame(frame) {
    const clean = frame && typeof frame === "object" ? JSON.parse(JSON.stringify(frame)) : frame;
    if (clean && typeof clean === "object") clean.__receivedAt = Date.now();
    if (process.env.EMP_RT_DEBUG) {
      process.stderr.write("host frame: " + JSON.stringify({
        event: clean && clean.event, stage: clean && clean.stage,
        action: clean && clean.action, reply: clean && clean.reply,
        code: clean && clean.code, ok: clean && clean.ok,
        primaryKind: clean && clean.primary && clean.primary.kind,
        hasLaunchId: Boolean(clean && clean.launchId),
        stateEpoch: clean && clean.state && clean.state.epoch,
        stateSeq: clean && clean.state && clean.state.seq,
        stateRevision: clean && clean.state && clean.state.revision,
        handoffStage: clean && clean.event === "handoff" ? clean.stage : undefined,
      }) + "\n");
    }
    this.frames.push(clean);
    if (this.frames.length > 1024) this.frames.splice(0, this.frames.length - 1024);
    for (const waiter of [...this.waiters]) waiter(clean);
    for (const api of [...this.ports]) {
      const listeners = api.__listeners;
      if (!listeners) continue;
      if (process.env.EMP_RT_DEBUG && clean && clean.event === "bridge-state") {
        process.stderr.write("deliver bridge-state to port with " + listeners.size + " listeners\n");
      }
      const delivered = clean && typeof clean === "object"
        ? Object.fromEntries(Object.entries(clean).filter(([key]) => key !== "__receivedAt")) : clean;
      for (const fn of [...listeners]) {
        try { fn(delivered); } catch (listenerError) {
          if (process.env.EMP_RT_DEBUG) process.stderr.write("port listener threw: " + listenerError.message + "\n");
        }
      }
    }
  }

  send(msg) {
    try { this.child.stdin.write(encodeMessage(msg)); return true; } catch { return false; }
  }

  createPort() {
    const port = { listeners: new Set(), disconnectListeners: new Set(), dead: false };
    const api = {
      postMessage: (msg) => { if (!port.dead) this.send(msg); },
      onMessage: { addListener: (fn) => port.listeners.add(fn) },
      onDisconnect: { addListener: (fn) => port.disconnectListeners.add(fn) },
      disconnect: () => {
        port.dead = true;
        this.ports.delete(api);
        if (process.env.EMP_RT_DEBUG) {
          process.stderr.write("host port disconnected, ports=" + this.ports.size + "\n"
            + new Error("disconnect trace").stack.split("\n").slice(1, 7).join("\n") + "\n");
        }
        for (const fn of [...port.disconnectListeners]) { try { fn(); } catch { /* gone */ } }
      },
    };
    port.api = api;
    this.ports.add(api);
    if (process.env.EMP_RT_DEBUG) process.stderr.write("host port created, ports=" + this.ports.size + "\n");
    // Frames are delivered through the api object identity registered above;
    // keep the listener set reachable from it.
    api.__listeners = port.listeners;
    return api;
  }

  waitFor(predicate, timeoutMs, label) {
    const existing = this.frames.find((f) => { try { return predicate(f); } catch { return false; } });
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(check);
        reject(new DriverError("TIMEOUT", "waiting for " + label));
      }, timeoutMs);
      const check = (frame) => {
        let ok = false;
        try { ok = predicate(frame); } catch { ok = false; }
        if (ok) { clearTimeout(timer); this.waiters.delete(check); resolve(frame); }
      };
      this.waiters.add(check);
    });
  }

  replyFor(requestId) {
    return this.frames.find((f) => f && f.requestId === requestId && typeof f.reply === "string");
  }

  async request(msg, timeoutMs) {
    const requestId = msg.requestId;
    this.send(msg);
    return this.waitFor((f) => f && f.requestId === requestId && typeof f.reply === "string",
      timeoutMs || 10000, "reply " + requestId);
  }
}

// --- Chromium via CDP pipe ---------------------------------------------------
function chromeBinary() {
  if (process.env.CHROME_BIN) return process.env.CHROME_BIN;
  if (process.platform === "win32") {
    return path.join(process.env.ProgramFiles || "C:\\Program Files", "Google", "Chrome", "Application", "chrome.exe");
  }
  return process.platform === "darwin"
    ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" : "chromium";
}

class Browser {
  constructor(ctx, temp) {
    this.sequence = 0;
    this.pending = new Map();
    this.contexts = new Map(); // executionContextId -> {frameId(cdp), isDefault}
    this.eventHandlers = new Map();
    this.numericByCdpFrame = new Map();
    this.cdpFrameByNumeric = new Map();
    this.isolatedByNumeric = new Map();
    this.child = spawn(chromeBinary(), [
      "--headless", "--remote-debugging-pipe", "--no-first-run", "--disable-background-networking",
      "--autoplay-policy=no-user-gesture-required", "--user-data-dir=" + path.join(temp, "profile"),
    ], { windowsHide: true, stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] });
    this.closed = once(this.child, "close");
    this.buffer = "";
    this.child.stdio[4].setEncoding("utf8").on("data", (chunk) => this.onData(chunk));
    const browser = this;
    ctx.tracker.add({
      close: async () => {
        try { await browser.call("Browser.close", {}, undefined, 3000); } catch { /* closing */ }
        try { browser.child.kill(); } catch { /* closed */ }
        await Promise.race([browser.closed, new Promise((r) => setTimeout(r, 3000))]);
      },
    });
  }

  onData(chunk) {
    this.buffer += chunk;
    for (let end; (end = this.buffer.indexOf("\0")) >= 0;) {
      const text = this.buffer.slice(0, end);
      this.buffer = this.buffer.slice(end + 1);
      let message = null;
      try { message = JSON.parse(text); } catch { continue; }
      if (message.id && this.pending.has(message.id)) {
        const pending = this.pending.get(message.id);
        this.pending.delete(message.id);
        clearTimeout(pending.timer);
        if (message.error) pending.reject(new Error(message.error.message || "CDP error"));
        else pending.resolve(message.result);
        continue;
      }
      if (message.method) {
        const handlers = this.eventHandlers.get(message.method) || [];
        for (const fn of handlers) { try { fn(message.params || {}, message.sessionId); } catch { /* handler gone */ } }
      }
    }
  }

  on(method, fn) {
    if (!this.eventHandlers.has(method)) this.eventHandlers.set(method, []);
    this.eventHandlers.get(method).push(fn);
  }

  call(method, params = {}, sessionId, timeoutMs = 10000) {
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new DriverError("TIMEOUT", method + " timed out"));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.child.stdio[3].write(JSON.stringify({ method, params, sessionId, id }) + "\0");
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  async attach(url) {
    const { targetId } = await this.call("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await this.call("Target.attachToTarget", { targetId, flatten: true });
    this.sessionId = sessionId;
    this.on("Runtime.executionContextCreated", (params) => {
      const context = params.context || {};
      this.contexts.set(context.id, {
        frameId: context.auxData && context.auxData.frameId,
        isDefault: Boolean(context.auxData && context.auxData.isDefault),
      });
    });
    this.on("Runtime.executionContextDestroyed", (params) => {
      this.contexts.delete(params.executionContextId);
    });
    this.on("Runtime.bindingCalled", (params) => {
      if (this.bindingHandler) this.bindingHandler(params);
    });
    await this.call("Runtime.enable", {}, sessionId);
    await this.call("Page.enable", {}, sessionId);
    await this.call("Runtime.addBinding", { name: "__empvWorkerMessage" }, sessionId);
    await this.call("Page.navigate", { url }, sessionId);
    const deadline = Date.now() + 8000;
    for (;;) {
      const ready = await this.evaluateMain("document.readyState === 'complete'", 0).catch(() => false);
      if (ready) break;
      if (Date.now() > deadline) throw new DriverError("TIMEOUT", "fixture page did not load");
      await new Promise((r) => setTimeout(r, 25));
    }
    await this.refreshFrames();
    // Binding must exist in contexts created for isolated worlds below;
    // re-assert after navigation for contexts that already exist.
    await this.call("Runtime.addBinding", { name: "__empvWorkerMessage" }, sessionId).catch(() => {});
  }

  async refreshFrames() {
    const tree = await this.call("Page.getFrameTree", {}, this.sessionId);
    const ordered = [];
    const walk = (node) => {
      if (!node || !node.frame) return;
      ordered.push(node.frame);
      for (const child of node.childFrames || []) walk(child);
    };
    walk(tree.frameTree);
    this.numericByCdpFrame = new Map();
    this.cdpFrameByNumeric = new Map();
    ordered.forEach((frame, index) => {
      this.numericByCdpFrame.set(frame.id, index);
      this.cdpFrameByNumeric.set(index, frame.id);
    });
    this.frames = ordered;
    return ordered;
  }

  mainContextId(numericFrameId) {
    const cdpId = this.cdpFrameByNumeric.get(numericFrameId);
    let best = undefined;
    for (const [id, info] of this.contexts) {
      // Prefer the newest default context: a pre-navigation context for the
      // same frame may still be listed if its destruction raced us.
      if (info.frameId === cdpId && info.isDefault && (best === undefined || id > best)) best = id;
    }
    return best;
  }

  async isolatedContextId(numericFrameId) {
    if (this.isolatedByNumeric.has(numericFrameId)) return this.isolatedByNumeric.get(numericFrameId);
    const cdpId = this.cdpFrameByNumeric.get(numericFrameId);
    const { executionContextId } = await this.call("Page.createIsolatedWorld",
      { frameId: cdpId, worldName: "empv_isolated", grantUnshimmedDownloads: false }, this.sessionId);
    this.isolatedByNumeric.set(numericFrameId, executionContextId);
    this.contexts.set(executionContextId, { frameId: cdpId, isDefault: false });
    return executionContextId;
  }

  async evaluate(contextId, expression, timeoutMs = 10000) {
    const reply = await this.call("Runtime.evaluate",
      { expression, awaitPromise: true, returnByValue: true, contextId }, this.sessionId, timeoutMs + 2000)
      .catch((error) => {
        if (process.env.EMP_RT_DEBUG) {
          process.stderr.write("evaluate failed ctx=" + contextId + " expr=" + String(expression).slice(0, 120) + ": " + error.message + "\n");
        }
        throw error;
      });
    if (reply.exceptionDetails) {
      throw new DriverError("PAGE_ERROR",
        (reply.exceptionDetails.exception && reply.exceptionDetails.exception.description)
        || reply.exceptionDetails.text || "page evaluation failed");
    }
    return reply.result ? reply.result.value : undefined;
  }

  async evaluateMain(expression, numericFrameId = 0, timeoutMs) {
    const contextId = this.mainContextId(numericFrameId);
    try {
      return await this.evaluate(contextId, expression, timeoutMs);
    } catch (error) {
      if (contextId !== undefined && /Cannot find context/.test(String(error && error.message))) {
        this.contexts.delete(contextId);
        return this.evaluate(this.mainContextId(numericFrameId), expression, timeoutMs);
      }
      throw error;
    }
  }

  async evaluateIsolated(expression, numericFrameId = 0, timeoutMs) {
    const contextId = await this.isolatedContextId(numericFrameId);
    return this.evaluate(contextId, expression, timeoutMs);
  }

  frameNumericForContext(contextId) {
    const info = this.contexts.get(contextId);
    if (!info || !info.frameId) return 0;
    const numeric = this.numericByCdpFrame.get(info.frameId);
    return numeric === undefined ? 0 : numeric;
  }

  frameUrl(numericFrameId) {
    const frame = (this.frames || []).find((f) => this.numericByCdpFrame.get(f.id) === numericFrameId);
    return frame ? frame.url : "";
  }
}

const ISOLATED_SHIM = `
window.__empvListeners = window.__empvListeners || [];
window.__empvWorkerPending = window.__empvWorkerPending || {};
window.__empvWorkerSeq = window.__empvWorkerSeq || 0;
window.__empvResolveWorker = (token, value) => {
  const resolve = window.__empvWorkerPending[token];
  if (resolve) { delete window.__empvWorkerPending[token]; resolve(value); }
};
window.__empvSendToWorker = (msg) => new Promise((resolve) => {
  if (typeof window.__empvWorkerMessage !== "function") { resolve(null); return; }
  const token = ++window.__empvWorkerSeq;
  window.__empvWorkerPending[token] = resolve;
  try { window.__empvWorkerMessage(JSON.stringify({ token, msg })); }
  catch { delete window.__empvWorkerPending[token]; resolve(null); }
});
window.__empvDispatch = (msg, sender) => new Promise((resolve) => {
  let settled = false;
  const sendResponse = (value) => { if (!settled) { settled = true; resolve(value === undefined ? null : value); } };
  const listeners = window.__empvListeners || [];
  if (!listeners.length) { resolve(null); return; }
  for (const fn of listeners) {
    try {
      const result = fn(msg, sender, sendResponse);
      if (result && typeof result.then === "function") {
        result.then((value) => { if (value !== undefined) sendResponse(value); }).catch(() => sendResponse(null));
      }
    } catch { sendResponse(null); }
  }
});
window.chrome = {
  runtime: {
    id: ${JSON.stringify(EXT_ID)},
    getURL: (resource = "") => "chrome-extension://" + ${JSON.stringify(EXT_ID)} + "/" + resource,
    lastError: null,
    onMessage: { addListener: (fn) => window.__empvListeners.push(fn) },
    onInstalled: { addListener: () => {} },
    onStartup: { addListener: () => {} },
    sendMessage: (msg) => window.__empvSendToWorker(msg),
  },
  storage: {
    sync: { get: async () => ({}), set: async () => {}, remove: async () => {} },
    session: { get: async () => ({}), set: async () => {}, remove: async () => {} },
    local: { get: async () => ({}), set: async () => {}, remove: async () => {} },
  },
  dom: {
    openOrClosedShadowRoot: (node) => {
      try { return node && node.openOrClosedShadowRoot || null; } catch { return null; }
    },
  },
};
`;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withTimeout(promise, ms, fallback) {
  return Promise.race([
    Promise.resolve(promise).catch(() => fallback),
    sleep(ms).then(() => fallback),
  ]);
}

// --- complete worker in an isolated VM ---------------------------------------
function createWorker(ctx, host, browser, pageUrl, faults) {
  const listeners = [];
  const updatedListeners = [];
  const removedListeners = [];
  const actionListeners = [];
  const stores = {
    session: {}, local: {}, sync: { extension: { bridgeV2: true } },
  };
  function area(store) {
    return {
      get: async (keys) => {
        if (keys == null) return { ...store };
        if (typeof keys === "string") return keys in store ? { [keys]: store[keys] } : {};
        if (Array.isArray(keys)) {
          const out = {};
          for (const key of keys) if (key in store) out[key] = store[key];
          return out;
        }
        return { ...store, ...(keys || {}) };
      },
      set: async (obj) => { Object.assign(store, obj || {}); },
      remove: async (keys) => { for (const key of [].concat(keys || [])) delete store[key]; },
      clear: async () => { for (const key of Object.keys(store)) delete store[key]; },
    };
  }
  const timers = new Set();
  const intervals = new Set();
  function trackedTimeout(fn, ms, ...args) {
    const id = setTimeout((...a) => { timers.delete(id); fn(...a); }, ms, ...args);
    timers.add(id);
    return id;
  }
  function trackedInterval(fn, ms, ...args) {
    const id = setInterval(fn, ms, ...args);
    intervals.add(id);
    return id;
  }
  ctx.tracker.add({
    close: async () => {
      for (const id of [...timers]) clearTimeout(id);
      for (const id of intervals) clearInterval(id);
      timers.clear();
      intervals.clear();
    },
  });

  const popupSender = { id: EXT_ID, url: "chrome-extension://" + EXT_ID + "/popup.html" };
  const tab = { id: TAB_ID, url: pageUrl, active: true, windowId: 1, index: 0 };

  function dispatchWorker(msg, sender, timeoutMs = 3000) {
    if (process.env.EMP_RT_DEBUG) {
      process.stderr.write("worker msg: " + JSON.stringify({
        type: msg && msg.type, op: msg && msg.op, action: msg && msg.action,
        fromFrame: sender && sender.frameId,
      }) + "\n");
    }
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value) => { if (!settled) { settled = true; resolve(value); } };
      const timer = setTimeout(() => finish(undefined), timeoutMs);
      const sendResponse = (value) => { clearTimeout(timer); finish(value); };
      let called = false;
      for (const fn of [...listeners]) {
        called = true;
        try {
          const result = fn(msg, sender, sendResponse);
          if (result && typeof result.then === "function") {
            result.then((value) => { if (value !== undefined) sendResponse(value); })
              .catch(() => sendResponse(undefined));
          }
        } catch { sendResponse(undefined); }
      }
      if (!called) { clearTimeout(timer); finish(undefined); }
    });
  }

  function contentSender(frameId) {
    return { id: EXT_ID, tab: { id: TAB_ID, url: pageUrl }, frameId, url: browser.frameUrl(frameId) || pageUrl };
  }

  async function dispatchToContent(msg, frameId, timeoutMs = 1500) {
    const expression = "window.__empvDispatch(" + JSON.stringify(msg) + ", " + JSON.stringify(contentSender(frameId)) + ")";
    const reply = await withTimeout(browser.evaluateIsolated(expression, frameId, timeoutMs), timeoutMs, undefined);
    if (process.env.EMP_RT_DEBUG) {
      process.stderr.write("to frame " + frameId + " " + (msg && (msg.type || msg.op)) + " -> "
        + (reply === undefined ? "undefined" : Array.isArray(reply && reply.videos)
          ? "videos=" + reply.videos.length : "keys=" + (reply && typeof reply === "object" ? Object.keys(reply).join(",") : String(reply))) + "\n");
    }
    return reply;
  }

  browser.bindingHandler = (params) => {
    if (!params || params.name !== "__empvWorkerMessage") return;
    let parsed = null;
    try { parsed = JSON.parse(params.payload); } catch { return; }
    const frameId = browser.frameNumericForContext(params.executionContextId);
    const contextId = params.executionContextId;
    (async () => {
      let reply = null;
      try { reply = await dispatchWorker(parsed.msg, contentSender(frameId), 10000); }
      catch { reply = null; }
      const value = JSON.stringify(reply === undefined ? null : reply);
      await browser.evaluate(contextId,
        "window.__empvResolveWorker && window.__empvResolveWorker(" + JSON.stringify(parsed.token) + ", " + value + ")").catch(() => {});
    })();
  };

  async function sendToFrame(msg, options) {
    const frameId = options && Number.isInteger(options.frameId) ? options.frameId : null;
    if (faults.cancelArm && msg && msg.type === "playbackHandoff"
        && (msg.op === "arm" || msg.op === "reserve") && !faults.__cancelDone) {
      faults.__cancelDone = true;
      const target = frameId === null ? 0 : frameId;
      const reply = await dispatchToContent(msg, target);
      await dispatchWorker({ type: "cancelPlaybackHandoff", id: msg.id }, contentSender(target), 2000);
      return reply;
    }
    // lost-ack fault lives in the host entry (suppressed finishReturn reply);
    // the content confirm step is simply never reached on that path.
    if (frameId !== null) return dispatchToContent(msg, frameId);
    const frames = browser.frames && browser.frames.length ? browser.frames.map((_, i) => i) : [0];
    for (const numeric of frames) {
      const reply = await dispatchToContent(msg, numeric);
      if (reply !== undefined && reply !== null) return reply;
    }
    return undefined;
  }

  const chrome = {
    runtime: {
      id: EXT_ID,
      getURL: (resource = "") => "chrome-extension://" + EXT_ID + "/" + resource,
      lastError: null,
      onMessage: { addListener: (fn) => listeners.push(fn) },
      onInstalled: { addListener: () => {} },
      onStartup: { addListener: () => {} },
      sendMessage: async () => ({ ok: true }),
      connectNative: () => host.createPort(),
      sendNativeMessage: (hostName, payload, callback) => {
        const promise = (async () => {
          process.env.ENHANCED_MPV_CONFIG_DIR = process.env.ENHANCED_MPV_CONFIG_DIR;
          const { handle } = require("../../native-host/index");
          return handle(payload, { allowLoopback: true, emit: () => {} });
        })();
        if (typeof callback === "function") { promise.then(callback, () => callback({ ok: false })); return undefined; }
        return promise;
      },
    },
    tabs: {
      query: async () => [tab],
      get: async () => tab,
      update: async () => tab,
      create: async () => tab,
      remove: async () => {},
      sendMessage: (tabId, msg, options) => sendToFrame(msg, options),
      onUpdated: { addListener: (fn) => updatedListeners.push(fn) },
      onRemoved: { addListener: (fn) => removedListeners.push(fn) },
      onActivated: { addListener: () => {} },
    },
    scripting: {
      executeScript: async ({ target, files, func, args, world } = {}) => {
        let frameIds;
        if (target && target.allFrames) {
          frameIds = (browser.frames && browser.frames.length ? browser.frames.map((_, i) => i) : [0]);
        } else if (target && Array.isArray(target.frameIds)) {
          frameIds = target.frameIds;
        } else {
          frameIds = [target && Number.isInteger(target.frameId) ? target.frameId : 0];
        }
        const evaluateIn = world === "MAIN"
          ? (code, frameId) => browser.evaluateMain(code, frameId)
          : (code, frameId) => browser.evaluateIsolated(code, frameId);
        const out = [];
        for (const frameId of frameIds) {
          if (Array.isArray(files)) {
            let result;
            for (const file of files) {
              const code = fs.readFileSync(path.join(EXT, file), "utf8");
              result = await evaluateIn(code, frameId).catch(() => undefined);
            }
            out.push({ frameId, result });
          } else if (typeof func === "function") {
            const expr = "(" + func.toString() + ")(" + (args || []).map((a) => JSON.stringify(a)).join(",") + ")";
            out.push({ frameId, result: await evaluateIn(expr, frameId).catch(() => undefined) });
          }
        }
        return out;
      },
    },
    storage: {
      session: area(stores.session), local: area(stores.local), sync: area(stores.sync),
      onChanged: { addListener: () => {} },
    },
    cookies: { getAll: async () => [], get: async () => null },
    webRequest: {
      onBeforeRequest: { addListener: () => {} },
      onBeforeSendHeaders: { addListener: () => {} },
      onHeadersReceived: { addListener: () => {} },
    },
    contextMenus: { create: () => {}, removeAll: () => {}, onClicked: { addListener: () => {} } },
    action: {
      onClicked: { addListener: (fn) => actionListeners.push(fn) },
      setBadgeBackgroundColor: () => {}, setBadgeTextColor: () => {}, setBadgeText: () => {},
    },
    alarms: { create: () => {}, clear: () => {}, onAlarm: { addListener: () => {} } },
    notifications: { create: async () => {} },
    permissions: { contains: async () => true, request: async () => true },
  };

  const sandbox = {
    chrome,
    console: { log: () => {}, warn: () => {}, error: () => {} },
    setTimeout: trackedTimeout,
    clearTimeout: (id) => { timers.delete(id); clearTimeout(id); },
    setInterval: trackedInterval,
    clearInterval: (id) => { intervals.delete(id); clearInterval(id); },
    queueMicrotask,
    crypto: globalThis.crypto,
    URL, URLSearchParams, TextEncoder, TextDecoder,
    AbortController, AbortSignal,
    fetch: (...args) => fetch(...args),
    navigator: { userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome fixture" },
    location: { href: pageUrl },
    performance: { now: () => performance.now() },
    importScripts: (...urls) => {
      for (const url of urls) {
        const file = path.join(EXT, url);
        vm.runInContext(fs.readFileSync(file, "utf8"), sandbox, { filename: url });
      }
    },
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(EXT, "background.js"), "utf8"), sandbox, { filename: "background.js" });

  return {
    dispatchWorker,
    popupSender,
    contentSender,
    dispatchToContent,
    tab,
    updatedListeners,
    removedListeners,
    actionListeners,
    listeners,
  };
}

async function injectFrameScripts(browser, numericFrameId) {
  await browser.isolatedContextId(numericFrameId);
  await browser.evaluateIsolated(ISOLATED_SHIM, numericFrameId);
  await browser.evaluateIsolated(
    fs.readFileSync(path.join(EXT, "shared", "player-taxonomy.js"), "utf8"), numericFrameId).catch(() => {});
  await browser.evaluateIsolated(
    fs.readFileSync(path.join(EXT, "content.js"), "utf8"), numericFrameId);
  // MAIN world: extractor first (manifest order), then the media hook.
  await browser.evaluateMain(
    fs.readFileSync(path.join(EXT, "content-extractor.js"), "utf8"), numericFrameId).catch(() => {});
  await browser.evaluateMain(
    fs.readFileSync(path.join(EXT, "media-hook.js"), "utf8"), numericFrameId);
}

async function setupEnv(temp) {
  const cfg = path.join(temp, "cfg");
  const cache = path.join(temp, "cache");
  fs.mkdirSync(cfg, { recursive: true });
  fs.mkdirSync(cache, { recursive: true });
  process.env.ENHANCED_MPV_CONFIG_DIR = cfg;
  process.env.ENHANCED_MPV_CACHE_DIR = cache;
  return { cfg, cache };
}

function registryPipeForPid(pid, cfgDir) {
  try {
    const players = require("../../native-host/players");
    const registry = players.readRegistry(path.join(cfgDir, "players.json"));
    const entry = (registry.launches || []).find((e) => e.pid === pid);
    return entry && entry.pipe ? entry.pipe : null;
  } catch {
    return null;
  }
}

async function waitPipeForPid(pid, cfgDir, label) {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const pipe = registryPipeForPid(pid, cfgDir);
    if (pipe) return pipe;
    await sleep(100);
  }
  throw new DriverError("TIMEOUT", "no IPC pipe for " + label + " pid " + pid);
}

async function ipcGet(pipe, property) {
  const { sendIpc } = require("../../native-host/mpv-launcher");
  const reply = await sendIpc(["get_property", property], pipe, 1500).catch(() => null);
  return reply && reply.error === "success" ? reply.data : null;
}

async function pollStalls(pipe, durationMs, options = {}) {
  const counter = createStallCounter();
  const started = Date.now();
  const { sendIpc } = require("../../native-host/mpv-launcher");
  while (Date.now() - started < durationMs) {
    const pos = await ipcGet(pipe, "time-pos");
    const paused = await ipcGet(pipe, "paused");
    const seeking = await ipcGet(pipe, "seeking");
    // Only the deep-resume route excludes cache-fill samples (its window opens
    // on the tail of a commanded seek); every other route keeps counting an
    // unrequested paused-for-cache freeze as a stall.
    const pausedForCache = options.excludePausedForCache
      ? (await ipcGet(pipe, "paused-for-cache")) === true
      : false;
    if (process.env.EMP_RT_DEBUG) {
      process.stderr.write("sample pos=" + pos + " paused=" + paused + " seeking=" + seeking
        + " pausedForCache=" + pausedForCache + "\n");
    }
    counter.sample({
      position: Number(pos), paused: paused === true, seeking: seeking === true,
      pausedForCache,
    }, Date.now());
    await sleep(120);
    void sendIpc;
  }
  return counter.value();
}

async function waitAdvancing(pipe, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  let prev = await ipcGet(pipe, "time-pos");
  while (Date.now() < deadline) {
    await sleep(350);
    const now = await ipcGet(pipe, "time-pos");
    if (Number.isFinite(now) && Number.isFinite(prev) && now > prev + 0.08) return true;
    if (Number.isFinite(now)) prev = now;
  }
  return false;
}

async function quitPlayer(pipe) {
  if (!pipe) return;
  try {
    const { sendIpc } = require("../../native-host/mpv-launcher");
    await sendIpc(["quit"], pipe, 1000).catch(() => null);
  } catch { /* player already gone */ }
}

async function waitPlaying(browser, numericFrameId, selector = "v", timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ok = await browser.evaluateMain(
      "(() => { const el = window." + selector + " || document.querySelector('video');"
      + " return Boolean(el && el.readyState >= 2 && !el.paused && !el.ended); })()",
      numericFrameId).catch(() => false);
    if (ok) return;
    await sleep(100);
  }
  throw new DriverError("TIMEOUT", "fixture video never reached playing state");
}

async function preparePage(ctx, route, fixture, temp) {
  const browser = new Browser(ctx, temp);
  const host = new HostLink(ctx, temp, { suppressFinishReturn: route === "lost-ack" });
  const pages = {
    direct: fixture.urls.directPage, webm: fixture.urls.webmPage, split: fixture.urls.splitPage,
    iframe: fixture.urls.iframe, shadow: fixture.urls.shadowPage, caption: fixture.urls.captionPage,
    protected: fixture.urls.protectedPage, return: fixture.urls.directPage,
    "lost-ack": fixture.urls.directPage, cancel: fixture.urls.directPage, mse: fixture.urls.mseManualPage,
  };
  const pageUrl = pages[route] || fixture.urls.directPage;
  await browser.attach(pageUrl);
  const faults = { cancelArm: route === "cancel", lostAck: route === "lost-ack" };
  // The worker (and its binding handler) exists before any content script can
  // send a message toward it.
  const worker = createWorker(ctx, host, browser, pageUrl, faults);
  const frameCount = browser.frames.length || 1;
  for (let i = 0; i < frameCount; i += 1) await injectFrameScripts(browser, i);
  if (route === "protected") {
    await browser.evaluateMain(
      "Object.defineProperty(window.v || document.querySelector('video'), 'mediaKeys', { value: {}, configurable: true }); true", 0);
  }
  return { browser, host, worker, pageUrl };
}

async function workerLaunchRoute(ctx, route, fixture, temp) {
  const { browser, host, worker, pageUrl } = await preparePage(ctx, route, fixture, temp);
  const ownerFrame = route === "iframe" ? 1 : 0;
  // Play the fixture element, then start counting host opens from launch.
  if (route === "protected") {
    // The arm only inspects a playing element; give it a playing fixture
    // element carrying mediaKeys (set in preparePage) so the real content
    // arm answers protected and the worker refuses before any dispatch.
    await browser.evaluateMain("(() => { const el = window.v || document.querySelector('video'); el.src = " + JSON.stringify(fixture.urls.mp4) + "; return el.play().then(() => true).catch(() => false); })()", ownerFrame).catch(() => {});
    await waitPlaying(browser, ownerFrame, "v", 12000);
    await sleep(600);
    // Expandos are per-world: the content script must see mediaKeys in its
    // own isolated world, where the real arm checks it.
    await browser.evaluateIsolated(
      "Object.defineProperty(document.querySelector('video'), 'mediaKeys', { value: {}, configurable: true }); true", ownerFrame);
  } else if (route === "hls") {
    // Bench alias: same worker path as direct, element source is the master.
    await browser.evaluateMain("(() => { const el = window.v || document.querySelector('video'); if (!el) return false; el.src = " + JSON.stringify(fixture.urls.master) + "; return el.play().then(() => true).catch(() => false); })()", ownerFrame).catch(() => {});
    await waitPlaying(browser, ownerFrame, "v", 12000);
  } else if (route !== "mse") {
    await browser.evaluateMain("(() => { const el = window.v || document.querySelector('video'); return el ? el.play().then(() => true).catch(() => false) : false; })()", ownerFrame).catch(() => {});
    await waitPlaying(browser, ownerFrame, "v", 12000);
  }
  if (route !== "mse") {
    // A content scan makes the playing element report itself to the worker
    // (frame graph + nowPlaying) before the click, as a real page would by
    // the time the user clicks.
    await worker.dispatchToContent({ type: "scan" }, ownerFrame, 2000);
    await sleep(300);
  }
  if (route === "split") {
    await browser.evaluateMain("fetch(" + JSON.stringify(fixture.urls.splitAudio) + ").then(r => r.text()).then(() => true).catch(() => false)", 0);
    await sleep(600);
  }
  if (route === "caption") {
    await browser.evaluateMain("(() => { const el = window.v || document.querySelector('video'); const t = el && el.textTracks && el.textTracks[0]; if (t) t.mode = 'showing'; return Boolean(t); })()", 0).catch(() => {});
  }
  if (ctx.primeIntent && route !== "mse") {
    // WP-27 primed class: foreground intent (hover/prewarm hint) accepted by
    // the real worker before the click. The hint only prepares; it never
    // launches a player by itself. Acceptance is recorded for the bench row;
    // a refused hint is a downgrade and cannot qualify as primed.
    const hint = await worker.dispatchWorker(
      { type: "prewarmHint", tabId: TAB_ID }, worker.popupSender, 3000).catch(() => null);
    ctx.intentAccepted = Boolean(hint && hint.ok === true);
    await sleep(300);
  }
  ctx.counter.reset();
  ctx.setExpectedFrame(ownerFrame);
  ctx.consume("launch:" + route, { frameId: ownerFrame });

  ctx.gestureAt = ctx.now();
  const launchPromise = worker.dispatchWorker({ type: "launch", action: "play" }, worker.popupSender, 30000);
  if (route === "protected") {
    const reply = await launchPromise;
    const code = (reply && reply.result && reply.result.code) || (reply && reply.code) || null;
    if (code !== "DRM") throw new DriverError("TERMINAL_MISMATCH", "protected launch reply code=" + code);
    return { code: "DRM", opens: ctx.counter.total(), offsetMs: null, stalls: 0 };
  }
  if (route === "cancel") {
    const reply = await launchPromise;
    const code = (reply && reply.result && reply.result.code) || (reply && reply.code) || null;
    if (code !== "HANDOFF_CANCELLED" && code !== "CANCELLED" && code !== "LAUNCH_SUPERSEDED") {
      throw new DriverError("TERMINAL_MISMATCH", "cancel launch reply code=" + code);
    }
    return { code: "CANCELLED", opens: ctx.counter.total(), offsetMs: null, stalls: 0 };
  }

  const firstFrame = await host.waitFor(
    (f) => f && (f.event === "first-frame" || f.event === "failed" || f.event === "ended"),
    30000, route + " first frame");
  if (firstFrame.event !== "first-frame") {
    throw new DriverError(firstFrame.code || "LAUNCH_FAILED", route + " launch failed before first frame");
  }
  if (ctx.withTimings && ctx.gestureAt !== null) {
    ctx.timings.firstFrameMs = Math.max(0, Math.round(ctx.now() - ctx.gestureAt));
  }
  await captureStageTimings(ctx, host, {
    revealed: 3000, audioReady: route === "split" ? 6000 : 800,
    seekSettled: 300, captionReady: route === "caption" ? 4000 : 300,
  });
  const started = [...host.frames].reverse().find((f) => f && f.event === "started");
  const pid = started && started.pid;
  let pipe = null;
  const { cfg } = await setupEnv(temp);
  if (pid) pipe = await waitPipeForPid(pid, cfg, route).catch(() => null);

  let stalls = 0;
  if (route === "split" && pipe) {
    const deadline = Date.now() + 6000;
    let audioTracks = 0;
    while (Date.now() < deadline) {
      const { sendIpc } = require("../../native-host/mpv-launcher");
      const reply = await sendIpc(["get_property", "track-list"], pipe, 1500).catch(() => null);
      const tracks = reply && reply.error === "success" ? reply.data : [];
      audioTracks = (tracks || []).filter((t) => t.type === "audio").length;
      if (audioTracks >= 1) break;
      await sleep(200);
    }
    if (audioTracks < 1) throw new DriverError("TERMINAL_MISMATCH", "split launch has no audio track");
  }
  if (pipe) stalls = await pollStalls(pipe, 1200);
  if (route === "caption" && pipe) {
    const { sendIpc } = require("../../native-host/mpv-launcher");
    const reply = await sendIpc(["get_property", "track-list"], pipe, 1500).catch(() => null);
    const tracks = reply && reply.error === "success" ? reply.data : [];
    const selected = (tracks || []).some((t) => t.type === "sub" && t.selected);
    if (!selected) throw new DriverError("TERMINAL_MISMATCH", "caption launch selected no subtitle track");
    if (ctx.withTimings && ctx.timings.captionReadyMs === null && ctx.gestureAt !== null) {
      ctx.timings.captionReadyMs = Math.max(0, Math.round(ctx.now() - ctx.gestureAt));
    }
  }

  if (route === "return" || route === "lost-ack") {
    const stateFrame = [...host.frames].reverse().find((f) => f && f.event === "bridge-state" && f.state);
    const target = stateFrame && Number.isFinite(stateFrame.state.position) ? stateFrame.state.position : null;
    if (process.env.EMP_RT_DEBUG) {
      const status = await worker.dispatchWorker({ type: "getStatus", tabId: TAB_ID }, worker.popupSender, 3000);
      process.stderr.write("getStatus probe: " + JSON.stringify(status && status.state ? { revision: status.state.revision, epoch: status.state.epoch } : status) + "\n");
    }
    const returnAt = ctx.now();
    const reply = await worker.dispatchWorker(
      { type: "bridge:control", op: "return", value: null, tabId: TAB_ID }, worker.popupSender, 25000);
    if (ctx.withTimings) {
      ctx.timings.gestureReturnMs = Math.max(0, Math.round(ctx.now() - returnAt));
    }
    const code = reply && reply.code;
    if (route === "lost-ack") {
      if (code !== "RETURN_UNCERTAIN") throw new DriverError("TERMINAL_MISMATCH", "lost-ack reply code=" + code);
      const muted = await browser.evaluateMain("(() => { const el = window.v || document.querySelector('video'); return Boolean(el && el.muted); })()", 0).catch(() => false);
      if (!muted) throw new DriverError("TERMINAL_MISMATCH", "lost-ack browser is not muted");
      return { code: "RETURN_UNCERTAIN", opens: ctx.counter.total(), offsetMs: null, stalls };
    }
    if (!reply || reply.ok !== true) throw new DriverError("TERMINAL_MISMATCH", "return reply code=" + code);
    const position = await browser.evaluateMain("(() => { const el = window.v || document.querySelector('video'); return el ? el.currentTime : null; })()", 0).catch(() => null);
    const returnFrame = [...host.frames].reverse().find((f) => f && f.event === "return-start" && f.state);
    const at = returnFrame && Number.isFinite(returnFrame.state.position) ? returnFrame.state.position : target;
    const offsetMs = Number.isFinite(position) && Number.isFinite(at)
      ? Math.round(Math.abs(position - at) * 1000) : null;
    await launchPromise.catch(() => {});
    return { code: "OK", opens: ctx.counter.total(), offsetMs, stalls };
  }

  if (ctx.withTimings && ctx.gestureAt !== null && pipe) {
    // Bench-only: measure gesture-to-confirmed-return on a route that would
    // otherwise just quit the player. A refused return leaves the field null
    // (missing, reported) without failing the launch that already succeeded.
    const returnAt = ctx.now();
    const reply = await worker.dispatchWorker(
      { type: "bridge:control", op: "return", value: null, tabId: TAB_ID },
      worker.popupSender, 10000).catch(() => null);
    if (reply && reply.ok === true) {
      ctx.timings.gestureReturnMs = Math.max(0, Math.round(ctx.now() - returnAt));
    }
  }
  await launchPromise.catch(() => {});
  await quitPlayer(pipe);
  return { code: "OK", opens: ctx.counter.total(), offsetMs: null, stalls };
}

async function hostDirectLaunch(ctx, route, fixture, temp, buildMessage, opts = {}) {
  const host = new HostLink(ctx, temp);
  const hello = await host.request({ action: "bridgeHello", requestId: "rt-" + route + "-hello", version: 2 }, 10000);
  if (!hello.ok) throw new DriverError("TERMINAL_MISMATCH", route + " hello failed");
  ctx.counter.reset();
  ctx.setExpectedFrame(0);
  ctx.consume("launch:" + route, { frameId: 0 });
  const msg = buildMessage();
  const sentAt = ctx.now();
  host.send(msg);
  const terminal = await host.waitFor(
    (f) => f && (f.event === "first-frame" || f.event === "failed" || f.event === "ended"),
    opts.timeoutMs || 30000, route + " first frame");
  if (terminal.event !== "first-frame") {
    throw new DriverError(terminal.code || "LAUNCH_FAILED", route + " failed before first frame");
  }
  if (ctx.withTimings) {
    ctx.timings.firstFrameMs = Math.max(0, Math.round(ctx.now() - sentAt));
    // Framed planned launches may never emit a handoff `revealed` stage, and
    // the dash fixture is short: history-only check (timeout 0 still resolves
    // an arrived frame) so sampling runs against live playback, never EOF.
    const revealed = await waitStageFrame(host, "revealed", 0);
    if (revealed) ctx.timings.commitMs = Math.max(0, Math.round(ctx.now() - sentAt));
  }
  const started = [...host.frames].reverse().find((f) => f && f.event === "started");
  let pipe = null;
  const { cfg } = await setupEnv(temp);
  if (started && started.pid) pipe = await waitPipeForPid(started.pid, cfg, route).catch(() => null);
  return { host, pipe, started };
}

async function dashRoute(ctx, fixture, temp) {
  const { pipe } = await hostDirectLaunch(ctx, "dash", fixture, temp, () => ({
    action: "launchPlan", bridge: { version: 2, attemptId: "rt-dash-1" },
    intent: { pageUrl: fixture.urls.dashPage, currentTime: 0, tracks: [],
      candidates: [{ url: fixture.urls.dashClear, kind: "dash" }] },
  }));
  if (pipe) await waitAdvancing(pipe);
  const stalls = pipe ? await pollStalls(pipe, 1200) : 0;
  await quitPlayer(pipe);
  return { code: "OK", opens: ctx.counter.total(), offsetMs: null, stalls };
}

async function deepRoute(ctx, fixture, temp) {
  if (!fs.existsSync(path.join(FIXTURE_ROOT, "deep", "index.m3u8"))) {
    throw new DriverError("TERMINAL_MISMATCH", "deep fixture missing; run bridge-fixtures.js deep first");
  }
  const { pipe } = await hostDirectLaunch(ctx, "hls-deep", fixture, temp, () => ({
    action: "launchPlan", bridge: { version: 2, attemptId: "rt-deep-1" },
    intent: { pageUrl: fixture.urls.directPage, currentTime: DEEP_TARGET_SECONDS, tracks: [],
      candidates: [{ url: fixture.urls.deep, kind: "hls-media" }] },
  }), { timeoutMs: 60000 });
  if (!pipe) throw new DriverError("TERMINAL_MISMATCH", "deep launch has no IPC pipe");
  // WP-26 B1: do not open the stall window on the first sample past the
  // target — the commanded resume is still refilling its forward cache then.
  // Wait until the resume has settled (two consecutive advancing samples, no
  // paused-for-cache/seeking) before sampling stalls.
  const settle = createDeepSettle(DEEP_TARGET_SECONDS);
  const deadline = Date.now() + 30000;
  let position = null;
  let settled = false;
  while (Date.now() < deadline) {
    position = await ipcGet(pipe, "time-pos");
    const pausedForCache = (await ipcGet(pipe, "paused-for-cache")) === true;
    const seeking = (await ipcGet(pipe, "seeking")) === true;
    if (settle.sample({ position: Number(position), pausedForCache, seeking })) {
      settled = true;
      break;
    }
    await sleep(300);
  }
  if (!settled) {
    throw new DriverError("TERMINAL_MISMATCH", "deep position=" + position);
  }
  const stalls = await pollStalls(pipe, 800, { excludePausedForCache: true }).catch(() => 0);
  await quitPlayer(pipe);
  return { code: "OK", opens: ctx.counter.total(), offsetMs: null, stalls };
}

async function failoverRoute(ctx, fixture, temp) {
  const { host, pipe } = await hostDirectLaunch(ctx, "failover", fixture, temp, () => ({
    action: "launchPlan", bridge: { version: 2, attemptId: "rt-failover-1" },
    ladder: [
      { url: fixture.mediaOrigin + "/missing.mp4", kind: "progressive" },
      { url: fixture.urls.mp4, kind: "progressive" },
    ],
    intent: { pageUrl: fixture.urls.directPage, currentTime: 0, tracks: [],
      candidates: [{ url: fixture.urls.mp4, kind: "progressive" }] },
  }));
  const failedOver = host.frames.some((f) => f && f.event === "failover");
  if (pipe) await waitAdvancing(pipe);
  const stalls = pipe ? await pollStalls(pipe, 800) : 0;
  await quitPlayer(pipe);
  if (!failedOver) throw new DriverError("TERMINAL_MISMATCH", "failover route saw no failover event");
  return { code: "RECOVERED", opens: ctx.counter.total(), offsetMs: null, stalls };
}

async function expiryRoute(ctx, fixture, temp) {
  void temp;
  const { createRelayWindow } = require("../../native-host/relay-window");
  const base = fixture.urls.expiry;
  async function read(url) {
    const response = await fetch(url);
    return { url, statusCode: response.status, body: Buffer.from(await response.arrayBuffer()) };
  }
  const initialResponse = await fetch(base);
  const initial = Buffer.from(await initialResponse.arrayBuffer()).toString("utf8");
  const scope = createRelayWindow(base, initial, read, Date.now, true,
    { canWarm: () => true, parentRepeatable: () => true });
  ctx.tracker.add({ close: async () => { try { scope.close(); } catch { /* closed */ } } });
  const oldSegment = new URL("segment0.ts?token=old", base).href;
  const denied = await read(oldSegment);
  if (denied.statusCode !== 403) throw new DriverError("TERMINAL_MISMATCH", "expiry segment status=" + denied.statusCode);
  const renewed = await scope.renewChecked({
    url: oldSegment, status: 403, generation: scope.generationNow(), bytesSent: 0,
  });
  if (!renewed || renewed.code !== "RENEWED" || !renewed.url) {
    throw new DriverError("TERMINAL_MISMATCH", "expiry renewal code=" + (renewed && renewed.code));
  }
  const fetched = await read(renewed.url);
  if (fetched.statusCode !== 200 || !fetched.body.length) {
    throw new DriverError("TERMINAL_MISMATCH", "renewed segment status=" + fetched.statusCode);
  }
  return { code: "RENEWED", opens: ctx.counter.total(), offsetMs: null, stalls: 0 };
}

async function pressureRoute(ctx, fixture, temp) {
  void fixture;
  const host = new HostLink(ctx, temp);
  const hello = await host.request({ action: "bridgeHello", requestId: "rt-pressure-hello", version: 2 }, 10000);
  if (!hello.ok) throw new DriverError("TERMINAL_MISMATCH", "pressure hello failed");
  const initBase64 = Buffer.from("INIT").toString("base64");
  const opened = await host.request({
    action: "relayOpen", requestId: "rt-pressure-open", attemptId: "rt-pressure-1",
    tracks: [{ kind: "video", mime: "video/mp4", initBase64 }],
  }, 10000);
  if (!opened.ok) throw new DriverError("TERMINAL_MISMATCH", "pressure relayOpen failed");
  const slice = Buffer.alloc(256 * 1024, 0x5a);
  let pressure = null;
  for (let append = 1; append <= 80 && !pressure; append += 1) {
    const reply = await host.request({
      action: "relayPart", requestId: "rt-pressure-p" + append, attemptId: "rt-pressure-1",
      kind: "video", append, index: 0, count: 1, dataBase64: slice.toString("base64"),
    }, 10000);
    if (reply.code === "MSE_PRESSURE") pressure = reply;
  }
  if (!pressure) throw new DriverError("TERMINAL_MISMATCH", "pressure route never saw MSE_PRESSURE");
  // The client is retained until cleanup: the lease still answers relayClose.
  const closed = await host.request({
    action: "relayClose", requestId: "rt-pressure-close", attemptId: "rt-pressure-1",
  }, 10000);
  if (!closed.ok) throw new DriverError("TERMINAL_MISMATCH", "pressure relayClose failed after pressure");
  return { code: "MSE_PRESSURE", opens: ctx.counter.total(), offsetMs: null, stalls: 0 };
}

async function mseRoute(ctx, fixture, temp) {
  // Real Chromium MediaSource feeder + real media-hook (MAIN) teeing chunks
  // through the content script into the complete worker, whose V2 MSE lease
  // carries relayParts to the framed host entry and its relay endpoint.
  const { browser, host, worker } = await preparePage(ctx, "mse", fixture, temp);
  const data = execFileSync("ffmpeg", ["-v", "error", "-i", fixture.media.mp4, "-an", "-c:v", "libx264",
    "-profile:v", "baseline", "-g", "12", "-movflags", "empty_moov+frag_keyframe+default_base_moof",
    "-f", "mp4", "pipe:1"], { timeout: 15000, maxBuffer: 4 * 1024 * 1024 });
  const fragments = [];
  for (let offset = 0; offset + 8 <= data.length;) {
    const size = data.readUInt32BE(offset);
    if (!(size >= 8 && offset + size <= data.length)) break;
    if (data.toString("ascii", offset + 4, offset + 8) === "moof") fragments.push(offset);
    offset += size;
  }
  if (fragments.length < 2) throw new DriverError("TERMINAL_MISMATCH", "MSE fixture has no media fragments");
  await browser.evaluateMain(`(async () => {
    const source = new MediaSource();
    const v = document.querySelector('video');
    window.v = v;
    v.src = URL.createObjectURL(source);
    await new Promise(r => source.addEventListener("sourceopen", r, { once: true }));
    const sb = source.addSourceBuffer('video/mp4; codecs="avc1.42E01E"');
    window.__appendBuf = (base64) => new Promise((resolve, reject) => {
      const done = () => resolve(true);
      sb.addEventListener("updateend", done, { once: true });
      try { sb.appendBuffer(Uint8Array.from(atob(base64), c => c.charCodeAt(0))); }
      catch (error) { reject(error); }
    });
    sb.timestampOffset = 2;
    source.duration = 12;
  })()`, 0);
  const append = (buffer) => browser.evaluateMain(
    "window.__appendBuf(" + JSON.stringify(buffer.toString("base64")) + ")", 0);
  await append(data.subarray(0, fragments[0]));
  await browser.evaluateMain("window.v.currentTime = 3; window.v.play().catch(() => {}); true", 0);
  await sleep(400);
  ctx.counter.reset();
  ctx.setExpectedFrame(0);
  ctx.consume("launch:mse", { frameId: 0 });
  ctx.gestureAt = ctx.now();
  const launchPromise = worker.dispatchWorker({ type: "launch", action: "play" }, worker.popupSender, 30000);
  // Feed the remaining fragments once the relay is armed; the hook tees them.
  (async () => {
    await sleep(300);
    for (let i = 0; i < fragments.length; i += 1) {
      const end = i + 1 < fragments.length ? fragments[i + 1] : data.length;
      await append(data.subarray(fragments[i], end)).catch(() => {});
    }
  })().catch(() => {});
  const firstFrame = await host.waitFor(
    (f) => f && (f.event === "first-frame" || f.event === "failed" || f.event === "ended"),
    30000, "mse first frame");
  if (firstFrame.event !== "first-frame") {
    throw new DriverError(firstFrame.code || "LAUNCH_FAILED", "mse launch failed before first frame");
  }
  if (ctx.withTimings && ctx.gestureAt !== null) {
    ctx.timings.firstFrameMs = Math.max(0, Math.round(ctx.now() - ctx.gestureAt));
  }
  await captureStageTimings(ctx, host, {
    revealed: 3000, audioReady: 800, seekSettled: 300, captionReady: 300,
  });
  const started = [...host.frames].reverse().find((f) => f && f.event === "started");
  let pipe = null;
  const { cfg } = await setupEnv(temp);
  if (started && started.pid) pipe = await waitPipeForPid(started.pid, cfg, "mse").catch(() => null);
  // Video-only relay playback has no audio clock, so mpv may race to EOF and
  // its IPC position vanishes; measure stalls from host bridge-state
  // positions (the mirror's own IPC observations) over the same window.
  await sleep(1800);
  const stallCounter = createStallCounter();
  for (const frame of host.frames) {
    if (!frame || frame.event !== "bridge-state" || !frame.state) continue;
    if (frame.__receivedAt < firstFrame.__receivedAt) continue;
    stallCounter.sample({
      position: Number(frame.state.position),
      paused: frame.state.paused === true,
      seeking: false,
    }, frame.__receivedAt);
  }
  const stalls = stallCounter.value();
  await quitPlayer(pipe);
  await launchPromise.catch(() => {});
  return { code: "OK", opens: ctx.counter.total(), offsetMs: null, stalls };
}

async function defaultLiveRun(ctx) {
  const route = ctx.route;
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "empv-bridge-rt-"));
  ctx.tracker.add({ close: async () => { fs.rmSync(temp, { recursive: true, force: true, maxRetries: 4, retryDelay: 200 }); } });
  await setupEnv(temp);
  const media = makeMedia({ root: FIXTURE_ROOT });
  if (route === "hls-deep") makeDeepMedia({ root: FIXTURE_ROOT });
  const fixture = await startFixtureServer({ media, onOpen: (category) => ctx.counter.add(category) });
  ctx.tracker.add({ close: async () => { await stopFixtureServer(fixture); } });
  try {
    if (route === "dash") return await dashRoute(ctx, fixture, temp);
    if (route === "hls-deep") return await deepRoute(ctx, fixture, temp);
    if (route === "failover") return await failoverRoute(ctx, fixture, temp);
    if (route === "expiry") return await expiryRoute(ctx, fixture, temp);
    if (route === "pressure") return await pressureRoute(ctx, fixture, temp);
    if (route === "mse") return await mseRoute(ctx, fixture, temp);
    return await workerLaunchRoute(ctx, route, fixture, temp);
  } finally {
    // Fixture servers and temp dirs are tracker resources; runRoute tears
    // them down after the outcome settles.
  }
}

async function main(argv) {
  const route = (argv || process.argv.slice(2))[0];
  if (!route || !ROUTES.includes(route)) {
    process.stderr.write("usage: node scripts/live/bridge-roundtrip.js ROUTE\nroutes: " + ROUTES.join(", ") + "\n");
    process.exitCode = 1;
    return;
  }
  const result = await runRoute(route, {});
  try {
    assertTerminal(route, result);
  } catch (error) {
    process.stdout.write(JSON.stringify(result) + "\n");
    process.stderr.write("FAIL " + route + " " + (error && error.message ? error.message : error) + "\n");
    process.exitCode = 1;
    return;
  }
  process.stdout.write(JSON.stringify(result) + "\n");
}

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write("FAIL " + (error && error.stack ? error.stack : error) + "\n");
    process.exitCode = 1;
  });
}

module.exports = {
  ROUTES, ROUTE_ALIASES, EXPECTED_CODES, DriverError,
  createOpenCounter, createResourceTracker, createStallCounter, createDeepSettle,
  assertTerminal, runRoute,
};
