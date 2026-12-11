"use strict";

function $(id) { return document.getElementById(id); }

function escapeHtml(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function shortUrl(u) {
  try {
    const x = new URL(u);
    return x.hostname + x.pathname.slice(0, 48);
  } catch {
    return String(u).slice(0, 64);
  }
}

// Clear stream quality badges (4K / 1080p / HLS / YT-DLP) derived from the URL.
// Adds AUDIO+VIDEO badge for verified master manifests with audio, or video-only with paired audio.
// Adds a VIDEO ONLY warning for video-only sub-playlists without paired audio.
function qualityBadges(it) {
  const u = String(it.url || "").toLowerCase();
  const badges = [];
  if (it.primary || it.type === "ytdlp") badges.push({ text: "YT-DLP", class: "" });
  if (it.height && it.height >= 2160) badges.push({ text: "4K", class: "" });
  else if (it.height && it.height >= 1440) badges.push({ text: "1440p", class: "" });
  else if (it.height && it.height >= 1080) badges.push({ text: "1080p", class: "" });
  else if (it.height && it.height >= 720) badges.push({ text: "720p", class: "" });
  else if (it.height && it.height >= 480) badges.push({ text: "480p", class: "" });
  else if (it.height && it.height > 0) badges.push({ text: it.height + "p", class: "" });
  else if (/2160|4k|uhd/.test(u)) badges.push({ text: "4K", class: "" });
  else if (/1440|2k|qhd/.test(u)) badges.push({ text: "1440p", class: "" });
  else if (/1080|fhd/.test(u)) badges.push({ text: "1080p", class: "" });
  else if (/720/.test(u)) badges.push({ text: "720p", class: "" });
  if (/\.m3u8/.test(u)) badges.push({ text: "HLS", class: "" });
  else if (/\.mpd/.test(u)) badges.push({ text: "DASH", class: "" });
  else if (/\.(mp4|mkv|webm)/.test(u)) badges.push({ text: "FILE", class: "" });
  if (badges.length === 0 && it.type) badges.push({ text: String(it.type).toUpperCase(), class: "" });

  // AUDIO+VIDEO badge for verified master manifests with audio track
  if (it.isVerifiedMaster === true || (it.verified === true && it.kind === "hls-master")) {
    const manifestInfo = it.manifestInfo || {};
    if (manifestInfo.hasAudio === true) {
      badges.push({ text: "AUDIO+VIDEO", class: "audio-video" });
    }
  } else if (it.kind === "hls-video-only" && it.audioUrl) {
    badges.push({ text: "AUDIO+VIDEO", class: "audio-video" });
  } else if (it.kind === "hls-video-only" && !it.audioUrl) {
    badges.push({ text: "VIDEO ONLY", class: "video-only" });
  }
  if (it.type === "youtube-extracted") {
    if (it.hasAudio === false && it.isVideoOnly) {
      badges.push({ text: "VIDEO ONLY", class: "video-only" });
    } else if (it.hasAudio) {
      badges.push({ text: "AUDIO+VIDEO", class: "audio-video" });
    }
    if (it.codecs) {
      const codecBadge = it.codecs.includes("av01") ? "AV1" :
        it.codecs.includes("hev") || it.codecs.includes("h265") ? "HEVC" :
        it.codecs.includes("avc") || it.codecs.includes("h264") ? "H264" :
        it.codecs.includes("vp9") ? "VP9" : "";
      if (codecBadge) badges.push({ text: codecBadge, class: "" });
    }
  }

  return badges.slice(0, 5).map((b) => '<span class="quality-tag ' + escapeHtml(b.class) + '">' + escapeHtml(b.text) + "</span>").join("");
}

const COPY_ICON = '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">'
  + '<rect x="5" y="5" width="8" height="8" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.4"/>'
  + '<path d="M3.5 10.5V3.5a1 1 0 0 1 1-1h7" fill="none" stroke="currentColor" stroke-width="1.4"/></svg>';

const LAZY_STICKERS = {
  videos: { variable: "--empv-sticker-05-url", cls: "lazy-sticker-05", src: "icons/stickers/sticker-05.png" },
  subs: { variable: "--empv-sticker-09-url", cls: "lazy-sticker-09", src: "icons/stickers/sticker-09.png" },
};

function hydrateLazySticker(el) {
  const spec = LAZY_STICKERS[el.id];
  if (!spec || !el.classList || el.classList.contains(spec.cls)) return;
  if (el.style && typeof el.style.setProperty === "function") {
    el.style.setProperty(spec.variable, 'url("' + spec.src + '")');
  }
  el.classList.add(spec.cls);
}

const renderedItems = new WeakMap();

function findStreamIndex(items, previous) {
  if (!previous) return -1;
  const idMatch = previous.id ? items.findIndex((item) => item.id === previous.id) : -1;
  return idMatch >= 0 ? idMatch : items.findIndex((item) => item.url === previous.url);
}

function renderList(el, items, empty, radioName) {
  if (!el) return;
  const previous = renderedItems.get(el) || [];
  renderedItems.set(el, items);
  if (items.length === 0) {
    el.textContent = empty;
    el.classList.add("muted");
    hydrateLazySticker(el);
    return;
  }
  const checked = el.querySelector('input[type="radio"]:checked');
  const selectedIndex = Math.max(0, findStreamIndex(items, checked && previous[checked.value]));
  const focused = document.activeElement;
  const controls = ['input[type="radio"]', ".copy-url"];
  const focusSelector = controls.find((selector) => Array.from(el.querySelectorAll(selector)).includes(focused));
  const focusIndex = focusSelector
    ? findStreamIndex(items, previous[Array.from(el.querySelectorAll(focusSelector)).indexOf(focused)])
    : -1;
  el.classList.remove("muted");
  el.innerHTML = items.map((it, i) => {
    const tag = it.label || it.language || "";
    const isSubList = radioName === "sub-stream";
    const subLabel = it.label
      ? (it.language && it.language !== "und" && !it.label.toLowerCase().includes(it.language.toLowerCase())
        ? `${it.label} (${it.language})`
        : it.label)
      : (it.language && it.language !== "und" ? it.language : shortUrl(it.url));
    const text = isSubList ? subLabel : (it.primary && it.label ? it.label : shortUrl(it.url));
    const bitrateInfo = it.bitrate ? ` · ${Math.round(it.bitrate / 1000)}k` : "";
    const codecInfo = it.codecs ? ` · ${it.codecs}` : "";
    const fpsInfo = it.fps ? ` · ${it.fps}fps` : "";
    const extraInfo = bitrateInfo + codecInfo + fpsInfo;
    return '<div class="stream-row' + (it.primary ? " primary" : "") + '">'
      + '<input type="radio" name="' + radioName + '" value="' + i + '" aria-label="' + escapeHtml(text) + '"'
      + (i === selectedIndex ? " checked" : "") + " />"
      + '<span class="stream-text" title="' + escapeHtml(it.url) + '">' + escapeHtml(text) + "</span>"
      + (it.primary && tag ? '<span class="muted small">' + escapeHtml(tag) + "</span>" : "")
      + (extraInfo ? '<span class="muted small" style="margin-left:8px;">' + escapeHtml(extraInfo) + "</span>" : "")
      + '<span class="quality">' + qualityBadges(it) + "</span>"
      + '<button type="button" class="copy-url" data-url="' + escapeHtml(it.url) + '"'
      + ' title="Copy stream URL" aria-label="Copy stream URL">' + COPY_ICON + "</button>"
      + "</div>";
  }).join("");
  if (focusSelector) {
    const target = focusIndex >= 0 ? el.querySelectorAll(focusSelector)[focusIndex]
      : el.querySelectorAll('input[type="radio"]')[selectedIndex];
    target.focus();
  }
}

function bindList(el) {
  el.addEventListener("click", async (e) => {
    const copy = e.target.closest(".copy-url");
    if (copy) {
      e.preventDefault();
      e.stopPropagation();
      try {
        await navigator.clipboard.writeText(copy.getAttribute("data-url") || "");
        copy.classList.add("copied");
        setTimeout(() => copy.classList.remove("copied"), 1200);
      } catch {
        // clipboard unavailable
      }
      return;
    }
    const row = e.target.closest(".stream-row");
    const radio = row && row.querySelector('input[type="radio"]');
    if (radio) {
      radio.checked = true;
      if (el === $("videos")) showSelectedMediaTitle();
    }
  });
}

function announceLaunch(text) {
  const announcement = $("launchAnnouncement");
  if (announcement.textContent !== text) announcement.textContent = text;
}

function showError(result) {
  if (!result || result.ok) {
    $("errorBox").hidden = true;
    return;
  }
  const why = result.code === "DRM"
    ? "This stream looks DRM-protected or the token was rejected. Enhanced MPV cannot decrypt Widevine/PlayReady."
    : result.code === "EXPIRED"
      ? "The media URL or cookie expired. Refresh the page and launch again."
      : result.code === "MPV_NOT_FOUND"
        ? "mpv is not installed or not on PATH. Run the installer script."
        : String(result.error || "mpv failed to open the stream.");
  $("errorText").textContent = why;
  $("errorBox").hidden = false;
  announceLaunch(why);
}

// Card S4b: live launch status from native-host events.
function launchStatusLabel(status) {
  switch (status && status.state) {
    case "planning": return "Planning stream…";
    case "planned":
    case "starting": return "Starting player…";
    case "playing": return "Playing";
    case "failover": return "Trying backup source…";
    case "ended": return "Player closed";
    case "failed": return "Player failed";
    default: return "";
  }
}

function telemetryValue(value) {
  return value === null || value === undefined || value === "" ? "–" : String(value);
}

// The popup is per-tab, but launchStatus lives in session storage for the whole
// extension. A launch owned by another tab must not be painted (or shown as an
// error) here.
let popupTabId = null;
let liveLaunchStatus = null;
let launchFeedbackAt = 0;
let launchRequestedAt = 0;

function launchStatusBelongsToTab(status) {
  return Number.isInteger(popupTabId) && status?.tabId === popupTabId;
}

function renderLaunchStatus(status) {
  const box = $("launchStatus");
  if (!box) return;
  if (!status || !status.state) {
    box.hidden = true;
    return;
  }
  box.hidden = false;
  const live = ["planning", "planned", "starting", "playing", "failover"].includes(status.state);
  box.classList.toggle("live", live);
  box.classList.toggle("playing", status.state === "playing");
  box.classList.toggle("failed", status.state === "failed");
  const stamp = $("perfectStamp");
  if (stamp) {
    const show = status.state === "playing";
    if (show && !stamp.src && stamp.dataset && stamp.dataset.src) stamp.src = stamp.dataset.src;
    stamp.hidden = !show;
  }
  if ($("launchStatusText")) $("launchStatusText").textContent = launchStatusLabel(status);
  const planned = status.planned || null;
  if ($("telPlan")) {
    $("telPlan").textContent = planned
      ? telemetryValue(planned.fallbackCount === 1 ? "1 fallback" : planned.fallbackCount + " fallbacks")
      : "–";
  }
  if ($("telFirstFrame")) {
    $("telFirstFrame").textContent = status.firstFrameMs != null && Number.isFinite(Number(status.firstFrameMs))
      ? Math.round(Number(status.firstFrameMs)) + " ms"
      : "–";
  }
  if ($("telFailover")) {
    $("telFailover").textContent = Number(status.failoverCount) > 0 ? String(status.failoverCount) : "–";
  }
  if ($("telQuality")) {
    $("telQuality").textContent = status.quality && Number(status.quality.height) > 0
      ? Number(status.quality.height) + "p"
      : "–";
  }
}

function applyLaunchStatus(status) {
  if (!status?.state || !launchStatusBelongsToTab(status) || (status.updatedAt || 0) < launchFeedbackAt) return;
  launchFeedbackAt = status.updatedAt || launchFeedbackAt;
  const previous = liveLaunchStatus;
  liveLaunchStatus = status;
  renderLaunchStatus(status);
  if (status.state === "failed") {
    showError({ ok: false, error: status.error, code: status.code });
  } else if (status.state !== previous?.state || status.startedAt !== previous?.startedAt) {
    showError(null);
    announceLaunch(launchStatusLabel(status));
  }
}

async function restoreLaunchFeedback() {
  const [local, session] = await Promise.all([
    chrome.storage?.local?.get("lastLaunch").catch(() => null),
    chrome.storage?.session?.get("launchStatus").catch(() => null),
  ]);
  if (launchRequestedAt || liveLaunchStatus || !Number.isInteger(popupTabId)) return;

  const last = local?.lastLaunch;
  const status = launchStatusBelongsToTab(session?.launchStatus) ? session.launchStatus : null;
  if (last?.payload?.tabId === popupTabId && last.result && (!status || last.at >= status.updatedAt)) {
    launchFeedbackAt = last.at || 0;
    if (status && status.state !== "failed") {
      liveLaunchStatus = status;
      renderLaunchStatus(status);
    }
    if (last.result.ok && liveLaunchStatus) announceLaunch(launchStatusLabel(liveLaunchStatus));
    showError(last.result);
  } else if (status) {
    applyLaunchStatus(status);
  }
}

async function activeTab() {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  return tabs[0];
}


// Confirm native host reachability and whether this extension id is registered.
async function refreshLinkStatus() {
  const dot = $("linkDot");
  const btn = $("linkExtension");
  const text = $("linkText");
  const res = await chrome.runtime.sendMessage({ type: "native", payload: { action: "getConfig" } });
  const linked = Boolean(res && res.ok && res.config && res.config.extensionId === chrome.runtime.id);
  dot.classList.toggle("connected", linked);
  dot.classList.toggle("offline", !linked);
  btn.hidden = linked;
  text.textContent = linked ? "Connected" : (res && res.ok ? "Not linked" : "Host offline");

  return linked;
}

function needsAudioScan(state) {
  if (!state || !Array.isArray(state.videos)) return false;
  return state.videos.some((v) => /m3u8_proxy\/video\//i.test(v.url || "") && v.kind === "hls-video-only" && !v.audioUrl);
}

let lastState = null;

function showSelectedMediaTitle(state = lastState) {
  const heading = $("pageTitle");
  if (!heading) return;
  const radio = $("videos").querySelector('input[type="radio"]:checked');
  const selected = state?.videos?.[radio ? Number(radio.value) : 0];
  const title = (selected ? selected.title : state?.mediaTitle) || "";
  heading.hidden = !title;
  if (heading.textContent !== title) {
    heading.textContent = title;
    heading.setAttribute("aria-expanded", "false");
  }
}

$("pageTitle")?.addEventListener("click", () => {
  const heading = $("pageTitle");
  heading.setAttribute("aria-expanded", String(heading.getAttribute("aria-expanded") !== "true"));
});
$("videos").addEventListener("change", () => showSelectedMediaTitle());

function applyPopupState(state) {
  const videos = (state && Array.isArray(state.videos)) ? state.videos : [];
  const subs = (state && Array.isArray(state.subs)) ? state.subs : [];
  renderList($("videos"), videos, "None yet. Play the page video once.", "video-stream");
  renderList($("subs"), subs, "None captured.", "sub-stream");
  showSelectedMediaTitle(state);
  if ($("count")) $("count").textContent = String(videos.length + subs.length);
}

async function load() {
  const tab = await activeTab();
  popupTabId = tab && tab.id != null ? tab.id : null;
  if (tab) {
    let state = await chrome.runtime.sendMessage({ type: "getState", tabId: tab.id });
    if (needsAudioScan(state)) {
      const rescanned = await chrome.runtime.sendMessage({ type: "scanAudio", tabId: tab.id, pageUrl: tab.url });
      if (rescanned) state = rescanned;
    }
    lastState = state;
    applyPopupState(state);
    if (tab.id != null) {
      chrome.runtime.sendMessage({ type: "REQUEST_TAB_SCAN", tabId: tab.id })
        .then((scanned) => {
          if (!scanned || !Array.isArray(scanned.videos)) return;
          if (needsAudioScan(scanned)) {
            return chrome.runtime.sendMessage({ type: "scanAudio", tabId: tab.id, pageUrl: tab.url })
              .then((rescanned) => {
                lastState = rescanned || scanned;
                applyPopupState(lastState);
              });
          }
          lastState = scanned;
          applyPopupState(scanned);
          return null;
        })
        .catch(() => {});
    }
  }
  if (chrome.storage && chrome.storage.sync && typeof chrome.storage.sync.get === "function") {
    await loadPointerPrewarm();
    const sync = await chrome.storage.sync.get(["autoIntercept", "autoPlay"]);
    if ($("autoIntercept")) $("autoIntercept").checked = Boolean(sync && sync.autoIntercept);
    if ($("autoPlay")) $("autoPlay").checked = !(sync && sync.autoPlay === false);
  }
  await refreshLinkStatus();
  await restoreLaunchFeedback();
}

document.addEventListener("DOMContentLoaded", () => {
  void load();
});


function isYoutubeTab(tab) {
  try {
    const host = new URL(tab && tab.url).hostname;
    return /(^|\.)youtube\.com$|(^|\.)youtu\.be$/i.test(host);
  } catch { return false; }
}

async function pauseBrowserVideos(tabId) {
  try {
    await chrome.tabs.sendMessage(tabId, { type: "pauseVideos" });
  } catch {
    // content script not present on this page
  }
}

// Injected into every frame (allFrames: true): report every <video> (light
// DOM, open shadow roots, and closed shadow roots via the MAIN-world media
// hook) with currentTime/duration/area/readyState so the popup can recover the
// playback position from iframe and Shadow DOM players. Must stay
// self-contained: executeScript serializes only this function.
async function collectPlaybackFrame() {
  const finite = (n) => { const v = Number(n); return Number.isFinite(v) ? v : 0; };
  const deep = (root, out) => {
    try {
      for (const el of root.querySelectorAll("*")) {
        if (el instanceof HTMLVideoElement) out.push(el);
        if (el.shadowRoot) deep(el.shadowRoot, out);
      }
    } catch { /* ignore */ }
    return out;
  };
  let videos = [];
  try {
    videos = deep(document, []).map((v, index) => {
      const rect = v.getBoundingClientRect();
      let src = "";
      try { src = v.currentSrc || v.src || ""; } catch { src = ""; }
      return {
        index,
        src,
        currentTime: finite(v.currentTime),
        duration: finite(v.duration),
        area: Math.max(0, rect.width || 0) * Math.max(0, rect.height || 0),
        readyState: Number(v.readyState) || 0,
        paused: Boolean(v.paused),
        ended: Boolean(v.ended),
      };
    });
  } catch {
    // ignore inaccessible frames
  }
  try {
    const id = "p" + Date.now() + Math.random();
    const reply = await new Promise((resolve) => {
      const onRes = (e) => {
        try { const d = JSON.parse(String(e.detail || "{}")); if (d.id === id) resolve(d); } catch { /* ignore */ }
      };
      document.addEventListener("__empv_media_res", onRes);
      document.dispatchEvent(new CustomEvent("__empv_media_req", { detail: JSON.stringify({ id, op: "state" }) }));
      // Timeout fallback
      setTimeout(() => {
        document.removeEventListener("__empv_media_res", onRes);
        resolve(null);
      }, 100);
    });
    for (const m of (reply && reply.media) || []) {
      if (m.isVideo === false) continue;
      const dup = videos.find((v) => v.hookId == null && v.src === m.src && Math.abs(v.currentTime - m.currentTime) < 1);
      if (dup) { dup.hookId = m.hookId; continue; }
      videos.push({
        index: -1,
        hookId: m.hookId,
        src: m.src || "",
        currentTime: finite(m.currentTime),
        duration: finite(m.duration),
        area: finite(m.area),
        readyState: Number(m.readyState) || 0,
        paused: Boolean(m.paused),
        ended: Boolean(m.ended),
      });
    }
  } catch {
    // media hook unavailable
  }
  let frameUrl = "";
  try { frameUrl = (typeof location !== "undefined" && location.href) || ""; } catch { frameUrl = ""; }
  return { frameUrl, videos };
}

// Injected into a single frame: pause the exact media element the popup
// selected (through the MAIN-world hook for closed Shadow DOM players).
async function pausePlaybackFrame(target) {
  let done = false;
  if (target.hookId != null) {
    try {
      const id = "p" + Date.now() + Math.random();
      const reply = await new Promise((resolve) => {
        const onRes = (e) => {
          try { const d = JSON.parse(String(e.detail || "{}")); if (d.id === id) resolve(d); } catch { /* ignore */ }
        };
        document.addEventListener("__empv_media_res", onRes);
        document.dispatchEvent(new CustomEvent("__empv_media_req", {
          detail: JSON.stringify({ id, op: "pause", hookId: target.hookId }),
        }));
        setTimeout(() => {
          document.removeEventListener("__empv_media_res", onRes);
          resolve(null);
        }, 100);
      });
      done = Boolean(reply && reply.paused > 0);
    } catch {
      // media hook unavailable
    }
  }
  try {
    const deep = (root, out) => {
      try {
        for (const el of root.querySelectorAll("*")) {
          if (el instanceof HTMLVideoElement) out.push(el);
          if (el.shadowRoot) deep(el.shadowRoot, out);
        }
      } catch { /* ignore */ }
      return out;
    };
    const nodes = deep(document, []);
    let chosen = null;
    let bestDiff = Infinity;
    for (const el of nodes) {
      let src = "";
      try { src = el.currentSrc || el.src || ""; } catch { src = ""; }
      if (src !== target.src) continue;
      const diff = Math.abs((Number(el.currentTime) || 0) - target.currentTime);
      if (diff < bestDiff) {
        bestDiff = diff;
        chosen = el;
      }
    }
    if ((!chosen || bestDiff >= 3) && target.index >= 0) chosen = nodes[target.index];
    if (chosen) {
      try { chosen.pause(); } catch { /* ignore */ }
      done = true;
    }
  } catch {
    // ignore
  }
  return done;
}

// Collect playback state from the top frame AND every iframe in the tab.
async function collectPlaybackFrames(tabId) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: collectPlaybackFrame,
    });
    return Array.isArray(results) ? results : [];
  } catch {
    return [];
  }
}

function frameHost(url) {
  try { return new URL(url).host; } catch { return ""; }
}

// Resume only from a real mid-playback position: > 3 s in, a finite duration
// over 15 s, and at least 10 s before the end (same bounds as the host).
function isResumable(v) {
  return Number.isFinite(v.currentTime) && Number.isFinite(v.duration) &&
    v.currentTime > 3 && v.duration > 15 && v.currentTime < v.duration - 10;
}

// Pick the true visible player: visible first, then playing, then largest
// area, highest readyState, longest duration. With resumableOnly=false, fall
// back to the best long video (to pause it).
function pickBestPlayback(results, resumableOnly = true) {
  const candidates = [];
  for (const r of results) {
    if (!r || r.error || !r.result) continue;
    const frame = r.result;
    for (const v of (frame.videos || [])) {
      if (v.ended || !(v.duration > 15)) continue;
      if (resumableOnly && !isResumable(v)) continue;
      candidates.push({ ...v, frameId: r.frameId, frameUrl: frame.frameUrl });
    }
  }
  if (!candidates.length) return null;
  candidates.sort((a, b) =>
    ((b.area || 0) > 0) - ((a.area || 0) > 0) ||
    (!b.paused) - (!a.paused) ||
    (b.area || 0) - (a.area || 0) ||
    (b.readyState || 0) - (a.readyState || 0) ||
    b.duration - a.duration);
  return candidates[0];
}

// Fallback: ask content.js (GET_VIDEO_STATE / "getVideoState") in every frame
// individually; a tab-wide sendMessage only returns the first frame's reply,
// which is usually the top frame with no player.
async function videoStateAcrossFrames(tabId, frameIds) {
  const ids = [...new Set(frameIds.filter((id) => Number.isInteger(id)))];
  const asks = ids.length
    ? ids.map((frameId) => chrome.tabs.sendMessage(tabId, { type: "getVideoState" }, { frameId })
      .then((state) => ({ frameId, result: { frameUrl: "", videos: (state && state.videos) || [] } }))
      .catch(() => null))
    : [chrome.tabs.sendMessage(tabId, { type: "getVideoState" })
      .then((state) => ({ frameId: 0, result: { frameUrl: "", videos: (state && state.videos) || [] } }))
      .catch(() => null)];
  const settled = await Promise.allSettled(asks);
  return settled.filter((r) => r.status === "fulfilled" && r.value).map((r) => r.value);
}

// Pause the selected video inside its own frame so the browser stops decoding.
async function pausePlaybackInFrame(tabId, best) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId, frameIds: [best.frameId] },
      func: pausePlaybackFrame,
      args: [{ src: best.src, currentTime: best.currentTime, index: best.index, hookId: best.hookId }],
    });
  } catch {
    // frame may have navigated away
  }
}

let launchPending = false;

function resetLaunchProgress(progressEl, primaryActions) {
  if (progressEl) {
    progressEl.hidden = true;
    progressEl.querySelectorAll(".progress-step").forEach((step) => {
      step.classList.remove("active", "done");
    });
  }
  if (primaryActions) primaryActions.style.display = "";
  if ($("play")) $("play").disabled = false;
  if ($("queue")) $("queue").disabled = false;
  if ($("fallback")) $("fallback").disabled = false;
}

async function selectedStream(tabOverride = null) {
  const tab = tabOverride || await activeTab();
  const state = lastState || await chrome.runtime.sendMessage({ type: "getState", tabId: tab.id });
  const radio = document.querySelector("input[name=video-stream]:checked") || document.querySelector("input[name=stream]:checked");
  const idx = radio ? Number(radio.value) : 0;
  const candidate = state && state.videos && state.videos[idx] || null;
  return { url: candidate ? candidate.url : tab.url, candidate };
}

async function selectedYoutubeAudioTrack(tabId) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId, frameIds: [0] },
      world: "MAIN",
      func: () => {
        const player = window.movie_player || document.getElementById("movie_player");
        if (!player) return null;
        let track = null;
        for (const method of ["getAudioTrack", "getAudioTrackInfo"]) {
          if (typeof player[method] === "function") {
            try {
              track = player[method]();
              if (track) break;
            } catch { /* try the next player API */ }
          }
        }
        if (!track && typeof player.getAudioTrackId === "function") {
          try { track = player.getAudioTrackId(); } catch { /* player API unavailable */ }
        }
        if (typeof track === "string") track = { id: track };
        if (!track || typeof track !== "object") return null;
        const displayName = typeof track.displayName === "string" ? track.displayName
          : track.displayName?.simpleText || track.displayName?.runs?.map((part) => part.text || "").join("") || "";
        const id = String(track.id || track.trackId || "");
        const idLanguage = id.match(/(?:^|[._])([a-z]{2,3}(?:-[a-z0-9]{2,8})?)(?=[._]|$)/i)?.[1] || "";
        const language = String(track.languageCode || track.language || track.lang || idLanguage);
        return id || language || displayName ? { id, language, displayName } : null;
      },
    });
    return results && results[0] && results[0].result || null;
  } catch { /* non-YouTube tab, unavailable player API, or activeTab restriction */ }
  return null;
}
// Card O5-8: a hover or keyboard focus on Launch is a strong signal a click is
// coming. Send one prepare hint (the host probes, never spawns) so the click
// starts warm. Off when the user sets pointerPrewarm to false.
let pointerPrewarm = true;
let pointerPrewarmAt = 0;
const POINTER_PREWARM_GAP_MS = 5000;

async function loadPointerPrewarm() {
  try {
    const res = await chrome.runtime.sendMessage({ type: "native", payload: { action: "getConfig" } });
    if (res && res.ok && res.config && typeof res.config.pointerPrewarm === "boolean") {
      pointerPrewarm = res.config.pointerPrewarm;
    }
  } catch { /* prewarm is an optimization; the click still launches */ }
}

async function prewarmOnPointer() {
  if (!pointerPrewarm || launchPending) return;
  const now = Date.now();
  if (now - pointerPrewarmAt < POINTER_PREWARM_GAP_MS) return;
  pointerPrewarmAt = now;
  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    const tab = tabs && tabs[0];
    if (!tab || tab.id == null) return;
    await chrome.runtime.sendMessage({ type: "prewarmHint", tabId: tab.id });
  } catch { /* best effort */ }
}

async function go(action, explicitUrl, forcePageUrl = false) {
  if (launchPending) return;
  launchPending = true;
  launchRequestedAt = Date.now();
  launchFeedbackAt = launchRequestedAt;
  const subList = $("subs");
  const checkedSub = subList.querySelector('input[type="radio"]:checked');
  const selectedSubtitleUrl = renderedItems.get(subList)?.[checkedSub?.value]?.url || "";
  const subtitlesDisabled = Boolean($("disableSubtitles")?.checked);
  const pauseForPlay = action === "play";
  const progressEl = $("launchProgress");
  const primaryActions = document.querySelector(".primary-actions");

  // Show progress indicator immediately (< 16ms)
  showError(null);
  if (liveLaunchStatus?.state === "failed") renderLaunchStatus(null);
  liveLaunchStatus = null;
  const firstStep = pauseForPlay ? "Pausing browser player" : "Reading playback position";
  $("firstLaunchStep").textContent = firstStep;
  announceLaunch(firstStep);
  if ($("play")) $("play").disabled = true;
  if ($("queue")) $("queue").disabled = true;
  if ($("fallback")) $("fallback").disabled = true;
  if (primaryActions) primaryActions.style.display = "none";
  if (progressEl) {
    progressEl.hidden = false;
    // Reset all steps
    progressEl.querySelectorAll(".progress-step").forEach(step => {
      step.classList.remove("active", "done");
    });
  }

  let out;
  try {
    // Step 1: Collect the resume position and pause the browser for Play.
    setStep(progressEl, 1, "active");
    const tab = await activeTab();
    popupTabId = tab?.id ?? null;
    // Start takeover, stream selection, YouTube audio-track probe, and playback
    // collection/pause in parallel once the active tab is known.
    const takeover = pauseForPlay && tab && tab.id != null
      ? chrome.tabs.sendMessage(tab.id, { type: "TAKEOVER_PAUSE" }).catch(() => null)
      : Promise.resolve(null);
    const selectedStreamTask = explicitUrl
      ? Promise.resolve({ url: explicitUrl, candidate: null })
      : selectedStream(tab);
    const selectedAudioTrackTask = tab && tab.id != null && isYoutubeTab(tab)
      ? selectedYoutubeAudioTrack(tab.id)
      : Promise.resolve(null);
    const autoPlayChecked = Boolean($("autoPlay") && $("autoPlay").checked);
    const playbackTask = (async () => {
      let startTime;
      let duration;
      let startTimeSource = "none";
      if (tab && tab.id != null) {
        // Recover playback position from every frame (works for iframe players like
        // febbox.com / ShowBox / CineSrc where the top frame reports currentTime 0).
        const results = await collectPlaybackFrames(tab.id);
        let best = pickBestPlayback(results);
        let via = "executeScript";
        if (!best) {
          const states = await videoStateAcrossFrames(tab.id, results.map((r) => r && r.frameId));
          best = pickBestPlayback(states);
          via = "getVideoState";
        }
        if (best) {
          startTime = best.currentTime;
          duration = best.duration;
          startTimeSource = via + " frame=" + best.frameId + (best.frameUrl ? " host=" + frameHost(best.frameUrl) : "");
        }
        if (pauseForPlay) {
          const toPause = best || pickBestPlayback(results, false);
          if (toPause && (toPause.src || toPause.hookId != null)) {
            await pausePlaybackInFrame(tab.id, toPause);
          } else if (toPause) {
            try { await chrome.tabs.sendMessage(tab.id, { type: "pauseVideos" }, { frameId: toPause.frameId }); } catch { /* no content script */ }
          } else if (autoPlayChecked) {
            await pauseBrowserVideos(tab.id);
          }
        }
      }
      return { startTime, duration, startTimeSource };
    })();

    const [playback, selection, , selectedAudioTrack] = await Promise.all([
      playbackTask,
      selectedStreamTask,
      takeover,
      selectedAudioTrackTask,
    ]);

    // Step 2: Handing off to native host
    setStep(progressEl, 1, "done");
    setStep(progressEl, 2, "active");

    out = await chrome.runtime.sendMessage({
      type: "launch",
      url: selection.url,
      candidate: forcePageUrl ? null : selection.candidate,
      action,
      start: playback.startTime,
      startTime: playback.startTime,
      duration: playback.duration,
      startTimeSource: playback.startTimeSource,
      forcePageUrl,
      selectedSubtitleUrl,
      subtitlesDisabled,
      selectedAudioTrack,
    });

    if (out && out.result && out.result.ok) {
      // Step 3: Opening Enhanced MPV
      setStep(progressEl, 2, "done");
      setStep(progressEl, 3, "active");
      setStep(progressEl, 3, "done");
    }
  } catch (error) {
    out = { result: { ok: false, error: error && error.message ? error.message : String(error) } };
  } finally {
    launchPending = false;
    resetLaunchProgress(progressEl, primaryActions);
  }

  const result = out?.result || { ok: false, error: "Launch failed." };
  if (liveLaunchStatus?.state !== "failed") showError(result);
  if (result.ok && action === "queue") announceLaunch("Queued in MPV");
  if (result.ok && pauseForPlay && !liveLaunchStatus) announceLaunch("Opening Enhanced MPV…");
}

function setStep(container, stepNum, state) {
  if (!container) return;
  const step = container.querySelector(`.progress-step[data-step="${stepNum}"]`);
  if (step) {
    step.classList.remove("active", "done");
    step.classList.add(state);
  }
}

$("play").addEventListener("click", () => go("play"));
for (const event of ["pointerenter", "focus"]) {
  $("play").addEventListener(event, () => { void prewarmOnPointer(); });
}
$("queue").addEventListener("click", () => go("queue"));
$("fallback").addEventListener("click", async () => {
  const tab = await activeTab();
  if (tab && tab.url) await go("play", tab.url, true);
});
$("options").addEventListener("click", () => chrome.runtime.openOptionsPage());
$("autoIntercept").addEventListener("change", async (e) => {
  await chrome.storage.sync.set({ autoIntercept: e.target.checked });
});
$("autoPlay").addEventListener("change", async (e) => {
  await chrome.storage.sync.set({ autoPlay: e.target.checked });
});
$("copyCmd").addEventListener("click", async () => {
  const last = await chrome.runtime.sendMessage({ type: "copyCommand" });
  const cmd = last && last.result && last.result.command
    ? last.result.command.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(" ")
    : "";
  if (!cmd) return;
  await navigator.clipboard.writeText(cmd);
  $("copyCmd").textContent = "Copied";
  setTimeout(() => { $("copyCmd").textContent = "Copy mpv CLI command"; }, 1500);
});

$("copyDiagnostics").addEventListener("click", async () => {
  const tab = await activeTab();
  if (!tab || tab.id == null) return;
  const diagnostics = await chrome.runtime.sendMessage({ type: "copyDiagnostics", tabId: tab.id });
  const text = JSON.stringify(diagnostics || {}, null, 2);
  await navigator.clipboard.writeText(text);
  $("copyDiagnostics").textContent = "Copied";
  setTimeout(() => { $("copyDiagnostics").textContent = "Copy diagnostics"; }, 1500);
});

$("linkExtension").addEventListener("click", async () => {
  const btn = $("linkExtension");
  const text = $("linkText");
  btn.disabled = true;
  text.textContent = "Linking...";
  const res = await chrome.runtime.sendMessage({ type: "linkExtension" });
  if (res && res.ok) {
    text.textContent = "Linked to native host";
  } else {
    text.textContent = "Native host not reachable yet";
    showError(res || { ok: false, error: "Run the installer first", code: "HOST_ERROR" });
  }
  btn.disabled = false;
  await refreshLinkStatus();
});

if (chrome.runtime && chrome.runtime.onMessage && typeof chrome.runtime.onMessage.addListener === "function") {
  chrome.runtime.onMessage.addListener((msg) => {
    if (!msg || msg.type !== "launchStatus") return;
    applyLaunchStatus(msg.status);
  });
}

bindList($("videos"));
bindList($("subs"));

// Aurora & Micro-Grid Background Animation (moved from inline script for CSP compliance)
(function initAuroraGrid() {
  try {
    const canvas = document.getElementById("geminiBgCanvas");
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    // popup.html ships #geminiBgCanvas as display:none. Rendering it with a
    // requestAnimationFrame loop burns a frame callback on every popup repaint
    // while nothing is ever visible.
    const hiddenByCss = typeof window.getComputedStyle === "function" &&
      window.getComputedStyle(canvas).display === "none";

    const prefersReduced =
      window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    let width = 0;
    let height = 0;
    let dpr = 1;
    let rafId = null;

    function resizeCanvas() {
      try {
        const rect = canvas.getBoundingClientRect();
        width = Math.max(rect.width || window.innerWidth || 440, 1);
        height = Math.max(rect.height || window.innerHeight || 600, 1);
        dpr = Math.min(window.devicePixelRatio || 1, 2);

        canvas.width = Math.round(width * dpr);
        canvas.height = Math.round(height * dpr);
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      } catch {
        // ignore resize errors
      }
    }

    function drawAurora(timeSec) {
      ctx.clearRect(0, 0, width, height);

      ctx.fillStyle = "#040507";
      ctx.fillRect(0, 0, width, height);

      const minDim = Math.min(width, height);
      const washSpan = Math.max(minDim * 0.68, 260);
      const orbs = [
        {
          x: width * (0.5 + Math.cos(timeSec * 0.68) * 0.25),
          y: height * (0.5 + Math.sin(timeSec * 0.54) * 0.23),
          r: washSpan,
          color: "rgba(50, 215, 75, 0.30)"
        },
        {
          x: width * (0.5 + Math.cos(timeSec * 0.58 + 2.2) * 0.27),
          y: height * (0.5 + Math.sin(timeSec * 0.74 + 1.1) * 0.25),
          r: washSpan * 0.95,
          color: "rgba(100, 210, 255, 0.22)"
        },
        {
          x: width * (0.5 + Math.sin(timeSec * 0.64 + 4.1) * 0.22),
          y: height * (0.5 + Math.cos(timeSec * 0.60 + 2.9) * 0.24),
          r: washSpan * 0.85,
          color: "rgba(52, 211, 153, 0.24)"
        }
      ];

      ctx.save();
      ctx.globalCompositeOperation = "screen";

      for (let i = 0; i < orbs.length; i++) {
        const orb = orbs[i];
        const grad = ctx.createRadialGradient(orb.x, orb.y, 0, orb.x, orb.y, orb.r);
        grad.addColorStop(0, orb.color);
        grad.addColorStop(0.42, orb.color.replace(/0\.\d+\)$/, "0.12)"));
        grad.addColorStop(0.76, orb.color.replace(/0\.\d+\)$/, "0.025)"));
        grad.addColorStop(1, "rgba(4, 5, 7, 0)");

        ctx.fillStyle = grad;
        ctx.fillRect(0, 0, width, height);
      }

      ctx.restore();
    }

    function drawGrid() {
      const step = 24;
      ctx.save();
      ctx.strokeStyle = "rgba(255, 255, 255, 0.028)";
      ctx.lineWidth = 1;

      ctx.beginPath();
      for (let x = 0; x <= width; x += step) {
        const alignedX = Math.floor(x) + 0.5;
        ctx.moveTo(alignedX, 0);
        ctx.lineTo(alignedX, height);
      }

      for (let y = 0; y <= height; y += step) {
        const alignedY = Math.floor(y) + 0.5;
        ctx.moveTo(0, alignedY);
        ctx.lineTo(width, alignedY);
      }
      ctx.stroke();
      ctx.restore();
    }

    function renderFrame(nowMs) {
      try {
        const elapsedSec = (nowMs || 0) * 0.001;
        drawAurora(elapsedSec);
        drawGrid();

        if (!prefersReduced) {
          rafId = window.requestAnimationFrame(renderFrame);
        }
      } catch {
        // ignore render errors
      }
    }

    if (!hiddenByCss) {
      resizeCanvas();
      renderFrame(performance.now());

      window.addEventListener("resize", function handleResize() {
        resizeCanvas();
        if (prefersReduced) {
          renderFrame(0);
        }
      });
    }

    // Easter egg: clicking the EM header badge cycles real decoded pop-art stickers
    const emBadge = document.getElementById("emBadge");
    const stickerPop = document.getElementById("stickerPop");
    if (emBadge && stickerPop) {
      const stickers = [
        { src: "icons/stickers/sticker-04.png", alt: "Perfect" },
        { src: "icons/stickers/sticker-06.png", alt: "OMG" },
        { src: "icons/stickers/sticker-09.png", alt: "Yummy" },
        { src: "icons/stickers/sticker-05.png", alt: "Headphones" },
        { src: "icons/stickers/sticker-08.png", alt: "Penguin" },
        { src: "icons/stickers/sticker-07.png", alt: "COOL" },
        { src: "icons/stickers/sticker-10.png", alt: "MONEY" },
      ];
      let stickerIdx = -1;
      emBadge.addEventListener("click", function cycleSticker() {
        stickerIdx = (stickerIdx + 1) % stickers.length;
        const item = stickers[stickerIdx];
        stickerPop.src = item.src;
        stickerPop.alt = item.alt;
        stickerPop.hidden = false;
        stickerPop.style.animation = "none";
        void stickerPop.offsetWidth;
        stickerPop.style.animation = "";
      });
    }

    // Keyboard shortcut: Cmd/Ctrl + Enter triggers primary Launch button
    window.addEventListener("keydown", function handleKeydown(e) {
      if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
        const playBtn = document.getElementById("play");
        if (playBtn && !playBtn.disabled) {
          e.preventDefault();
          playBtn.click();
        }
      }
    });

    window.addEventListener("pagehide", function handleHide() {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
    });
  } catch {
    // ignore initialization errors
  }
})();
