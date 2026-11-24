"use strict";

const { spawn } = require("child_process");
const { URL } = require("url");

const sessions = new Map();
const resolved = new Map();
const usedSessions = new Set();
const RESOLVE_TIMEOUT_MS = 15000;
const MAX_JSON_BYTES = 16 * 1024 * 1024;

function videoIdFromUrl(value) {
  try {
    const url = new URL(value);
    if (url.hostname === "youtu.be") return url.pathname.split("/").filter(Boolean)[0] || null;
    if (!/(^|\.)youtube\.com$/i.test(url.hostname)) return null;
    return url.searchParams.get("v") || url.pathname.match(/^\/(?:shorts|live|embed)\/([^/?]+)/)?.[1] || null;
  } catch { return null; }
}

function resolveBinary() {
  return process.env.YT_DLP_PATH || "yt-dlp";
}

function runYtDlp(pageUrl, spawnFn = spawn) {
  return new Promise((resolve, reject) => {
    const args = ["--dump-single-json", "--simulate", "--no-playlist", "--no-warnings", pageUrl];
    const child = spawnFn(resolveBinary(), args, { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
    let stdout = "";
    let settled = false;
    const finish = (err, data) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err); else resolve(data);
    };
    const timer = setTimeout(() => { child.kill(); finish(new Error("yt-dlp resolver timed out")); }, RESOLVE_TIMEOUT_MS);
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
      if (Buffer.byteLength(stdout) > MAX_JSON_BYTES) { child.kill(); finish(new Error("yt-dlp result exceeded limit")); }
    });
    child.on("error", (err) => finish(err));
    child.on("close", (code) => {
      if (code !== 0) return finish(new Error("yt-dlp resolver exited " + code));
      try { finish(null, JSON.parse(stdout)); } catch { finish(new Error("yt-dlp returned invalid JSON")); }
    });
  });
}

function expiresAt(info, selectedFormats) {
  const times = [];
  const formats = Array.isArray(selectedFormats) ? selectedFormats : (info.formats || []);
  for (const format of formats) {
    for (const value of [format.url, format.audioUrl]) {
      try {
        const expire = new URL(value).searchParams.get("expire");
        if (expire && /^\d+$/.test(expire)) times.push(Number(expire) * 1000);
      } catch { /* formats can omit direct URLs */ }
    }
  }
  return times.length ? Math.min(...times) - 60000 : 0;
}

function chooseFormats(info, height) {
  const formats = (info.formats || []).filter((f) => typeof f.url === "string" && /^https?:/.test(f.url));
  const videos = formats.filter((f) => f.vcodec && f.vcodec !== "none");
  const audios = formats.filter((f) => f.acodec && f.acodec !== "none" && (!f.vcodec || f.vcodec === "none"));
  const muxed = formats.filter((f) => f.vcodec && f.vcodec !== "none" && f.acodec && f.acodec !== "none");
  const target = Number(height) || 2160;
  const rank = (a, b) => Math.abs((a.height || target) - target) - Math.abs((b.height || target) - target);
  videos.sort(rank);
  audios.sort((a, b) => (b.abr || b.tbr || 0) - (a.abr || a.tbr || 0));
  muxed.sort(rank);
  const out = [];
  if (videos.length && audios.length) {
    out.push({ url: videos[0].url, audioUrl: audios[0].url, headers: info.http_headers || {}, title: info.title || "", id: String(info.id || "") });
  }
  for (const f of muxed) out.push({ url: f.url, audioUrl: null, headers: info.http_headers || {}, title: info.title || "", id: String(info.id || "") });
  return out;
}

async function probeOne(url, headers, bitrate, signal, fetchFn) {
  if (!url || !(Number(bitrate) > 0)) return false;
  const started = Date.now();
  const response = await fetchFn(url, {
    method: "GET",
    headers: { ...(headers || {}), Range: "bytes=0-65535" },
    signal,
  });
  if (response.status !== 200 && response.status !== 206) return false;
  let received = 0;
  if (response.body && typeof response.body.getReader === "function") {
    const reader = response.body.getReader();
    try {
      while (received < 65536) {
        const part = await reader.read();
        if (part.done) break;
        received += part.value.byteLength;
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
  } else if (typeof response.arrayBuffer === "function") {
    received = Math.min(65536, (await response.arrayBuffer()).byteLength);
  }
  const seconds = Math.max((Date.now() - started) / 1000, 0.001);
  return received > 0 && (received * 8) / seconds > Number(bitrate);
}

async function probePair(candidate, options = {}) {
  const fetchFn = options.fetch || globalThis.fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs || 400);
  try {
    const [videoOk, audioOk] = await Promise.all([
      probeOne(candidate.url, candidate.videoHeaders || candidate.headers, candidate.bandwidth, controller.signal, fetchFn),
      probeOne(candidate.audioUrl, candidate.audioHeaders || candidate.headers, candidate.audioBandwidth, controller.signal, fetchFn),
    ]);
    return videoOk && audioOk;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function resolveSession(pageUrl, tabId, options = {}) {
  const id = videoIdFromUrl(pageUrl);
  if (!id) return Promise.resolve(null);
  const key = String(tabId) + ":" + id;
  const cached = resolved.get(id);
  if (cached && cached.expiresAt > Date.now()) return Promise.resolve(cached);
  if (cached) resolved.delete(id);
  if (sessions.has(key)) return sessions.get(key);
  if (usedSessions.has(key)) return Promise.resolve(null);
  usedSessions.add(key);
  const promise = (options.resolve || runYtDlp)(pageUrl).then((info) => {
    const formats = chooseFormats(info, options.height);
    const value = { videoId: id, formats, info, expiresAt: expiresAt(info, formats) };
    if (!value.formats.length) throw new Error("yt-dlp returned no direct media formats");
    if (value.expiresAt > Date.now()) resolved.set(id, value);
    return value;
  }).finally(() => sessions.delete(key));
  sessions.set(key, promise);
  return promise;
}

function invalidate(videoId) { resolved.delete(String(videoId)); }
function clearForTests() { sessions.clear(); resolved.clear(); usedSessions.clear(); }

module.exports = { videoIdFromUrl, runYtDlp, expiresAt, chooseFormats, probePair, resolveSession, invalidate, clearForTests };
