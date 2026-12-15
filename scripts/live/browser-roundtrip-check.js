"use strict";

// A real Chromium media element and real mpv. The private debugging pipe
// substitutes for extension registration and carries only fixture messages.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawn, execFileSync } = require("node:child_process");
const { once } = require("node:events");
const { start, stop } = require("../fixtures/server");
const { launchPlanned, handle, getActiveControls } = require("../../native-host/index");
const { sendIpc } = require("../../native-host/mpv-launcher");
const { uniqueIpcPipe } = require("../../native-host/resolve-cache");

function debuggingPipe(child) {
  let sequence = 0;
  let buffer = "";
  const requests = new Map();
  child.stdio[4].setEncoding("utf8").on("data", (chunk) => {
    buffer += chunk;
    for (let end; (end = buffer.indexOf("\0")) >= 0;) {
      const reply = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      const pending = requests.get(reply.id);
      if (!pending) continue;
      requests.delete(reply.id);
      clearTimeout(pending.timer);
      if (reply.error) pending.reject(new Error(reply.error.message));
      else pending.resolve(reply.result);
    }
  });
  return (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => { requests.delete(id); reject(new Error(method + " timeout")); }, 8000);
    requests.set(id, { resolve, reject, timer });
    child.stdio[3].write(JSON.stringify({ method, params, sessionId, id }) + "\0");
  });
}

async function startMseFixture(evaluate, fixture, root) {
  // The first fragment is already playing when the extension arms the tee.
  const data = execFileSync("ffmpeg", ["-v", "error", "-i", fixture.media.mp4, "-an", "-c:v", "libx264",
    "-profile:v", "baseline", "-g", "12", "-movflags", "empty_moov+frag_keyframe+default_base_moof",
    "-f", "mp4", "pipe:1"], { timeout: 15000, maxBuffer: 4 * 1024 * 1024 });
  const fragments = [];
  for (let offset = 0; offset + 8 <= data.length;) {
    const size = data.readUInt32BE(offset);
    assert.ok(size >= 8 && offset + size <= data.length);
    if (data.toString("ascii", offset + 4, offset + 8) === "moof") fragments.push(offset);
    offset += size;
  }
  assert.ok(fragments.length >= 2);
  await evaluate(fs.readFileSync(path.join(root, "browser-extension/media-hook.js"), "utf8"));
  await evaluate(`(async () => {
    const source = new MediaSource();
    v.src = URL.createObjectURL(source);
    await new Promise(r => source.addEventListener("sourceopen", r, { once: true }));
    const sb = source.addSourceBuffer('video/mp4; codecs="avc1.42E01E"');
    window.append = data => new Promise(resolve => {
      sb.addEventListener("updateend", resolve, { once: true });
      sb.appendBuffer(Uint8Array.from(atob(data), c => c.charCodeAt(0)));
    });
    sb.timestampOffset = 2;
    source.duration = 12;
  })()`);
  const append = (buffer) => evaluate("append(" + JSON.stringify(buffer.toString("base64")) + ").then(() => true)");
  await append(data.subarray(0, fragments[0]));
  await append(data.subarray(fragments[0], fragments[5]));
  await evaluate("v.currentTime = 3; v.play()");
  const hook = await evaluate('new Promise(r => receive({ type: "mseStart", src: v.currentSrc }, {}, r))');
  assert.ok(hook.ok && !hook.hasDrm);
  assert.equal(hook.offset, 2);
  const relay = await handle({ action: "mseStart", tracks: hook.tracks });
  relay.offset = hook.offset;
  try {
    await append(data.subarray(fragments[5]));
    const chunks = await evaluate("window.chunks.splice(0)");
    assert.ok(chunks.length > 0);
    for (const chunk of chunks) {
      assert.ok((await handle({ action: "mseChunk", token: relay.token, ...chunk })).ok);
    }
    return relay;
  } catch (error) {
    await handle({ action: "mseStop", token: relay.token });
    throw error;
  }
}

// Supply a decodable prefix then hold the connection open. This exercises
// post-commit starvation with a real demuxer, without injecting host events.
async function stalledSource(fixture) {
  const prefix = execFileSync("ffmpeg", ["-v", "error", "-i", fixture.media.mp4, "-t", "4",
    "-c:v", "libx264", "-g", "12", "-c:a", "aac", "-movflags", "empty_moov+frag_keyframe+default_base_moof+skip_trailer",
    "-f", "mp4", "pipe:1"], { timeout: 15000, maxBuffer: 4 * 1024 * 1024 });
  const server = require("node:http").createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "video/mp4" });
    res.write(prefix);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { url: "http://127.0.0.1:" + server.address().port + "/stream.mp4",
    close() { server.close(); server.closeAllConnections(); } };
}

async function main() {
  const root = path.resolve(__dirname, "../..");
  const dist = path.join(root, "dist");
  fs.mkdirSync(dist, { recursive: true });
  const temp = fs.mkdtempSync(path.join(dist, "roundtrip-"));
  process.env.ENHANCED_MPV_CONFIG_DIR = temp;
  process.env.ENHANCED_MPV_CACHE_DIR = temp;
  const browser = process.env.CHROME_BIN || (process.platform === "win32"
    ? path.join(process.env.ProgramFiles, "Google/Chrome/Application/chrome.exe")
    : process.platform === "darwin" ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" : "chromium");
  const fixture = await start();
  const route = process.argv[2] || "mp4";
  assert.ok(["page", "mp4", "mse", "failover", "recovery", "seek", "loader", "drift", "paused",
    "return-paused", "return-reject"].includes(route));
  // Drive the production worker's decision instead of copying its timing
  // thresholds into this benchmark. Only the transport is substituted.
  const worker = fs.readFileSync(path.join(root, "browser-extension/background.js"), "utf8");
  // The handoff state machine plus the launch-status notes it records. The tab
  // pause helpers it also names stay unused in this benchmark.
  const notesAt = worker.indexOf("let launchHandoffNotes = null;");
  const handoffSource = worker.slice(notesAt >= 0 ? notesAt : worker.indexOf("function holdPageHandoff("),
    worker.indexOf("function beginHandoff("));
  // WP-24: the slice's launch-status proxies delegate to the shared helper;
  // prepend it (plus shape-faithful diagnostic stubs for the slice) so the
  // extracted VM evaluates cold exactly as production does.
  const launchStatusSource = fs.readFileSync(
    path.join(root, "browser-extension/shared/launch-status.js"), "utf8");
  const { holdPageHandoff, sampleHandoff } = require("node:vm").runInNewContext(
    launchStatusSource +
    "\nfunction diagnosticUrlParts() { return { host: \"\", pathShape: \"non-http\", queryParameterNames: [], expiryTimestamps: [] }; }\n" +
    "function diagnosticStderrTail(value) { return (Array.isArray(value) ? value : []).slice(-8).map((line) => String(line || \"\").slice(0, 300)).filter(Boolean); }\n" +
    "async function quietOtherMedia() {}\nfunction bgLog() {}\n" + handoffSource +
    "\n({ holdPageHandoff, sampleHandoff })");
  const liveCaption = route === "page" || route === "loader" || route === "drift" || route === "recovery";
  const returnRoute = route === "return-paused" || route === "return-reject";
  const pageUrl = fixture.appOrigin + "/roundtrip.html";
  const child = spawn(browser, ["--headless", "--remote-debugging-pipe", "--no-first-run", "--disable-background-networking",
    "--autoplay-policy=no-user-gesture-required", "--user-data-dir=" + path.join(temp, "profile")],
  { windowsHide: true, stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] });
  const closed = once(child, "close");
  const cdp = debuggingPipe(child);
  let relay, stalled;
  try {
    if (route === "recovery") stalled = await stalledSource(fixture);
    const { targetId } = await cdp("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await cdp("Target.attachToTarget", { targetId, flatten: true });
    const evaluate = async (expression) => {
      const reply = await cdp("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId);
      if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description || "Renderer error");
      return reply.result.value;
    };
    await cdp("Page.navigate", { url: pageUrl }, sessionId);
    const deadline = performance.now() + 5000;
    while (!await evaluate("location.href === " + JSON.stringify(pageUrl) +
        " && document.readyState === 'complete'").catch(() => false)) {
      if (performance.now() > deadline) throw new Error("Fixture did not load");
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    await evaluate(`(async () => {
      if (!document.body) await new Promise(r => addEventListener("DOMContentLoaded", r, { once: true }));
      window.v = document.createElement("video");
      document.body.replaceChildren(v);
      window.chunks = [];
      if (${JSON.stringify(route)} !== "mse") {
        v.src = ${JSON.stringify(fixture.urls.mp4)};
        await v.play();
        await new Promise(r => v.requestVideoFrameCallback(r));
      }
      window.chrome ||= {};
      chrome.runtime = { sendMessage: async m => { if (m.type === "mseChunk") chunks.push(m); }, onMessage: { addListener: fn => window.receive = fn } };
      chrome.storage = { sync: { get: async () => ({}) } };
      window.request = (op, position, rate) => new Promise(resolve =>
        receive({ type: "playbackHandoff", id: "fixture", op, src: v.currentSrc, position, rate }, {}, resolve));
    })()`);
    await evaluate(fs.readFileSync(path.join(root, "browser-extension/content.js"), "utf8"));
    if (route === "mse") relay = await startMseFixture(evaluate, fixture, root);
    await evaluate("v.playbackRate = 1.25");
    const captionUrl = fixture.appOrigin + "/unavailable.vtt";
    if (route === "mp4" || liveCaption) {
      const helper = fs.readFileSync(path.join(root, "browser-extension/shared/browser-subtitles.js"), "utf8");
      await evaluate(helper + "\nwindow.fixtureCues = readBrowserSubtitle;");
    }
    if (liveCaption) {
      await evaluate(`(() => {
        const track = v.addTextTrack("captions", "Live captions", "en");
        track.addCue(new VTTCue(0, 9, "Showing dialogue"));
        track.mode = "showing";
      })()`);
    }
    const armedAt = performance.now();
    const armed = await evaluate(route === "loader" ? 'request("reserve")' : 'request("arm")');
    assert.equal(armed.ok, true);
    await evaluate(`window.requestReturnOp = (op, state, returnId) => new Promise(resolve =>
      receive({ type: "playbackHandoff", id: "fixture", op, src: v.currentSrc, returnId, state,
        doc: ${JSON.stringify(armed.doc || null)}, route: ${JSON.stringify(armed.route ?? null)} }, {}, resolve));`);
    const pageTracks = [];
    if (liveCaption) {
      assert.equal(armed.caption.language, "en");
      const url = "blob:empv-text/0";
      const inlineVtt = await evaluate(`fixtureCues("blob:empv-text/0", {
        ...${JSON.stringify(armed.caption)}, playerSrc: v.currentSrc, owned: true
      })`);
      assert.ok(inlineVtt.includes("Showing dialogue"));
      pageTracks.push({ ...armed.caption, url, inlineVtt, selected: true });
    }
    const pipe = uniqueIpcPipe(process.pid, 1);
    const src = relay?.videoRelayUrl || (route === "page" ? pageUrl : fixture.urls.mp4);
    const entry = { url: src, kind: route === "page" ? "page" : "mp4",
      ...(relay ? { liveBoosted: true, verified: true } : {}) };
    const offset = relay?.offset || 0;
    const measured = {};
    const elapsed = () => Math.round(performance.now() - armedAt);
    let failure;
    const operations = [];
    const owner = {
      corrections: 0, rate: armed.rate, offset, feeder: Boolean(relay), loader: armed.loader,
      current: () => true, release: () => assert.fail("Browser refused the cutover"),
      frame: (op, target) => evaluate("request(" + JSON.stringify(op) + "," + JSON.stringify(target) + ")"),
    };
    const watchdog = setTimeout(() => { void sendIpc(["quit"], pipe); }, 15000);
    let bridgeState = null;
    async function waitBridgeState(predicate, label) {
      const end = performance.now() + 8000;
      while (performance.now() < end) {
        if (bridgeState && predicate(bridgeState)) return bridgeState;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.fail("bridge state not ready: " + label);
      return null;
    }
    async function startReturnAttempt(label) {
      const controls = getActiveControls();
      assert.ok(controls, "active controls exist for the return route");
      const needPaused = route === "return-paused";
      const st = await waitBridgeState(
        (s) => s.phase === "playing" && (!needPaused || s.paused === true), label);
      measured.returnAttempts = (measured.returnAttempts || 0) + 1;
      const attempt = measured.returnAttempts;
      const result = await controls.apply({
        requestId: "roundtrip-return-" + attempt + "-" + label,
        revision: st.revision, epoch: st.epoch, attemptId: st.attemptId,
        op: "return", value: null,
      });
      measured["returnResult" + attempt] = result;
      return result;
    }
    async function checkCaption() {
      const deadline = performance.now() + 3000;
      do {
        const tracks = (await sendIpc(["get_property", "track-list"], pipe)).data || [];
        if (tracks.some((item) => item.type === "sub" && item.external && item.selected && item.title === "Live captions")) {
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 30));
      } while (performance.now() < deadline);
      assert.fail("Selected caption missing");
    }
    async function receive(event) {
      if (event.event === "planned") {
        measured.planMs = elapsed();
        holdPageHandoff(owner, event);
        if (owner.pageHold) {
          assert.equal((await owner.pageHold).paused, true);
          measured.pauseMs = elapsed();
        }
      }
      assert.notEqual(event.event, "caption-unavailable");
      if (event.event === "started") measured.startedMs = elapsed();
      if (event.event === "first-frame") measured.frameMs = elapsed();
      if ((route === "failover" || stalled) && event.event === "failover") {
        if (stalled) {
          assert.ok(measured.commitMs && event.position > 1, "stall must occur after playback");
          measured.lastPosition = event.position;
        }
        assert.equal(event.handoffEligible, true);
        measured.sameSourceFailover = true;
      }
      if (event.event === "caption-request") {
        const cues = await evaluate(`(async () => {
          const track = v.addTextTrack("captions", "Live captions", "en");
          track.mode = "hidden";
          track.addCue(new VTTCue(0, 9, "Browser dialogue"));
          return fixtureCues(${JSON.stringify(captionUrl)}, { owned: true, label: "Live captions", language: "en" });
        })()`);
        assert.ok(cues.includes("Browser dialogue"));
        await handle({ action: "browserCaptionReply", launchId: event.launchId, inlineVtt: cues });
        return;
      }
      if (event.event === "bridge-state") { bridgeState = event.state; return; }
      if (event.event === "return-start" && returnRoute) {
        const at = performance.now();
        const state = { ...event.state, position: event.state.position + offset };
        const prep = await evaluate(`requestReturnOp("prepareReturn", ${JSON.stringify(state)}, ${JSON.stringify(event.returnId)})`);
        assert.equal(prep.ok, true, "prepareReturn accepted");
        const applied = await evaluate(`requestReturnOp("applyReturn", ${JSON.stringify(state)}, ${JSON.stringify(event.returnId)})`);
        if (!applied.ok) {
          measured.firstApplyCode = applied.code;
          const aborted = await evaluate(`requestReturnOp("abortReturn", ${JSON.stringify(state)}, ${JSON.stringify(event.returnId)})`);
          assert.equal(aborted.ok, true);
          const fin = await handle({
            action: "finishReturn", requestId: "fr-" + event.returnId + "-rejected",
            launchId: event.launchId, attemptId: event.attemptId, epoch: event.epoch,
            returnId: event.returnId, outcome: "rejected",
          });
          assert.equal(fin.ok, true);
          return;
        }
        measured.returnFrameMs = Math.round(performance.now() - at);
        if (route === "return-paused") {
          measured.returnPaused = await evaluate("v.paused === true && v.muted === true");
          measured.returnErrorMs = Math.round(
            Math.abs((await evaluate("v.currentTime")) - state.position) * 1000);
        } else {
          const framePosition = await evaluate(
            "new Promise(r => v.requestVideoFrameCallback((_, f) => r(f.mediaTime)))").catch(() => null);
          const pos = Number.isFinite(framePosition) ? framePosition : await evaluate("v.currentTime");
          measured.returnErrorMs = Math.round(Math.abs(pos - state.position) * 1000);
        }
        assert.ok(measured.returnErrorMs <= 450, "return position error within 450 ms");
        const fin = await handle({
          action: "finishReturn", requestId: "fr-" + event.returnId + "-applied",
          launchId: event.launchId, attemptId: event.attemptId, epoch: event.epoch,
          returnId: event.returnId, outcome: "applied",
        });
        assert.equal(fin.ok, true);
        assert.equal(fin.code, "OK");
        const conf = await evaluate(`requestReturnOp("confirmReturn", ${JSON.stringify(state)}, ${JSON.stringify(event.returnId)})`);
        assert.equal(conf.ok, true);
        measured.returnConfirmed = true;
        return;
      }
      if (event.event !== "handoff") return;
      const control = (op, extra) => handle({ action: "handoffControl", op, launchId: event.launchId, ...extra });
      if (event.stage === "position" || event.stage === "unlocked") {
        measured.motionMs ??= elapsed();
        if (event.stage === "position") assert.equal(event.advancing, true);
        // Universal pause invariant: every non-relay launch owns the element before the host
        // spawns, so the browser is already paused here. A relay feeder keeps playing muted.
        if (!owner.committing) assert.equal(await evaluate(relay ? "!v.paused" : "v.paused"), true);
        let sent;
        const report = route === "drift" ? { ...event, advancing: false } : event;
        await sampleHandoff(owner, report, (op, data) => {
          if (op === "commit") measured.cutErrorMs = Math.round(Math.abs(event.position - data.position) * 1000);
          if (op === "loader") measured.loader = true;
          sent = control(op, data);
        });
        assert.equal((await sent).ok, true);
      } else if (event.stage === "committed") {
        measured.commitMs = elapsed();
        assert.equal(await evaluate(relay ? "!v.paused && v.muted" : "v.paused"), true);
        await evaluate('request("finish")');
        await control("finish");
        if (route === "mp4" || liveCaption) {
          await checkCaption();
          measured.selectedCaption = true;
        }
        assert.equal((await sendIpc(["get_property", "speed"], pipe)).data, 1.25);
        await sendIpc(["set_property", "speed", 1.5], pipe);
        if (returnRoute) {
          if (route === "return-paused") {
            await sendIpc(["set_property", "pause", true], pipe);
          }
          if (route === "return-reject") {
            await evaluate('window.__origPlay = v.play.bind(v); v.play = async () => { throw new Error("denied by return-reject route"); };');
            const refused = await startReturnAttempt("reject");
            assert.equal(refused.ok, false);
            assert.equal(refused.code, "RETURN_REFUSED");
            measured.firstReturnCode = refused.code;
            assert.equal((await sendIpc(["get_property", "pause"], pipe)).data, false,
              "mpv pause restored after the refusal");
            await evaluate("v.play = window.__origPlay;");
          }
          const done = await startReturnAttempt("main");
          assert.equal(done.ok, true, "return transaction applied and confirmed");
          return;
        }
        if (stalled) return;
        await sendIpc(["script-message", "enhanced-mpv-browser-return"], pipe);
      } else if (event.stage === "recovered" && stalled) {
        assert.equal((await sendIpc(["get_property", "speed"], pipe)).data, 1.5);
        const position = (await sendIpc(["get_property", "time-pos"], pipe)).data;
        measured.resumeErrorMs = Math.round(1000 * Math.abs(position - measured.lastPosition));
        assert.ok(measured.resumeErrorMs <= 450, "recovery lost the last position");
        await checkCaption();
        measured.recoveredCaption = true;
        await sendIpc(["script-message", "enhanced-mpv-browser-return"], pipe);
      } else if (event.stage === "return-request") await control("beginReturn");
      else if (event.stage === "return") {
        const at = performance.now();
        const reply = await evaluate('request("return",' + (event.position + offset) + ',' + event.rate + ')');
        assert.equal(reply.ok, true);
        assert.equal(await evaluate("!v.paused && !v.muted && v.playbackRate === 1.5"), true);
        const position = await evaluate("new Promise(r => v.requestVideoFrameCallback((_, f) => r(f.mediaTime)))");
        measured.returnFrameMs = Math.round(performance.now() - at);
        measured.returnErrorMs = Math.round(Math.abs(position - event.position - offset) * 1000);
        assert.ok(measured.returnErrorMs <= 450);
        await control("returned");
      }
    }
    try {
      if (route === "seek") await evaluate("v.currentTime = 3");
      await launchPlanned({ action: "launchHandoff",
        ...(returnRoute ? { bridge: { version: 2, attemptId: "roundtrip-return-1" } } : {}),
        handoffSource: src, handoffLoader: armed.loader,
        handoffFeeder: Boolean(relay), handoffRate: armed.rate,
        // The extension acknowledges the pre-spawn pause, so the player must
        // reveal at its first ready frame instead of aligning to a stopped page.
        ...(route === "paused" ? { handoffPaused: true } : {}),
        ...(route === "page" ? { ladder: [entry] } : {}),
        ...(stalled ? { ladder: [{ ...entry, url: stalled.url, sourceUrl: src }, entry] } : {}),
        ...(route === "failover" ? { ladder: [{ ...entry, url: fixture.appOrigin + "/missing.mp4", sourceUrl: src }, entry] } : {}), intent: {
        pageUrl, candidates: [entry], currentTime: relay ? 0 : armed.position, tracks: pageTracks,
        ...(route === "mp4" ? { requestSelectedCues: true,
          tracks: [{ url: captionUrl, label: "Live captions", language: "en", selected: true }] } : {}),
      } }, (event) => operations.push(receive(event).catch(async (error) => {
        failure ||= error;
        await sendIpc(["quit"], pipe);
      })), { ipcPipe: pipe, allowLoopback: true, originStrategy: false,
        extraMpvArgs: ["--config-dir=" + path.join(root, "mpv-config"), "--vo=null", "--ao=null"] });
      await Promise.all(operations);
      if (failure) throw failure;
      assert.ok(Number.isFinite(measured.returnFrameMs));
      if (route === "page") {
        assert.ok(measured.pauseMs < measured.frameMs && measured.pauseMs < 300);
        assert.ok(measured.loader && measured.selectedCaption);
      }
      if (route === "failover") assert.equal(measured.sameSourceFailover, true);
      if (route === "loader" || route === "drift") assert.ok(measured.loader && measured.selectedCaption);
      if (route === "paused") {
        // A stopped page cannot send an advancing position, so the reveal must
        // arrive through the loader op once the first frame is ready.
        assert.ok(measured.loader, "a paused handoff must reveal at its first ready frame");
        assert.ok(measured.motionMs >= measured.frameMs - 400, "the reveal must follow the ready frame");
      }
      if (route === "return-paused") {
        assert.equal(measured.returnPaused, true, "paused return stayed paused and muted until confirm");
        assert.equal(measured.returnConfirmed, true);
        assert.ok(Number.isFinite(measured.returnErrorMs) && measured.returnErrorMs <= 450);
      }
      if (route === "return-reject") {
        assert.equal(measured.firstReturnCode, "RETURN_REFUSED");
        assert.equal(measured.returnConfirmed, true);
        assert.equal(await evaluate("!v.paused && !v.muted && v.playbackRate === 1.5"), true);
      }
      console.log(JSON.stringify({ route, ...measured }));
    } finally { clearTimeout(watchdog); }
  } finally {
    stalled?.close();
    if (relay) await handle({ action: "mseStop", token: relay.token });
    await cdp("Browser.close").catch(() => child.kill());
    await closed;
    await stop(fixture);
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 });
  }
}

main().catch((error) => { console.error(error.stack || error.message); process.exitCode = 1; });
