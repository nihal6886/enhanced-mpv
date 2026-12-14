"use strict";

// Host-private synthesized masters served from RAM (WP-11). A sensitive
// master (signed, credentialed or relay-child material) must never touch
// the filesystem, even briefly: this listener binds 127.0.0.1 on a dynamic
// port under an unguessable path and serves the exact rendered text.
// Text freezes at the first GET; replace() may swap a validated child for
// an exact host-produced endpoint only before that freeze.

const http = require("node:http");
const crypto = require("node:crypto");
const { isSafePlanUrl } = require("./sanitizer");

const MAX_MASTER_BYTES = 64 * 1024;
const MAX_CHILDREN = 24;
const BIND_DEADLINE_MS = 500;

function createMemoryMaster(options = {}) {
  const lines = Array.isArray(options.lines) ? options.lines.map(String) : null;
  const children = Array.isArray(options.children) ? options.children.slice() : null;
  const signal = options.signal && typeof options.signal.addEventListener === "function"
    ? options.signal : null;
  const fail = (code, message) => {
    const err = new Error(message);
    err.code = code;
    return err;
  };
  if (!lines || !lines.length) return Promise.reject(fail("MASTER_UNAVAILABLE", "memory master lines are required"));
  if (!children || children.length > MAX_CHILDREN) {
    return Promise.reject(fail("MASTER_UNAVAILABLE", "memory master children exceed the cap"));
  }
  for (const child of children) {
    if (typeof child !== "string" || !isSafePlanUrl(child, { allowLoopback: true })) {
      return Promise.reject(fail("MASTER_UNAVAILABLE", "memory master child is not a safe URL"));
    }
  }
  const token = crypto.randomBytes(18).toString("hex");
  const masterPath = "/" + token + "/master.m3u8";
  const state = {
    lines: lines.slice(),
    children: children.slice(),
    frozen: false,
    closed: false,
    listening: false,
  };
  const server = http.createServer((req, res) => {
    let pathname = req.url || "";
    try { pathname = new URL(req.url || "/", "http://127.0.0.1").pathname; } catch { /* keep raw */ }
    if (pathname !== masterPath) {
      res.writeHead(404, { "cache-control": "no-store" });
      res.end();
      return;
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { "cache-control": "no-store", allow: "GET, HEAD" });
      res.end();
      return;
    }
    if (req.method === "GET") state.frozen = true;
    const body = Buffer.from(state.lines.join("\n"), "utf8");
    res.writeHead(200, {
      "content-type": "application/vnd.apple.mpegurl",
      "content-length": body.length,
      "cache-control": "no-store",
    });
    res.end(req.method === "HEAD" ? undefined : body);
  });
  let settled = false;
  let bindTimer = null;
  const closeServer = () => {
    try { server.close(); } catch { /* not listening */ }
    try { if (typeof server.closeAllConnections === "function") server.closeAllConnections(); } catch { /* best effort */ }
  };
  const handle = {
    url: null,
    replace(index, url) {
      if (state.closed || state.frozen) return false;
      if (!Number.isInteger(index) || index < 0 || index >= state.children.length) return false;
      if (typeof url !== "string" || !isSafePlanUrl(url, { allowLoopback: true })) return false;
      const at = state.lines.findIndex((line) => line.trim() === state.children[index]);
      if (at < 0) return false;
      state.children[index] = url;
      state.lines[at] = url;
      return true;
    },
    close() {
      if (state.closed) return;
      state.closed = true;
      if (bindTimer) clearTimeout(bindTimer);
      closeServer();
    },
  };
  return new Promise((resolve, reject) => {
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      if (bindTimer) clearTimeout(bindTimer);
      fn(value);
    };
    if (signal && signal.aborted) {
      settle(reject, fail("MASTER_UNAVAILABLE", "memory master aborted before listen"));
      return;
    }
    bindTimer = setTimeout(() => {
      handle.close();
      settle(reject, fail("MASTER_UNAVAILABLE", "memory master bind deadline exceeded"));
    }, BIND_DEADLINE_MS);
    if (typeof bindTimer.unref === "function") bindTimer.unref();
    if (signal) {
      signal.addEventListener("abort", () => {
        handle.close();
        settle(reject, fail("MASTER_UNAVAILABLE", "memory master aborted before listen"));
      }, { once: true });
    }
    server.once("error", (err) => {
      handle.close();
      settle(reject, err && err.code ? err : fail("MASTER_UNAVAILABLE", "memory master failed to listen"));
    });
    server.listen(0, "127.0.0.1", () => {
      state.listening = true;
      if (state.closed) {
        closeServer();
        settle(reject, fail("MASTER_UNAVAILABLE", "memory master closed before listen"));
        return;
      }
      if (typeof server.unref === "function") server.unref();
      handle.url = "http://127.0.0.1:" + server.address().port + masterPath;
      settle(resolve, handle);
    });
    // byte cap is checked on the rendered text before any byte is served
    if (Buffer.byteLength(state.lines.join("\n"), "utf8") > MAX_MASTER_BYTES) {
      handle.close();
      settle(reject, fail("MASTER_UNAVAILABLE", "memory master exceeds 64 KiB"));
    }
  });
}

module.exports = { createMemoryMaster, MAX_MASTER_BYTES, MAX_CHILDREN, BIND_DEADLINE_MS };
