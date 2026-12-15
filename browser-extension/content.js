"use strict";

(() => {
const runtime = chrome.runtime;
if (globalThis.__empvContentInstalled === runtime) return;
globalThis.__empvContentInstalled = runtime;
const observedVideos = new WeakSet();
const trackedVideos = new WeakSet();
const videoAreas = new WeakMap();

const RESOURCE_RE = /\.(m3u8|mpd|vtt|srt)(?:$|[?#])/i;
const MANIFEST_RE = /\.(m3u8|mpd)(?:$|[?#])/i;
let speculativeTimer = null;
let relayFeeder = null;
let handoffOwner = null;
let returnOwner = null;
// Isolated-world document identity (WP-04): generated once here in the
// isolated world (never MAIN), route increments on every empv-route.
const empvDocId = (globalThis.crypto && typeof globalThis.crypto.randomUUID === "function")
  ? globalThis.crypto.randomUUID()
  : "doc-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);
let empvRoute = 1;
let relayAttemptId = null;
function empvIdentity() {
  return { doc: empvDocId, route: empvRoute };
}

function releaseFeeder(owner) {
  if (!owner) return;
  if (relayFeeder === owner) relayFeeder = null;
  owner.feeding = false;
  if (owner.muteOwned && (owner.v.currentSrc || owner.v.src) === owner.src && owner.v.muted) owner.v.muted = owner.muted;
}

function forgetReturn() {
  returnOwner?.events.abort();
  returnOwner = null;
  if (typeof removeBridgeStrip === "function") removeBridgeStrip();
}

async function returnPlayback(msg) {
  const owner = returnOwner;
  if (!owner || owner.id !== msg.id || owner.returning || owner.interrupted || !Number.isFinite(msg.position)) return { ok: false };
  const v = owner.v;
  const feeder = owner.feeding === true;
  const current = () => returnOwner === owner && v.isConnected &&
    (v.currentSrc || v.src) === owner.src && location.href === owner.href;
  if (!current() || v.mediaKeys || v.ended || v.seeking || v.volume !== owner.volume ||
      (!feeder && (!v.paused || v.muted !== owner.muted || v.currentTime !== owner.stop))) return { ok: false };
  const target = msg.position;
  if (target < 0 || !Array.from({ length: v.seekable.length }, (_, i) =>
    target >= v.seekable.start(i) && target <= v.seekable.end(i)).some(Boolean)) return { ok: false };
  owner.returning = true;
  const before = v.currentTime;
  let timer;
  try {
    if (Number.isFinite(msg.rate) && msg.rate > 0 && msg.rate <= 16) v.playbackRate = msg.rate;
    // A muted MSE feeder kept playing after commit. Returning ownership means
    // unmuting and seeking the live element, not expecting it to sit at the
    // position where the relay muted it.
    if (feeder) releaseFeeder(owner);
    v.currentTime = target;
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("Browser playback timed out")), 4000);
    });
    await Promise.race([v.play(), deadline]);
    if (!current()) return { ok: false };
    if (v.paused || v.ended || Math.abs(v.currentTime - target) > 0.45) throw new Error("Browser position changed");
    forgetReturn();
    return { ok: true };
  } catch {
    if (current()) v.playbackRate = owner.rate;
    if (current() && feeder) {
      // The player still owns the page: put the feeder back the way it was.
      relayFeeder = owner;
      owner.feeding = true;
      if (!v.muted) { owner.muteOwned = true; v.muted = true; }
      void v.play().catch(() => {});
    } else if (current()) {
      v.pause();
      v.currentTime = before;
      owner.stop = before;
    }
    return { ok: false };
  } finally { clearTimeout(timer); owner.returning = false; }
}

// WP-22: reversible V2 return. prepare snapshots the parked values and the
// desired selections without mutating the element; apply mutes first, seeks
// only past 80 ms of drift, sets rate/volume, maps only unique-language
// caption/audio tracks, then leaves a paused return paused or plays and
// awaits the first frame (3000 ms abort, parked values restored on failure).
// abort restores the parked snapshot; confirm (only after the host confirms
// the mpv exit) restores the target mute, releases a feeder and forgets the
// owner. An uncertain finish never reaches confirm: the element stays muted
// until the explicit Resume here action sends confirmReturn locally.
function returnReply(ok, code, position, paused, unmapped) {
  return {
    ok, code,
    position: Number.isFinite(position) ? position : null,
    paused: paused === true,
    unmapped: Array.isArray(unmapped) ? unmapped : [],
  };
}

function restoreParkedValues(owner, parked) {
  const v = owner.v;
  try { v.playbackRate = parked.rate; } catch { /* element gone */ }
  try { v.volume = parked.volume; } catch { /* element gone */ }
  for (const entry of parked.captionModes || []) {
    try { entry.track.mode = entry.mode; } catch { /* track gone */ }
  }
  for (const entry of parked.audioEnabled || []) {
    try { entry.track.enabled = entry.enabled; } catch { /* track gone */ }
  }
  if (parked.feeding) {
    relayFeeder = owner;
    owner.feeding = true;
    owner.muteOwned = !parked.muted;
    try { v.muted = true; } catch { /* element gone */ }
    if (typeof v.play === "function") void v.play().catch(() => {});
  } else {
    try { v.muted = parked.muted; } catch { /* element gone */ }
    if (parked.paused && typeof v.pause === "function") {
      try { v.pause(); } catch { /* element gone */ }
    }
    if (Number.isFinite(parked.position)) {
      try { v.currentTime = parked.position; } catch { /* element gone */ }
      owner.stop = parked.position;
    }
  }
}

function parkedSnapshot(owner) {
  const v = owner.v;
  return {
    position: v.currentTime,
    paused: v.paused,
    muted: v.muted,
    volume: v.volume,
    rate: v.playbackRate,
    feeding: owner.feeding === true,
    captionModes: Array.from(v.textTracks || []).map((track) => ({ track, mode: track.mode })),
    audioEnabled: Array.from(v.audioTracks || []).map((track) => ({ track, enabled: track.enabled })),
  };
}

function prepareReturn(msg) {
  const owner = returnOwner;
  const refused = (code, position) => returnReply(false, code,
    Number.isFinite(position) ? position : null, owner ? owner.v.paused : false, []);
  if (!owner || owner.id !== msg.id || owner.returning || owner.interrupted) {
    return refused("RETURN_REFUSED", null);
  }
  if (typeof msg.returnId !== "string" || !msg.returnId) return refused("RETURN_REFUSED", null);
  if (owner.returnTxn && owner.returnTxn.returnId !== msg.returnId) {
    return refused("RETURN_REFUSED", null);
  }
  if (msg.doc && msg.doc !== empvDocId) return refused("RETURN_REFUSED", null);
  if (Number.isInteger(msg.route) && msg.route !== empvRoute) return refused("RETURN_REFUSED", null);
  const v = owner.v;
  const feeder = owner.feeding === true;
  const current = v.isConnected && (v.currentSrc || v.src) === owner.src && location.href === owner.href;
  if (!current || v.mediaKeys || v.ended || v.seeking || v.volume !== owner.volume ||
      (!feeder && (!v.paused || v.muted !== owner.muted || v.currentTime !== owner.stop))) {
    return refused("RETURN_REFUSED", v.currentTime);
  }
  const state = msg.state && typeof msg.state === "object" ? msg.state : {};
  const target = Number(state.position);
  if (!Number.isFinite(target) || target < 0) return refused("OUT_OF_RANGE", null);
  if (!Array.from({ length: v.seekable?.length || 0 }, (_, i) =>
    target >= v.seekable.start(i) && target <= v.seekable.end(i)).some(Boolean)) {
    return refused("OUT_OF_RANGE", v.currentTime);
  }
  const tracks = Array.isArray(state.tracks) ? state.tracks : [];
  const metaOf = (kind, id) => tracks.find((t) => t.kind === kind && t.id === id) || null;
  const unmapped = [];
  let audioTrack = null;
  if (state.aid != null) {
    const meta = metaOf("audio", state.aid);
    const list = v.audioTracks ? Array.from(v.audioTracks) : [];
    if (meta && meta.language && meta.language !== "und") {
      const matches = list.filter((t) => t.language === meta.language);
      if (matches.length === 1) audioTrack = matches[0];
    }
    if (!audioTrack) unmapped.push("audio");
  }
  const captionOff = state.sid == null;
  let captionTrack = null;
  if (!captionOff) {
    const meta = metaOf("sub", state.sid);
    const list = (v.textTracks ? Array.from(v.textTracks) : [])
      .filter((t) => t.kind === "subtitles" || t.kind === "captions");
    if (meta) {
      const matches = list.filter((t) => t.language === meta.language);
      if (matches.length === 1) captionTrack = matches[0];
    }
    if (!captionTrack) unmapped.push("caption");
  }
  // No public quality selector exists: never guess or touch hidden APIs.
  if (state.vid != null) unmapped.push("quality");
  owner.returnTxn = {
    returnId: msg.returnId,
    target,
    desiredPaused: state.paused === true,
    rate: Number.isFinite(Number(state.rate)) && Number(state.rate) > 0 ? Number(state.rate) : owner.rate,
    volume: Number.isFinite(Number(state.volume))
      ? Math.min(1, Math.max(0, Number(state.volume))) : owner.volume,
    feeder,
    audioTrack,
    captionTrack,
    captionOff,
    unmapped,
    parked: null,
  };
  return returnReply(true, "OK", target, state.paused === true, unmapped);
}

async function applyReturn(msg) {
  const owner = returnOwner;
  if (!owner || owner.id !== msg.id || owner.returning || owner.interrupted || !owner.returnTxn ||
      (typeof msg.returnId === "string" && msg.returnId && owner.returnTxn.returnId !== msg.returnId)) {
    return returnReply(false, "RETURN_REFUSED", null, owner ? owner.v.paused : false,
      owner?.returnTxn?.unmapped || []);
  }
  const v = owner.v;
  const txn = owner.returnTxn;
  const gen = (owner.returnGen = (owner.returnGen || 0) + 1);
  const sameOwner = () => returnOwner === owner && owner.returnGen === gen && v.isConnected &&
    (v.currentSrc || v.src) === owner.src && location.href === owner.href && !v.mediaKeys && !v.ended;
  if (!sameOwner()) return returnReply(false, "RETURN_REFUSED", null, v.paused, txn.unmapped);
  owner.returning = true;
  const parked = parkedSnapshot(owner);
  txn.parked = parked;
  const deadlineAt = Date.now() + 3000;
  const waitFor = async (predicate) => {
    while (Date.now() < deadlineAt) {
      if (!sameOwner() || owner.returnGen !== gen) return false;
      if (predicate()) return true;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return predicate();
  };
  try {
    v.muted = true;
    if (Number.isFinite(txn.rate) && txn.rate > 0) v.playbackRate = txn.rate;
    if (Number.isFinite(txn.volume)) v.volume = txn.volume;
    if (Math.abs(v.currentTime - txn.target) > 0.08) {
      v.currentTime = txn.target;
      const settled = await waitFor(() => !v.seeking && Math.abs(v.currentTime - txn.target) <= 0.45);
      if (!settled) throw new Error("Browser seek did not settle");
    }
    if (txn.captionOff) {
      for (const track of Array.from(v.textTracks || [])) {
        try { track.mode = "disabled"; } catch { /* track gone */ }
      }
    } else if (txn.captionTrack) {
      for (const track of Array.from(v.textTracks || [])) {
        try { track.mode = track === txn.captionTrack ? "showing" : "disabled"; } catch { /* track gone */ }
      }
    }
    if (txn.audioTrack) {
      for (const track of Array.from(v.audioTracks || [])) {
        try { track.enabled = track === txn.audioTrack; } catch { /* track gone */ }
      }
    }
    if (txn.desiredPaused) {
      if (!v.paused) v.pause();
      const settled = await waitFor(() => v.paused === true && !v.seeking &&
        Math.abs(v.currentTime - txn.target) <= 0.45);
      if (!settled) throw new Error("Paused return did not settle");
    } else {
      let playFailed = false;
      Promise.resolve(v.play()).catch(() => { playFailed = true; });
      const played = await waitFor(() => v.paused === false || playFailed);
      if (playFailed || !played) throw new Error("Browser play did not start");
      let frameTime = null;
      if (typeof v.requestVideoFrameCallback === "function") {
        frameTime = await new Promise((resolve) => {
          let done = false;
          const timer = setTimeout(() => {
            if (!done) { done = true; resolve(null); }
          }, Math.max(0, deadlineAt - Date.now()));
          try {
            v.requestVideoFrameCallback((_now, meta) => {
              if (!done) {
                done = true;
                clearTimeout(timer);
                resolve(meta && Number.isFinite(meta.mediaTime) ? meta.mediaTime : v.currentTime);
              }
            });
          } catch {
            clearTimeout(timer);
            resolve(null);
          }
        });
        if (frameTime == null || owner.returnGen !== gen) {
          const advancing = await waitFor(() => v.currentTime > txn.target + 0.001);
          if (!advancing) throw new Error("No first video frame");
          frameTime = v.currentTime;
        }
      } else {
        const advancing = await waitFor(() => v.currentTime > txn.target + 0.001);
        if (!advancing) throw new Error("No advancing timeupdate");
        frameTime = v.currentTime;
      }
      const observed = Number.isFinite(frameTime) ? frameTime : v.currentTime;
      if (Math.abs(observed - txn.target) > 0.45) throw new Error("Browser position drift");
    }
    if (!sameOwner() || v.muted !== true) throw new Error("Return lost ownership or mute");
    if (txn.desiredPaused && v.paused !== true) throw new Error("Paused return resumed");
    if (!txn.desiredPaused && v.paused !== false) throw new Error("Playing return stayed paused");
    return returnReply(true, "OK", v.currentTime, v.paused, txn.unmapped);
  } catch {
    if (returnOwner === owner && owner.returnGen === gen) {
      restoreParkedValues(owner, parked);
      // Let the restore's queued media events dispatch under the returning
      // guard instead of tripping the interruption listener afterwards.
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    return returnReply(false, "RETURN_REFUSED",
      Number.isFinite(v.currentTime) ? v.currentTime : null, v.paused, txn.unmapped);
  } finally {
    if (owner.returnGen === gen) owner.returning = false;
  }
}

async function abortReturn(msg) {
  const owner = returnOwner;
  if (!owner || owner.id !== msg.id) {
    return returnReply(false, "RETURN_REFUSED", null, false, []);
  }
  if (msg.doc && msg.doc !== empvDocId) return returnReply(false, "RETURN_REFUSED", null, false, []);
  if (Number.isInteger(msg.route) && msg.route !== empvRoute) {
    return returnReply(false, "RETURN_REFUSED", null, false, []);
  }
  const txn = owner.returnTxn;
  if (typeof msg.returnId === "string" && msg.returnId && txn && txn.returnId !== msg.returnId) {
    return returnReply(false, "RETURN_REFUSED", owner.v.currentTime, owner.v.paused, txn.unmapped);
  }
  owner.returnGen = (owner.returnGen || 0) + 1;
  // Our own restore writes (seek, rate, volume) must not trip the
  // interruption listener; returning guards them exactly as in apply.
  owner.returning = true;
  const unmapped = txn ? txn.unmapped : [];
  if (txn && txn.parked) {
    restoreParkedValues(owner, txn.parked);
  } else {
    const v = owner.v;
    try { v.playbackRate = owner.rate; } catch { /* element gone */ }
    try { v.volume = owner.volume; } catch { /* element gone */ }
    if (owner.feeding) {
      relayFeeder = owner;
      try { v.muted = true; } catch { /* element gone */ }
    } else {
      try { v.muted = owner.muted; } catch { /* element gone */ }
      if (owner.paused && typeof v.pause === "function") {
        try { v.pause(); } catch { /* element gone */ }
      }
    }
  }
  await new Promise((resolve) => setTimeout(resolve, 0));
  owner.returnTxn = null;
  owner.returning = false;
  return returnReply(true, "OK", owner.v.currentTime, owner.v.paused, unmapped);
}

function confirmReturn(msg) {
  const owner = returnOwner;
  if (!owner || owner.id !== msg.id) {
    return returnReply(false, "RETURN_REFUSED", null, false, []);
  }
  if (msg.doc && msg.doc !== empvDocId) return returnReply(false, "RETURN_REFUSED", null, false, []);
  if (Number.isInteger(msg.route) && msg.route !== empvRoute) {
    return returnReply(false, "RETURN_REFUSED", null, false, []);
  }
  const txn = owner.returnTxn;
  if (typeof msg.returnId === "string" && msg.returnId && txn && txn.returnId !== msg.returnId) {
    return returnReply(false, "RETURN_REFUSED", owner.v.currentTime, owner.v.paused, txn.unmapped);
  }
  const v = owner.v;
  if (owner.feeding) releaseFeeder(owner);
  try { v.muted = owner.muted; } catch { /* element gone */ }
  const reply = returnReply(true, "OK", v.currentTime, v.paused, []);
  forgetReturn();
  return reply;
}

async function returnTxnOp(msg) {
  if (msg.doc && msg.doc !== empvDocId) {
    return returnReply(false, "RETURN_REFUSED", null, false, []);
  }
  if (Number.isInteger(msg.route) && msg.route !== empvRoute) {
    return returnReply(false, "RETURN_REFUSED", null, false, []);
  }
  if (msg.op === "prepareReturn") return prepareReturn(msg);
  if (msg.op === "applyReturn") return applyReturn(msg);
  if (msg.op === "abortReturn") return abortReturn(msg);
  if (msg.op === "confirmReturn") return confirmReturn(msg);
  return returnReply(false, "RETURN_REFUSED", null, false, []);
}

function showingCaption(video) {
  const track = Array.from(video.textTracks || []).find((t) =>
    t.mode === "showing" && /^(subtitles|captions)$/.test(t.kind));
  if (!track) return null;
  const element = Array.from(video.querySelectorAll?.("track") || []).find((el) => el.track === track);
  return { url: element?.src || "", language: track.language || "und", label: track.label || "" };
}

function handoffMessage(msg) {
  if (msg.op === "arm" || msg.op === "reserve") {
    const matches = deepVideos(undefined, [], true).filter((v) => v.isConnected && !v.ended &&
      !v.paused && (!msg.src || (v.currentSrc || v.src) === msg.src));
    // A buffering player, duplicate element or a seek prevents a precise cut,
    // but the visible element can still own a reversible loader launch.
    const v = matches.length > 1 ? matches.sort((a, b) => elementArea(b) - elementArea(a))[0] : matches[0];
    if (!v || v.mediaKeys) return { ok: false, protected: Boolean(v?.mediaKeys) };
    const loader = msg.op === "reserve" || matches.length !== 1 || !v.currentSrc ||
      v.seeking || !(v.playbackRate > 0 && v.playbackRate <= 16) || v.readyState < 2;
    forgetReturn();
    if (handoffOwner) handoffMessage({ op: "cancel", id: handoffOwner.id });
    const events = new AbortController();
    handoffOwner = { events, id: msg.id, v, src: v.currentSrc || v.src, href: location.href, muted: v.muted,
      volume: v.volume, rate: v.playbackRate, paused: false, samples: 0 };
    const owner = handoffOwner;
    for (const event of ["seeking", "ratechange", "volumechange", "emptied", "pause", "play"]) {
      v.addEventListener(event, () => {
        if (event === "volumechange" && owner.feeding && !v.muted) owner.muteOwned = false;
        if (owner.returning) return;
        // A real browser seek while the frame still owns playback moves
        // the target. A held launch paused the element already, so a seek
        // now belongs to the page's own player, not the user rebasing.
        if (event === "seeking" && v.seeking && handoffOwner === owner &&
            !owner.feeding && !owner.interrupted) {
          owner.rebasing = !owner.paused;
          return;
        }
        if (event === "volumechange" && owner.feeding && v.muted && v.volume === owner.volume) return;
        // Before the hold the page's own player still owns the element: a
        // buffering resume or an MSE source swap belongs to it, and the hold
        // is about to pause exactly that element. Playback taken back after
        // the hold still breaks the transfer, and a rate change before it
        // keeps the arm's rate stale, so that stays an interruption too.
        if (!owner.paused && !owner.feeding && (event === "play" || event === "emptied")) return;
        if ((event !== "pause" || !owner.paused) && !owner.interrupted) {
          owner.interrupted = true;
          safeRuntimeSendMessage({ type: "cancelPlaybackHandoff", id: owner.id });
        }
      }, { signal: events.signal });
    }
    v.addEventListener("seeked", () => { owner.rebasing = false; }, { signal: events.signal });
    return { ok: true, loader, src: v.currentSrc || v.src, position: v.currentTime, duration: v.duration, rate: owner.rate,
      caption: showingCaption(v), frameUrl: location.href };
  }
  if (msg.op === "forget") {
    if (returnOwner?.id === msg.id) forgetReturn();
    return { ok: true };
  }
  const owner = handoffOwner;
  if (!owner || owner.id !== msg.id) return { ok: false };
  const v = owner.v;
  let same = v.isConnected && (v.currentSrc || v.src) === owner.src && location.href === owner.href;
  if (msg.op === "cancel" || msg.op === "finish") {
    handoffOwner = null;
    if (msg.op === "finish") returnOwner = owner;
    else owner.events.abort();
    if (msg.op === "cancel" && owner.feeding) releaseFeeder(owner);
    if (!owner.interrupted && msg.op === "cancel" && same && owner.paused && v.paused && v.muted === owner.muted &&
        v.volume === owner.volume && v.currentTime === owner.stop) void v.play().catch(() => {});
    return { ok: true };
  }
  const hold = msg.op === "hold" || msg.op === "holdFeeder";
  const feeder = msg.op === "sampleFeeder" || msg.op === "holdFeeder";
  // A player can rotate its blob/MSE source between the arm reply and the hold
  // (YouTube swaps currentSrc on a rendition change). The armed element is
  // still the one this launch owns, so adopt the rotated source instead of
  // refusing the pause and leaving the page playing behind mpv.
  if (!same && hold && v.isConnected && location.href === owner.href && !v.ended && !v.mediaKeys) {
    owner.src = v.currentSrc || v.src;
    same = true;
  }
  // A relay feeder that fails over to a page or a direct stream must stop
  // playing bytes the browser no longer relays: unmute, then pause the same
  // element. Setting owner.stop keeps Ctrl+Alt+B reversible from this state.
  if (hold && owner.feeding) {
    releaseFeeder(owner);
    owner.paused = true;
    try { v.pause(); } catch { /* the element may be torn down */ }
    if (!v.paused) {
      owner.paused = false;
      owner.muteOwned = !v.muted;
      relayFeeder = owner;
      owner.feeding = true;
      v.muted = true;
      return { ok: false };
    }
    owner.stop = v.currentTime;
    return { ok: true, paused: true, position: v.currentTime, muted: owner.muted || v.volume === 0, volume: v.volume };
  }
  if (!hold && (msg.op !== "sample" && !feeder || !Number.isFinite(msg.position))) return { ok: false };
  if (!hold && owner.rebasing && !owner.interrupted && same && !v.paused && !v.ended) {
    return { ok: true, paused: false, position: v.currentTime };
  }
  // Browser clocks can freeze during buffering or be rounded for privacy.
  // Identity and explicit media events determine ownership, never elapsed time.
  if (owner.interrupted || !same || v.ended || v.mediaKeys || v.volume !== owner.volume ||
      v.playbackRate !== owner.rate || v.paused !== owner.paused ||
      v.muted !== (owner.feeding || owner.muted)) {
    // A hold that cannot pause names its reason so Copy diagnostics shows why
    // the page kept playing; sampling stays a bare refusal.
    if (!hold) return { ok: false };
    return { ok: false, reason: owner.interrupted ? "interrupted" : !same ? "element-changed"
      : v.mediaKeys ? "protected" : v.ended ? "ended" : v.paused !== owner.paused ? "playback-state"
        : v.muted !== (owner.feeding || owner.muted) ? "muted" : "volume-or-rate" };
  }
  // Spend the first correction on a perceptible gap, but keep the original
  // bound for slow seeks and sources which cannot accurately seek.
  const correctable = feeder || (v.seekable?.length > 0 && Number.isFinite(v.duration));
  const tolerance = correctable && owner.samples++ === 0 ? 0.06 : 0.24;
  // A held launch paused this element before the host started. Sampling can
  // commit only when the paused position matches the native one; a mismatched
  // clock keeps the loader (and never resumes the browser element).
  if (owner.paused && !feeder) {
    const aligned = v.paused && !v.seeking && Math.abs(msg.position - v.currentTime) <= tolerance;
    return { ok: true, paused: aligned, position: v.currentTime, muted: owner.muted || v.volume === 0, volume: v.volume };
  }
  if (!owner.paused && !owner.feeding && (hold || (!v.seeking && Math.abs(msg.position - v.currentTime) <= tolerance))) {
    if (feeder) {
      owner.feeding = true;
      owner.muteOwned = !v.muted;
      relayFeeder = owner;
      v.muted = true;
      if (!v.muted) { releaseFeeder(owner); owner.feeding = false; return { ok: false }; }
    } else {
      v.pause();
      if (!v.paused) return { ok: false };
      owner.paused = true;
    }
    owner.stop = v.currentTime;
  }
  return { ok: true, paused: owner.paused || owner.feeding === true, position: v.currentTime, muted: owner.muted || v.volume === 0, volume: v.volume };
}
const titleDocumentStartedAt = performance.timeOrigin || Date.now();
let titleRouteUrl = location.href;
let titleRoute = 0;
let titleSequence = 0;
let lastRouteTitles = new Set();
let previousRouteTitles = new Set();
let lastMediaSrc = "";
let previousMediaSrc = "";
let routeStartTime = 0;

function mediaCapture() {
  return {
    url: location.href,
    documentStartedAt: titleDocumentStartedAt,
    route: titleRoute,
    sequence: ++titleSequence,
    startedAt: Date.now(),
  };
}

function scheduleSpeculativeScan() {
  if (document.visibilityState !== "visible") return;
  clearTimeout(speculativeTimer);
  speculativeTimer = setTimeout(() => {
    void post();
    let playing = false;
    try {
      playing = [...deepVideos()].some((video) => !video.paused && video.readyState >= 2);
    } catch { playing = false; }
    safeRuntimeSendMessage({ type: "autoPrewarm", playing });
  }, 600);
}

function safeRuntimeSendMessage(message) {
  try {
    const pending = runtime.sendMessage(message);
    if (pending && typeof pending.catch === "function") pending.catch(() => {});
    return pending;
  } catch {
    return Promise.resolve(undefined);
  }
}

function isManifestUrl(url) {
  return MANIFEST_RE.test(url);
}

function scrapePerformanceResources() {
  const resources = [];
  try {
    const entries = performance.getEntriesByType("resource");
    for (const entry of entries) {
      if (entry.startTime >= routeStartTime && entry.name && RESOURCE_RE.test(entry.name)) {
        resources.push({
          url: entry.name,
          type: isManifestUrl(entry.name) ? "manifest" : "subtitle",
          initiatorType: entry.initiatorType || "unknown",
          startTime: entry.startTime,
          duration: entry.duration,
          transferSize: entry.transferSize,
        });
      }
    }
  } catch {
    // performance API may be restricted in cross-origin frames
  }
  return resources;
}

function scrapeFrames() {
  const frames = [];
  try {
    const allFrames = [...document.querySelectorAll("iframe")];
    for (const frame of allFrames) {
      try {
        const frameDoc = frame.contentDocument || frame.contentWindow?.document;
        if (frameDoc) {
          const videos = [...frameDoc.querySelectorAll("video")].map((el) => ({
            src: el.currentSrc || el.src || "",
            paused: el.paused,
            duration: el.duration || 0,
            currentTime: el.currentTime || 0,
          })).filter(v => v.src);
          
          const tracks = [...frameDoc.querySelectorAll("track")].map((el) => ({
            src: el.src,
            srclang: el.srclang || "",
            label: el.label || "",
            kind: (el.kind || "subtitles").toLowerCase(),
          })).filter((t) => t.src && (!t.kind || t.kind === "subtitles" || t.kind === "captions"));

          const frameResources = [];
          try {
            const perf = frame.contentWindow?.performance;
            if (perf) {
              const entries = perf.getEntriesByType("resource");
              for (const entry of entries) {
                if (entry.name && RESOURCE_RE.test(entry.name)) {
                  frameResources.push({
                    url: entry.name,
                    type: isManifestUrl(entry.name) ? "manifest" : "subtitle",
                    initiatorType: entry.initiatorType || "unknown",
                    startTime: entry.startTime,
                    duration: entry.duration,
                    transferSize: entry.transferSize,
                  });
                }
              }
            }
          } catch {
            // cross-origin frame, can't access performance
          }

          if (videos.length > 0 || tracks.length > 0 || frameResources.length > 0) {
            frames.push({
              frameId: frame.id || frame.name || `frame-${Math.random().toString(36).slice(2)}`,
              src: frame.src,
              videos,
              tracks,
              resources: frameResources,
            });
          }
        }
      } catch {
        // cross-origin iframe, skip
      }
    }
  } catch {
    // ignore
  }
  return frames;
}

const HOOK_REQ = "__empv_media_req";
const HOOK_RES = "__empv_media_res";
const HOOK_MEDIA = "__empv_media_observed";
let hookSeq = 0;
const visibilityRatios = new WeakMap();
const interactionTimes = new WeakMap();
const decodedSamples = new Map();
let lastPageInteraction = 0;

const visibilityObserver = typeof IntersectionObserver === "function" ? new IntersectionObserver((entries) => {
  for (const entry of entries) visibilityRatios.set(entry.target, entry.intersectionRatio || 0);
}, { threshold: [0, 0.01, 0.25, 0.5, 0.75, 1] }) : null;

function visibleRatio(el) {
  const observed = visibilityRatios.get(el);
  if (Number.isFinite(observed)) return observed;
  try {
    const rect = el.getBoundingClientRect();
    const total = Math.max(0, rect.width) * Math.max(0, rect.height);
    const visibleWidth = Math.max(0, Math.min(rect.right, innerWidth) - Math.max(rect.left, 0));
    const visibleHeight = Math.max(0, Math.min(rect.bottom, innerHeight) - Math.max(rect.top, 0));
    return total > 0 ? (visibleWidth * visibleHeight) / total : 0;
  } catch {
    return 0;
  }
}

function trackVideo(video) {
  if (!video || trackedVideos.has(video)) return;
  trackedVideos.add(video);
  if (visibilityObserver) visibilityObserver.observe(video);
}

document.addEventListener("pointerdown", (event) => {
  lastPageInteraction = Date.now();
  for (const video of deepVideos()) {
    try {
      if (video === event.target || video.contains(event.target)) interactionTimes.set(video, lastPageInteraction);
    } catch { /* ignore */ }
  }
}, true);

// Async request to the MAIN-world media hook (media-hook.js).
// Returns a Promise that resolves with the reply or null on timeout/absence.
function hookRequest(op, extra) {
  return new Promise((resolve) => {
    const id = "c" + (++hookSeq) + "-" + Date.now();
    let settled = false;
    const onRes = (event) => {
      try {
        const data = JSON.parse(String(event.detail || "{}"));
        if (data && data.id === id) {
          settled = true;
          document.removeEventListener(HOOK_RES, onRes);
          resolve(data);
        }
      } catch {
        // ignore foreign events
      }
    };
    document.addEventListener(HOOK_RES, onRes);
    try {
      document.dispatchEvent(new CustomEvent(HOOK_REQ, { detail: JSON.stringify({ id, op, ...(extra || {}) }) }));
    } catch {
      // ignore
    }
    // Timeout fallback: MAIN-world hook may be absent (e.g. older Firefox)
    setTimeout(() => {
      if (!settled) {
        settled = true;
        document.removeEventListener(HOOK_RES, onRes);
        resolve(null);
      }
    }, 100);
  });
}

// The MAIN-world hook tees SourceBuffer appends into this event only while a
// relay is armed, so the bridge stays silent on every other page.
document.addEventListener("__empv_mse_clock_changed", () => {
  const owner = handoffOwner || relayFeeder;
  if (owner) {
    owner.interrupted = true;
    safeRuntimeSendMessage({ type: "cancelPlaybackHandoff", id: owner.id, reason: "clock" });
  }
});
document.addEventListener("__empv_mse_chunk", (event) => {
  try {
    const detail = JSON.parse(String(event.detail || "{}"));
    if (!detail || typeof detail.dataBase64 !== "string" || !detail.dataBase64) return;
    if (relayAttemptId && detail.attemptId !== relayAttemptId) return;
    const sliceBytes = globalThis.__empvRelaySliceBytes || (globalThis.__empvRelaySliceBytes = new Map());
    const approxBytes = Math.floor(detail.dataBase64.length * 3 / 4);
    if ((globalThis.__empvRelayQueuedBytes || 0) + approxBytes > 8 * 1024 * 1024) return;
    globalThis.__empvRelayQueuedBytes = (globalThis.__empvRelayQueuedBytes || 0) + approxBytes;
    const sliceKey = detail.kind + ":" + detail.append + ":" + detail.index;
    sliceBytes.set(sliceKey, approxBytes);
    safeRuntimeSendMessage({
      type: "mseChunk",
      ...empvIdentity(),
      attemptId: relayAttemptId,
      kind: detail.kind === "audio" ? "audio" : "video",
      append: detail.append,
      index: detail.index,
      count: detail.count,
      dataBase64: detail.dataBase64,
    });
  } catch {
    // malformed chunk: dropping it beats breaking the page
  }
});

// chrome.dom.openOrClosedShadowRoot only accepts HTML elements: asking it about
// an <svg> or <math> node throws ("Error in invocation of
// dom.openOrClosedShadowRoot(HTMLElement element)"). One inline icon therefore
// used to abort the whole walk below, which is why every video disappeared on a
// page built from SVG icons (YouTube) while the MAIN-world hook still saw it.
function shadowRootOf(el, includeClosed) {
  try {
    if (el.shadowRoot) return el.shadowRoot;
    if (!includeClosed) return null;
    if (typeof HTMLElement !== "undefined" && !(el instanceof HTMLElement)) return null;
    return globalThis.chrome?.dom?.openOrClosedShadowRoot?.(el) || el.openOrClosedShadowRoot || null;
  } catch {
    return null;
  }
}

// Every <video> in the document and in open shadow roots (closed roots are
// covered by the MAIN-world hook). Each element is isolated so one hostile node
// cannot hide the rest of the page.
function deepVideos(root, out, includeClosed = false) {
  const list = out || [];
  const scope = root || document;
  let nodes;
  try {
    nodes = scope.querySelectorAll("*");
  } catch {
    return list;
  }
  for (const el of nodes) {
    try {
      if (el instanceof HTMLVideoElement) list.push(el);
      const shadow = shadowRootOf(el, includeClosed);
      if (shadow) deepVideos(shadow, list, includeClosed);
    } catch {
      // ignore this node only
    }
  }
  return list;
}

function elementArea(el) {
  try {
    const r = el.getBoundingClientRect();
    return Math.max(0, r.width) * Math.max(0, r.height);
  } catch {
    return 0;
  }
}

function finiteOrZero(n) {
  const v = Number(n);
  return Number.isFinite(v) ? v : 0;
}

// Merge DOM-visible videos with hook-registered media so closed Shadow DOM
// players are reported with their true playback position.
async function videoState() {
  const videos = deepVideos(undefined, [], true).map((el, index) => {
    trackVideo(el);
    let src = "";
    try { src = el.currentSrc || el.src || ""; } catch { src = ""; }
    const caption = showingCaption(el);
    let audioLang = "";
    try {
      const track = [...(el.audioTracks || [])].find((item) => item.enabled);
      audioLang = track ? (track.language || track.label || "") : "";
    } catch { /* audioTracks is not exposed by every browser */ }
    const duration = Number(el.duration);
    return {
      index,
      src,
      title: el.getAttribute?.("title") || "",
      engine: globalThis.EnhancedMpvTaxonomy?.detectPlayerArchetype({
        domClass: el.closest?.(".artplayer-app,.plyr,.video-js,.jwplayer,.shaka-video-container")?.className,
      }),
      currentTime: finiteOrZero(el.currentTime),
      duration: Number.isNaN(duration) ? 0 : duration,
      paused: Boolean(el.paused),
      ended: Boolean(el.ended),
      readyState: el.readyState || 0,
      area: elementArea(el),
      visibleRatio: visibleRatio(el),
      muted: Boolean(el.muted),
      playbackRate: finiteOrZero(el.playbackRate) || 1,
      videoWidth: Number(el.videoWidth) || 0,
      videoHeight: Number(el.videoHeight) || 0,
      decodedBytes: Number(el.webkitVideoDecodedByteCount) || 0,
      audioLang,
      caption,
      subLang: caption?.language || "",
      recentInteraction: interactionTimes.get(el) || 0,
    };
  });
  const hook = await hookRequest("state");
  const hooked = (hook && Array.isArray(hook.media) ? hook.media : []).filter((m) => m.isVideo !== false);
  for (const m of hooked) {
    const dup = videos.find((v) => v.hookId == null && v.src === m.src &&
      Math.abs(v.currentTime - m.currentTime) < 1);
    if (dup) {
      dup.hookId = m.hookId;
      continue;
    }
    videos.push({
      index: -1,
      hookId: m.hookId,
      src: m.src,
      currentTime: finiteOrZero(m.currentTime),
      duration: Number.isNaN(Number(m.duration)) ? 0 : Number(m.duration),
      paused: Boolean(m.paused),
      ended: Boolean(m.ended),
      readyState: m.readyState || 0,
      area: finiteOrZero(m.area),
      visibleRatio: finiteOrZero(m.visibleRatio),
      muted: Boolean(m.muted),
      playbackRate: finiteOrZero(m.playbackRate) || 1,
      videoWidth: Number(m.videoWidth) || 0,
      videoHeight: Number(m.videoHeight) || 0,
      decodedBytes: Number(m.decodedBytes) || 0,
      audioLang: m.audioLang || "",
      subLang: m.subLang || "",
      recentInteraction: Number(m.lastActive) || 0,
    });
  }
  return videos;
}

async function requestPlayerGraphs() {
  try {
    const res = await hookRequest("playerGraphs");
    return res && Array.isArray(res.playerGraphs) ? res.playerGraphs : [];
  } catch {
    return [];
  }
}

let lateSubtitleCapture = null;

function deepSubtitleTracks(root = document, out = []) {
  let nodes;
  try {
    nodes = root.querySelectorAll("*");
  } catch {
    return out;
  }
  for (const el of nodes) {
    try {
      if (el instanceof HTMLTrackElement) out.push(el);
      if (el.shadowRoot) deepSubtitleTracks(el.shadowRoot, out);
    } catch { /* closed or restricted roots are covered by the MAIN-world player hook */ }
  }
  return out;
}

function stopLateSubtitleCapture(expected = null, notifyBackground = false) {
  const watch = lateSubtitleCapture;
  if (!watch || (expected && watch.id !== expected)) return false;
  lateSubtitleCapture = null;
  clearTimeout(watch.expiry);
  clearInterval(watch.fallback);
  clearTimeout(watch.scanTimer);
  watch.observer?.disconnect();
  for (const cleanup of watch.cleanups) {
    try { cleanup(); } catch { /* the frame may be unloading */ }
  }
  document.removeEventListener("__empv_subtitle_update", watch.playerEvent);
  void hookRequest("lateSubsStop");
  if (notifyBackground) {
    safeRuntimeSendMessage({ type: "lateSubtitleWatchEnded", watchId: watch.id });
  }
  return true;
}

function postLateSubtitleCapture(watch) {
  if (!watch || watch !== lateSubtitleCapture || watch.scanTimer) return;
  watch.scanTimer = setTimeout(async () => {
    watch.scanTimer = null;
    if (watch !== lateSubtitleCapture) return;
    refreshMediaRoute();
    const capture = mediaCapture();
    const tracks = deepSubtitleTracks().map((el) => ({
      src: el.src || "",
      srclang: el.srclang || el.getAttribute("srclang") || "",
      label: el.label || "",
      kind: (el.kind || "subtitles").toLowerCase(),
    })).filter((track) => track.src && /^(subtitles|captions)$/.test(track.kind)).slice(0, 20);
    const playerGraphs = await requestPlayerGraphs();
    if (watch !== lateSubtitleCapture || capture.route !== titleRoute || capture.url !== location.href) return;
    safeRuntimeSendMessage({ type: "lateSubtitleCapture", ...empvIdentity(), watchId: watch.id, capture, tracks, playerGraphs });
  }, 35);
}

function refreshLateTextTrackListeners(watch) {
  if (watch !== lateSubtitleCapture) return;
  for (const video of deepVideos()) {
    let list;
    try { list = video.textTracks; } catch { continue; }
    if (!list || watch.lists.has(list)) continue;
    const changed = () => {
      refreshLateTextTrackListeners(watch);
      postLateSubtitleCapture(watch);
    };
    try {
      list.addEventListener("addtrack", changed);
      watch.cleanups.push(() => list.removeEventListener("addtrack", changed));
      watch.lists.add(list);
    } catch { /* TextTrackList events are not exposed in every browser */ }
    try {
      for (const track of list) {
        if (watch.tracks.has(track)) continue;
        track.addEventListener("cuechange", changed);
        watch.cleanups.push(() => track.removeEventListener("cuechange", changed));
        watch.tracks.add(track);
      }
    } catch { /* cuechange is an optional hydration signal */ }
  }
}

function startLateSubtitleCapture(watchId, durationMs) {
  stopLateSubtitleCapture();
  const duration = Math.min(10000, Math.max(1000, Number(durationMs) || 9000));
  const watch = {
    id: String(watchId || ""),
    cleanups: [],
    lists: new Set(),
    tracks: new Set(),
    observer: null,
    scanTimer: null,
    expiry: null,
    fallback: null,
    playerEvent: null,
  };
  if (!watch.id) return false;
  lateSubtitleCapture = watch;
  watch.playerEvent = () => postLateSubtitleCapture(watch);
  document.addEventListener("__empv_subtitle_update", watch.playerEvent);
  refreshLateTextTrackListeners(watch);
  watch.observer = new MutationObserver(() => {
    refreshLateTextTrackListeners(watch);
    postLateSubtitleCapture(watch);
  });
  watch.observer.observe(document.documentElement, {
    childList: true, subtree: true, attributes: true,
    attributeFilter: ["src", "srclang", "kind", "label"],
  });
  watch.fallback = setInterval(() => {
    refreshLateTextTrackListeners(watch);
    postLateSubtitleCapture(watch);
  }, 650);
  watch.expiry = setTimeout(() => stopLateSubtitleCapture(watch.id, true), duration);
  void hookRequest("lateSubsStart");
  postLateSubtitleCapture(watch);
  return true;
}

// Resume only from a real mid-playback position: > 3 s in, a finite duration
// over 15 s, and at least 10 s before the end.
function isResumable(v) {
  return Number.isFinite(v.currentTime) && Number.isFinite(v.duration) &&
    v.currentTime > 3 && v.duration > 15 && v.currentTime < v.duration - 10;
}

function bestVideo(videos) {
  const ranked = videos
    .filter((v) => !v.ended && v.duration > 0)
    .sort((a, b) =>
      (b.area > 0) - (a.area > 0) ||
      (!b.paused) - (!a.paused) ||
      b.area - a.area ||
      b.readyState - a.readyState ||
      b.duration - a.duration);
  return ranked[0] || null;
}

function activeVideo(videos) {
  const visible = videos.filter((video) => !video.ended && video.area > 0 && video.visibleRatio > 0);
  const playing = visible.filter((video) => !video.paused);
  const pool = playing.length ? playing : visible;
  if (!pool.length) return null;
  const now = Date.now();
  return [...pool].sort((a, b) => {
    const score = (video) => {
      const interaction = Math.max(Number(video.recentInteraction) || 0, lastPageInteraction);
      const recent = now - interaction < 30000 ? 1 : 0;
      return (Number(video.area) || 0) * Math.max(Number(video.visibleRatio) || 0, 0.01) *
        (video.muted ? 0.5 : 1) * (recent ? 1.25 : 1);
    };
    return score(b) - score(a);
  })[0];
}

function nowPlayingFor(video) {
  if (!video) return null;
  const key = String(video.hookId || video.src || video.index || "media");
  const now = Date.now();
  const previous = decodedSamples.get(key);
  const decodedBytes = Number(video.decodedBytes) || 0;
  const decodedByteGrowth = previous && now - previous.time >= 2000
    ? Math.max(0, decodedBytes - previous.bytes) : 0;
  decodedSamples.set(key, { time: now, bytes: decodedBytes });
  const duration = Number(video.duration);
  return {
    frameUrl: location.href,
    caption: video.caption || null,
    playerSrc: video.src || "",
    currentTime: finiteOrZero(video.currentTime),
    duration: Number.isFinite(duration) ? duration : 0,
    paused: Boolean(video.paused),
    videoWidth: Number(video.videoWidth) || 0,
    videoHeight: Number(video.videoHeight) || 0,
    playbackRate: finiteOrZero(video.playbackRate) || 1,
    muted: Boolean(video.muted),
    isLive: !Number.isFinite(duration) || duration === Infinity,
    decodedByteGrowth,
    audioLang: video.audioLang || "",
    subLang: video.subLang || "",
  };
}

// Player ad states across the common frameworks (IMA, Video.js, JW Player) and
// generic overlay containers an obfuscated class name still has to spell out.
const AD_VIDEO_SELECTOR = [
  ".ad-showing video", ".ad-interrupting video", ".vjs-ad-playing video",
  ".jw-flag-ads video", '[class*="ima-ad"] video', '[class*="ad-overlay"] video',
  '[data-ad="true"] video',
].join(", ");

// An ad bumper is often a second, muted, much smaller <video> playing beside
// the real player, with no ad class at all. The user's own interaction rescues
// it: a muted thumbnail the viewer clicked is not an ad.
function isAdVideo(video, primary, adSources) {
  if (!video || !video.src) return true;
  if (adSources.has(video.src)) return true;
  if (!primary || video.src === primary.src) return false;
  const area = Number(video.area) || 0;
  const primaryArea = Number(primary.area) || 0;
  const unInteracted = !(Number(video.recentInteraction) > 0);
  return Boolean(video.muted && unInteracted && !primary.muted &&
    area > 0 && primaryArea > area * 4);
}

const INLINE_STREAM_RE = /https?:\\?\/\\?\/[^\s"'`<>\\]+?\.(?:m3u8|mpd)(?:\\?\/[^\s"'`<>\\]*)?(?:\?[^\s"'`<>\\]*)?/gi;

function scrapeInlineMediaUrls() {
  const found = [];
  const seen = new Set();
  const pushUrl = (raw) => {
    if (!raw || typeof raw !== "string") return;
    const clean = raw.replace(/\\\//g, "/").replace(/&amp;/g, "&").trim();
    if (!/^https?:\/\//i.test(clean) || seen.has(clean)) return;
    if (/(?:^|[/?_.-])(?:ads?|doubleclick|googlesyndication|thumbs?|storyboard)(?:$|[/?_.-])/i.test(clean)) return;
    seen.add(clean);
    found.push(clean);
  };
  try {
    for (const el of document.querySelectorAll("video, source")) {
      for (const attr of ["src", "data-src", "data-url", "data-hls", "data-stream"]) {
        const val = el.getAttribute && el.getAttribute(attr);
        if (val && /\.(?:m3u8|mpd|mp4|webm)(?:$|[?#])/i.test(val)) pushUrl(val);
      }
    }
  } catch { /* restricted DOM */ }
  try {
    const scripts = document.querySelectorAll("script");
    const limit = Math.min(scripts.length, 30);
    for (let i = 0; i < limit; i++) {
      const s = scripts[i];
      if (!s || s.src) continue;
      const text = s.textContent || "";
      if (!text || text.length > 131072) continue;
      if (text.indexOf(".m3u8") === -1 && text.indexOf(".mpd") === -1) continue;
      const matches = text.match(INLINE_STREAM_RE) || [];
      for (const m of matches) {
        pushUrl(m);
        if (found.length >= 10) return found;
      }
    }
  } catch { /* restricted DOM */ }
  return found.slice(0, 10);
}

function normalizeMediaTitle(value) {
  if (typeof value !== "string") return "";
  const title = value.slice(0, 4096).replace(/[\p{Cc}\s]+/gu, " ").trim();
  if (!title || /^(?:[a-z][a-z\d+.-]*:\/\/|blob:|data:|[a-z]:[\\/]|[\\/]|\.{1,2}[\\/])/i.test(title) ||
      /^(?:www\.|\S+\.(?:m3u8|mpd|m4s|mp4|mkv|webm|mov|ts)(?:[?#]|$))/i.test(title)) return "";
  return title.slice(0, 300);
}

function sameTitleUrl(value, target) {
  if (typeof value !== "string" || !value || !target) return false;
  try {
    const url = new URL(value, location.href);
    const expected = new URL(target, location.href);
    url.hash = expected.hash = "";
    return url.href === expected.href;
  } catch { return false; }
}

function structuredVideoTitle(src, pageUrl) {
  const scripts = document.querySelectorAll('script[type="application/ld+json"]');
  for (let i = 0; i < scripts.length && i < 20; i++) {
    const text = scripts[i].textContent || "";
    if (!text || text.length > 65536) continue;
    let root;
    try { root = JSON.parse(text); } catch { continue; }
    const queue = [root];
    for (let i = 0; i < queue.length && i < 120; i++) {
      const node = queue[i];
      if (!node || typeof node !== "object") continue;
      if (Array.isArray(node)) {
        queue.push(...node.slice(0, 120));
        continue;
      }
      queue.push(node["@graph"], node.mainEntity, node.video);
      const types = [].concat(node["@type"] || []);
      if (!types.some((type) => typeof type === "string" && /(?:^|[/#])VideoObject$/i.test(type))) continue;
      const pageRefs = [node.url, node.embedUrl, node.mainEntityOfPage?.["@id"], node.mainEntityOfPage];
      if (sameTitleUrl(node.contentUrl, src) || pageRefs.some((url) => sameTitleUrl(url, pageUrl))) {
        const title = normalizeMediaTitle(node.name);
        if (title) return title;
      }
    }
  }
  return "";
}

function displayMediaTitle(value, site) {
  const title = normalizeMediaTitle(value);
  if (!site) return title;
  const suffix = title.match(/^(.*\S)(?:\s+[-|???]\s+)(.+)$/u);
  return suffix && suffix[2].toLowerCase() === site.toLowerCase()
    ? suffix[1] : title;
}

function titleForMedia(active, pageUrl, onlyPlayer = false) {
  const meta = (property) => document.querySelector('meta[property="' + property + '"]')?.content || "";
  const site = normalizeMediaTitle(meta("og:site_name"));
  // Media Session belongs to the document, so a paused video only has a
  // reliable association when it is the frame's sole eligible player.
  const session = active && (!active.paused || onlyPlayer) ? navigator.mediaSession?.metadata?.title : "";
  const ogUrl = meta("og:url");
  const videoPage = /^video(?:\.|$)/i.test(meta("og:type"));
  const relevantOg = (videoPage || (active && (ogUrl || sameTitleUrl(meta("og:video"), active.src)))) &&
    (!ogUrl || sameTitleUrl(ogUrl, pageUrl));
  if (active?.src) lastMediaSrc = active.src;
  const freshMedia = previousMediaSrc && active?.src && active.src !== previousMediaSrc;
  const sources = [
    active?.title, session, relevantOg ? meta("og:title") : "",
    structuredVideoTitle(active?.src, pageUrl), document.title,
  ].map((value) => displayMediaTitle(value, site)).filter(Boolean);
  for (const title of sources) lastRouteTitles.add(title);
  while (lastRouteTitles.size > 20) lastRouteTitles.delete(lastRouteTitles.values().next().value);
  const ownedTitle = displayMediaTitle(active?.title, site) ||
    (relevantOg && sameTitleUrl(ogUrl, pageUrl) ? displayMediaTitle(meta("og:title"), site) : "");
  return sources.find((title) => freshMedia || title === ownedTitle || !previousRouteTitles.has(title)) || "";
}

async function collect() {
  refreshMediaRoute();
  const capture = mediaCapture();
  const media = await videoState();
  const active = activeVideo(media);
  const nowPlaying = nowPlayingFor(active);
  const adSources = new Set();
  try {
    for (const el of document.querySelectorAll(AD_VIDEO_SELECTOR)) {
      adSources.add(el.currentSrc || el.src || "");
    }
  } catch { /* restricted document */ }
  const primary = media.reduce((best, video) =>
    (Number(video.area) || 0) > (Number(best && best.area) || 0) ? video : best, null);
  const videos = media.map((v) => {
    // Skip hidden videos, ads, invalid/zero duration, or already-ended videos
    if (isAdVideo(v, primary, adSources)) return null;
    if (!(v.area > 0)) return null;
    if (v.ended || !(v.duration > 0)) return null;
    return {
      src: v.src,
      paused: v.paused,
      duration: v.duration,
      currentTime: v.currentTime,
      audioLang: v.audioLang || "",
    };
  }).filter((v) => v && v.src && !v.src.startsWith("blob:"));

  const tracks = deepSubtitleTracks().map((el) => ({
    src: el.src,
    srclang: el.srclang || el.getAttribute("srclang") || "",
    label: el.label || "",
    kind: (el.kind || "subtitles").toLowerCase(),
  })).filter((t) => t.src && (!t.kind || t.kind === "subtitles" || t.kind === "captions"));

  // Page Performance Resource Scraper: scan performance.getEntriesByType('resource')
  // across the page and accessible frames on page load, on video play, and whenever popup opens
  const pageResources = scrapePerformanceResources();
  const frameData = scrapeFrames();
  const playerGraphs = await requestPlayerGraphs();

  const adUrlSet = new Set();
  for (const src of adSources) {
    if (src && !src.startsWith("blob:")) adUrlSet.add(src);
  }
  for (const v of media) {
    if (v && v.src && !v.src.startsWith("blob:") && isAdVideo(v, primary, adSources)) {
      adUrlSet.add(v.src);
    }
  }
  const adUrls = [...adUrlSet].slice(0, 20);

  const inlineStreams = scrapeInlineMediaUrls();
  const titlePlayers = media.filter((video) => !isAdVideo(video, primary, adSources) && video.area > 0 && !video.ended);
  const titlePlayer = activeVideo(titlePlayers);
  const title = capture.route === titleRoute && capture.url === location.href
    ? titleForMedia(titlePlayer, capture.url, titlePlayers.length === 1) : "";
  return {
    type: "tracks",
    ...empvIdentity(),
    capture,
    page: { title: normalizeMediaTitle(document.title), url: capture.url, referer: document.referrer, userAgent: navigator.userAgent, visible: document.visibilityState === "visible" },
    mediaTitle: { title, src: titlePlayer?.src || "", solePlayer: titlePlayers.length === 1, engine: titlePlayer?.engine },
    videos,
    tracks,
    adUrls,
    nowPlaying,
    pageResources,
    frames: frameData,
    playerGraphs,
    inlineStreams,
  };
}

async function post() {
  try {
    const message = await collect();
    if (message.capture.route === titleRoute && message.capture.url === location.href) {
      await safeRuntimeSendMessage(message);
    }
  } catch {
    // extension reloaded
  }
}

document.addEventListener(HOOK_MEDIA, (event) => {
  let observation;
  try { observation = JSON.parse(String(event.detail || "{}")); } catch { return; }
  if (!observation || !observation.kind) return;
  const manifestBody = typeof observation.manifestBody === "string" &&
    observation.manifestBody.length > 0 && observation.manifestBody.length <= 262144
    ? observation.manifestBody : undefined;
  refreshMediaRoute();
  const capture = mediaCapture();
  void videoState().then((media) => {
    if (capture.route !== titleRoute || capture.url !== location.href) return;
    return safeRuntimeSendMessage({
      type: "mediaObserved",
      ...empvIdentity(),
      capture,
      url: observation.url || "",
      kind: observation.kind,
      ...(manifestBody ? { manifestBody } : {}),
      nowPlaying: nowPlayingFor(activeVideo(media)),
    });
  });
});

// media-hook.js patches history in the MAIN world for each frame.
function refreshMediaRoute() {
  const url = location.href;
  if (!url || url === titleRouteUrl) return;
  stopLateSubtitleCapture(null, true);
  titleRouteUrl = url;
  titleRoute += 1;
  empvRoute += 1;
  relayAttemptId = null;
  previousMediaSrc = lastMediaSrc;
  lastMediaSrc = "";
  routeStartTime = performance.now();
  previousRouteTitles = lastRouteTitles;
  lastRouteTitles = new Set();
  releaseFeeder(relayFeeder);
  forgetReturn();
  clearTimeout(speculativeTimer);
  speculativeTimer = null;
  safeRuntimeSendMessage({ type: "spaNavigate", ...empvIdentity(), url, capture: mediaCapture() });
  scheduleSpeculativeScan();
}
window.addEventListener("empv-route", refreshMediaRoute);

if (document.visibilityState === "visible") post();
const obs = new MutationObserver(() => {
  if (document.visibilityState === "visible") post();
});
obs.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ["src", "srclang", "content", "title"] });
setInterval(() => {
  refreshMediaRoute();
  if (document.visibilityState === "visible") post();
}, 4000);

function watchVideo(video) {
  if (observedVideos.has(video)) return;
  observedVideos.add(video);
  trackVideo(video);
  const ready = () => { if (video.readyState >= 1) scheduleSpeculativeScan(); };
  video.addEventListener("loadedmetadata", ready, { passive: true });
  video.addEventListener("playing", ready, { passive: true });
  video.addEventListener("pause", ready, { passive: true });
  video.textTracks?.addEventListener?.("change", ready);
  // MSE players (hls.js, Shaka, dash.js) switch rendition without a new
  // loadedmetadata: only the intrinsic size changes. Report that immediately so
  // the worker can promote the higher rung and re-bind split audio instead of
  // waiting for the 4 s poll, which reports the new size but never a switch.
  video.addEventListener("resize", () => {
    const width = Number(video.videoWidth) || 0;
    const height = Number(video.videoHeight) || 0;
    if (!width || !height) return;
    const area = width * height;
    if (videoAreas.get(video) === area) return;
    videoAreas.set(video, area);
    safeRuntimeSendMessage({
      type: "qualityChanged",
      width,
      height,
      src: video.currentSrc || video.src || "",
    });
    scheduleSpeculativeScan();
  }, { passive: true });
  ready();
}

function observeVideos() {
  if (document.visibilityState !== "visible") return;
  for (const video of deepVideos()) watchVideo(video);
}
observeVideos();
new MutationObserver(observeVideos).observe(document.documentElement, { childList: true, subtree: true });
document.addEventListener("visibilitychange", observeVideos);

// MV3 closes the message channel as soon as the listener returns unless it
// returns `true` synchronously. An async listener returns a Promise, so the
// async branches below run inside an IIFE and the synchronous `return true`
// keeps the port open until sendResponse is called.
// WP-21: one logical bridge mirror, kept separate from nowPlaying. Mirrored
// state is display-only here — ticks never write currentTime on the element.
let bridgeMirrorState = null;
let bridgeStrip = null;
let bridgeReturn2 = false;
let bridgeReturnUncertain = false;

function removeBridgeStrip() {
  if (bridgeStrip) {
    try { bridgeStrip.host.remove(); } catch { /* already gone */ }
    bridgeStrip = null;
  }
  bridgeMirrorState = null;
  bridgeReturn2 = false;
  bridgeReturnUncertain = false;
}

function sendBridgeIntent(op, value) {
  const owner = returnOwner || handoffOwner;
  const state = bridgeMirrorState;
  if (!owner || !state) return;
  safeRuntimeSendMessage({
    type: "bridgeIntent", doc: empvDocId, route: empvRoute, id: owner.id,
    revision: Number.isSafeInteger(Number(state.revision)) ? Number(state.revision) : 0,
    op, value,
    requestId: "intent-" + Date.now().toString(36) + "-" + Math.floor(Math.random() * 1e6),
  });
}

function ensureBridgeStrip(owner) {
  if (bridgeStrip && bridgeStrip.owner === owner) return bridgeStrip;
  removeBridgeStrip();
  try {
    const host = document.createElement("div");
    host.setAttribute("data-empv-bridge-strip", "");
    host.hidden = true;
    const root = typeof host.attachShadow === "function"
      ? host.attachShadow({ mode: "open" }) : host;
    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.textContent = "Pause";
    toggle.setAttribute("aria-label", "Toggle playback in Enhanced MPV");
    const seek = document.createElement("input");
    seek.type = "range";
    seek.min = "0";
    seek.max = "1000";
    seek.setAttribute("aria-label", "Seek in Enhanced MPV");
    const ret = document.createElement("button");
    ret.type = "button";
    ret.textContent = "Back to browser";
    ret.disabled = true; // return affordances stay disabled until WP-22 return2
    toggle.addEventListener("click", () => {
      if (bridgeMirrorState) sendBridgeIntent("pause", bridgeMirrorState.paused !== true);
    });
    ret.addEventListener("click", () => {
      if (bridgeReturn2 || bridgeReturnUncertain) sendBridgeIntent("return", null);
    });
    seek.addEventListener("change", () => {
      const state = bridgeMirrorState;
      if (!state || !Number.isFinite(Number(state.duration))) return;
      sendBridgeIntent("position", (Number(seek.value) / 1000) * Number(state.duration));
    });
    root.append(toggle, seek, ret);
    (owner.v.parentNode || document.body).insertBefore(host, owner.v.nextSibling);
    const show = () => { host.hidden = false; };
    const hide = () => { host.hidden = true; };
    owner.v.addEventListener("mouseenter", show);
    owner.v.addEventListener("focusin", show);
    owner.v.addEventListener("mouseleave", hide);
    owner.v.addEventListener("focusout", hide);
    bridgeStrip = { host, owner, toggle, seek, ret };
    return bridgeStrip;
  } catch {
    return null;
  }
}

function updateBridgeStrip(owner) {
  try {
    const src = String(owner.src || owner.v.currentSrc || owner.v.src || "");
    if (owner.feeding || /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])/i.test(src)) {
      removeBridgeStrip();
      return;
    }
    const strip = ensureBridgeStrip(owner);
    if (!strip) return;
    const state = bridgeMirrorState;
    strip.toggle.textContent = state && state.paused ? "Play" : "Pause";
    strip.ret.disabled = !(bridgeReturn2 || bridgeReturnUncertain);
    strip.ret.textContent = bridgeReturnUncertain ? "Resume here" : "Back to browser";
    if (state && document.activeElement !== strip.seek &&
        Number.isFinite(Number(state.position)) && Number.isFinite(Number(state.duration)) &&
        Number(state.duration) > 0) {
      strip.seek.value = String(Math.round((Number(state.position) / Number(state.duration)) * 1000));
    }
  } catch { /* a mirror tick must never break the page player */ }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.type === "bridgeMirror") {
    const owner = returnOwner || handoffOwner;
    const ok = Boolean(owner && msg.id === owner.id &&
      (!msg.doc || msg.doc === empvDocId) &&
      (!Number.isInteger(msg.route) || msg.route === empvRoute) &&
      msg.state && typeof msg.state === "object");
    if (!ok) {
      sendResponse({ ok: false });
      return false;
    }
    bridgeMirrorState = msg.state;
    bridgeReturn2 = msg.return2 === true;
    bridgeReturnUncertain = msg.returnUncertain === true;
    updateBridgeStrip(owner);
    sendResponse({ ok: true });
    return false;
  }
  if (msg.type === "playbackHandoff") {
    if (["prepareReturn", "applyReturn", "abortReturn", "confirmReturn"].includes(msg.op)) {
      void returnTxnOp(msg).then(
        (reply) => sendResponse({ ...(reply || returnReply(false, "RETURN_REFUSED", null, false, [])), ...empvIdentity() }),
        () => sendResponse({ ...returnReply(false, "RETURN_REFUSED", null, false, []), ...empvIdentity() }));
      return true;
    }
    if (msg.op === "return") {
      void returnPlayback(msg).then(
        (reply) => sendResponse({ ...(reply || { ok: false }), ...empvIdentity() }),
        () => sendResponse({ ok: false, ...empvIdentity() }));
      return true;
    }
    sendResponse({ ...handoffMessage(msg), ...empvIdentity() });
    return false;
  }
  if (msg.type === "startLateSubtitleCapture") {
    const ok = startLateSubtitleCapture(msg.watchId, msg.durationMs);
    sendResponse({ ok });
    return false;
  }
  if (msg.type === "extendLateSubtitleCapture") {
    const watch = lateSubtitleCapture;
    if (!watch || watch.id !== msg.watchId) {
      sendResponse({ ok: false });
      return false;
    }
    clearTimeout(watch.expiry);
    const duration = Math.min(10000, Math.max(1000, Number(msg.durationMs) || 9000));
    watch.expiry = setTimeout(() => stopLateSubtitleCapture(watch.id, true), duration);
    sendResponse({ ok: true });
    return false;
  }
  if (msg.type === "stopLateSubtitleCapture") {
    sendResponse({ ok: stopLateSubtitleCapture(msg.watchId) });
    return false;
  }
  if (msg.type === "quietOtherMedia") {
    // The launching frame reports what it really stopped. A closed-shadow or
    // hook-only player (YouTube) is invisible to deepVideos, so the MAIN-world
    // hook pauses the elements this world cannot reach, and a live MSE relay
    // feeder keeps streaming because it is the bytes mpv is reading.
    (async () => {
      const feeder = relayFeeder && relayFeeder.feeding ? relayFeeder.v : null;
      const feederSrc = feeder ? (feeder.currentSrc || feeder.src || "") : "";
      let paused = 0;
      let known = 0;
      for (const v of deepVideos(undefined, [], true)) {
        if (v === feeder) continue;
        known++;
        if (!v.paused) { try { v.pause(); paused++; } catch { /* torn down */ } }
      }
      for (const audio of document.querySelectorAll("audio")) {
        if (audio === feeder) continue;
        known++;
        if (!audio.paused) { try { audio.pause(); paused++; } catch { /* torn down */ } }
      }
      const hook = await hookRequest("pause", feederSrc ? { keepSrc: feederSrc } : {});
      const hookKnown = Number(hook?.known) || 0;
      const handled = hookKnown > 0 || known > 0;
      try {
        sendResponse({ ok: true, paused: paused + (Number(hook?.paused) || 0), known: known + hookKnown, handled });
      } catch { /* the caller closed the channel */ }
    })();
    return true;
  }
  if (msg.type === "mseCredit") {
    const sliceKey = msg.kind + ":" + msg.append + ":" + msg.index;
    const sliceBytes = globalThis.__empvRelaySliceBytes;
    const credited = sliceBytes ? sliceBytes.get(sliceKey) : undefined;
    if (credited) {
      sliceBytes.delete(sliceKey);
      globalThis.__empvRelayQueuedBytes = Math.max(0, (globalThis.__empvRelayQueuedBytes || 0) - credited);
    }
    try {
      document.dispatchEvent(new CustomEvent("__empv_mse_credit", {
        detail: JSON.stringify({ kind: msg.kind, append: msg.append, index: msg.index, status: msg.status }),
      }));
    } catch { /* the hook is gone */ }
    sendResponse({ ok: true });
    return false;
  }
  if (msg.type === "mseStart" || msg.type === "mseStop") {
    if (msg.type === "mseStop") {
      if (relayAttemptId && msg.attemptId !== relayAttemptId) {
        sendResponse({ ok: false, ...empvIdentity() });
        return false;
      }
      releaseFeeder(relayFeeder);
      relayAttemptId = null;
      globalThis.__empvRelayQueuedBytes = 0;
      globalThis.__empvRelaySliceBytes?.clear();
    } else {
      relayAttemptId = typeof msg.attemptId === "string" ? msg.attemptId : null;
      globalThis.__empvRelayQueuedBytes = 0;
      globalThis.__empvRelaySliceBytes?.clear();
    }
    const hookArgs = {};
    if (msg.src) hookArgs.src = msg.src;
    if (relayAttemptId) hookArgs.attemptId = relayAttemptId;
    void hookRequest(msg.type, hookArgs).then((res) => {
      try { sendResponse({ ...(res || { ok: false }), ...empvIdentity() }); } catch { /* channel closed */ }
    });
    return true;
  }
  if (msg.type === "getVideoState") {
    videoState().then(videos => sendResponse({ frameUrl: location.href, ...empvIdentity(),
      videos: videos.filter((v) => v.src || v.hookId != null) }));
    return true;
  }
  if (msg.type === "scan") {
    (async () => {
      try { await post(); } finally { sendResponse({ ok: true }); }
    })();
    return true;
  }
  return false;
});

window.addEventListener("pagehide", () => stopLateSubtitleCapture(null, true));

window.addEventListener("message", async (event) => {
  if (event.source !== window) return;
  const data = event.data;
  if (!data || data.source !== "content-extractor") return;

  if (data.type === "EMPV_STREAM_EXTRACTED" && data.data) {
    refreshMediaRoute();
    safeRuntimeSendMessage({
      type: "extractedStreams",
      capture: mediaCapture(),
      data: data.data,
    });
    scheduleSpeculativeScan();
  } else if (data.type === "EMPV_MANIFEST_URL" && data.url) {
    safeRuntimeSendMessage({
      type: "manifestUrl",
      url: data.url,
      playerType: data.playerType,
      timestamp: data.timestamp,
    });
    scheduleSpeculativeScan();
  }
});

(async function autoIntercept() {
  try {
    const cfg = (await chrome.storage.sync.get(["autoIntercept", "autoInterceptDomains"]));
    if (!cfg.autoIntercept) return;
    const host = location.hostname;
    const list = cfg.autoInterceptDomains || [];
    const match = list.length === 0 || list.some((d) => host === d || host.endsWith("." + d));
    if (!match) return;
    const data = await collect();
    const url = (data.videos[0] && data.videos[0].src) || location.href;
    const best = bestVideo(await videoState());
    const handoff = { type: "autoLaunch", url, player: best && { src: best.src, paused: best.paused } };
    if (best && isResumable(best)) {
      handoff.startTime = best.currentTime;
      handoff.duration = best.duration;
      handoff.startTimeSource = "autoIntercept";
    }
    await safeRuntimeSendMessage(handoff);
  } catch {
    // storage unavailable
  }
})();
})();
