"use strict";

const { describe, it, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { HOST_NAME, buildRegistryKeys, buildManifestPaths } = require("../index");

describe("native messaging registration", () => {
  it("builds Chromium and Firefox registry keys with Brave-Browser", () => {
    const keys = buildRegistryKeys();
    assert.deepEqual(keys.chromium, [
      "HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\" + HOST_NAME,
      "HKCU\\Software\\Chromium\\NativeMessagingHosts\\" + HOST_NAME,
      "HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\" + HOST_NAME,
      "HKCU\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts\\" + HOST_NAME,
    ]);
    assert.equal(keys.firefox, "HKCU\\Software\\Mozilla\\NativeMessagingHosts\\" + HOST_NAME);
    assert.deepEqual(keys.all, [...keys.chromium, keys.firefox]);
  });

  it("supports custom host names in buildRegistryKeys", () => {
    const keys = buildRegistryKeys("org.example.host");
    assert.ok(keys.chromium.includes("HKCU\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts\\org.example.host"));
    assert.equal(keys.firefox, "HKCU\\Software\\Mozilla\\NativeMessagingHosts\\org.example.host");
  });

  it("builds separate Chromium and Firefox manifest paths", () => {
    const paths = buildManifestPaths({
      hostName: "com.test.host",
      execDir: path.join("C:", "app"),
      userConfigDir: path.join("C:", "cfg"),
      moduleDir: path.join("C:", "repo", "native-host"),
    });
    assert.deepEqual(paths.chromium, [
      path.join("C:", "app", "manifests", "com.test.host.chrome.json"),
      path.join("C:", "app", "manifests", "chrome.json"),
      path.join("C:", "cfg", "native-messaging", "com.test.host.chrome.json"),
      path.join("C:", "cfg", "native-messaging", "chrome.json"),
      path.join("C:", "repo", "native-host", "manifests", "com.test.host.chrome.json"),
      path.join("C:", "repo", "native-host", "manifests", "chrome.json"),
    ]);
    assert.deepEqual(paths.firefox, [
      path.join("C:", "app", "manifests", "com.test.host.firefox.json"),
      path.join("C:", "app", "manifests", "firefox.json"),
      path.join("C:", "cfg", "native-messaging", "com.test.host.firefox.json"),
      path.join("C:", "cfg", "native-messaging", "firefox.json"),
      path.join("C:", "repo", "native-host", "manifests", "com.test.host.firefox.json"),
      path.join("C:", "repo", "native-host", "manifests", "firefox.json"),
    ]);
  });

  it("keeps install.ps1 registration and uninstall aligned on Brave-Browser and Firefox", () => {
    const repoRoot = path.resolve(__dirname, "..", "..");
    const installPs1 = fs.readFileSync(path.join(repoRoot, "scripts", "install.ps1"), "utf8");
    const ffTemplate = JSON.parse(
      fs.readFileSync(path.join(repoRoot, "native-host", "manifests", "firefox.json"), "utf8")
    );

    assert.ok(Array.isArray(ffTemplate.allowed_extensions) && ffTemplate.allowed_extensions.length > 0);
    assert.equal(ffTemplate.allowed_origins, undefined);

    assert.match(installPs1, /BraveSoftware\\Brave-Browser\\NativeMessagingHosts\\\$hostName/);
    assert.doesNotMatch(installPs1, /BraveSoftware\\Brave\\NativeMessagingHosts/);
    assert.match(installPs1, /function Register-NativeHost\(\[string\]\$chromeJsonPath,\s*\[string\]\$firefoxJsonPath\)/);
    assert.match(installPs1, /Register-NativeHost -chromeJsonPath \$ChromeManifest -firefoxJsonPath \$FfManifest/);
    assert.match(installPs1, /function Unregister-NativeHost[\s\S]*Get-NativeHostRegistryKeys \$HostName/);
    // Zero-config origins: deterministic local ID plus published store IDs,
    // launched through host.cmd with a bundled-node / system-node fallback.
    assert.match(installPs1, /function Get-UnpackedExtensionId/);
    assert.match(installPs1, /function New-ChromeManifestJson/);
    assert.match(installPs1, /Get-PublishedExtensionIds \(Join-Path \$Root "native-host\\manifests\\chrome\.json"\)/);
    assert.match(installPs1, /New-HostCmd \$NmDir \$IndexJs \$BundledNode \$BundledHostExe/);
    assert.match(installPs1, /New-HostExe \$NmDir \$IndexJs \$BundledNode \$BundledHostExe/);
    assert.match(installPs1, /CreateNoWindow\s*=\s*true/);
    assert.match(installPs1, /ie4uinit\.exe/);
    assert.match(installPs1, /SHChangeNotify/);
    assert.match(installPs1, /where node 2\^>nul/);
    assert.doesNotMatch(installPs1, /enhanced-mpv-host\.bat/);
  });

  after(() => {
    setTimeout(() => process.exit(0), 50).unref();
  });
});
