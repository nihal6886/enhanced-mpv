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

  if (typeof MediaSource !== "undefined") {
    try {
      const nativeCreateObjectURL = URL.createObjectURL;
      URL.createObjectURL = function createObjectURL(value) {
        if (value instanceof MediaSource) observeMedia(location.href, "mse");
        return nativeCreateObjectURL.call(this, value);
      };
    } catch { /* URL.createObjectURL may be non-writable */ }
  }

  function respond(payload) {
    document.dispatchEvent(new CustomEvent(RES, { detail: JSON.stringify(payload) }));
  }

  document.addEventListener(REQ, (event) => {
    let req;
    try { req = JSON.parse(String(event.detail || "{}")); } catch { return; }
    const media = live();
    if (req.op === "state") {
      respond({ id: req.id, media: media.map(describe) });
      return;
    }
    if (req.op === "pause") {
      let paused = 0;
      for (const el of media) {
        if (req.hookId != null && ids.get(el) !== req.hookId) continue;
        try { el.pause(); paused++; } catch { /* ignore */ }
      }
      respond({ id: req.id, paused });
    }
  });

  // SPA route changes never emit a tab URL update, so bridge history changes to
  // the isolated world (which cannot patch page history itself).
  for (const fn of ["pushState", "replaceState"]) {
    const orig = history[fn];
    history[fn] = function (...args) { const r = orig.apply(this, args);
      dispatchEvent(new CustomEvent("empv-route", { detail: { url: location.href } })); return r; };
  }
  addEventListener("popstate", () => dispatchEvent(new CustomEvent("empv-route", { detail: { url: location.href } })));
  addEventListener("hashchange", () => dispatchEvent(new CustomEvent("empv-route", { detail: { url: location.href } })));
})();
