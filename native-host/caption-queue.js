"use strict";

// Selected caption first, the rest after (WP-15). One queue per launch:
// the selected track starts immediately (buffered cues within 80 ms, then
// native materialization, then one cues-only reread), other tracks share
// a four-download budget, timedtext work is serialized across queues, and
// a throttled origin is cooled down for 60 s instead of being re-spent.
// Closing the queue drops every late completion instead of applying it.

const MAX_OTHER_DOWNLOADS = 4;
const CUES_FIRST_MS = 80;
const CUES_REREAD_MS = 1200;
const ORIGIN_COOLDOWN_MS = 60000;
const MAX_INLINE_BYTES = 262144;

const originCooldowns = new Map();
let activeOtherDownloads = 0;
const downloadWaiters = [];
let timedtextTail = Promise.resolve();

function originOf(url) {
  try { return new URL(url).origin; } catch { return ""; }
}

function isTimedtextUrl(url) {
  return /timedtext/i.test(String(url || ""));
}

function raceMs(promise, ms, signal) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(value);
    };
    // Ref'd: a handle-less hanging read leaves this as the only settler;
    // finish() clears it on every settle path.
    const timer = setTimeout(() => finish(null), ms);
    Promise.resolve(promise).then((value) => finish(value), () => finish(null));
    if (signal) {
      if (signal.aborted) finish(null);
      else signal.addEventListener("abort", () => finish(null), { once: true });
    }
  });
}

function hasDialogueCues(text) {
  return typeof text === "string" && text.length > 0 &&
    /^WEBVTT(?:[ \t][^\n]*)?\n/.test(text) && /^(?:\d{2,}:)?\d{2}:\d{2}\.\d{3}[ \t]+-->/m.test(text);
}

function normalizeFiles(files, sub) {
  const list = Array.isArray(files) ? files : files ? [files] : [];
  return list
    .map((item) => (typeof item === "string"
      ? { file: item, sub, outcome: "READY" }
      : { file: item && (item.file || item.path), sub: (item && item.sub) || sub, outcome: "READY" }))
    .filter((item) => item.file);
}

function createCaptionQueue(tracks, options = {}) {
  const materialize = typeof options.materialize === "function" ? options.materialize : null;
  const requestCues = typeof options.requestCues === "function" ? options.requestCues : null;
  const now = typeof options.now === "function" ? options.now : Date.now;
  const controller = new AbortController();
  let closed = false;
  if (options.signal && typeof options.signal.addEventListener === "function") {
    if (options.signal.aborted) controller.abort();
    else options.signal.addEventListener("abort", () => controller.abort(), { once: true });
  }
  const items = (Array.isArray(tracks) ? tracks : [])
    .filter((sub) => sub && sub.url)
    .map((sub) => ({ sub }));
  const selectedItem = items.find((item) => item.sub.selected) || null;

  function close() {
    closed = true;
    try { controller.abort(); } catch { /* already aborted */ }
  }

  async function withSlot(fn, selected) {
    if (selected) return fn();
    if (activeOtherDownloads >= MAX_OTHER_DOWNLOADS) {
      await new Promise((resolve) => downloadWaiters.push(resolve));
    }
    activeOtherDownloads += 1;
    try {
      return await fn();
    } finally {
      activeOtherDownloads -= 1;
      downloadWaiters.shift()?.();
    }
  }

  function withTimedtext(fn) {
    const run = timedtextTail.then(fn, fn);
    timedtextTail = run.then(() => {}, () => {});
    return run;
  }

  async function runMaterialize(sub, selected) {
    if (!materialize) return [];
    const call = () => materialize(sub);
    return withSlot(async () => (isTimedtextUrl(sub.url) ? withTimedtext(call) : call()), selected);
  }

  async function process(item) {
    const sub = item.sub;
    const isSelected = item === selectedItem;
    const origin = originOf(sub.url);
    const throttled = Boolean(origin && now() < (originCooldowns.get(origin) || 0));
    const inlineFrom = async (budgetMs) => {
      if (!requestCues || !isSelected || closed || controller.signal.aborted) return null;
      const text = await raceMs(requestCues(sub), budgetMs, controller.signal);
      if (closed || controller.signal.aborted) return null;
      if (typeof text !== "string" || !text) return null;
      if (Buffer.byteLength(text, "utf8") > MAX_INLINE_BYTES) return "";
      return hasDialogueCues(text) ? text : null;
    };
    // Validated inline / buffered cues first for the selected track.
    const inline = await inlineFrom(CUES_FIRST_MS);
    if (inline === "") return { outcome: "EMPTY", items: [] };
    if (inline) {
      try {
        const files = normalizeFiles(await runMaterialize({ ...sub, inlineVtt: inline }, true), sub);
        if (files.length && !closed) return { outcome: "READY", items: files.map((f) => ({ ...f, sub: { ...f.sub, inlineVtt: inline } })) };
      } catch { /* fall through to native materialization */ }
      if (closed) return { outcome: "CAPTION_UNAVAILABLE", items: [] };
      // Inline cues existed but could not be materialized locally; the
      // native path below is the remaining route for this track.
    }
    if (closed || controller.signal.aborted) return { outcome: "CAPTION_UNAVAILABLE", items: [] };
    if (throttled) return { outcome: "RATE_LIMITED", items: [] };
    let files = [];
    try {
      files = normalizeFiles(await runMaterialize(sub, isSelected), sub);
    } catch (err) {
      const message = String((err && err.message) || err);
      const code = String((err && err.code) || "");
      if (/429|503|throttl/i.test(message) || code === "RATE_LIMITED") {
        if (origin) originCooldowns.set(origin, now() + ORIGIN_COOLDOWN_MS);
        return { outcome: "RATE_LIMITED", items: [] };
      }
      if (closed || controller.signal.aborted) return { outcome: "CAPTION_UNAVAILABLE", items: [] };
      files = [];
    }
    if (files.length && !closed) return { outcome: "READY", items: files };
    if (closed || controller.signal.aborted) return { outcome: "CAPTION_UNAVAILABLE", items: [] };
    // One cues-only reread (1200 ms) on failure for the selected track.
    if (isSelected && requestCues) {
      const live = await inlineFrom(CUES_REREAD_MS);
      if (live && !closed) {
        try {
          const reread = normalizeFiles(await runMaterialize({ ...sub, inlineVtt: live }, true), sub);
          if (reread.length && !closed) {
            return { outcome: "READY", items: reread.map((f) => ({ ...f, sub: { ...f.sub, inlineVtt: live } })) };
          }
        } catch { /* fall through to empty */ }
      }
    }
    return { outcome: throttled ? "RATE_LIMITED" : "EMPTY", items: [] };
  }

  const selected = (async () => {
    if (!selectedItem) return [];
    const result = await process(selectedItem);
    return closed ? [] : result.items;
  })();
  const remaining = (async () => {
    const others = items.filter((item) => item !== selectedItem);
    const settled = await Promise.all(others.map(async (item, index) => {
      const result = await process(item);
      return { index, items: closed ? [] : result.items };
    }));
    return settled.sort((a, b) => a.index - b.index).flatMap((entry) => entry.items);
  })();

  return { selected, remaining, close };
}

module.exports = { createCaptionQueue };
