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
  assert.equal(tokens.colors.muted, "#8E928F");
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
