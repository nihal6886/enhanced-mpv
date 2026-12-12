"use strict";

// Runs in the player frame. A disabled native track may expose no cues even
// though a custom renderer is displaying captions from the same object URL.
async function readBrowserSubtitle(src) {
  const blob = src.startsWith("blob:");
  if (!blob && !/^https?:\/\//i.test(src)) return "";
  const limit = 262144;
  const el = Array.from(document.querySelectorAll("track")).find((item) =>
    item.src === src && /^(captions|subtitles)$/.test(item.kind));
  const cues = el?.track?.cues;
  if (cues?.length && cues.length <= 8000) {
    const stamp = (seconds) => new Date(Math.round(seconds * 1000)).toISOString().slice(11, 23);
    let body = "WEBVTT\n\n";
    for (let i = 0; i < cues.length; i++) {
      const cue = cues[i];
      if (!(cue.startTime >= 0 && cue.endTime > cue.startTime && cue.endTime < 86400) ||
          typeof cue.text !== "string" || !cue.text.trim()) continue;
      body += stamp(cue.startTime) + " --> " + stamp(cue.endTime) + "\n" + cue.text + "\n\n";
      if (body.length > limit) return "";
    }
    if (body.length > "WEBVTT\n\n".length) return body;
  }
  // For a network track only the owning document may supply readable cues.
  // Native HTTP remains responsible for ordinary external downloads.
  if (!blob) return "";
  if (!el && new URL(src).origin !== location.origin) return "";
  try {
    const response = await fetch(src);
    if (!response.ok || !response.body) return "";
    // A player may also have video blobs. Bound the read even when the browser
    // supplies no Content-Length, and keep the existing inline caption limit.
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let text = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
      if (text.length > limit) {
        await reader.cancel();
        return "";
      }
    }
    text = (text + decoder.decode()).replace(/\r\n?/g, "\n");
    if (text.length > limit || !/^WEBVTT(?:[ \t][^\n]*)?\n/.test(text) ||
        !/^(?:\d{2,}:)?\d{2}:\d{2}\.\d{3}[ \t]+-->/m.test(text)) return "";
    return text.replace(/^WEBVTT[^\n]*\n/, "WEBVTT\n");
  } catch { return ""; }
}

async function browserSubtitleCues(tabId, sub) {
  if (!Number.isInteger(tabId)) return "";
  const read = async (target) => {
    try {
      const results = await chrome.scripting.executeScript({ target, args: [sub.url], func: readBrowserSubtitle });
      return results.find((item) => item.result)?.result || "";
    } catch { return ""; }
  };
  if (Number.isInteger(sub.frameId)) {
    const cues = await read({ tabId, frameIds: [sub.frameId] });
    if (cues || !sub.selected) return cues;
  }
  return read({ tabId, allFrames: true });
}

globalThis.browserSubtitleCues = browserSubtitleCues;
