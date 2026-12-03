"use strict";

(() => {
  if (window.top !== window.self) return;
  if (globalThis.__empvPopoverInstalled) return;
  globalThis.__empvPopoverInstalled = true;

  const HOST_ID = "enhanced-mpv-popover-host";
  const CLOSE_TRANSITION_MS = 150;

  let host = null;
  let card = null;
  let iframe = null;
  let isOpen = false;
  let removeTimer = null;

  function ensurePopover() {
    if (host && card && iframe) return;

    // A host left behind by an orphaned pre-reload content script still owns a
    // closed shadow root, so it can never be reused: start from a clean node.
    for (const stale of document.querySelectorAll("#" + HOST_ID)) stale.remove();
    host = document.createElement("div");
    host.id = HOST_ID;

    const shadow = host.attachShadow({ mode: "closed" });

    const style = document.createElement("style");
    style.textContent = [
      ":host {",
      "  all: initial;",
      "  position: fixed;",
      "  top: 12px;",
      "  right: 16px;",
      "  z-index: 2147483647;",
      "  margin: 0;",
      "  padding: 0;",
      "  border: 0;",
      "  background: transparent;",
      "  pointer-events: none;",
      "}",
      ".empv-popover-card {",
      "  box-sizing: border-box;",
      "  position: relative;",
      "  width: 404px;",
      "  height: 576px;",
      "  max-width: calc(100vw - 32px);",
      "  max-height: calc(100vh - 24px);",
      "  border-radius: 16px;",
      "  border: 2px solid #141514;",
      "  box-shadow: 4px 4px 0 #141514;",
      "  overflow: hidden;",
      "  background: transparent;",
      "  opacity: 0;",
      "  transform: translateY(-6px) scale(0.97);",
      "  transform-origin: top right;",
      "  transition: opacity 140ms cubic-bezier(0.22, 1, 0.36, 1),",
      "    transform 140ms cubic-bezier(0.22, 1, 0.36, 1);",
      "  pointer-events: none;",
      "}",
      ".empv-popover-card.is-open {",
      "  opacity: 1;",
      "  transform: translateY(0) scale(1);",
      "  pointer-events: auto;",
      "}",
      ".empv-popover-frame {",
      "  width: 100%;",
      "  height: 100%;",
      "  border: 0;",
      "  display: block;",
      "  border-radius: 14px;",
      "  background: #EFF3F3;",
      "}",
    ].join("\n");

    card = document.createElement("div");
    card.className = "empv-popover-card";

    iframe = document.createElement("iframe");
    iframe.className = "empv-popover-frame";
    iframe.title = "Enhanced MPV";
    iframe.allow = "clipboard-write";

    card.appendChild(iframe);
    shadow.appendChild(style);
    shadow.appendChild(card);
  }

  function onOutsidePointerDown(event) {
    if (!isOpen) return;
    if (host && event.target === host) return;
    closePopover();
  }

  function onKeyDown(event) {
    if (!isOpen) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closePopover();
    }
  }

  function onWindowMessage(event) {
    if (!isOpen || !iframe) return;
    // Only our own extension frame may close the card; the origin string is
    // unreliable for extension schemes, so match the frame window instead.
    if (event.source !== iframe.contentWindow) return;
    if (event.data && event.data.type === "enhanced-mpv:close-popover") {
      closePopover();
    }
  }

  function attachListeners() {
    window.addEventListener("pointerdown", onOutsidePointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("message", onWindowMessage);
  }

  function detachListeners() {
    window.removeEventListener("pointerdown", onOutsidePointerDown, true);
    window.removeEventListener("keydown", onKeyDown, true);
    window.removeEventListener("message", onWindowMessage);
  }

  function openPopover() {
    ensurePopover();
    if (removeTimer) {
      clearTimeout(removeTimer);
      removeTimer = null;
    }
    const mountTarget = document.documentElement || document.body;
    if (!mountTarget) return;

    iframe.src = chrome.runtime.getURL("popup.html");
    if (!host.isConnected) {
      mountTarget.appendChild(host);
    }

    isOpen = true;
    attachListeners();
    void card.offsetWidth;
    card.classList.add("is-open");
  }

  function closePopover() {
    if (!isOpen) return;
    isOpen = false;
    detachListeners();
    if (card) {
      card.classList.remove("is-open");
    }
    if (removeTimer) {
      clearTimeout(removeTimer);
    }
    removeTimer = setTimeout(() => {
      removeTimer = null;
      if (!isOpen && host && host.isConnected) {
        host.remove();
      }
      if (!isOpen && iframe) {
        iframe.src = "about:blank";
      }
    }, CLOSE_TRANSITION_MS);
  }

  function togglePopover() {
    if (isOpen) {
      closePopover();
    } else {
      openPopover();
    }
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || typeof msg.type !== "string") return false;
    if (msg.type === "toggle-popover") {
      togglePopover();
      sendResponse({ ok: true, open: isOpen });
      return false;
    }
    if (msg.type === "close-popover") {
      closePopover();
      sendResponse({ ok: true, open: false });
      return false;
    }
    return false;
  });
})();
