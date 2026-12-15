"use strict";

// WP-20: safe public projection of mpv track-list. Only whitelisted fields
// survive — never titles, paths or external filenames. At most 32 tracks
// (selected retained first) and 12 quality choices (current non-image
// video tracks with known positive height). Duplicate languages stay
// distinct by type and id.

const MAX_TRACKS = 32;
const MAX_CHOICES = 12;
const KIND_ORDER = { audio: 0, sub: 1, video: 2 };
const LANG_RE = /^[A-Za-z]{2,8}(-[A-Za-z0-9]{1,8})*$/;

function cleanLanguage(value) {
  const lang = typeof value === "string" ? value.trim() : "";
  return lang.length > 0 && lang.length <= 20 && LANG_RE.test(lang) ? lang : "und";
}

function uintOrNull(value) {
  if (typeof value === "string" && value.trim() !== "" && Number.isSafeInteger(Number(value))) {
    return Number(value);
  }
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function projectTracks(trackList, epoch) {
  const list = Array.isArray(trackList) ? trackList : [];
  const projected = [];
  for (const entry of list) {
    if (!entry || typeof entry !== "object") continue;
    const kind = entry.type === "audio" ? "audio"
      : entry.type === "sub" ? "sub"
        : entry.type === "video" ? "video" : null;
    if (!kind) continue;
    if (entry.image === true) continue;
    const id = uintOrNull(entry.id);
    if (id == null) continue;
    const height = kind === "video"
      ? (uintOrNull(entry.height) ?? uintOrNull(entry["demux-h"]))
      : null;
    projected.push({
      id,
      kind,
      language: cleanLanguage(entry.lang),
      height,
      selected: entry.selected === true,
      external: entry.external === true,
    });
  }
  projected.sort((a, b) =>
    (Number(b.selected) - Number(a.selected)) ||
    (KIND_ORDER[a.kind] - KIND_ORDER[b.kind]) ||
    (a.id - b.id));
  const tracks = projected.slice(0, MAX_TRACKS);

  const selectedAudio = projected.find((t) => t.kind === "audio" && t.selected);
  const hasExternalVideo = projected.some((t) => t.kind === "video" && t.external);
  let choices = [];
  if (!hasExternalVideo) {
    choices = projected
      .filter((t) => t.kind === "video" && t.height != null && t.height > 0)
      .sort((a, b) => a.id - b.id)
      .slice(0, MAX_CHOICES)
      .map((t) => ({ id: t.id, height: t.height, aid: selectedAudio ? selectedAudio.id : null }));
  }
  void epoch;
  return { tracks, choices };
}

module.exports = { projectTracks, MAX_TRACKS, MAX_CHOICES };
