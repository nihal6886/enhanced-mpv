"use strict";

const { isSafeUrl, headerFields } = require("./sanitizer");

function headerObject(headers) {
  return Object.fromEntries(headerFields({ headers: headers || {} }).map((line) => {
    const i = line.indexOf(":");
    return [line.slice(0, i), line.slice(i + 1).trim()];
  }));
}

function sameHeaders(left, right) {
  const normalize = (value) => Object.entries(value || {})
    .map(([key, item]) => [key.toLowerCase(), String(item)])
    .sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify(normalize(left)) === JSON.stringify(normalize(right));
}

async function prepareCandidateStreams(candidate, relays) {
  if (!candidate || !isSafeUrl(candidate.url)) throw new Error("unsafe video URL");
  const prepared = { ...candidate, playUrl: candidate.url, playAudioUrl: "", isMasterRelay: false };
  if (!candidate.audioUrl) return prepared;
  if (!isSafeUrl(candidate.audioUrl)) throw new Error("unsafe audio URL");
  const videoHls = /\.m3u8(?:$|[?#])/i.test(candidate.url);
  const audioHls = /\.m3u8(?:$|[?#])/i.test(candidate.audioUrl);
  const videoHeaders = headerObject(candidate.videoHeaders || candidate.headers);
  const audioHeaders = headerObject(candidate.audioHeaders);
  if (videoHls && audioHls && !sameHeaders(videoHeaders, audioHeaders)) {
    if (!relays || typeof relays.master !== "function") throw new Error("master relay unavailable");
    prepared.playUrl = await relays.master(candidate.url, videoHeaders, candidate.audioUrl, audioHeaders);
    prepared.isMasterRelay = true;
    return prepared;
  }
  if (audioHls && !sameHeaders(videoHeaders, audioHeaders)) {
    if (!relays || typeof relays.single !== "function") throw new Error("audio relay unavailable");
    prepared.playAudioUrl = await relays.single(candidate.audioUrl, audioHeaders);
  } else {
    prepared.playAudioUrl = candidate.audioUrl;
  }
  return prepared;
}

module.exports = { headerObject, sameHeaders, prepareCandidateStreams };
