#!/usr/bin/env node
"use strict";

// native-host/config.js DEFAULTS is the only place defaults are defined.
// native-host/default-config.json is a generated copy because the installer
// writes it to ~/.enhanced-mpv/config.json without running Node's host code.
// `npm test` fails when the generated copy drifts.
const fs = require("fs");
const path = require("path");
const { DEFAULTS } = require("../native-host/config");

const target = path.join(__dirname, "..", "native-host", "default-config.json");

function render() {
  return JSON.stringify(DEFAULTS, null, 2) + "\n";
}

if (require.main === module) {
  fs.writeFileSync(target, render(), "utf8");
  process.stdout.write("wrote " + target + "\n");
}

module.exports = { render, target };
