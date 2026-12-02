"use strict";

const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const assert = require("node:assert/strict");
const { buildTokens, assBgr } = require("../../scripts/build-tokens");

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
  assert.equal(tokens.colors.danger, "#991B1B");
});

test("CSS RGB colors convert to ASS BGR colors", () => {
  assert.equal(assBgr("#EFF3F3"), "F3F3EF");
  assert.equal(assBgr("#991B1B"), "1B1B99");
});
