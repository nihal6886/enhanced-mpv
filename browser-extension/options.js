"use strict";

function $(id) { return document.getElementById(id); }

function csv(s) {
  return String(s || "").split(",").map((x) => x.trim()).filter(Boolean);
}

function native(payload) {
  return new Promise((resolve) => {
    chrome.runtime.sendNativeMessage("com.enhanced.mpv.host", payload, (response) => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, error: chrome.runtime.lastError.message });
        return;
      }
      resolve(response || { ok: false, error: "no response" });
    });
  });
}

function fill(cfg) {
  $("ytdlFormat").value = cfg.ytdlFormat || cfg.videoQuality || "";
  $("queueMode").value = cfg.queueMode || "replace";
  $("profile").value = cfg.profile || "";
  $("clipboardWatch").checked = Boolean(cfg.clipboardWatch);
  $("keepWarm").checked = Boolean(cfg.keepWarm);
  $("autoIntercept").checked = Boolean(cfg.autoIntercept);
  $("autoInterceptDomains").value = (cfg.autoInterceptDomains || []).join(", ");
  $("preferredSubtitleLanguages").value = (cfg.preferredSubtitleLanguages || []).join(", ");
  $("nativeAudioLanguages").value = (cfg.nativeAudioLanguages || []).join(", ");
  $("apiKey").value = (cfg.opensubtitles && cfg.opensubtitles.apiKey) || "";
  $("osUser").value = (cfg.opensubtitles && cfg.opensubtitles.username) || "";
  $("osPass").value = (cfg.opensubtitles && cfg.opensubtitles.password) || "";
  $("profiles").value = JSON.stringify(cfg.profiles || [], null, 2);
}

async function load() {
  $("save").disabled = true;
  $("status").textContent = "Loading ~/.enhanced-mpv/config.json …";
  const res = await native({ action: "getConfig" });
  if (!res.ok) {
    $("status").textContent = "Native host unavailable: " + (res.error || "unknown error");
    return;
  }
  fill(res.config || {});
  let ext;
  try {
    ext = await chrome.storage.sync.get(["autoIntercept", "autoInterceptDomains", "extension"]);
  } catch {
    $("status").textContent = "Host settings loaded. Browser settings are unavailable. Reload to try again.";
    return;
  }
  $("status").textContent = "Loaded.";
  $("seamlessHandoff").checked = ext.extension?.seamlessHandoff !== false;
  $("save").disabled = false;
  if (typeof ext.autoIntercept === "boolean") $("autoIntercept").checked = ext.autoIntercept;
  if (Array.isArray(ext.autoInterceptDomains)) {
    $("autoInterceptDomains").value = ext.autoInterceptDomains.join(", ");
  }
}

async function save() {
  let profiles = [];
  try {
    profiles = JSON.parse($("profiles").value || "[]");
  } catch {
    $("status").textContent = "Profiles JSON is invalid.";
    return;
  }
  const config = {
    ytdlFormat: $("ytdlFormat").value.trim(),
    videoQuality: $("ytdlFormat").value.trim() || "best",
    queueMode: $("queueMode").value,
    profile: $("profile").value.trim(),
    clipboardWatch: $("clipboardWatch").checked,
    keepWarm: $("keepWarm").checked,
    autoIntercept: $("autoIntercept").checked,
    autoInterceptDomains: csv($("autoInterceptDomains").value),
    preferredSubtitleLanguages: csv($("preferredSubtitleLanguages").value),
    nativeAudioLanguages: csv($("nativeAudioLanguages").value),
    opensubtitles: {
      apiKey: $("apiKey").value.trim(),
      username: $("osUser").value.trim(),
      password: $("osPass").value,
    },
    profiles,
  };
  const res = await native({ action: "setConfig", config });
  if (!res.ok) {
    $("status").textContent = "Could not save host settings. " + (res.error || "Reload from host and try again.");
    return;
  }
  try {
    const { extension } = await chrome.storage.sync.get("extension");
    await chrome.storage.sync.set({
      autoIntercept: config.autoIntercept,
      autoInterceptDomains: config.autoInterceptDomains,
      extension: { ...extension, videoQuality: config.videoQuality, profile: config.profile,
        seamlessHandoff: $("seamlessHandoff").checked },
    });
    $("status").textContent = "Saved host and browser settings.";
  } catch {
    $("status").textContent = "Host settings saved. Browser settings could not sync. Try saving again.";
  }
}

$("save").addEventListener("click", save);
$("reload").addEventListener("click", load);
$("doctor").addEventListener("click", async () => {
  $("doctorSummary").textContent = "Checking native host and player…";
  $("doctorDetails").hidden = true;
  const res = await native({ action: "doctor" });
  const warnings = Array.isArray(res.warnings) ? res.warnings : [];
  $("doctorSummary").textContent = [res.ok ? "Native host and player checked." : res.error || "Native host unavailable.",
    ...warnings].join(" ");
  $("doctorOut").textContent = JSON.stringify(res, null, 2);
  $("doctorDetails").hidden = false;
});

load();
