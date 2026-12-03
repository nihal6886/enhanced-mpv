"use strict";

// Live check for the page-injected rounded popover (feat/v1.4.0-theme):
//   1. the toolbar handler opens a closed-shadow card hosting popup.html
//   2. the card reports the 16px / 2px #141514 / 4px 4px offset style
//   3. Escape and an outside click both close it
//   4. a restricted page falls back to a chrome.windows popup window
//
// Run from the repo root: node scripts/live/popover-check.js [--headed] [--chrome]
//
// The toolbar button itself cannot be clicked over CDP, so the check calls the
// exact function `chrome.action.onClicked` is registered with and asserts the
// listener exists. Uses a temp profile and a local fixture page only.

const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");

const ROOT = path.join(__dirname, "..", "..");
const EXTENSION_DIR = path.join(ROOT, "browser-extension");
const SHOT = path.join(ROOT, "docs", "screenshots", "popover-live.png");
const CORNER_SHOT = path.join(ROOT, "docs", "screenshots", "popover-corner.png");
const HEADED = process.argv.includes("--headed");
const FORCE_CHROME = process.argv.includes("--chrome");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function browserExecutable() {
  const win = [
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "BraveSoftware/Brave-Browser/Application/brave.exe"),
    "C:/Program Files/BraveSoftware/Brave-Browser/Application/brave.exe",
    "C:/Program Files (x86)/BraveSoftware/Brave-Browser/Application/brave.exe",
  ];
  const chrome = [
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Google/Chrome/Application/chrome.exe"),
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
  ];
  const list = process.platform === "win32"
    ? (FORCE_CHROME ? [...chrome, ...win] : [...win, ...chrome])
    : [
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
      "/usr/bin/brave-browser",
      "/usr/bin/brave",
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/usr/bin/google-chrome",
    ];
  const found = list.filter(Boolean).find((candidate) => fs.existsSync(candidate));
  if (!found) throw new Error("no Brave/Chrome executable found");
  return found;
}

const FIXTURE = `<!doctype html>
<html><head><meta charset="utf-8"><title>Popover fixture</title>
<style>
  html, body { margin: 0; height: 100%; }
  body {
    background: linear-gradient(135deg, #12202c 0%, #33556b 100%);
    color: #eaf2f4; font-family: "Segoe UI", system-ui, sans-serif;
    display: grid; place-items: center;
  }
  .fixture { max-width: 520px; padding: 28px 34px; border-radius: 12px;
    background: rgba(255,255,255,0.10); border: 1px solid rgba(255,255,255,0.25); }
  h1 { margin: 0 0 8px; font-size: 22px; }
  p { margin: 0; opacity: .85; line-height: 1.5; }
</style></head>
<body>
  <div class="fixture">
    <h1>Popover fixture page</h1>
    <p>The Enhanced MPV card is expected in the top-right corner. The page
    paints no rounded card here, so anything rounded belongs to the extension.</p>
  </div>
</body></html>`;

function startFixtureServer() {
  const server = http.createServer((req, res) => {
    if (req.url === "/" || req.url.startsWith("/index")) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(FIXTURE);
      return;
    }
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("not found");
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
  });
}

async function waitForJson(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return await res.json();
      lastError = new Error("HTTP " + res.status);
    } catch (error) {
      lastError = error;
    }
    await sleep(150);
  }
  throw lastError || new Error("timeout waiting for " + url);
}

async function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  const pending = new Map();
  let nextId = 0;
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", () => reject(new Error("websocket failed: " + wsUrl)), { once: true });
  });
  ws.addEventListener("message", (event) => {
    const text = typeof event.data === "string" ? event.data : Buffer.from(event.data).toString("utf8");
    const msg = JSON.parse(text);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.method + ": " + msg.error.message));
      else resolve(msg.result);
    }
  });
  return {
    send(method, params = {}) {
      const id = ++nextId;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve: (result) => resolve(result), reject });
        ws.send(JSON.stringify({ id, method, params }));
      });
    },
    close() {
      try { ws.close(); } catch { /* already closed */ }
    },
  };
}

function attributeOf(node, name) {
  const flat = node.attributes || [];
  for (let i = 0; i < flat.length; i += 2) if (flat[i] === name) return flat[i + 1];
  return null;
}

function walkDom(node, visit) {
  visit(node);
  for (const child of node.children || []) walkDom(child, visit);
  for (const root of node.shadowRoots || []) walkDom(root, visit);
  if (node.contentDocument) walkDom(node.contentDocument, visit);
}

function toStyleMap(entries) {
  return Object.fromEntries((entries || []).map((entry) => [entry.name, entry.value]));
}

const results = [];
function record(name, ok, detail) {
  results.push({ name, ok, detail });
  const mark = ok ? "PASS" : "FAIL";
  console.log(`${mark}  ${name}${detail ? " — " + detail : ""}`);
}

async function main() {
  if (!fs.existsSync(path.join(EXTENSION_DIR, "content-popover.js"))) {
    throw new Error("content-popover.js missing; run from the repo root");
  }
  fs.mkdirSync(path.dirname(SHOT), { recursive: true });

  const { server, port: fixturePort } = await startFixtureServer();
  const fixtureUrl = `http://127.0.0.1:${fixturePort}/`;
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "empv-popover-profile-"));
  const executable = browserExecutable();
  console.log(`browser: ${executable}`);
  console.log(`fixture: ${fixtureUrl}`);
  console.log(`headless: ${HEADED ? "no" : "yes (new headless)"}\n`);

  const child = spawn(executable, [
    `--user-data-dir=${profileDir}`,
    `--load-extension=${EXTENSION_DIR}`,
    `--disable-extensions-except=${EXTENSION_DIR}`,
    "--disable-features=DisableLoadExtensionCommandLineSwitch",
    "--remote-debugging-port=0",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-component-update",
    "--window-size=1280,900",
    ...(HEADED ? [] : ["--headless=new", "--hide-scrollbars"]),
    fixtureUrl,
  ], { stdio: "ignore", detached: false });

  const cleanup = () => {
    try { child.kill(); } catch { /* already gone */ }
    if (process.platform === "win32" && child.pid) {
      spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true });
    }
    try { server.close(); } catch { /* already closed */ }
    try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch { /* locked files */ }
  };

  try {
    const devtoolsFile = path.join(profileDir, "DevToolsActivePort");
    const deadline = Date.now() + 20000;
    while (!fs.existsSync(devtoolsFile) && Date.now() < deadline) await sleep(150);
    if (!fs.existsSync(devtoolsFile)) throw new Error("browser never opened a DevTools port");
    const devtoolsPort = Number(fs.readFileSync(devtoolsFile, "utf8").split(/\r?\n/)[0]);
    await waitForJson(`http://127.0.0.1:${devtoolsPort}/json/version`, 15000);

    let targets = [];
    const targetDeadline = Date.now() + 20000;
    while (Date.now() < targetDeadline) {
      targets = await (await fetch(`http://127.0.0.1:${devtoolsPort}/json/list`)).json();
      if (targets.some((t) => t.type === "service_worker") && targets.some((t) => t.type === "page")) break;
      await sleep(200);
    }

    const workerTarget = targets.find((t) => t.type === "service_worker" && /\/background\.js$/.test(t.url));
    if (!workerTarget) {
      console.log("targets seen:", targets.map((t) => `${t.type} ${t.url}`).join(" | "));
      throw new Error("extension service worker never started (is the extension loaded?)");
    }
    const extensionId = new URL(workerTarget.url).host;
    console.log(`extension id: ${extensionId}\n`);

    const pageTarget = targets.find((t) => t.type === "page" && t.url.startsWith(fixtureUrl));
    if (!pageTarget) throw new Error("fixture page target missing");

    const page = await connect(pageTarget.webSocketDebuggerUrl);
    const listTargets = async () => (await fetch(`http://127.0.0.1:${devtoolsPort}/json/list`)).json();
    let worker = await connect(workerTarget.webSocketDebuggerUrl);

    // An MV3 worker can be stopped between calls; reconnect and retry so a
    // sleeping worker never looks like a product failure.
    const reconnectWorker = async () => {
      const list = await listTargets();
      const target = list.find((t) => t.type === "service_worker" && /\/background\.js$/.test(t.url));
      if (!target) {
        await page.send("Page.reload", {}).catch(() => null);
        return false;
      }
      try { worker.close(); } catch { /* replaced below */ }
      worker = await connect(target.webSocketDebuggerUrl);
      return true;
    };

    const evalWorker = async (expression) => {
      let lastError = null;
      for (let attempt = 0; attempt < 6; attempt += 1) {
        try {
          const out = await worker.send("Runtime.evaluate", {
            expression, awaitPromise: true, returnByValue: true, userGesture: true,
          });
          if (!out.exceptionDetails) return out.result.value;
          lastError = new Error("worker eval failed: " +
            ((out.exceptionDetails.exception && out.exceptionDetails.exception.description) ||
              out.exceptionDetails.text || "unknown"));
        } catch (error) {
          lastError = error;
        }
        await sleep(400);
        await reconnectWorker();
      }
      throw lastError;
    };
    const evalPage = async (expression) => {
      const out = await page.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
      if (out.exceptionDetails) throw new Error("page eval failed: " + out.exceptionDetails.text);
      return out.result.value;
    };

    await page.send("Page.enable");
    await page.send("DOM.enable");
    await page.send("CSS.enable");

    const manifestInfo = await evalWorker(`(() => {
      const m = chrome.runtime.getManifest();
      return {
        defaultPopup: m.action && m.action.default_popup ? m.action.default_popup : null,
        clickListeners: chrome.action.onClicked.hasListeners(),
        popoverScript: (m.content_scripts || []).some((c) => (c.js || []).includes("content-popover.js")),
      };
    })()`);
    record("action.onClicked listener is registered in the live worker", manifestInfo.clickListeners === true);
    record("live manifest has no default_popup", manifestInfo.defaultPopup === null, String(manifestInfo.defaultPopup));
    record("live manifest registers content-popover.js", manifestInfo.popoverScript === true);

    // Wait for the content script to install its message listener on the page.
    let contentReady = false;
    for (let i = 0; i < 40 && !contentReady; i += 1) {
      contentReady = await evalWorker(`(async () => {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (!tab || !tab.id) return false;
        // A resolved sendMessage means the content listener exists; a missing
        // receiver rejects with "Could not establish connection".
        try { await chrome.tabs.sendMessage(tab.id, { type: "__probe__" }); return true; } catch { return false; }
      })()`);
      if (!contentReady) await sleep(250);
    }
    record("content-popover.js listens on the fixture page", contentReady === true);

    const toggle = () => evalWorker(`(async () => {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      return await togglePopoverForTab(tab);
    })()`);

    const opened = await toggle();
    await sleep(450);
    record("toolbar handler opens the in-page popover (no window)", opened && opened.mode === "popover", JSON.stringify(opened));

    const hostProbe = await evalPage(`(() => {
      const host = document.getElementById("enhanced-mpv-popover-host");
      if (!host) return { present: false };
      const rect = host.getBoundingClientRect();
      return {
        present: true,
        shadowRootVisibleToPage: host.shadowRoot !== null,
        parent: host.parentElement && host.parentElement.tagName,
        viewport: { w: window.innerWidth, h: window.innerHeight },
        rect: { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.width), h: Math.round(rect.height) },
      };
    })()`);
    record("popover host is mounted on the page", hostProbe.present === true, JSON.stringify(hostProbe));
    record("shadow root is closed to page scripts", hostProbe.present && hostProbe.shadowRootVisibleToPage === false);
    const expectedX = hostProbe.viewport ? hostProbe.viewport.w - 404 - 16 : null;
    record("card sits 12px from the top and 16px from the right edge",
      Boolean(hostProbe.rect) && hostProbe.rect.y === 12 && hostProbe.rect.x === expectedX,
      hostProbe.rect ? `x=${hostProbe.rect.x} (expected ${expectedX}) y=${hostProbe.rect.y} viewport=${hostProbe.viewport.w}x${hostProbe.viewport.h}` : "no rect");

    const shot = await page.send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(SHOT, Buffer.from(shot.data, "base64"));
    console.log(`\nscreenshot: ${SHOT}\n`);

    const doc = await page.send("DOM.getDocument", { depth: -1, pierce: true });
    const findNode = (root, predicate) => {
      let hit = null;
      walkDom(root, (node) => { if (!hit && predicate(node)) hit = node; });
      return hit;
    };
    const hostNode = findNode(doc.root, (node) => attributeOf(node, "id") === "enhanced-mpv-popover-host");
    // A closed shadow root is only reachable through describeNode with pierce.
    const described = hostNode
      ? await page.send("DOM.describeNode", { nodeId: hostNode.nodeId, depth: -1, pierce: true, includeUserAgentShadowTree: false })
      : null;
    if (!described) throw new Error("popover host is not in the CDP DOM tree");
    const cardNode = findNode(described.node, (node) =>
      String(attributeOf(node, "class") || "").split(/\s+/).includes("empv-popover-card"));
    const frameNode = findNode(described.node, (node) => node.nodeName === "IFRAME" && String(attributeOf(node, "src") || "").includes("popup.html"));
    if (!cardNode) {
      const dump = [];
      walkDom(described.node, (node) => { dump.push(`${node.nodeName}${JSON.stringify(node.attributes || [])}`); });
      console.log("host node summary:", JSON.stringify({ shadowRoots: (hostNode.shadowRoots || []).length, describedRoots: (described.node.shadowRoots || []).length }));
      console.log("walk:", dump.slice(0, 20).join(" > "));
      throw new Error("could not reach the closed shadow card through CDP DOM");
    }

    const hostStyle = toStyleMap((await page.send("CSS.getComputedStyleForNode", { nodeId: hostNode.nodeId })).computedStyle);
    record("host container is fixed at top 12px / right 16px on the max z-index layer",
      hostStyle.position === "fixed" && hostStyle.top === "12px" && hostStyle.right === "16px" &&
      hostStyle["z-index"] === "2147483647",
      `position=${hostStyle.position} top=${hostStyle.top} right=${hostStyle.right} z=${hostStyle["z-index"]}`);

    const cardStyle = toStyleMap((await page.send("CSS.getComputedStyleForNode", { nodeId: cardNode.nodeId })).computedStyle);
    const styleChecks = {
      "border-top-left-radius": "16px",
      "border-bottom-right-radius": "16px",
      "border-top-width": "2px",
      "border-top-color": "rgb(20, 21, 20)",
      "box-shadow": "rgb(20, 21, 20) 4px 4px 0px 0px",
      width: "404px",
      height: "576px",
      position: "relative",
      "overflow-x": "hidden",
      // The card itself stays transparent so no grey OS/window fill shows
      // through the 16px rounded corners; the iframe carries the opaque fill.
      "background-color": "rgba(0, 0, 0, 0)",
    };
    for (const [prop, expected] of Object.entries(styleChecks)) {
      const actual = cardStyle[prop];
      record(`card ${prop} = ${expected}`, actual === expected, actual === expected ? "" : "got " + actual);
    }

    record("iframe sources the extension popup.html", Boolean(frameNode),
      frameNode ? String(attributeOf(frameNode, "src")) : "no iframe");
    if (frameNode) {
      const frameStyle = toStyleMap((await page.send("CSS.getComputedStyleForNode", { nodeId: frameNode.nodeId })).computedStyle);
      record("iframe fills the card at 400x572 with a 14px radius and no border",
        frameStyle.width === "400px" && frameStyle.height === "572px" &&
        frameStyle["border-top-left-radius"] === "14px" && frameStyle["border-top-width"] === "0px" &&
        frameStyle["background-color"] === "rgb(239, 243, 243)",
        `w=${frameStyle.width} h=${frameStyle.height} r=${frameStyle["border-top-left-radius"]} border=${frameStyle["border-top-width"]} bg=${frameStyle["background-color"]}`);

      // Regression guard for the collapsed body: popup.html used to set
      // height:100% on html/body, which shrank the document to a sliver.
      // A chrome-extension frame is an out-of-process target, not a child frame
      // of the page, so measure its document through its own CDP session.
      const frameTarget = (await listTargets())
        .find((target) => String(target.url).includes("/popup.html"));
      if (frameTarget && frameTarget.webSocketDebuggerUrl) {
        const frameSession = await connect(frameTarget.webSocketDebuggerUrl);
        try {
          const measured = (await frameSession.send("Runtime.evaluate", {
            returnByValue: true,
            expression: `(() => {
              const body = document.body;
              const html = document.documentElement;
              const shell = document.querySelector(".terminal-window");
              return {
                viewport: window.innerHeight,
                bodyHeight: Math.round(body.getBoundingClientRect().height),
                bodyWidth: Math.round(body.getBoundingClientRect().width),
                shellHeight: shell ? Math.round(shell.getBoundingClientRect().height) : 0,
                scrollHeight: Math.round(Math.max(body.scrollHeight, html.scrollHeight)),
              };
            })()`,
          })).result.value;
          record("popup.html fills the 572px iframe instead of collapsing to a sliver",
            measured.bodyHeight >= 400 && measured.bodyWidth >= 400 && measured.scrollHeight > 400,
            JSON.stringify(measured));
        } finally {
          frameSession.close();
        }
      } else {
        record("popup.html fills the 572px iframe instead of collapsing to a sliver", false, "no popup.html frame target");
      }
    }

    await evalPage(`window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
    await sleep(700);
    const escaped = await evalPage(`document.getElementById("enhanced-mpv-popover-host") === null`);
    if (!escaped) {
      const diag = await evalPage(`(() => {
        const hosts = document.querySelectorAll("#enhanced-mpv-popover-host");
        return { hostCount: hosts.length, connected: hosts[0] && hosts[0].isConnected,
          rect: hosts[0] ? hosts[0].getBoundingClientRect().toJSON() : null };
      })()`);
      console.log("escape diagnostics:", JSON.stringify(diag));
    }
    record("Escape closes and unmounts the popover", escaped === true);

    await toggle();
    await sleep(400);
    // A click inside the card must not dismiss it (it retargets to the host).
    await page.send("Input.dispatchMouseEvent", { type: "mousePressed", x: 1000, y: 300, button: "left", clickCount: 1 });
    await page.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: 1000, y: 300, button: "left", clickCount: 1 });
    await sleep(350);
    record("click inside the card keeps it open",
      (await evalPage(`document.getElementById("enhanced-mpv-popover-host") !== null`)) === true);

    const cornerShot = await page.send("Page.captureScreenshot", {
      format: "png",
      clip: { x: 828, y: 0, width: 140, height: 120, scale: 3 },
    });
    fs.writeFileSync(CORNER_SHOT, Buffer.from(cornerShot.data, "base64"));
    console.log(`corner crop: ${CORNER_SHOT}\n`);

    const viewport = await evalPage(`({ w: window.innerWidth, h: window.innerHeight })`);
    const outsideX = 40;
    const outsideY = Math.max(20, Math.round(viewport.h / 2));
    await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: outsideX, y: outsideY });
    await page.send("Input.dispatchMouseEvent", { type: "mousePressed", x: outsideX, y: outsideY, button: "left", clickCount: 1 });
    await page.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: outsideX, y: outsideY, button: "left", clickCount: 1 });
    await sleep(700);
    const closedOutside = (await evalPage(`document.getElementById("enhanced-mpv-popover-host") === null`)) === true;
    if (!closedOutside) {
      const diag = await evalPage(`(() => {
        const host = document.getElementById("enhanced-mpv-popover-host");
        const hit = document.elementFromPoint(${outsideX}, ${outsideY});
        return { viewport: { w: window.innerWidth, h: window.innerHeight }, hasHost: Boolean(host),
          hostRect: host ? host.getBoundingClientRect().toJSON() : null,
          hitElement: hit ? hit.tagName + "." + hit.className : null };
      })()`);
      console.log("outside-click diagnostics:", JSON.stringify(diag));
    }
    record("outside pointerdown closes and unmounts the popover", closedOutside,
      `clicked ${outsideX},${outsideY} of ${viewport.w}x${viewport.h}`);

        // Restricted page: the content script cannot run there, so the click must
    // fall back to a popup window. Browser builds differ on which origins block
    // injection, so probe candidates and report the first real rejection.
    const candidates = [
      "https://chrome.google.com/webstore/category/extensions",
      "brave://version",
      "about:blank",
    ];
    let restricted = null;
    for (const url of candidates) {
      let created = null;
      try {
        created = await evalWorker(`chrome.tabs.create({ url: ${JSON.stringify(url)}, active: true })
          .then((tab) => ({ id: tab.id, url: tab.url }))`);
      } catch (error) {
        console.log(`skip ${url}: tabs.create failed (${error.message})`);
        continue;
      }
      await sleep(2500);
      const delivery = await evalWorker(`(async () => {
        try { await chrome.tabs.sendMessage(${created.id}, { type: "__probe__" }); return "delivered"; }
        catch (error) { return "rejected: " + (error && error.message); }
      })()`);
      const state = await evalWorker(`chrome.tabs.get(${created.id})
        .then((tab) => ({ url: tab && tab.url, status: tab && tab.status }), () => ({}))`);
      if (delivery === "delivered") {
        console.log(`skip ${url}: content script still injectable on ${state.url}`);
        await evalWorker(`chrome.tabs.remove(${created.id}).catch(() => {})`);
        continue;
      }
      restricted = { id: created.id, url: state.url || url, status: state.status, delivery };
      break;
    }
    if (!restricted) throw new Error("no candidate page rejected sendMessage");
    record(`restricted page rejects sendMessage (${restricted.url})`,
      restricted.delivery.startsWith("rejected"), `${restricted.delivery} status=${restricted.status}`);

    const beforeWindows = await evalWorker(`chrome.windows.getAll({ populate: false }).then((list) => list.map((w) => w.id))`);
    const beforeTargetCount = (await listTargets()).length;
    const fallback = await evalWorker(`(async () => {
      const tab = await chrome.tabs.get(${restricted.id});
      const result = await togglePopoverForTab(tab);
      const before = ${JSON.stringify(beforeWindows)};
      const after = await chrome.windows.getAll({ populate: false });
      return {
        mode: result && result.mode ? result.mode : null,
        ok: Boolean(result && result.ok),
        createdWindow: after.some((window) => !before.includes(window.id)),
        windows: after.length,
      };
    })()`);
    await sleep(3000);

    const afterTargets = await listTargets();
    const popupTarget = afterTargets.find((t) => decodeURIComponent(t.url).includes("/popup.html"));
    record("handler falls back to chrome.windows.create instead of messaging",
      fallback.mode === null && fallback.createdWindow === true,
      JSON.stringify(fallback));
    record("fallback window loads popup.html",
      Boolean(popupTarget) && afterTargets.length > beforeTargetCount,
      popupTarget ? popupTarget.url : "no popup.html target");

    // The original screenshot showed popup.html as a 28px sliver in its own
    // window; measure the real document box in that standalone popup target.
    if (popupTarget && popupTarget.webSocketDebuggerUrl) {
      const popupSession = await connect(popupTarget.webSocketDebuggerUrl);
      try {
        const box = (await popupSession.send("Runtime.evaluate", {
          returnByValue: true,
          expression: `(() => {
            const body = document.body;
            const shell = document.querySelector(".terminal-window");
            return {
              viewport: { w: window.innerWidth, h: window.innerHeight },
              bodyHeight: Math.round(body.getBoundingClientRect().height),
              bodyWidth: Math.round(body.getBoundingClientRect().width),
              shellHeight: shell ? Math.round(shell.getBoundingClientRect().height) : 0,
              scrollHeight: Math.round(document.documentElement.scrollHeight),
            };
          })()`,
        })).result.value;
        record("standalone popup window keeps its natural height",
          box.bodyHeight > 400 && box.shellHeight > 400 && box.bodyHeight <= box.viewport.h + 1,
          JSON.stringify(box));
      } finally {
        popupSession.close();
      }
    }

    page.close();
    worker.close();
  } finally {
    cleanup();
  }

  const failed = results.filter((entry) => !entry.ok);
  console.log(`\n${results.length - failed.length}/${results.length} live checks passed`);
  if (failed.length) {
    console.log("failed: " + failed.map((entry) => entry.name).join("; "));
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error("live popover check failed: " + (error && error.message ? error.message : error));
  process.exitCode = 1;
});
