"use strict";

// WP-24: pure MP4 probe helpers moved out of stream-plan.js. Leaf module:
// no imports beyond Node builtins (Buffer is global), so it can never join
// an import cycle back into stream-plan, stream-relay, or index.

const PROBE_READ_CAP = 4096;         // never buffer more than 4 KB per probe

function totalBytes(headers) {
  const get = (name) => (headers && typeof headers.get === "function" ? headers.get(name) : null);
  const range = String(get("content-range") || "").match(/\/(\d+)\s*$/);
  if (range) return Number(range[1]);
  const length = Number(get("content-length"));
  return Number.isFinite(length) && length > 0 ? length : null;
}

// Minimal ISO-BMFF top-level box walk over the probe. Handles size==0 (to EOF)
// and size==1 (64-bit largesize, common for mdat). A truncated moov is
// inconclusive; a complete ftyp/moov with no mdat/moof is an initialization box.
function mp4Boxes(body) {
  const bytes = Buffer.isBuffer(body) ? body : Buffer.from(body || "");
  const found = { ftyp: false, moov: false, mdat: false, styp: false, moof: false, sidx: false, truncated: "" };
  let offset = 0;
  while (offset + 8 <= bytes.length) {
    const size = bytes.readUInt32BE(offset);
    const type = bytes.subarray(offset + 4, offset + 8).toString("ascii");
    if (!/^[\x20-\x7e]{4}$/.test(type)) break;
    if (type === "ftyp" || type === "moov" || type === "mdat" || type === "styp" || type === "moof" || type === "sidx") found[type] = true;
    if (size === 1) { found.truncated = type; break; } // 64-bit box continues past the probe
    if (size === 0) break;                             // box runs to EOF; type already recorded
    if (size < 8) break;
    if (size > bytes.length - offset) { found.truncated = type; break; }
    offset += size;
  }
  return found;
}

function initOnlyBody(body, responseHeaders) {
  const boxes = mp4Boxes(body);
  if (boxes.mdat || boxes.moof) return false;
  if (!boxes.ftyp && !boxes.moov) return false;
  if (boxes.truncated === "ftyp" || boxes.truncated === "moov") return false;
  const total = totalBytes(responseHeaders);
  if (Number.isFinite(total) && total > PROBE_READ_CAP) return false;
  return true;
}

// fMP4 media/index segments (styp/moof/sidx, no moov) are not standalone streams.
function isFragmentBody(body) {
  const boxes = mp4Boxes(body);
  if (boxes.moov) return false;
  return Boolean(boxes.moof || (boxes.styp && !boxes.ftyp) || (boxes.sidx && !boxes.ftyp));
}

module.exports = {
  PROBE_READ_CAP,
  totalBytes,
  mp4Boxes,
  initOnlyBody,
  isFragmentBody,
};
