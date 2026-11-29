"use strict";

// Converts the reference site's sticker SVGs into cached ASS \p1 drawings.
// Run from the repo root: node scripts/build-sticker-geometry.js
// Output: mpv-config/scripts/script-modules/sticker-geometry.lua
// Only fills/strokes and translate/rotate/matrix group transforms are needed by
// the reference artwork; masks/clip paths are decorative and are not emitted.

const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const HTML = path.join(ROOT, "docs", "reference-site", "index.html");
const IMAGES = path.join(ROOT, "docs", "reference-site", "images");
const OUTPUT = path.join(ROOT, "mpv-config", "scripts", "script-modules", "sticker-geometry.lua");
const SIZE = 100; // ASS drawing units per sticker, centred on (0, 0).

const html = fs.readFileSync(HTML, "utf8");
const order = [];
for (const match of html.matchAll(/background-image:url\(images\/([^)]+\.svg)\)/g)) {
  if (!order.includes(match[1])) order.push(match[1]);
}
if (order.length < 12) throw new Error("reference sticker order not found in index.html");

function attr(tag, name) {
  const match = new RegExp("\\b" + name + '="([^"]*)"').exec(tag);
  return match ? match[1] : null;
}

function transformPoint(x, y, matrix) {
  if (!matrix) return [x, y];
  return [matrix[0] * x + matrix[2] * y + matrix[4], matrix[1] * x + matrix[3] * y + matrix[5]];
}

function parseTransform(value, parent) {
  let matrix = parent ? parent.slice() : [1, 0, 0, 1, 0, 0];
  if (!value) return matrix;
  const apply = (m) => {
    matrix = [
      matrix[0] * m[0] + matrix[2] * m[1], matrix[1] * m[0] + matrix[3] * m[1],
      matrix[0] * m[2] + matrix[2] * m[3], matrix[1] * m[2] + matrix[3] * m[3],
      matrix[0] * m[4] + matrix[2] * m[5] + matrix[4],
      matrix[1] * m[4] + matrix[3] * m[5] + matrix[5],
    ];
  };
  for (const call of value.matchAll(/(translate|rotate|scale|matrix)\(([^)]*)\)/g)) {
    const args = call[2].trim().split(/[\s,]+/).map(Number);
    if (call[1] === "translate") apply([1, 0, 0, 1, args[0] || 0, args[1] || 0]);
    else if (call[1] === "scale") apply([args[0] || 1, 0, 0, args[1] || args[0] || 1, 0, 0]);
    else if (call[1] === "matrix" && args.length >= 6) apply(args.slice(0, 6));
    else if (call[1] === "rotate") {
      const angle = (args[0] || 0) * Math.PI / 180;
      const cx = args[1] || 0;
      const cy = args[2] || 0;
      const c = Math.cos(angle);
      const s = Math.sin(angle);
      apply([c, s, -s, c, cx - c * cx + s * cy, cy - s * cx - c * cy]);
    }
  }
  return matrix;
}

function parsePath(d, matrix, project) {
  const tokens = d.match(/[MmLlHhVvCcSsQqTtAaZz]|[-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?/g) || [];
  const out = [];
  let i = 0;
  let x = 0;
  let y = 0;
  let startX = 0;
  let startY = 0;
  let lastCubicControl = null;
  let lastQuadControl = null;
  const num = () => Number(tokens[i++] || 0);
  const point = (px, py) => {
    const [ax, ay] = transformPoint(px, py, matrix);
    return project(ax, ay);
  };
  const emit = (cmd, coords) => out.push(cmd + coords.map((v) => Math.round(v)).join(" "));
  while (i < tokens.length) {
    const cmd = tokens[i++];
    const upper = cmd.toUpperCase();
    const rel = cmd !== upper;
    if (upper === "Z") {
      emit(" l ", point(startX, startY));
      x = startX;
      y = startY;
      continue;
    }
    if (upper === "M" || upper === "L" || upper === "T") {
      const px = rel ? x + num() : num();
      const py = rel ? y + num() : num();
      if (upper === "T" && lastQuadControl) {
        const qx = 2 * x - lastQuadControl[0];
        const qy = 2 * y - lastQuadControl[1];
        const c1 = [x + 2 * (qx - x) / 3, y + 2 * (qy - y) / 3];
        const c2 = [px + 2 * (qx - px) / 3, py + 2 * (qy - py) / 3];
        emit(" b ", [...point(c1[0], c1[1]), ...point(c2[0], c2[1]), ...point(px, py)]);
      } else {
        emit(upper === "M" ? " m " : " l ", point(px, py));
      }
      if (upper === "T") lastQuadControl = [px, py];
      x = px;
      y = py;
      if (upper === "M") { startX = px; startY = py; }
      continue;
    }
    if (upper === "H" || upper === "V") {
      const value = num();
      const px = upper === "H" ? (rel ? x + value : value) : x;
      const py = upper === "V" ? (rel ? y + value : value) : y;
      emit(" l ", point(px, py));
      x = px;
      y = py;
      continue;
    }
    if (upper === "C" || upper === "S" || upper === "Q") {
      if (upper === "C") {
        const c1 = [rel ? x + num() : num(), rel ? y + num() : num()];
        const c2 = [rel ? x + num() : num(), rel ? y + num() : num()];
        const px = rel ? x + num() : num();
        const py = rel ? y + num() : num();
        emit(" b ", [...point(c1[0], c1[1]), ...point(c2[0], c2[1]), ...point(px, py)]);
        lastCubicControl = c2;
        x = px;
        y = py;
      } else if (upper === "S") {
        const c1 = lastCubicControl ? [2 * x - lastCubicControl[0], 2 * y - lastCubicControl[1]] : [x, y];
        const c2 = [rel ? x + num() : num(), rel ? y + num() : num()];
        const px = rel ? x + num() : num();
        const py = rel ? y + num() : num();
        emit(" b ", [...point(c1[0], c1[1]), ...point(c2[0], c2[1]), ...point(px, py)]);
        lastCubicControl = c2;
        x = px;
        y = py;
      } else {
        const qx = rel ? x + num() : num();
        const qy = rel ? y + num() : num();
        const px = rel ? x + num() : num();
        const py = rel ? y + num() : num();
        const c1 = [x + 2 * (qx - x) / 3, y + 2 * (qy - y) / 3];
        const c2 = [px + 2 * (qx - px) / 3, py + 2 * (qy - py) / 3];
        emit(" b ", [...point(c1[0], c1[1]), ...point(c2[0], c2[1]), ...point(px, py)]);
        lastQuadControl = [qx, qy];
        lastCubicControl = null;
        x = px;
        y = py;
      }
      continue;
    }
    if (upper === "A") {
      // Arcs are rare in the reference artwork; approximate with one segment.
      num(); num(); num(); num(); num();
      const px = rel ? x + num() : num();
      const py = rel ? y + num() : num();
      emit(" l ", point(px, py));
      x = px;
      y = py;
      continue;
    }
  }
  return out.join("").trim();
}

function shapeFromTag(tag, matrix, project) {
  const name = /^<(\w+)/.exec(tag)[1];
  const fillRaw = attr(tag, "fill");
  const strokeRaw = attr(tag, "stroke");
  const fill = fillRaw && /^#[0-9a-f]{6}$/i.test(fillRaw) ? fillRaw.slice(1).toLowerCase() : "";
  const stroke = strokeRaw && /^#[0-9a-f]{6}$/i.test(strokeRaw) ? strokeRaw.slice(1).toLowerCase() : "";
  let drawing = "";
  if (name === "path") {
    drawing = parsePath(attr(tag, "d") || "", matrix, project);
  } else if (name === "circle") {
    const cx = Number(attr(tag, "cx") || 0);
    const cy = Number(attr(tag, "cy") || 0);
    const r = Number(attr(tag, "r") || 0);
    drawing = parsePath(`M${cx - r} ${cy}a${r} ${r} 0 1 0 ${r * 2} 0a${r} ${r} 0 1 0 ${-r * 2} 0Z`, matrix, project);
  } else if (name === "ellipse") {
    const cx = Number(attr(tag, "cx") || 0);
    const cy = Number(attr(tag, "cy") || 0);
    const rx = Number(attr(tag, "rx") || 0);
    const ry = Number(attr(tag, "ry") || 0);
    drawing = parsePath(`M${cx - rx} ${cy}C${cx - rx} ${cy - ry * 0.5523} ${cx - rx * 0.5523} ${cy - ry} ${cx} ${cy - ry}` +
      `C${cx + rx * 0.5523} ${cy - ry} ${cx + rx} ${cy - ry * 0.5523} ${cx + rx} ${cy}` +
      `C${cx + rx} ${cy + ry * 0.5523} ${cx + rx * 0.5523} ${cy + ry} ${cx} ${cy + ry}` +
      `C${cx - rx * 0.5523} ${cy + ry} ${cx - rx} ${cy + ry * 0.5523} ${cx - rx} ${cy}Z`, matrix, project);
  } else if (name === "rect") {
    const x = Number(attr(tag, "x") || 0);
    const y = Number(attr(tag, "y") || 0);
    const w = Number(attr(tag, "width") || 0);
    const h = Number(attr(tag, "height") || 0);
    drawing = parsePath(`M${x} ${y}h${w}v${h}h${-w}Z`, matrix, project);
  } else if (name === "polygon") {
    const pts = (attr(tag, "points") || "").trim().split(/\s+/).map((pair) => pair.split(",").map(Number));
    if (pts.length) drawing = parsePath("M" + pts.map((p) => p.join(" ")).join("L") + "Z", matrix, project);
  }
  if (!drawing || (!fill && !stroke)) return null;
  return { fill, stroke, drawing };
}

function convert(file) {
  const svg = fs.readFileSync(path.join(IMAGES, file), "utf8");
  const viewBox = (/viewBox="([^"]+)"/.exec(svg) || [])[1] || "0 0 180 180";
  const [, , vw, vh] = viewBox.trim().split(/[\s,]+/).map(Number);
  const project = (x, y) => [(x / vw - 0.5) * SIZE, (y / vh - 0.5) * SIZE];
  const stack = [null];
  let skip = 0;
  const shapes = [];
  for (const tag of svg.match(/<[^>]+>/g) || []) {
    if (/^<\/?(defs|mask|clipPath|linearGradient|radialGradient|pattern|filter)\b/i.test(tag)) {
      skip += /^<\//.test(tag) ? -1 : 1;
      continue;
    }
    if (skip > 0) continue;
    if (/^<g\b/i.test(tag)) { stack.push(parseTransform(attr(tag, "transform"), stack[stack.length - 1])); continue; }
    if (/^<\/g\b/i.test(tag)) { if (stack.length > 1) stack.pop(); continue; }
    if (/^<(path|circle|ellipse|rect|polygon)\b/i.test(tag)) {
      const shape = shapeFromTag(tag, stack[stack.length - 1], project);
      if (shape) shapes.push(shape);
    }
  }
  const groups = [];
  for (const shape of shapes) {
    const last = groups[groups.length - 1];
    if (last && last.fill === shape.fill && last.stroke === shape.stroke) last.drawing += " " + shape.drawing;
    else groups.push({ ...shape });
  }
  return groups;
}

function luaString(value) {
  const chunks = [];
  for (let i = 0; i < value.length; i += 72) chunks.push(value.slice(i, i + 72));
  if (!chunks.length) chunks.push("");
  // A single expression with thousands of `..` hits Lua 5.1's syntax-level
  // limit, so each drawing is assembled with table.concat instead.
  return "table.concat({\n" + chunks.map((chunk) => "            " + JSON.stringify(chunk) + ",").join("\n") +
    "\n        })";
}

const lines = [
  "-- Generated by scripts/build-sticker-geometry.js - do not edit by hand.",
  "-- Source: docs/reference-site/ sticker SVGs, in their DOM stacking order.",
  "local M = {}",
  "M.size = " + SIZE,
  "M.order = {",
];
for (const file of order.slice(0, 12)) lines.push("    " + JSON.stringify(file) + ",");
lines.push("}", "M.stickers = {");
order.slice(0, 12).forEach((file, index) => {
  const groups = convert(file);
  lines.push("    [" + (index + 1) + "] = {");
  for (const group of groups) {
    lines.push("        {");
    lines.push("            fill = " + JSON.stringify(group.fill) + ",");
    lines.push("            stroke = " + JSON.stringify(group.stroke) + ",");
    lines.push("            drawing = " + luaString(group.drawing) + ",");
    lines.push("        },");
  }
  lines.push("    },");
  process.stderr.write(file + ": " + groups.length + " groups\n");
});
lines.push("}", "return M", "");
fs.mkdirSync(path.dirname(OUTPUT), { recursive: true });
fs.writeFileSync(OUTPUT, lines.join("\n"));
process.stdout.write("wrote " + OUTPUT + " (" + fs.statSync(OUTPUT).size + " bytes)\n");
