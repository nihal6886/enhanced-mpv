"use strict";

// A real Chromium media element and real mpv. The private debugging pipe
// substitutes for extension registration and carries only fixture messages.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { start, stop } = require("../fixtures/server");
const { launchPlanned, handle } = require("../../native-host/index");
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
  const child = spawn(browser, ["--headless", "--remote-debugging-pipe", "--no-first-run", "--disable-background-networking",
    "--autoplay-policy=no-user-gesture-required", "--user-data-dir=" + path.join(temp, "profile")],
  { windowsHide: true, stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] });
  const closed = once(child, "close");
  const cdp = debuggingPipe(child);
  try {
    const { targetId } = await cdp("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await cdp("Target.attachToTarget", { targetId, flatten: true });
    const evaluate = async (expression) => {
      const reply = await cdp("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId);
      if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description || "Renderer error");
      return reply.result.value;
    };
    await cdp("Page.navigate", { url: fixture.urls.twoVideos }, sessionId);
    const deadline = performance.now() + 5000;
    while (!await evaluate("location.href === " + JSON.stringify(fixture.urls.twoVideos) +
        " && document.readyState === 'complete'").catch(() => false)) {
      if (performance.now() > deadline) throw new Error("Fixture did not load");
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    await evaluate(`(async () => {
      if (!document.body) await new Promise(r => addEventListener("DOMContentLoaded", r, { once: true }));
      window.v = document.createElement("video");
      document.body.replaceChildren(v);
      v.src = ${JSON.stringify(fixture.urls.mp4)};
      await v.play();
      await new Promise(r => v.requestVideoFrameCallback(r));
      window.chrome ||= {};
      chrome.runtime = { sendMessage: async () => ({}), onMessage: { addListener: fn => window.receive = fn } };
      chrome.storage = { sync: { get: async () => ({}) } };
      window.request = (op, position) => new Promise(resolve =>
        receive({ type: "playbackHandoff", id: "fixture", op, src: v.currentSrc, position }, {}, resolve));
    })()`);
    await evaluate(fs.readFileSync(path.join(root, "browser-extension/content.js"), "utf8"));
    const armed = await evaluate('request("arm")');
    assert.equal(armed.ok, true);
    const pipe = uniqueIpcPipe(process.pid, 1);
    const src = fixture.urls.mp4;
    const measured = {};
    let failure;
    const operations = [];
    const watchdog = setTimeout(() => { void sendIpc(["quit"], pipe); }, 15000);
    async function receive(event) {
      if (event.event !== "handoff") return;
      const control = (op, extra) => handle({ action: "handoffControl", op, launchId: event.launchId, ...extra });
      if (event.stage === "position") {
        assert.equal(event.advancing, true);
        assert.equal(await evaluate("!v.paused && !v.muted"), true);
        const state = await evaluate('request("sample",' + event.position + ')');
        assert.equal(state.ok, true);
        if (state.paused) {
          measured.cutErrorMs = Math.round(Math.abs(event.position - state.position) * 1000);
          await control("commit", state);
        } else await control("align", { position: state.position + 0.08 });
      } else if (event.stage === "committed") {
        assert.equal(await evaluate("v.paused"), true);
        await evaluate('request("finish")');
        await control("finish");
        await sendIpc(["script-message", "enhanced-mpv-browser-return"], pipe);
      } else if (event.stage === "return-request") await control("beginReturn");
      else if (event.stage === "return") {
        const at = performance.now();
        const reply = await evaluate('request("return",' + event.position + ')');
        assert.equal(reply.ok, true);
        const position = await evaluate("new Promise(r => v.requestVideoFrameCallback((_, f) => r(f.mediaTime)))");
        measured.returnFrameMs = Math.round(performance.now() - at);
        measured.returnErrorMs = Math.round(Math.abs(position - event.position) * 1000);
        assert.ok(measured.returnErrorMs <= 450);
        await control("returned");
      }
    }
    try {
      await launchPlanned({ action: "launchHandoff", handoffSource: src, intent: {
        candidates: [{ url: src, kind: "mp4" }], currentTime: armed.position,
      } }, (event) => operations.push(receive(event).catch(async (error) => {
        failure ||= error;
        await sendIpc(["quit"], pipe);
      })), { ipcPipe: pipe, allowLoopback: true, originStrategy: false,
        extraMpvArgs: ["--config-dir=" + path.join(root, "mpv-config"), "--vo=null", "--ao=null"] });
      await Promise.all(operations);
      if (failure) throw failure;
      assert.ok(Number.isFinite(measured.returnFrameMs));
      console.log(JSON.stringify(measured));
    } finally { clearTimeout(watchdog); }
  } finally {
    await cdp("Browser.close").catch(() => child.kill());
    await closed;
    await stop(fixture);
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 });
  }
}

main().catch((error) => { console.error(error.message); process.exitCode = 1; });
