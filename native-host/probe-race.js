"use strict";

const SCORE_GRACE_MS = 300;
// A split-audio probe is verified for pairing only, so it gets its own
// cancellation window after the race winner is known: the audio result must
// still reach splitAudioFor, but a slow audio CDN may not block the launch.
const AUDIO_PAIR_GRACE_MS = 400;
function compareStrings(a, b) { return a < b ? -1 : a > b ? 1 : 0; }

function isAudioOnlyResult(result) {
  const kind = String((result && ((result.candidate && result.candidate.kind) || result.kind)) || "").toLowerCase();
  return kind === "hls-audio-only" || kind === "audio";
}

// Runs the top three distinct candidates at once. The first success starts the
// score-grace window; when it closes the shared AbortController cancels every
// slower loser. A rejecting probe can never reject the race.
async function raceProbes(selected, options, verifyCandidate) {
  const startedAt = Date.now();
  const controller = new AbortController();
  // Split-audio candidates get a second controller: the winner's abort must not
  // cancel the pairing probe, or the aborted result looks like a failed probe
  // and splitAudioFor drops the audio track of a perfectly good video rung.
  const audioController = new AbortController();
  const audioGraceMs = Number.isFinite(Number(options.audioGraceMs))
    ? Math.max(0, Number(options.audioGraceMs)) : AUDIO_PAIR_GRACE_MS;
  const results = [];
  let finished = false;
  let aborted = false;
  let loserTimer = null;
  let audioTimer = null;
  const pending = new Set(selected.map((_, idx) => idx));
  const pendingAudio = () => {
    for (const idx of pending) {
      if (isAudioOnlyResult(selected[idx])) return true;
    }
    return false;
  };
  const abortAudio = () => {
    try { audioController.abort(); } catch { /* already aborted */ }
  };
  const abortLosers = () => {
    if (aborted) return;
    aborted = true;
    try { controller.abort(); } catch { /* already aborted */ }
    if (!pendingAudio()) return;
    if (audioGraceMs === 0 || (bestVerified && bestVerified.candidate && bestVerified.candidate.audioUrl && !options.preferredAudioLang)) {
      abortAudio();
      return;
    }
    audioTimer = setTimeout(abortAudio, audioGraceMs);
  };
  let bestVerified = null;
  const pickBetter = (a, b) => {
    if (!a) return b;
    const scoreA = Number(a.candidate && a.candidate.staticScore) || 0;
    const scoreB = Number(b.candidate && b.candidate.staticScore) || 0;
    return scoreB > scoreA + 15 ? b : a;
  };
  const hasHigherPendingCandidate = (winnerResult) => {
    const winnerScore = Number(winnerResult && winnerResult.candidate && winnerResult.candidate.staticScore) || 0;
    for (const idx of pending) {
      const candidate = selected[idx];
      if (!candidate || isAudioOnlyResult(candidate)) continue;
      if ((Number(candidate.staticScore) || 0) > winnerScore + 15) return true;
    }
    return false;
  };
  const noteResult = (idx, result) => {
    pending.delete(idx);
    // Split audio probes are verified for pairing only and must never abort
    // a slower video candidate or steal the race winner slot.
    if (result && result.ok && !isAudioOnlyResult(result)) {
      bestVerified = pickBetter(bestVerified, result);
    }
    if (!bestVerified || aborted) return;
    const grace = Number.isFinite(Number(options.scoreGraceMs))
      ? Math.max(0, Number(options.scoreGraceMs)) : SCORE_GRACE_MS;
    // Independent split playlists can be the entire ladder. Give a second
    // video its existing score grace to finish verifying before cancelling.
    const waitingForMirror = bestVerified.candidate?.kind === "hls-video-only" &&
      !results.some((other) => other !== bestVerified && other.ok && !isAudioOnlyResult(other)) &&
      [...pending].some((index) => selected[index].kind === "hls-video-only");
    if (grace === 0 || (!waitingForMirror && !hasHigherPendingCandidate(bestVerified))) {
      if (loserTimer) {
        clearTimeout(loserTimer);
        loserTimer = null;
      }
      abortLosers();
      return;
    }
    if (!loserTimer) {
      // The grace window is still pending work; it is always cleared below.
      loserTimer = setTimeout(abortLosers, grace);
    }
  };
  // The two abort domains must not share a fetch. Within one domain a
  // common signed variant and its media proof are a single in-flight read.
  const reads = new Map([[controller.signal, new Map()], [audioController.signal, new Map()]]);
  const tasks = selected.map((candidate, idx) => {
    const signal = isAudioOnlyResult(candidate) ? audioController.signal : controller.signal;
    return Promise.resolve()
      .then(() => verifyCandidate(candidate, { ...options, signal, reads: reads.get(signal) }))
      .then((result) => {
        const normalized = {
          ...result,
          candidate: (result && result.candidate) || candidate,
          completedAt: (result && result.completedAt) || Date.now(),
        };
        if (finished) return normalized;
        results.push(normalized);
        noteResult(idx, normalized);
        return normalized;
      })
      .catch(() => {
        // A rejecting probe must never reject the race (unhandled rejection).
        const failed = { candidate, ok: false, reason: "probe failed", elapsedMs: Date.now() - startedAt, completedAt: Date.now() };
        if (finished) return failed;
        results.push(failed);
        noteResult(idx, failed);
        return failed;
      });
  });
  const allDone = Promise.allSettled(tasks);
  const budget = Number(options.raceBudgetMs);
  if (Number.isFinite(budget) && budget > 0) {
    let timer;
    // Ref'd: the deadline may be the only settler when every probe hangs
    // handle-less; cleared in the finally below once the race settles.
    const deadline = new Promise((resolve) => {
      timer = setTimeout(() => { abortLosers(); resolve(); }, Math.max(1, budget));
    });
    try { await Promise.race([allDone, deadline]); } finally { clearTimeout(timer); }
  } else {
    await allDone;
  }
  finished = true;
  if (loserTimer) clearTimeout(loserTimer);
  if (audioTimer) clearTimeout(audioTimer);
  // Release any audio probe that outlived the race so no timer keeps it live.
  abortAudio();
  const valid = results.filter((result) => result.ok && !isAudioOnlyResult(result)).sort((a, b) =>
    a.completedAt - b.completedAt ||
    (Number(b.candidate.staticScore) || 0) - (Number(a.candidate.staticScore) || 0) ||
    compareStrings(String(a.candidate.url), String(b.candidate.url))
  );
  if (valid.length === 0) return { winner: null, results, elapsedMs: Date.now() - startedAt };
  const first = valid[0];
  const grace = Number.isFinite(Number(options.scoreGraceMs))
    ? Math.max(0, Number(options.scoreGraceMs)) : SCORE_GRACE_MS;
  const graceEnd = first.completedAt + grace;
  const contenders = valid.filter((result) => result.completedAt <= graceEnd);
  const winner = contenders.reduce(pickBetter, first);
  return { winner, results, elapsedMs: Date.now() - startedAt };
}

module.exports = { raceProbes, isAudioOnlyResult, SCORE_GRACE_MS };
