#!/usr/bin/env node
"use strict";

// Called by scripts/install.ps1 and scripts/install.sh after the mpv config is
// copied. Records a sha256 per installed script/script-opts file so
// native-host/doctor.js can tell an up-to-date install from a stale one.
const installed = require("../native-host/installed");

const mpvDir = process.argv[2];
if (!mpvDir) {
  process.stderr.write("usage: node scripts/install-manifest.js <mpv-config-dir>\n");
  process.exit(2);
}
const { file, manifest, written } = installed.writeManifest(mpvDir);
if (!written) {
  process.stderr.write("Could not write installed-file hashes. Check the user config directory permissions.\n");
  process.exit(1);
}
process.stdout.write("installed manifest: " + file
  + " (" + Object.keys(manifest.files).length + " files)\n");
