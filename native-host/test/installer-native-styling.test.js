"use strict";

// WizardStyle=modern dynamic opts Inno Setup into native Windows Dark/Light
// Mode colors. Any BackColor or [Colors] override breaks that, so this locks
// the invariant against reintroduction.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

test("installer scripts keep native Inno styling", () => {
  for (const f of ["installer/setup.iss", "installer/enhanced-mpv.iss"]) {
    const src = fs.readFileSync(path.join(__dirname, "../../", f), "utf8");
    assert.doesNotMatch(src, /WizardForm\.[A-Za-z]+\.BackColor\s*:=/, `${f}: custom wizard colors break Windows dark mode`);
    assert.doesNotMatch(src, /^\s*Color[A-Za-z]+\s*=/m, `${f}: [Colors] overrides removed for native styling`);
    assert.doesNotMatch(src, /BackColor/, `${f}: no BackColor anywhere`);
    assert.doesNotMatch(src, /ColorScriptText/, `${f}: no ColorScriptText`);
    assert.match(src, /WizardStyle=modern/);
  }
});
