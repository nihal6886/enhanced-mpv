"use strict";

// WP-26 fixture builder. `node scripts/live/bridge-fixtures.js deep` builds
// (or reuses) only the expensive deep HLS fixture in the fixture temp root
// and verifies its timeline reaches the 4227 s target. With no argument it
// builds the ordinary media set. Local generated assets only; nothing is
// written into the checkout.

const path = require("node:path");
const {
  makeMedia, makeDeepMedia, deepTimelineSeconds,
  DEEP_TARGET_SECONDS, DEFAULT_DIR,
} = require("../fixtures/make-media");

function main(argv) {
  const mode = (argv || process.argv.slice(2))[0] || "normal";
  if (mode === "deep") {
    const started = Date.now();
    const deep = makeDeepMedia({ root: DEFAULT_DIR });
    const text = require("node:fs").readFileSync(deep.deep, "utf8");
    const seconds = deepTimelineSeconds(text);
    if (!Number.isFinite(seconds) || seconds <= DEEP_TARGET_SECONDS) {
      process.stderr.write("FAIL deep timeline " + seconds + "s does not pass " + DEEP_TARGET_SECONDS + "s\n");
      process.exitCode = 1;
      return;
    }
    process.stdout.write(
      "PASS deep seconds=" + Math.round(seconds) + " target=" + DEEP_TARGET_SECONDS
      + " ms=" + (Date.now() - started) + "\n");
    return;
  }
  if (mode !== "normal") {
    process.stderr.write("usage: node scripts/live/bridge-fixtures.js [deep|normal]\n");
    process.exitCode = 1;
    return;
  }
  const mediaPath = path.join(DEFAULT_DIR, "fixture.mp4");
  const media = makeMedia({ root: DEFAULT_DIR });
  void mediaPath;
  process.stdout.write("PASS fixtures mp4 webm dash split\n");
}

if (require.main === module) {
  main();
}

module.exports = { main };
