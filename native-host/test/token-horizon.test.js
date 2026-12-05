"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { parseTokenExpiryMs, remainingHorizonMs } = require("../token-horizon");

const NOW = 1767225600000; // 2026-01-01T00:00:00Z
const NOW_SECONDS = NOW / 1000;

function jwt(payload) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return encode({ alg: "HS256", typ: "JWT" }) + "." + encode(payload) + ".signature";
}

test("reads exp in seconds and milliseconds", () => {
  assert.equal(parseTokenExpiryMs("https://cdn.test/a.m3u8?exp=" + (NOW_SECONDS + 60)), (NOW_SECONDS + 60) * 1000);
  assert.equal(parseTokenExpiryMs("https://cdn.test/a.m3u8?exp=" + (NOW + 60000)), NOW + 60000);
});

test("parameter names are case-insensitive", () => {
  assert.equal(parseTokenExpiryMs("https://cdn.test/a.m3u8?Expires=" + (NOW_SECONDS + 60), NOW),
    (NOW_SECONDS + 60) * 1000);
  assert.equal(parseTokenExpiryMs("https://cdn.test/a.m3u8?EXP=" + (NOW_SECONDS + 60), NOW),
    (NOW_SECONDS + 60) * 1000);
});

test("small e values are version ids, not expiries", () => {
  assert.equal(parseTokenExpiryMs("https://cdn.test/a.m3u8?e=3", NOW), null);
  assert.equal(parseTokenExpiryMs("https://cdn.test/a.m3u8?e=1700000000", NOW), 1700000000000);
});

test("reads Akamai hdnts exp= in query and path", () => {
  const exp = NOW_SECONDS + 120;
  assert.equal(parseTokenExpiryMs("https://cdn.test/a.m3u8?hdnts=exp=" + exp + "~acl=/*~hmac=abc", NOW),
    exp * 1000);
  assert.equal(parseTokenExpiryMs("https://cdn.test/hdnts=exp=" + exp + "~acl=/*/a.m3u8", NOW),
    exp * 1000);
});

test("reads X-Amz-Date plus X-Amz-Expires", () => {
  const url = "https://bucket.test/a.m3u8?X-Amz-Date=20260101T000000Z&X-Amz-Expires=300&X-Amz-Signature=abc";
  assert.equal(parseTokenExpiryMs(url, NOW), Date.UTC(2026, 0, 1, 0, 5, 0));
});

test("reads KEY2 epoch seconds", () => {
  const exp = NOW_SECONDS + 90;
  assert.equal(parseTokenExpiryMs("https://cdn.test/video.m3u8?KEY2=" + exp + "&KEY7=1", NOW), exp * 1000);
});

test("reads an unverified JWT exp claim from any query value", () => {
  const exp = NOW_SECONDS + 45;
  const token = jwt({ sub: "user", exp });
  assert.equal(parseTokenExpiryMs("https://cdn.test/a.m3u8?token=" + token, NOW), exp * 1000);
  assert.equal(parseTokenExpiryMs("https://cdn.test/a.m3u8?auth=" + token, NOW), exp * 1000);
});

test("returns the earliest expiry when several are present", () => {
  const early = NOW_SECONDS + 30;
  const late = NOW_SECONDS + 900;
  const url = "https://cdn.test/a.m3u8?exp=" + late + "&KEY2=" + early;
  assert.equal(parseTokenExpiryMs(url, NOW), early * 1000);
});

test("ignores non-expiry numeric params and malformed inputs", () => {
  assert.equal(parseTokenExpiryMs("https://cdn.test/a.m3u8?exp=1&bitrate=8000000&e=1700000000", NOW), 1700000000000);
  assert.equal(parseTokenExpiryMs("https://cdn.test/a.m3u8?bitrate=8000000&duration=120", NOW), null);
  assert.equal(parseTokenExpiryMs("not a url", NOW), null);
  assert.equal(parseTokenExpiryMs("file:///tmp/a.m3u8?exp=1700000000", NOW), null);
  assert.equal(parseTokenExpiryMs("", NOW), null);
});

test("remainingHorizonMs reports negative and near-expiry windows", () => {
  const exp = NOW_SECONDS + 10;
  const url = "https://cdn.test/a.m3u8?exp=" + exp;
  assert.equal(remainingHorizonMs(url, NOW), 10000);
  assert.equal(remainingHorizonMs("https://cdn.test/a.m3u8?exp=" + (NOW_SECONDS - 5), NOW), -5000);
  assert.equal(remainingHorizonMs("https://cdn.test/a.m3u8", NOW), null);
});
