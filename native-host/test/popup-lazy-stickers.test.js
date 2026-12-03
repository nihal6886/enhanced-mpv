"use strict";

// LOAD-3: the popup must not fetch sticker PNGs while opening. Chrome fetches
// hidden <img src>, and eager CSS url() references are fetched as soon as the
// popup document loads. Stickers are now hydrated on demand from data-src and
// CSS variables.

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

test("popup.html has no eager sticker image fetches", () => {
  const html = fs.readFileSync(path.join(__dirname, "../../browser-extension/popup.html"), "utf8");
  assert.doesNotMatch(html, /url\("icons\/stickers\//, "no CSS url() sticker fetch on popup open");
  // The leading whitespace keeps data-src="..." from being treated as src="...".
  assert.doesNotMatch(html, /<img[^>]*\ssrc="icons\/stickers\//, "no <img src> sticker fetch on popup open");
});