"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { buildTokens, assBgr } = require("../../scripts/build-tokens");

test("generated design token files match shared source", () => {
  assert.doesNotThrow(() => buildTokens(true));
});

test("CSS RGB colors convert to ASS BGR colors", () => {
  assert.equal(assBgr("#34D399"), "99D334");
  assert.equal(assBgr("#10B981"), "81B910");
});
