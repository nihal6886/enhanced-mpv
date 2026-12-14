"use strict";

// Runs in the player frame. A disabled native track may expose no cues even
// though a custom renderer is displaying captions from the same object URL.
async function readBrowserSubtitle(src, match = {}) {
  const blob = src.startsWith("blob:");
  if (!blob && !/^https?:\/\//i.test(src)) return "";
  const limit = 262144;
  const dialogue = (item) => /^(captions|subtitles)$/.test(item.kind);
  const lookup = (root) => Array.from(root.querySelectorAll("track")).find((item) => item.src === src && dialogue(item));
  let el = lookup(document);
  const players = new Set();
  if (!el) {
    const roots = [document];
    while (roots.length && !el) {
      const root = roots.pop();
      if (root !== document) el = lookup(root);
      if (el) break;
      // chrome.dom refuses anything that is not an HTMLElement, so one inline
      // <svg> used to abort this walk and lose the page's captions with it.
      for (const node of root.querySelectorAll("*")) {
        try {
          if (node.textTracks) players.add(node);
          const shadow = node.shadowRoot || (node instanceof HTMLElement &&
            (globalThis.chrome?.dom?.openOrClosedShadowRoot?.(node) || node.openOrClosedShadowRoot));
          if (shadow) roots.push(shadow);
        } catch { /* skip this node, keep the walk */ }
      }
    }
  }
  // Script-created TextTracks have no URL. Only read the showing dialogue
  // track on the exact player in its owning frame. Never fetch this key.
  if (match.playerSrc) {
    if (!match.owned) return "";
    const owners = [...players].filter((node) => node.currentSrc === match.playerSrc);
    if (owners.length !== 1) return "";
    const showing = Array.from(owners[0].textTracks).find((item) => dialogue(item) && item.mode === "showing" &&
      (item.language || "und") === match.language && (item.label || "") === match.label);
    if (!showing) return "";
    el = { track: showing };
  }
  let track = el?.track;
  if (!track && match.owned && players.size === 1) {
    const tracks = Array.from([...players][0].textTracks).filter((item) => dialogue(item) &&
      (match.label || (match.language && match.language !== "und")) &&
      (!match.label || item.label === match.label) &&
      (!match.language || match.language === "und" || item.language === match.language));
    if (tracks.length === 1) track = tracks[0];
  }
  const cues = track?.cues;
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
  if (match.playerSrc) return "";
  // Cues-only (WP-15 V2): return the living track cues above or nothing —
  // never fetch the track URL on this path.
  if (match.cuesOnly) return "";
  // Native fetch may have a different session. Read only an actual track
  // element or an object URL belonging to this origin, subject to browser CORS.
  if (!el && (!blob || new URL(src).origin !== location.origin)) return "";
  try {
    const response = await fetch(src, { signal: globalThis.AbortSignal?.timeout?.(1200) });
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

async function browserSubtitleCues(tabId, sub, options = {}) {
  if (!Number.isInteger(tabId)) return "";
  const read = async (target) => {
    try {
      const results = await chrome.scripting.executeScript({ target, args: [sub.url, {
        owned: Boolean(target.frameIds), playerSrc: sub.playerSrc || "", language: sub.language || "", label: sub.label || "",
        cuesOnly: options.cuesOnly === true,
      }], func: readBrowserSubtitle });
      return results.find((item) => item.result)?.result || "";
    } catch { return ""; }
  };
  if (Number.isInteger(sub.frameId)) {
    // An owned track is read only from its own frame: a missing cue there
    // never borrows another frame's track.
    return read({ tabId, frameIds: [sub.frameId] });
  }
  return read({ tabId, allFrames: true });
}

globalThis.browserSubtitleCues = browserSubtitleCues;
