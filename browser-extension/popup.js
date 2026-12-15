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
  let u = "";
  try { u = new URL(it.url).pathname.toLowerCase(); } catch { /* use explicit metadata */ }
  const badges = [];
  if (it.type === "ytdlp") badges.push({ text: "YT-DLP", class: "" });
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
  if (/\.m3u8$/.test(u) || String(it.kind || "").startsWith("hls-")) badges.push({ text: "HLS", class: "" });
  else if (/\.mpd/.test(u)) badges.push({ text: "DASH", class: "" });
  else if (/\.(mp4|mkv|webm)/.test(u)) badges.push({ text: "FILE", class: "" });
  const captions = /\.(vtt|srt|ass|ssa|ttml)$/.exec(u);
  if (captions) badges.push({ text: captions[1].toUpperCase(), class: "" });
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

  const distinct = badges.filter((badge, i) => badges.findIndex((b) => b.text === badge.text) === i);
  return distinct.slice(0, 5).map((b) => '<span class="quality-tag ' + escapeHtml(b.class) + '">' + escapeHtml(b.text) + "</span>").join("");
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

// Corner stickers (error, player) load only when first shown.
function showLazySticker(id) {
  const img = $(id);
  if (!img) return;
  if (!img.src && img.dataset && img.dataset.src) img.src = img.dataset.src;
  img.hidden = false;
}

const manualSelection = new WeakSet();
const renderedItems = new WeakMap();
const renderedMarkup = new WeakMap();

function findStreamIndex(items, previous) {
  if (!previous) return -1;
  const idMatch = previous.id ? items.findIndex((item) => item.id === previous.id) : -1;
  return idMatch >= 0 ? idMatch : items.findIndex((item) => item.url === previous.url);
}

function streamKey(item) {
  return item ? (item.id || item.url) : "";
}

function renderList(el, items, empty, radioName) {
  if (!el) return;
  const previous = renderedItems.get(el) || [];
  renderedItems.set(el, items);
  if (items.length === 0) {
    if (el.textContent !== empty) el.textContent = empty;
    renderedMarkup.delete(el);
    el.classList.add("muted");
    hydrateLazySticker(el);
    manualSelection.delete(el);
    return;
  }
  const checked = el.querySelector('input[type="radio"]:checked');
  const keep = manualSelection.has(el) || Number(checked?.value) > 0 ||
    (radioName === "sub-stream" && !items[0]?.active && !(items[0]?.preferred >= 0));
  const selectedIndex = keep ? Math.max(0, findStreamIndex(items, checked && previous[checked.value])) : 0;
  const focused = document.activeElement;
  const controls = ['input[type="radio"]', ".copy-url"];
  const focusSelector = controls.find((selector) => Array.from(el.querySelectorAll(selector)).includes(focused));
  const focusIndex = focusSelector
    ? findStreamIndex(items, previous[Array.from(el.querySelectorAll(focusSelector)).indexOf(focused)])
    : -1;
  el.classList.remove("muted");
  const markup = items.map((it, i) => {
    const isSubList = radioName === "sub-stream";
    const subLabel = it.label
      ? (it.language && it.language !== "und" && !it.label.toLowerCase().includes(it.language.toLowerCase())
        ? `${it.label} (${it.language})`
        : it.label)
      : (it.language && it.language !== "und" ? it.language : shortUrl(it.url));
    const text = isSubList ? subLabel : (it.primary && it.label ? it.label : it.type === "ytdlp" ? "Page stream" : shortUrl(it.url));
    const bitrateInfo = it.bitrate ? ` · ${Math.round(it.bitrate / 1000)}k` : "";
    const codecInfo = it.codecs ? ` · ${it.codecs}` : "";
    const fpsInfo = it.fps ? ` · ${it.fps}fps` : "";
    const extraInfo = bitrateInfo + codecInfo + fpsInfo;
    const badges = isSubList && (it.active || it.automatic || it.preferred >= 0)
      ? '<span class="quality-tag' + (it.active ? ' audio-video' : '') + '">' +
        (it.active ? "SHOWING" : it.automatic ? "AUTO" : "PREFERRED") + "</span>" : "";
    return '<div class="stream-row' + (it.primary ? " primary" : "") + '">'
      + '<input type="radio" name="' + radioName + '" value="' + i + '" aria-label="' + escapeHtml(text) + '"'
      + " />"
      + '<span class="stream-text" title="' + escapeHtml(it.url) + '">' + escapeHtml(text) + "</span>"
      + (extraInfo ? '<span class="muted small" style="margin-left:8px;">' + escapeHtml(extraInfo) + "</span>" : "")
      + '<span class="quality">' + badges + qualityBadges(it) + "</span>"
      + '<button type="button" class="copy-url"' + (it.playerSrc ? " hidden" : "") + ' data-url="' + escapeHtml(it.url) + '"'
      + ' title="Copy stream URL" aria-label="Copy stream URL">' + COPY_ICON + "</button>"
      + "</div>";
  }).join("");
  if (renderedMarkup.get(el) === markup) return;
  const scrollTop = el.scrollTop;
  const oldTop = focusIndex >= 0 ? focused.getBoundingClientRect?.().top : undefined;
  el.innerHTML = markup;
  renderedMarkup.set(el, markup);
  // Only rows the list has not shown before animate in, so rescans stay calm.
  const known = new Set(previous.map(streamKey));
  Array.from(el.querySelectorAll(".stream-row")).forEach((row, i) => {
    if (!row || !row.classList || known.has(streamKey(items[i]))) return;
    row.classList.add("is-new");
    if (row.style && typeof row.style.setProperty === "function") row.style.setProperty("--i", String(Math.min(i, 8)));
  });
  el.querySelectorAll('input[type="radio"]')[selectedIndex].checked = true;
  el.scrollTop = scrollTop;
  if (focusSelector) {
    const target = focusIndex >= 0 ? el.querySelectorAll(focusSelector)[focusIndex]
      : el.querySelectorAll('input[type="radio"]')[selectedIndex];
    target.focus({ preventScroll: true });
    if (Number.isFinite(oldTop)) el.scrollTop += target.getBoundingClientRect().top - oldTop;
  }
}

function bindList(el) {
  el.addEventListener("change", () => manualSelection.add(el));
  el.addEventListener("keydown", (event) => {
    if (event.key !== "Home" && event.key !== "End") return;
    const radios = Array.from(el.querySelectorAll('input[type="radio"]'));
    if (!radios.includes(event.target)) return;
    event.preventDefault();
    const radio = event.key === "Home" ? radios[0] : radios[radios.length - 1];
    manualSelection.add(el);
    radio.checked = true;
    radio.focus();
    if (el === $("videos")) showSelectedMediaTitle();
  });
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
      manualSelection.add(el);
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
    ? "Protected video stays in the browser."
    : result.code === "EXPIRED"
      ? "The video changed. Select it again."
      : result.code === "MPV_NOT_FOUND"
        ? "mpv is not installed or not on PATH. Run the installer script."
        : result.code === "HOST_DISCONNECTED" || result.code === "HOST_TIMEOUT"
          ? "Player controls disconnected. Use the player window."
          : result.code === "CAPTION_UNAVAILABLE" || result.code === "CAPTIONS_UNAVAILABLE"
            ? "Selected captions are unavailable."
            : result.code === "UNSUPPORTED"
              ? "This player cannot apply that change."
              : result.code === "BAD_PLAN" || result.code === "BAD_URL" || result.code === "NO_PLAYABLE_STREAM"
                ? "Transfer failed. Check browser playback."
                : result.code === "UNAVAILABLE"
                  ? "Playback needs attention. Open the player."
                  : String(result.error || "mpv failed to open the stream.");
  $("errorText").textContent = why;
  $("errorBox").hidden = false;
  showLazySticker("errorSticker");
  announceLaunch(why);
}

// Card S4b: live launch status from native-host events.
function launchStatusLabel(status) {
  switch (status && status.state) {
    case "planning": return "Planning stream…";
    case "planned":
    case "starting": return "Starting player…";
    case "aligning": return "Matching browser position…";
    case "opened": return "Opened mpv";
    case "playing": return status.captionUnavailable ? "Playing · Selected subtitle unavailable" : "Playing";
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
    if ($("returnHint")) $("returnHint").hidden = true;
    box.hidden = true;
    return;
  }
  box.hidden = false;
  const live = ["planning", "planned", "starting", "aligning", "playing", "failover"].includes(status.state);
  box.classList.toggle("live", live);
  box.classList.toggle("playing", status.state === "playing");
  box.classList.toggle("failed", status.state === "failed");
  const stamp = $("perfectStamp");
  if (stamp) {
    const show = status.state === "playing";
    if (show && !stamp.src && stamp.dataset && stamp.dataset.src) stamp.src = stamp.dataset.src;
    stamp.hidden = !show;
  }
  if ($("returnHint")) $("returnHint").hidden = !(status.state === "playing" && status.canReturn === true);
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
  const summaryTabId = Number.isInteger(last?.tabId) ? last.tabId : last?.payload?.tabId;
  const summaryResult = last?.result ||
    (last && typeof last.ok === "boolean" ? { ok: last.ok, code: last.code } : null);
  if (summaryTabId === popupTabId && summaryResult && (!status || last.at >= status.updatedAt)) {
    launchFeedbackAt = last.at || 0;
    if (status && status.state !== "failed") {
      liveLaunchStatus = status;
      renderLaunchStatus(status);
    }
    if (summaryResult.ok && liveLaunchStatus) announceLaunch(launchStatusLabel(liveLaunchStatus));
    showError(summaryResult);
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
  const res = await loadPointerPrewarm();
  const linked = Boolean(res && res.ok && res.config && res.config.extensionId === chrome.runtime.id);
  dot.classList.toggle("connected", linked);
  dot.classList.toggle("offline", !linked);
  btn.hidden = linked;
  text.textContent = linked ? "Connected" : (res && res.ok ? "Not linked" : "Host offline");

  if (popupTabId != null && lastState?.subs?.length && Array.isArray(res?.config?.preferredSubtitleLanguages)) {
    // The native language preferences may arrive after the initial cache hit.
    const update = await chrome.runtime.sendMessage({ type: "getState", tabId: popupTabId });
    if (Array.isArray(update?.subs)) {
      lastState = { ...lastState, subs: update.subs };
      applyPopupState(lastState);
    }
  }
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
  if ($("videoCount")) $("videoCount").textContent = String(videos.length);
  if ($("subCount")) $("subCount").textContent = String(subs.length);
  if ($("count")) $("count").textContent = String(videos.length + subs.length);
}

async function load() {
  const link = refreshLinkStatus().catch(() => false);
  const tab = await activeTab();
  popupTabId = tab && tab.id != null ? tab.id : null;
  if (tab) {
    const state = await chrome.runtime.sendMessage({ type: "getState", tabId: tab.id });
    lastState = state;
    applyPopupState(state);
    if (needsAudioScan(state)) {
      const rescanned = await chrome.runtime.sendMessage({ type: "scanAudio", tabId: tab.id, pageUrl: tab.url });
      if (rescanned) {
        lastState = rescanned;
        applyPopupState(lastState);
      }
    }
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
    const sync = await chrome.storage.sync.get(["autoIntercept", "autoPlay"]);
    if ($("autoIntercept")) $("autoIntercept").checked = Boolean(sync && sync.autoIntercept);
    if ($("autoPlay")) $("autoPlay").checked = !(sync && sync.autoPlay === false);
  }
  await Promise.all([link, restoreLaunchFeedback()]);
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

// Injected into every frame (allFrames: true): report every <video> (light
// DOM, open shadow roots, and closed shadow roots via the MAIN-world media
// hook) with currentTime/duration/area/readyState so the popup can recover the
// playback position from iframe and Shadow DOM players. Must stay
// self-contained: executeScript serializes only this function.
async function collectPlaybackFrame() {
  const finite = (n) => { const v = Number(n); return Number.isFinite(v) ? v : 0; };
  const deep = (root, out) => {
    let nodes;
    try {
      nodes = root.querySelectorAll("*");
    } catch {
      return out;
    }
    // One hostile node must not hide the rest of the frame.
    for (const el of nodes) {
      try {
        if (el instanceof HTMLVideoElement) out.push(el);
        if (el.shadowRoot) deep(el.shadowRoot, out);
      } catch { /* skip this node */ }
    }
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

// Ownership and seek eligibility are independent. A live stream or a short
// clip can be the selected player even without a usable duration.
function pickBestPlayback(results, resumableOnly = true, candidate) {
  const candidates = [];
  for (const r of results) {
    if (!r || r.error || !r.result) continue;
    const frame = r.result;
    for (const v of (frame.videos || [])) {
      if (v.ended) continue;
      if (resumableOnly && !isResumable(v)) continue;
      candidates.push({ ...v, frameId: r.frameId, frameUrl: frame.frameUrl });
    }
  }
  if (!candidates.length) return null;
  candidates.sort((a, b) =>
    (b.paused === false) - (a.paused === false) ||
    (b.src === candidate?.url) - (a.src === candidate?.url) ||
    (b.frameId === candidate?.frameId) - (a.frameId === candidate?.frameId) ||
    ((b.area || 0) > 0) - ((a.area || 0) > 0) ||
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
    : [chrome.tabs.sendMessage(tabId, { type: "getVideoState" }, { frameId: 0 })
      .then((state) => ({ frameId: 0, result: { frameUrl: "", videos: (state && state.videos) || [] } }))
      .catch(() => null)];
  const settled = await Promise.allSettled(asks);
  return settled.filter((r) => r.status === "fulfilled" && r.value).map((r) => r.value);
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
  return { url: candidate ? candidate.url : tab.url, candidate,
    automatic: idx === 0 && !manualSelection.has($("videos")) };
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
        const isDefault = track.isDefault === true || track.audioIsDefault === true;
        return id || language || displayName ? { id, language, displayName, isDefault } : null;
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
    return res;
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
  const explicitSubtitle = manualSelection.has(subList) || Number(checkedSub?.value) > 0;
  const subtitlesDisabled = $("includeSubtitles")?.checked === false;
  const progressEl = $("launchProgress");
  const primaryActions = document.querySelector(".primary-actions");

  // Show progress indicator immediately (< 16ms)
  showError(null);
  renderLaunchStatus(null);
  liveLaunchStatus = null;
  const firstStep = "Reading playback position";
  $("firstLaunchStep").textContent = firstStep;
  announceLaunch(firstStep);
  if ($("play")) $("play").disabled = true;
  if ($("queue")) $("queue").disabled = true;
  if ($("fallback")) $("fallback").disabled = true;
  if (progressEl) {
    progressEl.hidden = false;
    // Reset all steps
    progressEl.querySelectorAll(".progress-step").forEach(step => {
      step.classList.remove("active", "done");
    });
  }

  let out;
  try {
    // Sample the selected frame before the worker negotiates playback ownership.
    setStep(progressEl, 1, "active");
    const tab = await activeTab();
    popupTabId = tab?.id ?? null;
    const selectedStreamTask = explicitUrl
      ? Promise.resolve({ url: explicitUrl, candidate: null })
      : selectedStream(tab);
    const selectedAudioTrackTask = tab && tab.id != null && isYoutubeTab(tab)
      ? selectedYoutubeAudioTrack(tab.id)
      : Promise.resolve(null);
    const playbackTask = (async () => {
      let startTime;
      let duration;
      let startTimeSource = "none";
      let player = null;
      if (tab && tab.id != null) {
        // Recover playback position from every frame (works for iframe players like
        // febbox.com / ShowBox / CineSrc where the top frame reports currentTime 0).
        const [results, selection] = await Promise.all([collectPlaybackFrames(tab.id), selectedStreamTask]);
        let selected = pickBestPlayback(results, false, selection.candidate);
        let best = selected && isResumable(selected) ? selected : null;
        let via = "executeScript";
        if (!selected) {
          const states = await videoStateAcrossFrames(tab.id, results.map((r) => r && r.frameId));
          selected = pickBestPlayback(states, false, selection.candidate);
          best = selected && isResumable(selected) ? selected : null;
          via = "getVideoState";
        }
        if (best) {
          startTime = best.currentTime;
          duration = best.duration;
          startTimeSource = via + " frame=" + best.frameId + (best.frameUrl ? " host=" + frameHost(best.frameUrl) : "");
        }
        if (selected) player = { frameId: selected.frameId, frameUrl: selected.frameUrl, src: selected.src || "", paused: selected.paused };
      }
      return { startTime, duration, startTimeSource, player };
    })();

    const [playback, selection, selectedAudioTrack] = await Promise.all([
      playbackTask,
      selectedStreamTask,
      selectedAudioTrackTask,
    ]);

    // Step 2: Handing off to native host
    setStep(progressEl, 1, "done");
    setStep(progressEl, 2, "active");

    out = await chrome.runtime.sendMessage({
      type: "launch",
      url: selection.url,
      candidate: forcePageUrl ? null : selection.candidate,
      automaticVideo: action === "play" && !forcePageUrl && selection.automatic === true,
      action,
      sampledTabId: tab?.id,
      player: playback.player,
      start: playback.startTime,
      startTime: playback.startTime,
      duration: playback.duration,
      startTimeSource: playback.startTimeSource,
      forcePageUrl,
      selectedSubtitleUrl,
      explicitSubtitle,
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
  if (result.ok && action === "play" && !liveLaunchStatus) announceLaunch("Opening Enhanced MPV…");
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
  if (!cmd) {
    if (last?.code === "UNAVAILABLE") {
      showError({ ok: false, code: "HOST_DISCONNECTED", error: "No launch command is available." });
    }
    return;
  }
  await navigator.clipboard.writeText(cmd);
  $("copyCmd").textContent = "Copied";
  setTimeout(() => { $("copyCmd").textContent = "Copy command"; }, 1500);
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

(() => {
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
      if (stickerPop.style && typeof stickerPop.style.setProperty === "function") {
        stickerPop.style.setProperty("--tilt", ((stickerIdx % 2 ? 1 : -1) * (4 + (stickerIdx * 3) % 7)) + "deg");
      }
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

})();

// WP-21 bridge view: popup player section driven by the worker's observed
// snapshot. Bound once; subscribes on the bridge-view port and disposes on
// pagehide. Closing the popup only drops this subscription.
(function initBridgeView() {
  if (window.__empBridgeViewBound) return;
  window.__empBridgeViewBound = true;
  const section = $("bridgePlayer");
  if (!section) return;
  let viewPort = null;
  let viewTabId = null;
  let viewState = null;
  let pendingControl = false;
  let savedReturn2 = false;
  let savedReturnUncertain = false;
  let savedResume = null;
  let savedState2 = false;
  let savedControl2 = false;
  let savedTracks2 = false;
  let controlError = "";
  let viewExpired = false;
  const byId = (id) => document.getElementById(id);

  // Range fill (--p) and m:ss / h:mm:ss readout for the player.
  function paintRange(el) {
    if (!el || !el.style || typeof el.style.setProperty !== "function") return;
    const max = Number(el.max) || 100;
    el.style.setProperty("--p", Math.max(0, Math.min(100, (Number(el.value) / max) * 100)) + "%");
  }
  function fmtTime(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
    return (h ? h + ":" + String(m).padStart(2, "0") : String(m)) + ":" + String(r).padStart(2, "0");
  }

  function setNotice(text) {
    const notice = byId("bridgeNotice");
    if (notice) notice.textContent = text || "";
  }

  // A failed control keeps its error visible across redraws and resyncs
  // until a control actually succeeds.
  function renderNotice(fallback) {
    setNotice(controlError || fallback || "");
  }

  function currentView() {
    return {
      connected: Boolean(viewState), code: "OK", ageMs: 0,
      state2: savedState2, control2: savedControl2, tracks2: savedTracks2,
      return2: savedReturn2, returnUncertain: savedReturnUncertain,
      ...(savedResume ? { resume: savedResume } : {}),
      state: viewState,
    };
  }

  function fillSelect(select, options, selectedValue) {
    if (!select) return;
    while (select.firstChild) select.removeChild(select.firstChild);
    for (const option of options) {
      const node = document.createElement("option");
      node.value = String(option.value);
      node.textContent = option.label;
      select.appendChild(node);
    }
    if (selectedValue != null) select.value = String(selectedValue);
  }

  function renderView(view) {
    // WP-23: preserve return flags across local redraws that omit them.
    if (view && Object.prototype.hasOwnProperty.call(view, "return2")) {
      savedReturn2 = view.return2 === true;
    }
    if (view && Object.prototype.hasOwnProperty.call(view, "returnUncertain")) {
      savedReturnUncertain = view.returnUncertain === true;
      if (!savedReturnUncertain) savedResume = null;
    }
    if (view && Object.prototype.hasOwnProperty.call(view, "resume")) {
      savedResume = view.resume || null;
    }
    if (view && Object.prototype.hasOwnProperty.call(view, "state2")) {
      savedState2 = view.state2 === true;
    }
    if (view && Object.prototype.hasOwnProperty.call(view, "control2")) {
      savedControl2 = view.control2 === true;
    }
    if (view && Object.prototype.hasOwnProperty.call(view, "tracks2")) {
      savedTracks2 = view.tracks2 === true;
    }
    viewExpired = Boolean(view && view.ageMs != null &&
      Number.isFinite(Number(view.ageMs)) && Number(view.ageMs) > 3500);
    const uncertain = savedReturnUncertain && savedResume;
    // V2-only panel: without negotiated state2 the picker stays in
    // charge. An uncertain return2 takeover is the one negotiated
    // exception that can show without a live snapshot.
    const negotiatedPanel = savedState2 || (uncertain && savedReturn2);
    const connected = negotiatedPanel &&
      (Boolean(view && view.connected && view.state) || Boolean(uncertain));
    document.body.classList.toggle("bridge-active", connected);
    section.hidden = !connected;
    if (connected) showLazySticker("playerSticker");
    if (!connected) {
      const ret = byId("bridgeReturn");
      if (ret) {
        ret.disabled = true;
        ret.textContent = "Back to browser";
      }
      renderNotice(view && view.code === "STATE_UNAVAILABLE" && negotiatedPanel
        ? "Player state unavailable" : "");
      return;
    }
    if (!view.state) {
      // WP-23: Resume here wins even without a live native snapshot.
      viewState = null;
      for (const id of ["bridgeToggle", "bridgeSeek", "bridgeVolume", "bridgeMute",
        "bridgeRate", "bridgeAudio", "bridgeCaption", "bridgeQuality"]) {
        const el = byId(id);
        if (el) el.disabled = true;
      }
      const ret = byId("bridgeReturn");
      if (ret) {
        ret.disabled = pendingControl;
        ret.textContent = "Resume here";
      }
      renderNotice("Back to browser needs your attention");
      return;
    }
    viewState = view.state;
    const state = view.state;
    section.classList.toggle("is-paused", state.paused === true);
    section.classList.toggle("is-muted", state.muted === true);
    const disabled = pendingControl || viewExpired || !savedControl2 ||
      view.code === "STATE_UNAVAILABLE" || Boolean(uncertain);
    const toggle = byId("bridgeToggle");
    if (toggle) {
      toggle.textContent = state.paused ? "Play" : "Pause";
      toggle.disabled = disabled;
    }
    const mute = byId("bridgeMute");
    if (mute) {
      mute.textContent = state.muted ? "Unmute" : "Mute";
      mute.disabled = disabled;
    }
    const seek = byId("bridgeSeek");
    if (seek && document.activeElement !== seek &&
        Number.isFinite(Number(state.position)) && Number.isFinite(Number(state.duration)) &&
        Number(state.duration) > 0) {
      seek.value = String(Math.round((Number(state.position) / Number(state.duration)) * 1000));
    }
    if (seek) seek.disabled = disabled || state.seekable !== true;
    paintRange(seek);
    const time = byId("bridgeTime");
    if (time && Number.isFinite(Number(state.position)) && Number.isFinite(Number(state.duration)) && Number(state.duration) > 0) {
      time.textContent = fmtTime(state.position) + " / " + fmtTime(state.duration);
    }
    const volume = byId("bridgeVolume");
    if (volume && document.activeElement !== volume && Number.isFinite(Number(state.volume))) {
      volume.value = String(Math.round(Number(state.volume) * 100));
    }
    if (volume) volume.disabled = disabled;
    paintRange(volume);
    const rate = byId("bridgeRate");
    if (rate) {
      rate.disabled = disabled;
      if (document.activeElement !== rate && Number.isFinite(Number(state.rate))) {
        rate.value = String(Number(state.rate));
      }
    }
    const tracks = Array.isArray(state.tracks) ? state.tracks : [];
    fillSelect(byId("bridgeAudio"),
      tracks.filter((t) => t.kind === "audio")
        .map((t) => ({ value: t.id, label: (t.language || "und") + " (" + t.id + ")" })),
      state.aid);
    fillSelect(byId("bridgeCaption"),
      [{ value: "", label: "Off" }].concat(tracks.filter((t) => t.kind === "sub")
        .map((t) => ({ value: t.id, label: (t.language || "und") + " (" + t.id + ")" }))),
      state.sid == null ? "" : state.sid);
    fillSelect(byId("bridgeQuality"),
      (Array.isArray(state.choices) ? state.choices : [])
        .map((c) => ({ value: c.id, label: c.height + "p" })),
      state.vid);
    for (const id of ["bridgeAudio", "bridgeCaption", "bridgeQuality"]) {
      const el = byId(id);
      if (el) el.disabled = disabled || !savedTracks2;
    }
    const ret = byId("bridgeReturn");
    if (ret) {
      if (uncertain) {
        ret.disabled = pendingControl;
        ret.textContent = "Resume here";
      } else if (savedReturn2 && savedControl2 && !viewExpired &&
          view.code !== "STATE_UNAVAILABLE" &&
          state.phase === "playing" && !pendingControl) {
        ret.disabled = false;
        ret.textContent = "Back to browser";
      } else {
        ret.disabled = true;
        ret.textContent = "Back to browser";
      }
    }
    renderNotice(uncertain ? "Back to browser needs your attention"
      : disabled && !pendingControl ? "Player state unavailable" : "");
  }

  async function resyncView() {
    try {
      const fresh = await chrome.runtime.sendMessage({ type: "getStatus", tabId: viewTabId });
      if (fresh && (fresh.state || fresh.connected)) {
        renderView(fresh);
        return;
      }
    } catch { /* fall through to the last known snapshot */ }
    renderView(currentView());
  }

  async function sendControl(op, value) {
    if (pendingControl || !viewState || viewTabId == null || !savedControl2 || viewExpired) return;
    pendingControl = true;
    renderView(currentView());
    try {
      const res = await chrome.runtime.sendMessage({
        type: "bridge:control",
        tabId: viewTabId,
        requestId: "ctl-" + Date.now().toString(36) + "-" + Math.floor(Math.random() * 1e6),
        revision: Number(viewState.revision) || 0,
        op,
        value,
      });
      const code = res && typeof res.code === "string" ? res.code : "";
      if (code === "CONFLICT") {
        controlError = "Player state changed. Control not confirmed.";
        pendingControl = false;
        await resyncView();
        return;
      }
      if (res && res.data && res.data.state) {
        controlError = "";
        pendingControl = false;
        renderView({ ...currentView(), state: res.data.state });
        return;
      }
      controlError = code === "STATE_UNAVAILABLE"
        ? "Player state unavailable" : "Control not confirmed";
    } catch {
      controlError = "Control unavailable";
    }
    pendingControl = false;
    renderView(currentView());
  }

  async function sendReturnControl() {
    if (pendingControl || viewTabId == null) return;
    const resume = savedReturnUncertain ? savedResume : null;
    if (!resume && !viewState) return;
    pendingControl = true;
    if (viewState) renderView(currentView());
    const base = {
      type: "bridge:control",
      tabId: viewTabId,
      requestId: "ctl-" + Date.now().toString(36) + "-" + Math.floor(Math.random() * 1e6),
      op: "return",
      value: null,
    };
    // WP-23: takeover echoes only the resume identity; a normal return
    // carries the current revision and never a resume field.
    const msg = resume ? { ...base, resume } : { ...base, revision: Number(viewState.revision) || 0 };
    try {
      const res = await chrome.runtime.sendMessage(msg);
      if (res && res.ok === true) {
        controlError = "";
        savedReturnUncertain = false;
        savedResume = null;
        pendingControl = false;
        if (viewState) renderView(currentView());
        else renderView({ ...currentView(), connected: false, code: "STATE_UNAVAILABLE" });
        return;
      }
      const code = res && typeof res.code === "string" ? res.code : "";
      controlError = code === "RETURN_UNCERTAIN"
        ? "Back to browser needs your attention" : "Control not confirmed";
      if (code === "CONFLICT") {
        pendingControl = false;
        await resyncView();
        return;
      }
    } catch {
      controlError = "Control unavailable";
    }
    pendingControl = false;
    renderView(currentView());
  }

  const toggle = byId("bridgeToggle");
  if (toggle) toggle.addEventListener("click", () => {
    if (viewState) void sendControl("pause", viewState.paused !== true);
  });
  const mute = byId("bridgeMute");
  if (mute) mute.addEventListener("click", () => {
    if (viewState) void sendControl("mute", viewState.muted !== true);
  });
  const seek = byId("bridgeSeek");
  if (seek) seek.addEventListener("change", () => {
    if (!viewState || !Number.isFinite(Number(viewState.duration))) return;
    void sendControl("position", (Number(seek.value) / 1000) * Number(viewState.duration));
  });
  const volume = byId("bridgeVolume");
  if (volume) volume.addEventListener("change", () => {
    void sendControl("volume", Number(volume.value) / 100);
  });
  const rate = byId("bridgeRate");
  if (rate) rate.addEventListener("change", () => {
    void sendControl("rate", Number(rate.value));
  });
  const audio = byId("bridgeAudio");
  if (audio) audio.addEventListener("change", () => {
    void sendControl("audio", Number(audio.value));
  });
  const caption = byId("bridgeCaption");
  if (caption) caption.addEventListener("change", () => {
    void sendControl("caption", caption.value === "" ? null : Number(caption.value));
  });
  const quality = byId("bridgeQuality");
  if (quality) quality.addEventListener("change", () => {
    void sendControl("quality", Number(quality.value));
  });
  const ret = byId("bridgeReturn");
  if (ret) ret.addEventListener("click", () => {
    void sendReturnControl();
  });
  const back = byId("bridgeBack");
  if (back) back.addEventListener("click", () => {
    document.body.classList.remove("bridge-active");
    section.hidden = true;
  });

  // Live scrub feedback while dragging, before the change event commits.
  if (seek) seek.addEventListener("input", () => {
    paintRange(seek);
    const time = byId("bridgeTime");
    if (time && viewState && Number(viewState.duration) > 0) {
      time.textContent = fmtTime((Number(seek.value) / 1000) * Number(viewState.duration)) + " / " + fmtTime(viewState.duration);
    }
  });
  if (volume) volume.addEventListener("input", () => paintRange(volume));

  // Keyboard: Space play/pause, M mute, arrows seek 5s (only when no control has focus).
  if (typeof document.addEventListener === "function") {
    document.addEventListener("keydown", (e) => {
      if (section.hidden || !viewState || e.ctrlKey || e.metaKey || e.altKey) return;
      const tag = e.target && e.target.tagName;
      if (tag === "INPUT" || tag === "SELECT" || tag === "BUTTON" || tag === "TEXTAREA") return;
      if (e.key === " " && toggle && !toggle.disabled) { e.preventDefault(); void sendControl("pause", viewState.paused !== true); }
      else if ((e.key === "m" || e.key === "M") && mute && !mute.disabled) { void sendControl("mute", viewState.muted !== true); }
      else if ((e.key === "ArrowRight" || e.key === "ArrowLeft") && seek && !seek.disabled &&
        viewState.seekable === true && Number.isFinite(Number(viewState.position))) {
        e.preventDefault();
        void sendControl("position", Math.max(0, Number(viewState.position) + (e.key === "ArrowRight" ? 5 : -5)));
      }
    });
  }

  // Picker: Enter on a focused stream or subtitle row launches.
  for (const id of ["videos", "subs"]) {
    const list = $(id);
    if (list && typeof list.addEventListener === "function") {
      list.addEventListener("keydown", (e) => {
        const play = $("play");
        if (e.key === "Enter" && e.target && e.target.type === "radio" && play && typeof play.click === "function") {
          e.preventDefault();
          play.click();
        }
      });
    }
  }

  window.__empBridgeRenderView = renderView;
  window.addEventListener("pagehide", () => {
    try { viewPort?.disconnect(); } catch { /* already closed */ }
    viewPort = null;
  });

  (async () => {
    try {
      if (!chrome.tabs || typeof chrome.tabs.query !== "function") return;
      const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      const tab = tabs && tabs[0];
      if (!tab || tab.id == null) return;
      viewTabId = tab.id;
      const seeded = await chrome.runtime.sendMessage({ type: "getStatus", tabId: tab.id })
        .catch(() => null);
      if (seeded) renderView(seeded);
      if (typeof chrome.runtime.connect !== "function") return;
      viewPort = chrome.runtime.connect({ name: "bridge-view" });
      if (viewPort && viewPort.onMessage && typeof viewPort.onMessage.addListener === "function") {
        viewPort.onMessage.addListener((msg) => {
          if (msg && msg.type === "view") renderView(msg);
        });
      }
      viewPort?.postMessage({ type: "watch", tabId: tab.id });
    } catch { /* bridge view is best-effort over the picker */ }
  })();
})();
