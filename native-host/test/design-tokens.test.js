"use strict";

const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const assert = require("node:assert/strict");
const { buildTokens, assBgr, expectedOutputs } = require("../../scripts/build-tokens");

test("generated design token files match shared source", () => {
  assert.doesNotThrow(() => buildTokens(true));
});

test("shared tokens use high-contrast Paper & Ink editorial palette", () => {
  const tokens = JSON.parse(
    fs.readFileSync(path.resolve(__dirname, "../../shared/tokens.json"), "utf8"),
  );
  assert.equal(tokens.colors.canvas, "#EFF3F3");
  assert.equal(tokens.colors.surfaceElevated, "#FFFFFF");
  assert.equal(tokens.colors.surfaceHover, "#E3E7E6");
  assert.equal(tokens.colors.text, "#141514");
  assert.equal(tokens.colors.textSecondary, "#555956");
  assert.equal(tokens.colors.muted, "#676D69");
  assert.equal(tokens.colors.dim, "#AFB2AF");
  assert.equal(tokens.colors.border, "#CDD2D0");
  assert.equal(tokens.colors.outline, "#141514");
  assert.equal(tokens.colors.danger, "#EB4C42");
  assert.equal(tokens.colors.stickerLime, "#B6E548");
  assert.equal(tokens.colors.stickerCyan, "#56CBEF");
  assert.equal(tokens.colors.stickerCoral, "#EB4C42");
  assert.equal(tokens.colors.stickerYellow, "#F6D649");
  assert.equal(tokens.colors.stickerPink, "#F478B8");
  assert.equal(tokens.colors.stickerCream, "#F5EEDB");
  assert.equal(tokens.colors.bgCanvas, "#EFF3F3");
  assert.equal(tokens.colors.bgCard, "#FFFFFF");
  assert.equal(tokens.colors.inkPrimary, "#141514");
  assert.equal(tokens.colors.chromeSeparator, "#000000");
  assert.equal(tokens.strokeWidth.chromeSeparator, 1);
});

test("chrome separator token is emitted by every generated consumer", () => {
  const outputs = expectedOutputs();
  for (const [file, content] of outputs) {
    if (file.endsWith(".lua")) {
      assert.match(content, /chromeSeparator = "000000"/, file + " must expose the ASS separator color");
      assert.match(content, /chromeSeparator = 1/, file + " must expose the separator stroke width");
    } else if (file.endsWith("setup.iss")) {
      assert.match(content, /#define EmpvChromeSeparator "\$000000"/, file + " must expose the separator color");
      assert.match(content, /#define EmpvStrokeChromeSeparator 1/, file + " must expose the separator width");
    } else {
      assert.match(content, /--empv-chrome-separator: #000000;/, file + " must expose the separator color");
      assert.match(content, /--empv-stroke-chrome-separator: 1px;/, file + " must expose the separator width");
    }
  }
});

test("CSS RGB colors convert to ASS BGR colors", () => {
  assert.equal(assBgr("#EFF3F3"), "F3F3EF");
  assert.equal(assBgr("#B6E548"), "48E5B6");
  assert.equal(assBgr("#56CBEF"), "EFCB56");
  assert.equal(assBgr("#EB4C42"), "424CEB");
});

test("extension and onboarding CSS use ink/paper tokens outside the generated root", () => {
  const files = [
    "browser-extension/theme.css",
    "browser-extension/popup.html",
    "browser-extension/options.html",
    "installer/onboarding/index.html",
  ];
  const literal = /#(?:FFFFFF|141514|0D1117)\b/i;
  for (const file of files) {
    const source = fs.readFileSync(path.resolve(__dirname, "../..", file), "utf8");
    const body = source.replace(/:root\s*\{[^}]*\}/s, "");
    assert.doesNotMatch(body, literal, file + " must reference ink/paper tokens");
  }
});

test("popup and menu text meet AA on their status and row backgrounds", () => {
  const { colors } = require("../../shared/tokens.json");
  const luminance = (hex) => hex.slice(1).match(/../g).reduce((sum, pair, i) => {
    const c = parseInt(pair, 16) / 255;
    return sum + [0.2126, 0.7152, 0.0722][i] * (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  }, 0);
  for (const [ink, paper] of [["muted", "canvas"], ["text", "canvas"], ["textSecondary", "surfaceHover"],
    ["text", "surfaceHover"], ["text", "danger"]]) {
    assert.ok((luminance(colors[paper]) + 0.05) / (luminance(colors[ink]) + 0.05) >= 4.5, ink + " on " + paper);
  }
});

test("onboarding copy is an independent native button with keyboard focus styling", () => {
  const html = fs.readFileSync(path.resolve(__dirname, "../../installer/onboarding/index.html"), "utf8");
  assert.ok(/<button\b[^>]*id="ext-path"/.test(html));
  assert.ok(!/<label\b(?:(?!<\/label>)[\s\S])*id="ext-path"/.test(html));
  assert.ok(html.includes("button:focus-visible"));
});

test("player menu clips track text to the row bounds", () => {
  const lua = fs.readFileSync(path.resolve(__dirname, "../../mpv-config/scripts/player-menus.lua"), "utf8");
  assert.ok(lua.includes("clip(%d,%d,%d,%d)"));
});
