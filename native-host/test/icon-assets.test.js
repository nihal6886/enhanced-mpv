"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");

const { borderWidthFor } = require("../../scripts/generate-icons");

const ICO = path.join(__dirname, "..", "..", "assets", "enhanced-mpv.ico");

function icoEntries(buffer) {
  assert.equal(buffer.readUInt16LE(0), 0, "ICO reserved field must be 0");
  assert.equal(buffer.readUInt16LE(2), 1, "ICO type must be icon");
  const count = buffer.readUInt16LE(4);
  const entries = [];
  for (let i = 0; i < count; i++) {
    const base = 6 + i * 16;
    const width = buffer.readUInt8(base) || 256;
    const height = buffer.readUInt8(base + 1) || 256;
    const bytes = buffer.readUInt32LE(base + 8);
    const offset = buffer.readUInt32LE(base + 12);
    entries.push({ width, height, bytes, offset, data: buffer.subarray(offset, offset + bytes) });
  }
  return entries;
}

test("icon border weight is a 1px hairline through 64px and at most 2px at 256px", () => {
  for (const size of [16, 20, 24, 32, 48, 64]) {
    assert.equal(borderWidthFor(size), 1, size + "px icon must use a 1px border");
  }
  assert.equal(borderWidthFor(48), 1);
  assert.ok(borderWidthFor(128) <= 2, "128px icon border must not exceed 2px");
  assert.ok(borderWidthFor(256) <= 2, "256px icon border must not exceed 2px");
});

test("enhanced-mpv.ico carries every expected PNG-compressed size", () => {
  const entries = icoEntries(fs.readFileSync(ICO));
  assert.deepEqual(entries.map((entry) => entry.width), [16, 24, 32, 48, 64, 128, 256]);
  assert.deepEqual(entries.map((entry) => entry.height), [16, 24, 32, 48, 64, 128, 256]);
  for (const entry of entries) {
    assert.equal(entry.data.subarray(0, 8).toString("hex"), "89504e470d0a1a0a",
      entry.width + "px entry must be a PNG");
    const width = entry.data.readUInt32BE(16);
    const height = entry.data.readUInt32BE(20);
    assert.equal(width, entry.width, entry.width + "px PNG width must match the directory");
    assert.equal(height, entry.height, entry.height + "px PNG height must match the directory");
  }
});

test("generated icon pixels keep a single ink border pass", () => {
  const entries = icoEntries(fs.readFileSync(ICO));
  const icon = entries.find((entry) => entry.width === 48);
  assert.ok(icon, "48px icon entry must exist");
  const idatLength = icon.data.readUInt32BE(33);
  const idatStart = 41;
  const raw = zlib.inflateSync(icon.data.subarray(idatStart, idatStart + idatLength));
  const stride = 1 + icon.width * 4;
  const fieldX = Math.floor(icon.width * 0.25);
  const field = Math.floor(icon.height / 2) * stride + 1 + fieldX * 4;
  const pixel = raw.subarray(field, field + 4);
  assert.ok(pixel[3] > 0, "the badge field must be opaque");
  assert.notDeepEqual([...pixel.subarray(0, 3)], [20, 21, 20],
    "the badge field must not be covered by a second ink stroke");
  const center = Math.floor(icon.height / 2) * stride + 1 + Math.floor(icon.width / 2) * 4;
  assert.deepEqual([...raw.subarray(center, center + 3)], [20, 21, 20],
    "the play triangle stays ink");
});
