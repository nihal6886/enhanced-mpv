"use strict";

const fs = require("fs");
const path = require("path");
const zlib = require("zlib");

const ROOT = path.resolve(__dirname, "..");
const ASSETS_LUA = path.join(ROOT, "mpv-config", "scripts", "script-modules", "sticker-assets.lua");
const OUT_DIR = path.join(ROOT, "browser-extension", "icons", "stickers");

function crc32(buf) {
  let c = ~0 >>> 0;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
  }
  return (~c) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crc]);
}

/** Parse sticker metadata entries from sticker-assets.lua. */
function parseStickerManifest(luaSource) {
  const entries = [];
  const re = /\{\s*id\s*=\s*(\d+)\s*,\s*file\s*=\s*"([^"]+)"\s*,\s*w\s*=\s*(\d+)\s*,\s*h\s*=\s*(\d+)\s*,\s*stride\s*=\s*(\d+)\s*\}/g;
  let match;
  while ((match = re.exec(luaSource)) !== null) {
    entries.push({
      id: Number(match[1]),
      file: match[2],
      w: Number(match[3]),
      h: Number(match[4]),
      stride: Number(match[5]),
    });
  }
  return entries;
}

/** Encode a raw BGRA buffer into an RGBA PNG buffer. */
function bgraToPng(bgra, width, height, stride) {
  const rowBytes = width * 4;
  const raw = Buffer.alloc((rowBytes + 1) * height);
  for (let y = 0; y < height; y++) {
    const dstRow = y * (rowBytes + 1);
    raw[dstRow] = 0; // filter type None
    const srcRow = y * stride;
    for (let x = 0; x < width; x++) {
      const s = srcRow + x * 4;
      const d = dstRow + 1 + x * 4;
      raw[d] = bgra[s + 2];     // R
      raw[d + 1] = bgra[s + 1]; // G
      raw[d + 2] = bgra[s];     // B
      raw[d + 3] = bgra[s + 3]; // A
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    sig,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", zlib.deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

/** Decode all .bgra stickers into browser-extension/icons/stickers/*.png. */
function buildStickerSprites() {
  const luaSource = fs.readFileSync(ASSETS_LUA, "utf8");
  const entries = parseStickerManifest(luaSource);
  if (!entries.length) {
    throw new Error("No sticker entries found in " + ASSETS_LUA);
  }
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const generated = [];
  for (const entry of entries) {
    const srcPath = path.join(ROOT, "mpv-config", entry.file);
    const bgra = fs.readFileSync(srcPath);
    const png = bgraToPng(bgra, entry.w, entry.h, entry.stride);
    const outName = "sticker-" + String(entry.id).padStart(2, "0") + ".png";
    const outPath = path.join(OUT_DIR, outName);
    fs.writeFileSync(outPath, png);
    generated.push(outPath);
  }
  return generated;
}

if (require.main === module) {
  const files = buildStickerSprites();
  console.log("Generated " + files.length + " sticker PNGs in " + path.relative(ROOT, OUT_DIR));
}

module.exports = { buildStickerSprites, bgraToPng, parseStickerManifest };
