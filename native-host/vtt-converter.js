"use strict";

function pad(n, w) {
  return String(n).padStart(w, "0");
}

function toSrtTime(raw) {
  const cleaned = String(raw).trim().replace(",", ".");
  const m = cleaned.match(/(?:(\d+):)?(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?/);
  if (!m) {
    const sec = Number(cleaned);
    if (!Number.isFinite(sec)) return "00:00:00,000";
    const h = Math.floor(sec / 3600);
    const mm = Math.floor((sec % 3600) / 60);
    const s = Math.floor(sec % 60);
    const ms = Math.round((sec - Math.floor(sec)) * 1000);
    return `${pad(h, 2)}:${pad(mm, 2)}:${pad(s, 2)},${pad(ms, 3)}`;
  }
  const h = Number(m[1] || 0);
  const mm = Number(m[2]);
  const s = Number(m[3]);
  const ms = Number((m[4] || "0").padEnd(3, "0").slice(0, 3));
  return `${pad(h, 2)}:${pad(mm, 2)}:${pad(s, 2)},${pad(ms, 3)}`;
}

function entityCode(code) {
  try {
    return String.fromCodePoint(code);
  } catch {
    return "";
  }
}

function stripTags(text) {
  return text
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => entityCode(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => entityCode(parseInt(d, 10)))
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\r/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .trim();
}

function cueText(block) {
  const lines = block.split(/\r?\n/).filter((l) => l.trim() !== "");
  if (lines.length === 0) return "";
  let i = 0;
  // NOTE / STYLE / REGION blocks carry metadata, not on-screen dialogue.
  if (/^\s*(NOTE|STYLE|REGION)\b/i.test(lines[0])) return "";
  if (!lines[0].includes("-->") && lines[1] && lines[1].includes("-->")) i = 1;
  if (!lines[i] || !lines[i].includes("-->")) return "";
  const timing = lines[i];
  const [startRaw, endPart] = timing.split("-->").map((s) => s.trim());
  // Drop any cue settings after the end timestamp (align:start position:0% ...).
  const endRaw = (endPart || "").split(/\s+/)[0];
  const payload = lines.slice(i + 1).join("\n");
  const text = stripTags(payload);
  if (!text) return "";
  return { start: toSrtTime(startRaw), end: toSrtTime(endRaw), text };
}

function vttToSrt(input) {
  let body = String(input || "").replace(/^\uFEFF/, "");
  body = body.replace(/^WEBVTT[^\n]*\n/, "");
  const blocks = body.split(/\r?\n(?:\r?\n)+/);
  const cues = [];
  for (const block of blocks) {
    const cue = cueText(block.trim());
    if (cue) cues.push(cue);
  }
  return cues
    .map((c, idx) => `${idx + 1}\n${c.start} --> ${c.end}\n${c.text}\n`)
    .join("\n");
}

function looksLikeVtt(text, url) {
  if (url && /\.vtt(\?|$)/i.test(url)) return true;
  const head = String(text || "").slice(0, 80);
  return /^WEBVTT/i.test(head) || /^WEBVTT/m.test(String(text || "").slice(0, 200));
}

function ttmlToSrt(input) {
  const src = String(input || "");
  const cues = [];
  const re = /<p\b([^>]*)>([\s\S]*?)<\/p>/gi;
  let m;
  while ((m = re.exec(src))) {
    const attrs = m[1];
    const begin = /begin="([^"]+)"/i.exec(attrs);
    const end = /end="([^"]+)"/i.exec(attrs);
    if (!begin || !end) continue;
    const text = stripTags(m[2]);
    if (!text) continue;
    cues.push({
      start: ttmlTime(begin[1]),
      end: ttmlTime(end[1]),
      text,
    });
  }
  return cues
    .map((c, idx) => `${idx + 1}\n${c.start} --> ${c.end}\n${c.text}\n`)
    .join("\n");
}

function ttmlTime(raw) {
  if (/^\d+:\d+:\d+/.test(raw)) return toSrtTime(raw.replace(".", ","));
  const h = /([0-9.]+)h/.exec(raw);
  const m = /([0-9.]+)m/.exec(raw);
  const s = /([0-9.]+)s/.exec(raw);
  const ms = /([0-9.]+)ms/.exec(raw);
  let sec = 0;
  if (h) sec += Number(h[1]) * 3600;
  if (m) sec += Number(m[1]) * 60;
  if (s) sec += Number(s[1]);
  if (ms) sec += Number(ms[1]) / 1000;
  return toSrtTime(String(sec));
}

// WebVTT storyboard/sprite tracks (YouTube sb2) are image thumbnails, not
// dialogue: their cues carry #xywh= fragments, or the header names a storyboard.
function isStoryboardVtt(text) {
  const src = String(text || "");
  if (!/^WEBVTT/m.test(src)) return false;
  if (/#xywh=/.test(src)) return true;
  if (/^Track:.*storyboard/im.test(src)) return true;
  // A fixed-duration, evenly spaced cue grid is a sprite index even when the
  // header and cue bodies are plain.
  return uniformCadence(parseVttCues(src));
}

// A cue timestamp in seconds: 00:01:02.500, 01:02.500 or 62.5.
function timeToSeconds(raw) {
  const text = String(raw || "").trim().replace(",", ".");
  const m = /^(?:\d+:)?(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?$/.exec(text);
  if (m) {
    const parts = text.split(":");
    const secs = parts.length === 3
      ? Number(parts[0]) * 3600 + Number(parts[1]) * 60 + Number(parts[2])
      : Number(parts[0]) * 60 + Number(parts[1]);
    return Number.isFinite(secs) ? secs : null;
  }
  const plain = Number(text);
  return Number.isFinite(plain) ? plain : null;
}

function parseVttCues(input) {
  const body = String(input || "").replace(/^\uFEFF/, "").replace(/^WEBVTT[^\n]*\n/, "");
  const cues = [];
  for (const block of body.split(/\r?\n(?:\r?\n)+/)) {
    const lines = block.split(/\r?\n/).filter((line) => line.trim() !== "");
    if (!lines.length) continue;
    const timingIndex = lines.findIndex((line) => line.includes("-->") || line.includes("→"));
    if (timingIndex < 0) continue;
    const timing = lines[timingIndex];
    const [startRaw, endPart] = timing.split(/-->|→/).map((part) => (part || "").trim());
    const start = timeToSeconds(startRaw);
    const stop = timeToSeconds((endPart || "").split(/\s+/)[0]);
    if (start === null || stop === null) continue;
    cues.push({ start, stop, text: stripTags(lines.slice(timingIndex + 1).join("\n")) });
  }
  return cues;
}

// Normalized Shannon entropy over four character classes in [0, 1]:
// {letter, digit, space, punctuation}. Prose spreads across three of them;
// a hex id or coordinate dump collapses onto digits and punctuation.
function charEntropy(text) {
  const src = String(text || "");
  const counts = [0, 0, 0, 0];
  let total = 0;
  for (const ch of src) {
    let cls = 3;
    if (/[\p{L}]/u.test(ch)) cls = 0;
    else if (/\p{Nd}/u.test(ch)) cls = 1;
    else if (/\s/u.test(ch)) cls = 2;
    counts[cls] += 1;
    total += 1;
  }
  if (!total) return 0;
  let h = 0;
  for (const count of counts) {
    const p = count / total;
    if (p > 0) h -= p * (Math.log(p) / Math.log(2));
  }
  return h / 2;
}

// Share of characters that are digits: ids, timestamps and coordinates are
// digit-heavy, prose is not.
function digitRatio(text) {
  const src = String(text || "");
  if (!src) return 0;
  let digits = 0;
  for (const ch of src) if (/\p{Nd}/u.test(ch)) digits += 1;
  return digits / [...src].length;
}

const AD_PATTERNS = [
  /opensubtitles|addic7ed|subscene|podnapisi|yify/i,
  /subtitles? by|translated by|synced by|sync by|corrected by|resync/i,
  /www\.|https?:\/\/|\.com\b|\.net\b|\.org\b/i,
  /subscribe|telegram|discord\.gg|patreon/i,
];

// Share of dialogue lines that carry a promotional fingerprint, in [0, 1].
// One URL in two minutes of dialogue must barely cost anything, which a
// boolean cannot express.
function adRatio(text) {
  const lines = String(text || "").split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "" && !/^\d+$/.test(line) && !line.includes("-->"));
  if (!lines.length) return 0;
  const hits = lines.filter((line) => AD_PATTERNS.some((re) => re.test(line))).length;
  return hits / lines.length;
}

// Storyboard/sprite files emit cues on a fixed grid: identical durations and
// evenly spaced starts, which real dialogue never does.
function uniformCadence(cues) {
  if (!Array.isArray(cues) || cues.length < 8) return false;
  let durMin = Infinity, durMax = -Infinity, gapMin = Infinity, gapMax = -Infinity;
  let previous = null;
  for (const cue of cues) {
    if (!Number.isFinite(cue.start) || !Number.isFinite(cue.stop)) return false;
    const dur = cue.stop - cue.start;
    durMin = Math.min(durMin, dur);
    durMax = Math.max(durMax, dur);
    if (previous !== null) {
      const gap = cue.start - previous;
      gapMin = Math.min(gapMin, gap);
      gapMax = Math.max(gapMax, gap);
    }
    previous = cue.start;
  }
  if (durMax - durMin > 0.05) return false;
  return gapMax - gapMin <= 0.05;
}

// Structural and lexical stats for one subtitle file, mirroring the Lua
// evaluator's weights so both sides rank a track the same way.
function scoreSubtitleSample(cues) {
  const list = Array.isArray(cues) ? cues : parseVttCues(cues);
  if (!list.length) return null;
  const dialogue = list.filter((cue) => cue.text && cue.text.trim() !== "");
  const text = dialogue.map((cue) => cue.text).join("\n");
  const chars = dialogue.reduce((sum, cue) => sum + cue.text.length, 0);
  const span = Math.max(1, list[list.length - 1].stop - list[0].start);
  return {
    coverage: dialogue.length / list.length,
    chars_per_sec: chars / span,
    entropy: charEntropy(text),
    digit_ratio: digitRatio(text),
    ad_ratio: adRatio(text),
    sprite_hits: dialogue.filter((cue) => /#xywh=/.test(cue.text)).length,
    uniform: uniformCadence(list),
    text,
  };
}

// A blob identifier is only a track identity. Its validated WebVTT body is
// converted locally and the host must never try to open the identifier.
function hasBrowserCues(track) {
  return typeof track?.url === "string" && track.url.startsWith("blob:") && hasInlineVtt(track);
}

function hasInlineVtt(track) {
  return typeof track?.inlineVtt === "string" && track.inlineVtt.length <= 262144 &&
    track.inlineVtt.startsWith("WEBVTT\n");
}

function convertSubtitle(text, url) {
  const lower = (url || "").toLowerCase();
  if (lower.includes(".dfxp") || lower.includes("ttml") || /<tt[\s>]/i.test(text)) {
    return ttmlToSrt(text);
  }
  if (looksLikeVtt(text, url) || lower.includes(".vtt")) {
    return vttToSrt(text);
  }
  return String(text || "");
}

module.exports = {
  hasBrowserCues,
  hasInlineVtt,
  vttToSrt,
  ttmlToSrt,
  convertSubtitle,
  isStoryboardVtt,
  toSrtTime,
  stripTags,
  looksLikeVtt,
  parseVttCues,
  timeToSeconds,
  charEntropy,
  digitRatio,
  adRatio,
  uniformCadence,
  scoreSubtitleSample,
};
