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

function languageKey(value) {
  const lang = String(value || "").trim().toLowerCase().replace(/_/g, "-").split(/[.,]/)[0].split("-")[0];
  const aliases = { eng: "en", spa: "es", jpn: "ja", deu: "de", ger: "de", fra: "fr", fre: "fr", rus: "ru", hin: "hi" };
  return aliases[lang] || lang;
}

function formatLanguage(format) {
  const track = format.audioTrack || {};
  const idLanguage = String(track.id || "").match(/(?:^|[._])([a-z]{2,3}(?:-[a-z0-9]{2,8})?)(?=[._]|$)/i)?.[1] || "";
  return String(format.language || track.languageCode || track.language || idLanguage);
}

function selectedLanguage(track) {
  if (!track) return "";
  const idLanguage = String(track.id || "").match(/(?:^|[._])([a-z]{2,3}(?:-[a-z0-9]{2,8})?)(?=[._]|$)/i)?.[1] || "";
  return String(track.language || track.languageCode || track.lang || idLanguage);
}

function chooseFormats(info, height, options = {}) {
  const formats = (info.formats || []).filter((f) => typeof f.url === "string" && /^https?:/.test(f.url));
  const videos = formats.filter((f) => f.vcodec && f.vcodec !== "none");
  const videoOnly = videos.filter((f) => !f.acodec || f.acodec === "none");
  const audios = formats.filter((f) => f.acodec && f.acodec !== "none" && (!f.vcodec || f.vcodec === "none"));
  const muxed = formats.filter((f) => f.vcodec && f.vcodec !== "none" && f.acodec && f.acodec !== "none");
  const target = Number(height) || 2160;
  const rank = (a, b) => Math.abs((a.height || target) - target) - Math.abs((b.height || target) - target);
  videoOnly.sort(rank);
  const wanted = selectedLanguage(options.selectedAudioTrack);
  const wantedKey = languageKey(wanted);
  const availableLanguages = new Set([...audios, ...muxed].map((format) => languageKey(formatLanguage(format))).filter(Boolean));
  // yt-dlp can expose alternate dubs as separate formats. Without the active
  // player selection, choosing a bitrate or account preference can change the
  // language the user selected in YouTube, so refuse an ambiguous result.
  if (!wantedKey && availableLanguages.size > 1) return [];
  const formatMatch = (format) => {
    const track = format.audioTrack || {};
    const wantedId = String(options.selectedAudioTrack?.id || "").toLowerCase();
    const formatId = String(track.id || "").toLowerCase();
    if (wantedId && formatId && wantedId === formatId) return 100;
    const lang = languageKey(formatLanguage(format));
    return wantedKey && lang && wantedKey === lang ? 50 : 0;
  };
  const languageRank = (format) => {
    if (wantedKey) return formatMatch(format) ? 10000 + formatMatch(format) : -Infinity;
    return Number(format.language_preference) || 0;
  };
  const bitrateRank = (a, b) => (b.abr || b.tbr || 0) - (a.abr || a.tbr || 0);
  let selectedAudio = null;
  if (wantedKey) {
    selectedAudio = audios.filter((format) => formatMatch(format) > 0).sort(bitrateRank)[0] || null;
    if (!selectedAudio && audios.length === 1 && !formatLanguage(audios[0])) selectedAudio = audios[0];
    // Refuse to guess a different audio track when the browser reported its selection.
    if (!selectedAudio) return [];
    for (let i = muxed.length - 1; i >= 0; i--) {
      if (formatMatch(muxed[i]) === 0) muxed.splice(i, 1);
    }
  } else {
    audios.sort((a, b) => languageRank(b) - languageRank(a) || bitrateRank(a, b));
    selectedAudio = audios[0] || null;
    if (selectedAudio && formatLanguage(selectedAudio)) {
      const selectedKey = languageKey(formatLanguage(selectedAudio));
      for (let i = muxed.length - 1; i >= 0; i--) {
        if (languageKey(formatLanguage(muxed[i])) !== selectedKey) muxed.splice(i, 1);
      }
    }
  }
  muxed.sort((a, b) => languageRank(b) - languageRank(a) || rank(a, b));
  const out = [];
  if (videoOnly.length) {
    out.push({
      url: videoOnly[0].url,
      videoFormatId: videoOnly[0].format_id || "",
      audioUrl: selectedAudio ? selectedAudio.url : null,
      audioFormatId: selectedAudio ? (selectedAudio.format_id || "") : "",
      audioLanguage: selectedAudio ? formatLanguage(selectedAudio) : "",
      headers: info.http_headers || {},
      title: info.title || "",
      id: String(info.id || ""),
    });
  }
  for (const f of muxed) out.push({
    url: f.url,
    videoFormatId: f.format_id || "",
    audioUrl: null,
    audioFormatId: "",
    audioLanguage: formatLanguage(f),
    headers: info.http_headers || {},
    title: info.title || "",
    id: String(info.id || ""),
  });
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
  if (cached && cached.expiresAt > Date.now()) {
    const formats = chooseFormats(cached.info, options.height, options);
    return Promise.resolve(formats.length ? { ...cached, formats } : null);
  }
  if (cached) resolved.delete(id);
  if (sessions.has(key)) return sessions.get(key).then((value) => {
    const formats = chooseFormats(value.info, options.height, options);
    return formats.length ? { ...value, formats } : null;
  });
  if (usedSessions.has(key)) return Promise.resolve(null);
  usedSessions.add(key);
  const promise = (options.resolve || runYtDlp)(pageUrl).then((info) => {
    const value = { videoId: id, info, expiresAt: expiresAt(info) };
    if (value.expiresAt > Date.now()) resolved.set(id, value);
    return value;
  }).finally(() => sessions.delete(key));
  sessions.set(key, promise);
  return promise.then((value) => {
    const formats = chooseFormats(value.info, options.height, options);
    return formats.length ? { ...value, formats } : null;
  });
}

function invalidate(videoId) { resolved.delete(String(videoId)); }
function clearForTests() { sessions.clear(); resolved.clear(); usedSessions.clear(); }

module.exports = { videoIdFromUrl, runYtDlp, expiresAt, chooseFormats, probePair, resolveSession, invalidate, clearForTests };
