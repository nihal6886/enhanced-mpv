"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { pathToFileURL } = require("node:url");
const assert = require("node:assert/strict");

// Render the production popup in a private headless profile. No installed extension or native host is used.
const browser = process.env.CHROME_BIN || (process.platform === "win32"
  ? path.join(process.env.ProgramFiles, "Google/Chrome/Application/chrome.exe")
  : process.platform === "darwin" ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" : "chromium");
const root = path.resolve(__dirname, "../..");
const extension = path.join(root, "browser-extension");
const dist = path.join(root, "dist");
fs.mkdirSync(dist, { recursive: true });
const temp = fs.mkdtempSync(path.join(dist, "popup-check-"));

function measureLayout() {
  const top = () => document.querySelector(".primary-actions").getBoundingClientRect().top;
  // Check the resting layout without waiting for paint animations.
  const style = document.createElement("style");
  style.textContent = ".list { transition: none !important }";
  document.head.appendChild(style);
  const videos = Array.from({ length: 20 }, (_, i) => ({ url: "https://media.invalid/" + i + ".mp4", title: "Movie" }));
  const subs = [{ url: "https://media.invalid/captions.vtt", language: "en" }];
  applyPopupState({ videos: [], subs: [] });
  const empty = top();
  const picker = document.getElementById("videos");
  const emptyHeight = picker.getBoundingClientRect().height;
  const stickerWidth = parseFloat(getComputedStyle(picker, "::after").width);
  applyPopupState({ videos: videos.slice(0, 1), subs });
  const singleHeight = picker.getBoundingClientRect().height;
  applyPopupState({ videos, subs });
  const populated = top();
  const list = document.getElementById("videos");
  const radio = list.querySelector("input");
  radio.focus({ preventScroll: true });
  applyPopupState({ videos, subs });
  const retained = document.activeElement === radio;
  applyPopupState({ videos: videos.slice().reverse(), subs });
  const reordered = top();
  const focusRestored = document.activeElement.value === String(videos.length - 1);
  const el = (id) => document.getElementById(id);
  const states = ["idle", "probing", "planning", "planned", "starting", "aligning", "playing", "opened", "failover", "ended", "failed"];
  const issues = [];
  const sizes = new Set();
  const rowCounts = new Set();
  const counts = [0, 1, 2, 3, 4, 7];
  for (const state of states) for (const nv of counts) for (const ns of counts) {
    const long = "A".repeat(400);
    applyPopupState({ videos: videos.slice(0, nv).map((video) => ({ ...video, title: long, height: 1080, bitrate: 1000000, codecs: long, fps: 60 })),
      subs: videos.slice(0, ns).map((video) => ({ url: video.url + ".vtt", label: long, language: "en", active: true })) });
    el("launchProgress").hidden = state !== "probing";
    setStep(el("launchProgress"), 1, "active");
    renderLaunchStatus(["idle", "probing"].includes(state) ? null :
      { state, canReturn: state === "playing", planned: { fallbackCount: 12 }, firstFrameMs: 1234 });
    showError(state === "failed" ? { ok: false, error: long } : null);
    el("linkText").textContent = "Connected";
    el("linkDot").className = "dot connected";
    el("linkExtension").hidden = true;
    el("pageTitle").setAttribute("aria-expanded", String(state === "opened"));
    const rect = (item) => item.getBoundingClientRect();
    // Compare differences, since independently rounded DOMRect edges
    // can straddle the same half pixel at fractional display scales.
    const epsilon = 0.01;
    const main = document.querySelector("main");
    sizes.add(main.scrollHeight);
    const shown = [...document.querySelectorAll(".feedback > div")].filter((node) => rect(node).height);
    if (shown.length !== (state === "idle" ? 0 : 1) || main.scrollHeight > 580 || main.scrollWidth > main.clientWidth ||
        rect(document.querySelector(".titlebar")).top < 0 || rect(el("linkStatus")).bottom > 580 ||
        el("returnHint").hidden === (state === "playing")) issues.push({ state, nv, ns, shown: shown.map((node) => node.id),
      width: main.scrollWidth, client: main.clientWidth, top: top(), footer: rect(el("linkStatus")).bottom });
    for (const box of [...document.querySelectorAll(".card, .term-header, .toggles-group"), ...shown]) {
      if (box.scrollHeight > box.clientHeight || box.scrollWidth > box.clientWidth) issues.push([box.className, box.scrollHeight, box.clientHeight]);
    }
    for (const id of ["videos", "subs"]) {
      const picker = el(id);
      const rows = [...picker.children];
      const n = id === "videos" ? nv : ns;
      if (rows.length !== n) issues.push([id, n, rows.length]);
      if (!n) {
        if (rect(picker).height > 48 || picker.scrollHeight > picker.clientHeight) issues.push([id, "empty"]);
        continue;
      }
      const viewport = rect(picker);
      const complete = rows.filter((row) => rect(row).top >= viewport.top - epsilon &&
        rect(row).bottom <= viewport.bottom + epsilon);
      rowCounts.add(complete.length);
      if (complete.length !== Math.min(n, 4) || Math.abs(rect(complete.at(-1)).bottom - viewport.bottom) > epsilon ||
          picker.scrollWidth > picker.clientWidth || (picker.scrollHeight > picker.clientHeight) !== (n > 4) ||
          rows.some((row) => row.scrollWidth > row.clientWidth || row.scrollHeight > row.clientHeight)) {
        issues.push([state, id, n, complete.length, viewport.height]);
      }
    }
  }
  const result = { scale: devicePixelRatio, empty, populated, reordered, retained, focusRestored,
    states: states.length * counts.length ** 2, emptyHeight, singleHeight, stickerWidth,
    maxHeight: Math.max(...sizes), rows: [...rowCounts], issues: issues.slice(0, 5) };
  document.body.dataset.measurements = JSON.stringify(result);
}

try {
  const html = fs.readFileSync(path.join(extension, "popup.html"), "utf8")
    .replace("<head>", '<head><base href="' + pathToFileURL(extension + path.sep).href + '">')
    .replace('<script src="popup.js"></script>', '<script>window.chrome = window.chrome || {};' +
      'chrome.tabs = {query: async () => []};chrome.runtime = {sendMessage: async () => null};</script>' +
      '<script src="popup.js"></script><script>(' + measureLayout.toString() + ')();</script>');
  const fixture = path.join(temp, "popup.html");
  fs.writeFileSync(fixture, html);
  for (const scale of [1, 1.25, 1.5, 2]) {
    const run = spawnSync(browser, ["--headless", "--disable-extensions", "--disable-background-networking",
      "--no-first-run", "--no-default-browser-check", "--window-size=600,900", "--dump-dom",
      "--user-data-dir=" + path.join(temp, "profile"), "--force-device-scale-factor=" + scale,
      pathToFileURL(fixture).href], { encoding: "utf8", timeout: 30000, windowsHide: true });
    if (run.error) throw run.error;
    assert.equal(run.status, 0, "Chrome did not render popup");
    const result = /data-measurements="([^"]+)"/.exec(run.stdout);
    assert.ok(result, "popup did not report measurements");
    const data = JSON.parse(result[1].replace(/&quot;/g, '"'));
    console.log(JSON.stringify(data));
    assert.equal(data.scale, scale);
    assert.ok(data.empty > 0);
    assert.ok(data.empty < data.populated);
    assert.equal(data.populated, data.reordered);
    assert.ok(data.emptyHeight <= 48 && data.singleHeight <= 32 && data.stickerWidth >= 36);
    assert.ok(data.retained && data.focusRestored);
    assert.deepEqual(data.issues, []);
    assert.ok(data.maxHeight <= 580);
  }
} finally {
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 });
}
