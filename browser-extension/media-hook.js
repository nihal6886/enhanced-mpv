"use strict";

// MAIN-world media registry (document_start, every frame). Records every
// HTMLMediaElement the page plays — including players inside closed Shadow
// DOMs that querySelectorAll can never reach — so the isolated content script
// and popup can read { currentTime, duration, paused } and pause the real
// player. Content scripts talk to it over a synchronous DOM CustomEvent
// channel carrying JSON strings (objects do not cross JS worlds).
(() => {
  const FLAG = "__enhancedMpvMediaHook";
  if (window[FLAG]) return;
  try {
    Object.defineProperty(window, FLAG, { value: true });
  } catch {
    return;
  }

  const REQ = "__empv_media_req";
  const RES = "__empv_media_res";
  const MEDIA = "__empv_media_observed";
  const MEDIA_EVENTS = ["play", "playing", "timeupdate", "loadedmetadata", "durationchange"];
  const seen = new WeakSet();
  const refs = [];
  const ids = new WeakMap();
  const lastActive = new WeakMap();
  let nextId = 1;
  const observedUrls = new Map();

  const canWeakRef = typeof WeakRef === "function";

  function register(el) {
    if (!(el instanceof HTMLMediaElement)) return;
    lastActive.set(el, Date.now());
    if (seen.has(el)) return;
    seen.add(el);
    ids.set(el, nextId++);
    refs.push(canWeakRef ? new WeakRef(el) : { deref: () => el });
  }

  function onMediaEvent(event) {
    register(event.target);
  }

  function listen(root) {
    for (const type of MEDIA_EVENTS) {
      try { root.addEventListener(type, onMediaEvent, true); } catch { /* ignore */ }
    }
  }

  listen(document);

  const proto = HTMLMediaElement.prototype;
  const nativePlay = proto.play;
  proto.play = function play(...args) {
    register(this);
    return nativePlay.apply(this, args);
  };

  const nativeLoad = proto.load;
  proto.load = function load() {
    register(this);
    return nativeLoad.apply(this, arguments);
  };

  const nativeSrcDescriptor = Object.getOwnPropertyDescriptor(proto, "src") ||
    Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "src");
  if (nativeSrcDescriptor && nativeSrcDescriptor.set) {
    const nativeSrcSet = nativeSrcDescriptor.set;
    Object.defineProperty(proto, "src", {
      set(value) {
        register(this);
        nativeSrcSet.call(this, value);
      },
      get: nativeSrcDescriptor.get,
      configurable: true,
      enumerable: true,
    });
  }

  // Media events are not composed, so they never leave a (closed) shadow
  // root. Listen inside every shadow root as it is created.
  const nativeAttachShadow = Element.prototype.attachShadow;
  if (typeof nativeAttachShadow === "function") {
    Element.prototype.attachShadow = function attachShadow(...args) {
      const root = nativeAttachShadow.apply(this, args);
      listen(root);
      return root;
    };
  }

  function live() {
    const out = [];
    for (let i = refs.length - 1; i >= 0; i--) {
      const el = refs[i].deref();
      if (!el || !el.isConnected) {
        if (!el) refs.splice(i, 1);
        continue;
      }
      out.push(el);
    }
    return out;
  }

  function describe(el) {
    let area = 0;
    try {
      const r = el.getBoundingClientRect();
      area = Math.max(0, r.width) * Math.max(0, r.height);
    } catch {
      area = 0;
    }
    let src = "";
    try { src = el.currentSrc || el.src || ""; } catch { src = ""; }
    const duration = Number(el.duration);
    let visibleRatio = 0;
    try {
      const r = el.getBoundingClientRect();
      const total = Math.max(0, r.width) * Math.max(0, r.height);
      const width = Math.max(0, Math.min(r.right, innerWidth) - Math.max(r.left, 0));
      const height = Math.max(0, Math.min(r.bottom, innerHeight) - Math.max(r.top, 0));
      visibleRatio = total > 0 ? (width * height) / total : 0;
    } catch { /* ignore */ }
    let subLang = "";
    try { subLang = [...(el.textTracks || [])].find((track) => track.mode === "showing")?.language || ""; } catch { /* ignore */ }
    return {
      hookId: ids.get(el),
      src,
      currentTime: Number(el.currentTime) || 0,
      duration: Number.isFinite(duration) ? duration : 0,
      paused: Boolean(el.paused),
      ended: Boolean(el.ended),
      readyState: Number(el.readyState) || 0,
      isVideo: el instanceof HTMLVideoElement,
      area,
      visibleRatio,
      muted: Boolean(el.muted),
      playbackRate: Number(el.playbackRate) || 1,
      videoWidth: Number(el.videoWidth) || 0,
      videoHeight: Number(el.videoHeight) || 0,
      decodedBytes: Number(el.webkitVideoDecodedByteCount) || 0,
      subLang,
      lastActive: lastActive.get(el) || 0,
    };
  }

  const MAX_MANIFEST_BYTES = 262144;
  const observedBodies = new Set();

  function mediaLookingUrl(value) {
    const url = String(value || "");
    return /\.(?:m3u8|mpd|mp4|webm|mkv|mov|m4a|aac|vtt|srt|ass|ts|m4s)(?:$|[?#])/i.test(url) ||
      /[?&](?:format|type)=m3u8\b/i.test(url);
  }

  function manifestLookingUrl(value) {
    const url = String(value || "");
    return /\.(?:m3u8|mpd)(?:$|[?#])/i.test(url) || /[?&](?:format|type)=m3u8\b/i.test(url);
  }

  function looksLikeManifestText(text) {
    if (typeof text !== "string" || !text.length || text.length > MAX_MANIFEST_BYTES) return false;
    const head = text.replace(/^\uFEFF/, "").trimStart();
    return /^#EXTM3U/i.test(head) || /^<MPD\b/i.test(head);
  }

  function observeMedia(url, kind, manifestBody) {
    const value = String(url || "");
    const hasBody = looksLikeManifestText(manifestBody);
    if (!value || (!hasBody && kind !== "mse" && !mediaLookingUrl(value))) return;
    if (hasBody) {
      if (observedBodies.has(value)) return;
      if (observedBodies.size >= 100) observedBodies.clear();
      observedBodies.add(value);
      try {
        document.dispatchEvent(new CustomEvent(MEDIA, {
          detail: JSON.stringify({ url: value, kind, manifestBody }),
        }));
      } catch { /* ignore */ }
      return;
    }
    const now = Date.now();
    const last = observedUrls.get(value) || 0;
    if (now - last < 2000) return;
    if (observedUrls.size >= 200 && !observedUrls.has(value)) observedUrls.clear();
    observedUrls.set(value, now);
    try { document.dispatchEvent(new CustomEvent(MEDIA, { detail: JSON.stringify({ url: value, kind }) })); } catch { /* ignore */ }
  }

  const nativeFetch = window.fetch;
  if (typeof nativeFetch === "function") {
    window.fetch = function fetch(input, init) {
      const url = typeof input === "string" ? input : input && input.url;
      observeMedia(url, "fetch");
      const pending = nativeFetch.call(this, input, init);
      try {
        if (pending && typeof pending.then === "function") {
          pending.then((res) => {
            if (!res || !res.ok || typeof res.clone !== "function") return;
            const resUrl = res.url || url || "";
            const ct = String((res.headers && res.headers.get && res.headers.get("content-type")) || "");
            if (!manifestLookingUrl(resUrl) && !/mpegurl|dash\+xml/i.test(ct)) return;
            res.clone().text().then((text) => {
              if (looksLikeManifestText(text)) observeMedia(resUrl, "fetch", text);
            }).catch(() => {});
          }).catch(() => {});
        }
      } catch { /* ignore */ }
      return pending;
    };
  }

  const nativeOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function open(method, url, ...rest) {
    this.__empvUrl = typeof url === "string" ? url : String(url || "");
    observeMedia(this.__empvUrl, "xhr");
    return nativeOpen.call(this, method, url, ...rest);
  };

  const nativeSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function send(...args) {
    if (!this.__empvHookedLoad) {
      this.__empvHookedLoad = true;
      this.addEventListener("load", () => {
        try {
          if (this.status < 200 || this.status >= 300) return;
          if (this.responseType && this.responseType !== "text") return;
          const text = this.responseText;
          if (!looksLikeManifestText(text)) return;
          const resUrl = this.responseURL || this.__empvUrl || "";
          const ct = String(this.getResponseHeader("content-type") || "");
          if (!manifestLookingUrl(resUrl) && !/mpegurl|dash\+xml/i.test(ct)) return;
          observeMedia(resUrl, "xhr", text);
        } catch { /* ignore */ }
      });
    }
    return nativeSend.apply(this, args);
  };

  const mediaSourceIdentities = new WeakMap();
  const sourceIdentity = (source) => {
    if (!mediaSourceIdentities.has(source)) mediaSourceIdentities.set(source, new Set());
    return mediaSourceIdentities.get(source);
  };
  if (typeof MediaSource !== "undefined") {
    try {
      const nativeCreateObjectURL = URL.createObjectURL;
      URL.createObjectURL = function createObjectURL(value) {
        const url = nativeCreateObjectURL.call(this, value);
        if (value instanceof MediaSource) {
          const urls = sourceIdentity(value);
          if (urls.size >= 16) urls.delete(urls.values().next().value);
          urls.add(url);
          observeMedia(location.href, "mse");
        }
        return url;
      };
    } catch { /* URL.createObjectURL may be non-writable */ }
  }

  // MSE fallback capture: the init segment of every SourceBuffer is kept (it is
  // the only way mpv can decode the stream at all), while media chunks are only
  // copied out when a relay is armed. Idle pages therefore pay nothing.
  const MSE_CHUNK_EVENT = "__empv_mse_chunk";
  const MSE_SLICE_BYTES = 256 * 1024;
  const MSE_MAX_APPEND_BYTES = 8 * 1024 * 1024;
  const sourceBufferMeta = new WeakMap();
  const mseTracks = [];
  let mseRelayActive = false;
  let relayTracks = new Set();
  let relayOffset = null;
  let relayAttemptId = null;
  const appendSeqByKind = { video: 0, audio: 0 };
  let pendingSlices = 0;
  document.addEventListener("__empv_mse_credit", (event) => {
    try {
      JSON.parse(String(event.detail || "{}"));
      pendingSlices = Math.max(0, pendingSlices - 1);
    } catch { /* malformed credit */ }
  });

  function concatBytes(a, b) {
    if (!a || !a.length) return b;
    if (!b || !b.length) return a;
    const out = new Uint8Array(a.length + b.length);
    out.set(a, 0);
    out.set(b, a.length);
    return out;
  }

  function parseMp4Boxes(bytes) {
    const boxes = [];
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let off = 0;
    while (off < bytes.length) {
      if (bytes.length - off < 8) break;
      const size32 = view.getUint32(off);
      const type = String.fromCharCode(bytes[off + 4], bytes[off + 5], bytes[off + 6], bytes[off + 7]);
      let header = 8;
      let size = size32;
      if (size32 === 1) {
        if (bytes.length - off < 16) break;
        const big = view.getBigUint64(off + 8);
        if (big > 9007199254740991n) return { boxes, consumed: off, unknown: true };
        size = Number(big);
        header = 16;
      } else if (size32 === 0) {
        return { boxes, consumed: off, unknown: true };
      }
      if (size < header || off + size > bytes.length) break;
      boxes.push({ type, start: off, end: off + size });
      off += size;
    }
    return { boxes, consumed: off, unknown: false };
  }

  function readWebmHeader(bytes, off) {
    if (off >= bytes.length) return null;
    const first = bytes[off];
    if (!first) return null;
    let len = 1;
    let mask = 0x80;
    while (len <= 8 && !(first & mask)) { len++; mask >>= 1; }
    if (len > 8 || off + len > bytes.length) return null;
    let id = 0;
    for (let i = 0; i < len; i++) id = id * 256 + bytes[off + i];
    const sizeOff = off + len;
    if (sizeOff >= bytes.length) return null;
    const firstSize = bytes[sizeOff];
    if (!firstSize) return null;
    let slen = 1;
    let smask = 0x80;
    while (slen <= 8 && !(firstSize & smask)) { slen++; smask >>= 1; }
    if (slen > 8 || sizeOff + slen > bytes.length) return null;
    let size = firstSize & ((1 << (8 - slen)) - 1);
    for (let i = 1; i < slen; i++) size = size * 256 + bytes[sizeOff + i];
    const unknown = size === Math.pow(2, 7 * slen) - 1;
    return { id, size, headerLen: len + slen, unknown };
  }

  function parseWebmElements(bytes) {
    const elements = [];
    let unknown = false;
    function walk(start, end) {
      let p = start;
      while (p < end) {
        const head = readWebmHeader(bytes, p);
        if (!head) break;
        if (head.unknown) { unknown = true; break; }
        const elemEnd = p + head.headerLen + head.size;
        if (elemEnd > end) break;
        elements.push({ id: head.id, start: p, end: elemEnd });
        if (head.id === 0x18538067) walk(p + head.headerLen, elemEnd);
        p = elemEnd;
      }
      return p;
    }
    walk(0, bytes.length);
    return { elements, consumed: elements.length ? elements[elements.length - 1].end : 0, unknown };
  }

  function emitSegment(info, segment) {
    if (!segment.length) return;
    if (segment.length > MSE_MAX_APPEND_BYTES) { info.relayDeclined = true; return; }
    const count = Math.ceil(segment.length / MSE_SLICE_BYTES);
    if (pendingSlices + count > 4) { info.relayDeclined = true; return; }
    const append = ++appendSeqByKind[info.kind];
    for (let index = 0; index < count; index++) {
      const slice = segment.subarray(index * MSE_SLICE_BYTES, (index + 1) * MSE_SLICE_BYTES);
      pendingSlices++;
      document.dispatchEvent(new CustomEvent(MSE_CHUNK_EVENT, {
        detail: JSON.stringify({
          kind: info.kind, attemptId: relayAttemptId, append, index, count,
          dataBase64: bytesToBase64(slice),
        }),
      }));
    }
  }

  function publishAppend(info, copy) {
    if (info.relayDeclined) return;
    if (info.sequence) { info.relayDeclined = true; return; }
    const active = mseRelayActive && relayTracks.has(info);
    const work = info.pendingBytes && info.pendingBytes.length
      ? concatBytes(info.pendingBytes, copy) : copy;
    info.pendingBytes = null;
    const looksWebm = work.length >= 4 && work[0] === 0x1a && work[1] === 0x45 && work[2] === 0xdf && work[3] === 0xa3;
    if (info.webm || looksWebm) {
      info.webm = true;
      const parsed = parseWebmElements(work);
      if (parsed.unknown) { info.relayDeclined = true; return; }
      info.pendingBytes = work.subarray(parsed.consumed);
      const cluster = parsed.elements.find((el) => el.id === 0x1f43b675);
      const tracksEl = parsed.elements.find((el) => el.id === 0x1654ae6b);
      if (tracksEl) info.sawTracks = true;
      if (!info.initComplete) {
        if (cluster && !info.sawTracks) { info.relayDeclined = true; return; }
        const cut = cluster ? cluster.start : parsed.consumed;
        info.initAccum = concatBytes(info.initAccum, work.subarray(0, cut));
        if (info.initAccum && info.initAccum.length > MSE_MAX_APPEND_BYTES) {
          info.relayDeclined = true;
          return;
        }
        if (!cluster) return;
        info.initComplete = true;
        info.initBase64 = bytesToBase64(info.initAccum);
        if (active) emitSegment(info, info.initAccum);
        info.initAccum = null;
        if (!info.relayDeclined && active) emitSegment(info, work.subarray(cluster.start, parsed.consumed));
        return;
      }
      if (active && parsed.consumed > 0) emitSegment(info, work.subarray(0, parsed.consumed));
      return;
    }
    const parsed = parseMp4Boxes(work);
    if (parsed.unknown) { info.relayDeclined = true; return; }
    info.pendingBytes = work.subarray(parsed.consumed);
    let mediaStart = -1;
    let mediaEnd = -1;
    for (const box of parsed.boxes) {
      if (!info.initComplete) {
        if (box.type === "ftyp") info.sawFtyp = true;
        if (box.type === "moof" || box.type === "mdat") { info.relayDeclined = true; return; }
        info.initAccum = concatBytes(info.initAccum, work.subarray(box.start, box.end));
        if (info.initAccum.length > MSE_MAX_APPEND_BYTES) { info.relayDeclined = true; return; }
        if (box.type === "moov" && info.sawFtyp) {
          info.initComplete = true;
          info.initBase64 = bytesToBase64(info.initAccum);
          if (active) emitSegment(info, info.initAccum);
          info.initAccum = null;
        }
      } else if (box.type === "moof" || box.type === "mdat" || box.type === "mfra") {
        if (mediaStart < 0) mediaStart = box.start;
        mediaEnd = box.end;
      }
      if (info.relayDeclined) return;
    }
    if (mediaStart >= 0 && active && !info.relayDeclined) {
      emitSegment(info, work.subarray(mediaStart, mediaEnd));
    }
  }

  function toUint8Slice(data) {
    if (!data) return null;
    if (data instanceof ArrayBuffer) return new Uint8Array(data);
    if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    return null;
  }

  function bytesToBase64(bytes) {
    let bin = "";
    const step = 0x8000;
    for (let i = 0; i < bytes.length; i += step) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
    }
    return btoa(bin);
  }

  if (typeof MediaSource !== "undefined" && typeof SourceBuffer !== "undefined") {
    const nativeAddSB = MediaSource.prototype.addSourceBuffer;
    if (typeof nativeAddSB === "function") {
      MediaSource.prototype.addSourceBuffer = function addSourceBuffer(mime) {
        const sb = nativeAddSB.call(this, mime);
        const info = {
          kind: /^audio/i.test(String(mime || "")) ? "audio" : "video",
          mime: String(mime || "video/mp4"),
          initBase64: null,
          source: sourceIdentity(this),
          offset: 0,
          sequence: false,
          sawFtyp: false,
          initComplete: false,
          initAccum: null,
          pendingBytes: null,
          relayDeclined: false,
          webm: false,
          sawTracks: false,
        };
        if (info.kind === "video") {
          for (const other of mseTracks) {
            if (other.kind === "video") { other.relayDeclined = true; info.relayDeclined = true; }
          }
        }
        sourceBufferMeta.set(sb, info);
        if (mseTracks.length < 4) mseTracks.push(info);
        return sb;
      };
    }

    const nativeAppend = SourceBuffer.prototype.appendBuffer;
    if (typeof nativeAppend === "function") {
      SourceBuffer.prototype.appendBuffer = function appendBuffer(data) {
        const info = sourceBufferMeta.get(this);
        if (info) {
          info.offset = Number(this.timestampOffset) || 0;
          info.sequence = this.mode === "sequence";
          if (mseRelayActive && relayTracks.has(info) && relayOffset !== null &&
              (info.sequence || info.offset !== relayOffset)) {
            document.dispatchEvent(new CustomEvent("__empv_mse_clock_changed"));
          }
        }
        const bytes = toUint8Slice(data);
        const copy = bytes && bytes.length ? bytes.slice() : null;
        const result = nativeAppend.call(this, data);
        if (info && copy && copy.length && !info.relayDeclined) {
          try { publishAppend(info, copy); } catch { /* publishing never breaks playback */ }
        }
        return result;
      };
    }
  }

  function normalizeHttpUrl(value) {
    const s = String(value || "").trim();
    return /^https?:\/\//i.test(s) ? s : "";
  }

  function normalizeSubtitleUrl(value) {
    const s = String(value || "").trim();
    return /^https?:\/\//i.test(s) || /^blob:https?:\/\//i.test(s) ? s : "";
  }

  const trackedPlayers = new Set();
  const subtitlePlayerCleanups = new Map();
  let subtitleWatchActive = false;

  function signalSubtitleUpdate() {
    if (!subtitleWatchActive) return;
    try { document.dispatchEvent(new CustomEvent("__empv_subtitle_update")); } catch { /* ignore */ }
  }

  function listenPlayerSubtitleEvents(inst) {
    if (!subtitleWatchActive || !inst || typeof inst !== "object" || subtitlePlayerCleanups.has(inst)) return;
    const cleanups = [];
    const changed = () => signalSubtitleUpdate();
    const eventNames = new Set(["hlsSubtitleTracksUpdated", "hlsSubtitleTrackLoaded", "trackschanged", "texttrackvisibility"]);
    const hlsEvents = window.Hls && window.Hls.Events;
    if (hlsEvents && typeof hlsEvents === "object") {
      for (const [key, value] of Object.entries(hlsEvents)) {
        if (/SUBTITLE_TRACKS_UPDATED|SUBTITLE_TRACK_LOADED/.test(key) && typeof value === "string") {
          eventNames.add(value);
        }
      }
    }
    if (typeof inst.on === "function") {
      for (const name of eventNames) {
        try {
          inst.on(name, changed);
          cleanups.push(() => {
            if (typeof inst.off === "function") inst.off(name, changed);
            else if (typeof inst.removeListener === "function") inst.removeListener(name, changed);
          });
        } catch { /* this player does not support that event */ }
      }
    }
    if (typeof inst.addEventListener === "function") {
      for (const name of ["trackschanged", "texttrackvisibility", "texttrack"]) {
        try {
          inst.addEventListener(name, changed);
          cleanups.push(() => inst.removeEventListener(name, changed));
        } catch { /* Shaka and browser event targets vary by version */ }
      }
    }
    if (cleanups.length) subtitlePlayerCleanups.set(inst, cleanups);
  }

  function stopSubtitlePlayerEvents() {
    subtitleWatchActive = false;
    for (const cleanups of subtitlePlayerCleanups.values()) {
      for (const cleanup of cleanups) {
        try { cleanup(); } catch { /* player may already be destroyed */ }
      }
    }
    subtitlePlayerCleanups.clear();
  }

  function watchSubtitlePlayers() {
    const candidates = new Set(trackedPlayers);
    for (const el of live()) {
      for (const prop of ["hls", "_hls", "player", "shaka", "shakaPlayer", "dashPlayer"]) {
        try { if (el[prop]) candidates.add(el[prop]); } catch { /* page-controlled getter */ }
      }
    }
    for (const prop of ["hls", "player", "shakaPlayer", "dashPlayer"]) {
      try { if (window[prop]) candidates.add(window[prop]); } catch { /* page-controlled getter */ }
    }
    for (const inst of candidates) listenPlayerSubtitleEvents(inst);
  }

  function trackPlayerInstance(inst) {
    if (!inst || typeof inst !== "object") return;
    if (trackedPlayers.size >= 16 && !trackedPlayers.has(inst)) {
      const oldest = trackedPlayers.values().next().value;
      if (oldest !== undefined) trackedPlayers.delete(oldest);
    }
    trackedPlayers.add(inst);
    if (subtitleWatchActive) listenPlayerSubtitleEvents(inst);
  }

  function patchHlsClass(HlsCtor) {
    if (!HlsCtor || !HlsCtor.prototype || HlsCtor.prototype.__empvPatched) return;
    HlsCtor.prototype.__empvPatched = true;
    for (const method of ["loadSource", "attachMedia"]) {
      const orig = HlsCtor.prototype[method];
      if (typeof orig === "function") {
        HlsCtor.prototype[method] = function (...args) {
          trackPlayerInstance(this);
          return orig.apply(this, args);
        };
      }
    }
  }

  function patchShakaNamespace(shakaObj) {
    const Player = shakaObj && shakaObj.Player;
    if (!Player || !Player.prototype || Player.prototype.__empvPatched) return;
    Player.prototype.__empvPatched = true;
    for (const method of ["load", "attach"]) {
      const orig = Player.prototype[method];
      if (typeof orig === "function") {
        Player.prototype[method] = function (...args) {
          trackPlayerInstance(this);
          return orig.apply(this, args);
        };
      }
    }
  }

  function installGlobalClassTrap(prop, onSet) {
    try {
      if (window[prop]) onSet(window[prop]);
      const desc = Object.getOwnPropertyDescriptor(window, prop);
      if (desc && !desc.configurable) return;
      let current = window[prop];
      Object.defineProperty(window, prop, {
        configurable: true,
        enumerable: true,
        get() { return current; },
        set(val) {
          current = val;
          try { onSet(val); } catch { /* ignore */ }
        },
      });
    } catch { /* ignore non-configurable global */ }
  }

  installGlobalClassTrap("Hls", patchHlsClass);
  installGlobalClassTrap("shaka", patchShakaNamespace);

  function extractHlsGraph(inst) {
    if (!inst || !Array.isArray(inst.levels) || !inst.levels.length) return null;
    const masterUrl = normalizeHttpUrl(inst.url) ||
      normalizeHttpUrl(inst.streamController && inst.streamController.url) || "";
    const activeIdx = Number.isInteger(inst.currentLevel) && inst.currentLevel >= 0
      ? inst.currentLevel
      : (Number.isInteger(inst.loadLevel) ? inst.loadLevel : -1);
    const levels = inst.levels.slice(0, 12).map((lvl, idx) => {
      const rawUrl = Array.isArray(lvl && lvl.url) ? lvl.url[0] : (lvl && lvl.url);
      return {
        index: idx,
        url: normalizeHttpUrl(rawUrl),
        width: Number(lvl && lvl.width) || 0,
        height: Number(lvl && lvl.height) || 0,
        bitrate: Number(lvl && lvl.bitrate) || 0,
        videoCodec: String((lvl && lvl.videoCodec) || ""),
        audioCodec: String((lvl && lvl.audioCodec) || ""),
        active: idx === activeIdx,
      };
    });
    const audioIdx = Number.isInteger(inst.audioTrack) ? inst.audioTrack : -1;
    const audioTracks = Array.isArray(inst.audioTracks)
      ? inst.audioTracks.slice(0, 12).map((t, idx) => ({
          url: normalizeHttpUrl(t && t.url),
          lang: String((t && t.lang) || ""),
          name: String((t && t.name) || ""),
          groupId: String((t && t.groupId) || ""),
          active: idx === audioIdx,
        })).filter((t) => t.url)
      : [];
    const subIdx = Number.isInteger(inst.subtitleTrack) ? inst.subtitleTrack : -1;
    const subtitleTracks = Array.isArray(inst.subtitleTracks)
      ? inst.subtitleTracks.slice(0, 12).map((t, idx) => ({
          url: normalizeSubtitleUrl(t && t.url),
          lang: String((t && t.lang) || ""),
          name: String((t && t.name) || ""),
          active: idx === subIdx,
        })).filter((t) => t.url)
      : [];
    if (!masterUrl && !levels.some((l) => l.url) && !audioTracks.length) return null;
    return { engine: "hls.js", masterUrl, levels, audioTracks, subtitleTracks };
  }

  function extractShakaGraph(inst) {
    if (!inst || typeof inst.getVariantTracks !== "function") return null;
    let variants = [];
    try { variants = inst.getVariantTracks() || []; } catch { return null; }
    if (!Array.isArray(variants) || !variants.length) return null;
    const masterUrl = typeof inst.getAssetUri === "function" ? normalizeHttpUrl(inst.getAssetUri()) : "";
    const levels = variants.slice(0, 12).map((v, idx) => ({
      index: idx,
      url: "",
      width: Number(v && v.width) || 0,
      height: Number(v && v.height) || 0,
      bitrate: Number(v && v.bandwidth) || 0,
      videoCodec: String((v && v.videoCodec) || ""),
      audioCodec: String((v && v.audioCodec) || ""),
      active: Boolean(v && v.active),
    }));
    let textTracks = [];
    try {
      if (typeof inst.getTextTracks === "function") {
        textTracks = (inst.getTextTracks() || []).slice(0, 12).map((t) => ({
          url: normalizeSubtitleUrl(t && t.originalTextUri),
          lang: String((t && t.language) || ""),
          name: String((t && t.label) || ""),
          active: Boolean(t && t.active),
        })).filter((t) => t.url);
      }
    } catch { /* ignore */ }
    if (!masterUrl) return null;
    return { engine: "shaka", masterUrl, levels, audioTracks: [], subtitleTracks: textTracks };
  }

  function collectPlayerGraphs(mediaEls) {
    const candidates = new Set();
    for (const inst of trackedPlayers) candidates.add(inst);
    for (const el of (mediaEls || [])) {
      if (!el || typeof el !== "object") continue;
      for (const prop of ["hls", "_hls", "player", "shaka", "shakaPlayer", "dashPlayer"]) {
        try { if (el[prop]) candidates.add(el[prop]); } catch { /* ignore */ }
      }
    }
    for (const prop of ["hls", "player", "shakaPlayer", "dashPlayer"]) {
      try { if (window[prop]) candidates.add(window[prop]); } catch { /* ignore */ }
    }
    const graphs = [];
    const seenKeys = new Set();
    for (const obj of candidates) {
      let g = null;
      try { g = extractHlsGraph(obj) || extractShakaGraph(obj); } catch { g = null; }
      if (!g) continue;
      const key = g.engine + "|" + g.masterUrl + "|" + g.levels.length + "|" + g.audioTracks.length;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      graphs.push(g);
    }
    return graphs;
  }

  function respond(payload) {
    document.dispatchEvent(new CustomEvent(RES, { detail: JSON.stringify(payload) }));
  }

  document.addEventListener(REQ, (event) => {
    let req;
    try { req = JSON.parse(String(event.detail || "{}")); } catch { return; }
    const media = live();
    if (req.op === "lateSubsStart") {
      subtitleWatchActive = true;
      watchSubtitlePlayers();
      respond({ id: req.id, ok: true });
      return;
    }
    if (req.op === "lateSubsStop") {
      stopSubtitlePlayerEvents();
      respond({ id: req.id, ok: true });
      return;
    }
    if (req.op === "state") {
      respond({ id: req.id, media: media.map(describe), playerGraphs: collectPlayerGraphs(media) });
      return;
    }
    if (req.op === "playerGraphs") {
      respond({ id: req.id, playerGraphs: collectPlayerGraphs(media) });
      return;
    }
    if (req.op === "mseStart") {
      relayAttemptId = typeof req.attemptId === "string" ? req.attemptId : null;
      const hasDrm = media.some((el) => Boolean(el && el.mediaKeys));
      const tracks = mseTracks.filter((track) => track.initBase64 && !track.relayDeclined && (!req.src || track.source.has(req.src)));
      const video = tracks.filter((track) => track.kind === "video");
      const timeline = !req.src || (video.length === 1 && tracks.every((track) =>
        !track.sequence && track.offset === video[0].offset));
      mseRelayActive = !hasDrm && timeline && tracks.length > 0;
      relayTracks = new Set(mseRelayActive ? tracks : []);
      relayOffset = req.src && video.length === 1 ? video[0].offset : null;
      respond({
        id: req.id, ok: mseRelayActive, hasDrm,
        offset: video[0]?.offset || 0,
        tracks: [...relayTracks].map(({ kind, mime, initBase64 }) => ({ kind, mime, initBase64 })),
      });
      return;
    }
    if (req.op === "mseStop") {
      if (relayAttemptId && req.attemptId !== relayAttemptId) {
        respond({ id: req.id, ok: false });
        return;
      }
      mseRelayActive = false;
      relayTracks.clear();
      relayAttemptId = null;
      respond({ id: req.id, ok: true });
      return;
    }
    if (req.op === "pause") {
      // keepSrc is the live MSE relay feeder: pausing it would stop the bytes mpv
      // is reading, so a tab-wide quiet leaves exactly that element playing.
      const keepSrc = String(req.keepSrc || "");
      let paused = 0;
      for (const el of media) {
        if (req.hookId != null && ids.get(el) !== req.hookId) continue;
        if (keepSrc && (el.currentSrc || el.src) === keepSrc) continue;
        try { el.pause(); paused++; } catch { /* ignore */ }
      }
      respond({ id: req.id, paused, known: media.length });
      return;
    }
  });

  // SPA route changes never emit a tab URL update, so bridge history changes to
  // the isolated world (which cannot patch page history itself). A new route may
  // belong to a different stream: drop the old page's relay state with it.
  function resetRouteState() {
    mseRelayActive = false;
    relayAttemptId = null;
    appendSeqByKind.video = 0;
    appendSeqByKind.audio = 0;
    pendingSlices = 0;
    stopSubtitlePlayerEvents();
    relayTracks.clear();
    mseTracks.length = 0;
    observedBodies.clear();
    observedUrls.clear();
  }

  for (const fn of ["pushState", "replaceState"]) {
    const orig = history[fn];
    history[fn] = function (...args) {
      const r = orig.apply(this, args);
      resetRouteState();
      dispatchEvent(new CustomEvent("empv-route", { detail: { url: location.href } }));
      return r;
    };
  }
  addEventListener("popstate", () => {
    resetRouteState();
    dispatchEvent(new CustomEvent("empv-route", { detail: { url: location.href } }));
  });
  addEventListener("hashchange", () => {
    resetRouteState();
    dispatchEvent(new CustomEvent("empv-route", { detail: { url: location.href } }));
  });
})();
