"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { isLoopbackHost, isAllowedExtensionOrigin, isAllowedLoopbackRequest } = require("../loopback-security");

test("loopback Host validation rejects rebinding and authority tricks", () => {
  for (const host of ["127.0.0.1:43821", "localhost", "localhost:43821", "[::1]:43821"]) {
    assert.equal(isLoopbackHost(host), true, host);
  }
  for (const host of [undefined, "", "example.com", "127.0.0.1.example.com", "127.0.0.1@evil.test", "127.0.0.2:8"]) {
    assert.equal(isLoopbackHost(host), false, String(host));
  }
});

test("Origin accepts extension schemes and rejects web/null origins", () => {
  assert.equal(isAllowedExtensionOrigin(undefined), true);
  assert.equal(isAllowedExtensionOrigin("chrome-extension://abcdefghijklmnopabcdefghijklmnop"), true);
  assert.equal(isAllowedExtensionOrigin("moz-extension://12345678-abcd-1234-abcd-1234567890ab"), true);
  for (const origin of ["", "https://example.com", "http://localhost", "null", "chrome-extension://invalid", "file:///"]) {
    assert.equal(isAllowedExtensionOrigin(origin), false, origin);
  }
});

test("request policy requires both loopback Host and approved Origin", () => {
  assert.equal(isAllowedLoopbackRequest({ headers: { host: "127.0.0.1:43821" } }), true);
  assert.equal(isAllowedLoopbackRequest({ headers: {
    host: "localhost:43821", origin: "chrome-extension://abcdefghijklmnopabcdefghijklmnop",
  } }), true);
  assert.equal(isAllowedLoopbackRequest({ headers: { host: "127.0.0.1", origin: "https://attacker.test" } }), false);
  assert.equal(isAllowedLoopbackRequest({ headers: { host: "attacker.test" } }), false);
});
