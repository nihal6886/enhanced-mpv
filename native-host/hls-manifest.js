"use strict";

const { isSafeUrl, isSafePlanUrl } = require("./sanitizer");
const taxonomy = require("../browser-extension/shared/player-taxonomy.js");

function parseAttributeList(raw) {
  const out = {};
  const re = /([A-Z0-9-]+)=(?:"([^"]*)"|([^,]*))(?:,|$)/gi;
  let match;
  while ((match = re.exec(String(raw || "")))) out[match[1].toUpperCase()] = match[2] === undefined ? match[3] : match[2];
  return out;
}

function absoluteUrl(value, baseUrl) {
  const raw = String(value == null ? "" : value).trim();
  if (!raw) return null; // an empty URI must never resolve to the playlist itself
  try {
    const url = new URL(raw, baseUrl).toString();
    return isSafeUrl(url) ? url : null;
  } catch {
    return null;
  }
}

// SSAI playlists carry ad-pod segments inline, so the only place to drop them
// is the relay's manifest rewrite. Flagging the playlist here is what routes an
// otherwise direct-to-mpv primary through that rewrite.
function hasSsaiAdMarkers(text) {
  return /(?:^|\n)#EXT-X-CUE-OUT(?:-CONT)?(?::|\b)|#EXT-X-DATERANGE:[^\n]*(?:twitch-stitched-ad|SCTE35-OUT=|CLASS="[^"]*ad[^"]*")/i
    .test(String(text || ""));
}

const DRM_KEYFORMAT_RE = /streamingkeydelivery|widevine|playready|edef8ba9|9a04f079/i;
function drmInHls(text) {
  for (const line of String(text || "").split(/\r?\n/)) {
    if (!/^#EXT-X-(?:SESSION-)?KEY:/i.test(line)) continue;
    const attrs = parseAttributeList(line.slice(line.indexOf(":") + 1));
    const method = String(attrs.METHOD || "").toUpperCase();
    const keyFormat = String(attrs.KEYFORMAT || "identity").toLowerCase();
    if (DRM_KEYFORMAT_RE.test(keyFormat)) return true;
    if ((method === "SAMPLE-AES" || method === "SAMPLE-AES-CTR") && keyFormat !== "identity") return true;
  }
  return false;
}

function drmInDash(text) {
  const value = String(text || "").toLowerCase();
  return /contentprotection/.test(value) && /(widevine|playready|edef8ba9|9a04f079)/.test(value);
}

// meta.truncated marks a probe-capped body: duration is then a lower bound and
// live/VOD is unknown unless ENDLIST/PLAYLIST-TYPE already settled it.
function parseHls(text, baseUrl, meta = {}) {
  const urlPolicy = { allowLoopback: meta.allowLoopback === true };
  const lines = String(text || "").split(/\r?\n/).map((line) => line.trim());
  const variants = [];
  const groups = { audio: [], subtitles: [] };
  let duration = 0;
  let discontinuities = 0;
  let segmentCount = 0;
  let targetDuration = 0;
  let playlistType = "";
  let endlist = false;
  let isMaster = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^#EXT-X-STREAM-INF:/i.test(line)) {
      isMaster = true;
      const attrs = parseAttributeList(line.slice(line.indexOf(":") + 1));
      // Bounded lookahead: the URI is the next non-empty, non-tag line. Never
      // steal a later variant's URI when this one has none.
      let next = null;
      for (let j = i + 1; j < lines.length; j += 1) {
        const candidateLine = lines[j];
        if (!candidateLine) continue;
        if (/^#EXT/i.test(candidateLine)) break;
        if (candidateLine.startsWith("#")) continue;
        next = candidateLine;
        break;
      }
      const resolution = String(attrs.RESOLUTION || "").match(/^(\d+)x(\d+)$/i);
      const resolved = next ? absoluteUrl(next, baseUrl) : null;
      const url = resolved && isSafePlanUrl(resolved, urlPolicy) ? resolved : null;
      if (url) variants.push({
        url,
        bandwidth: Number(attrs.BANDWIDTH) || 0,
        averageBandwidth: Number(attrs["AVERAGE-BANDWIDTH"]) || 0,
        width: resolution ? Number(resolution[1]) : 0,
        height: resolution ? Number(resolution[2]) : 0,
        codecs: attrs.CODECS || "",
        audioGroup: attrs.AUDIO || "",
        subtitlesGroup: attrs.SUBTITLES || "",
      });
      continue;
    }
    if (/^#EXT-X-MEDIA:/i.test(line)) {
      const attrs = parseAttributeList(line.slice(line.indexOf(":") + 1));
      const type = String(attrs.TYPE || "").toLowerCase();
      if (type === "audio" || type === "subtitles") {
        const resolved = attrs.URI ? absoluteUrl(attrs.URI, baseUrl) : null;
        groups[type].push({
          groupId: attrs["GROUP-ID"] || "",
          language: attrs.LANGUAGE || "",
          name: attrs.NAME || "",
          default: String(attrs.DEFAULT || "").toUpperCase() === "YES",
          channels: attrs.CHANNELS || "",
          url: resolved && isSafePlanUrl(resolved, urlPolicy) ? resolved : null,
        });
      }
      continue;
    }
    if (/^#EXTINF:/i.test(line)) { duration += Number.parseFloat(line.slice(8)) || 0; segmentCount += 1; }
    if (/^#EXT-X-DISCONTINUITY(?![\w-])/i.test(line)) discontinuities += 1;
    if (/^#EXT-X-ENDLIST/i.test(line)) endlist = true;
    if (/^#EXT-X-PLAYLIST-TYPE:/i.test(line)) playlistType = line.slice(line.indexOf(":") + 1).trim().toUpperCase();
    if (/^#EXT-X-TARGETDURATION:/i.test(line)) targetDuration = Number(line.slice(line.indexOf(":") + 1)) || 0;
  }
  // CUE-OUT / SCTE35 pods: a playlist that is almost entirely ad time is an ad
  // pod, not the feature. Mid-roll pods stay metrics, never gates.
  const adPods = taxonomy.hlsAdPods(text);
  const truncated = Boolean(meta.truncated) && !endlist;
  // Masters have no ENDLIST: their live state is UNKNOWN, not live.
  const live = isMaster ? null : (endlist || playlistType === "VOD" ? false : (truncated ? null : true));
  return {
    kind: isMaster ? "hls-master" : "hls-media",
    variants,
    groups,
    duration,
    discontinuities,
    cueOutDuration: adPods.cueOutDuration,
    hasCueOut: adPods.hasCueOut,
    live,
    drm: drmInHls(text),
    playlistType,
    targetDuration,
    segmentCount,
    truncated,
    complete: !truncated,
  };
}

module.exports = { absoluteUrl, parseAttributeList, parseHls, drmInHls, drmInDash, hasSsaiAdMarkers };
