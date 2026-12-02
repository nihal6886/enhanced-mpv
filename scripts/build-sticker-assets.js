#!/usr/bin/env node
// Builds mpv-config/assets/stickers/sticker-01.bgra .. sticker-12.bgra from the
// 12 reference SVGs (docs/reference-site/, DOM stacking order per
// stickers-bundle.txt or index.html: 1 = leading top sticker, 12 = trailing)
// and regenerates mpv-config/scripts/script-modules/sticker-assets.lua.
//
// Zero npm dependencies: headless Edge/Chrome renders each SVG (including
// <mask>, <clipPath> and inner cutouts) to a transparent PNG; ffmpeg converts
// PNG -> raw BGRA. Each sticker's static trail_rotation(i) is baked in by
// evaluating the exact Lua function from loading-screen-core.lua (degrees,
// matching the ASS \frz convention).
//
// Usage: node scripts/build-sticker-assets.js

"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");

const ROOT = path.join(__dirname, "..");
const REF_DIR = path.join(ROOT, "docs", "reference-site");
const OUT_DIR = path.join(ROOT, "mpv-config", "assets", "stickers");
const MODULE_PATH = path.join(ROOT, "mpv-config", "scripts", "script-modules", "sticker-assets.lua");
const CORE_PATH = path.join(ROOT, "mpv-config", "scripts", "script-modules", "loading-screen-core.lua");

const COUNT = 12;
const TARGET = 210; // longest sticker side in px (~20% of a ~1045 px window)
const PAD = 2;      // even AA safety margin around the rotated bounds (1 px/side)

function pad2(n) {
    return String(n).padStart(2, "0");
}

// ---------------------------------------------------------------------------
// Tool discovery
// ---------------------------------------------------------------------------

function findBrowser() {
    const candidates = [
        process.env.CHROME_PATH,
        process.env.EDGE_PATH,
        "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
        "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
        "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
        "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
        "/usr/bin/google-chrome",
        "/usr/bin/chromium",
        "/usr/bin/microsoft-edge",
        "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    ].filter(Boolean);
    for (const c of candidates) {
        if (fs.existsSync(c)) return c;
    }
    const probe = process.platform === "win32" ? "where" : "which";
    for (const name of ["msedge", "chrome", "google-chrome", "chromium"]) {
        try {
            const found = execFileSync(probe, [name], { stdio: ["ignore", "pipe", "ignore"] })
                .toString().split(/\r?\n/)[0].trim();
            if (found && fs.existsSync(found)) return found;
        } catch (_) { /* not on PATH */ }
    }
    throw new Error("No Edge/Chrome installation found. Set CHROME_PATH or EDGE_PATH.");
}

function assertFfmpeg() {
    try {
        execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
    } catch (_) {
        throw new Error("ffmpeg must be installed and on PATH.");
    }
}

// ---------------------------------------------------------------------------
// trail_rotation(i): single source of truth is loading-screen-core.lua
// ---------------------------------------------------------------------------

function luaExpr(expr) {
    return expr
        .replace(/math\.pi/g, "Math.PI")
        .replace(/math\.(sin|cos|tan|abs|floor|ceil|sqrt|min|max|exp|log)/g, "Math.$1")
        .replace(/math\.rad\(([^)]*)\)/g, "(($1) * Math.PI / 180)")
        .replace(/\^/g, "**");
}

function loadTrailRotation() {
    const src = fs.readFileSync(CORE_PATH, "utf8");
    const re = new RegExp(
        "(?:function\\s+[\\w.]*trail_rotation\\s*\\(\\s*i\\s*\\)" +
        "|trail_rotation\\s*=\\s*function\\s*\\(\\s*i\\s*\\))([\\s\\S]*?)\\bend\\b");
    const m = src.match(re);
    if (!m) throw new Error("trail_rotation(i) not found in loading-screen-core.lua");
    let js = "";
    for (const rawLine of m[1].split(/\r?\n/)) {
        const line = rawLine.replace(/--.*$/, "").trim();
        if (!line) continue;
        let mm;
        if ((mm = line.match(/^local\s+(\w+)\s*=\s*(.+)$/))) {
            js += `const ${mm[1]} = ${luaExpr(mm[2])};\n`;
        } else if ((mm = line.match(/^return\s+(.+)$/))) {
            js += `return ${luaExpr(mm[1])};\n`;
        } else {
            throw new Error(`Unsupported trail_rotation body line: "${line}" (pure math expected)`);
        }
    }
    const fn = new Function("i", js);
    for (let i = 1; i <= COUNT; i++) {
        if (!Number.isFinite(fn(i))) throw new Error(`trail_rotation(${i}) did not evaluate to a number`);
    }
    return fn; // degrees, same as the ASS \frz usage at runtime
}

// ---------------------------------------------------------------------------
// SVG intake: bundle order == DOM stacking order
// ---------------------------------------------------------------------------

function loadStickers() {
    const bundle = [
        path.join(ROOT, "stickers-bundle.txt"),
        path.join(REF_DIR, "stickers-bundle.txt"),
    ].find((p) => fs.existsSync(p));
    const svgs = [];
    if (bundle) {
        const text = fs.readFileSync(bundle, "utf8");
        const re = /<svg\b[\s\S]*?<\/svg>/gi;
        let m;
        let prevEnd = 0;
        while ((m = re.exec(text))) {
            const header = text.slice(prevEnd, m.index);
            prevEnd = re.lastIndex;
            const nameMatch = header.match(/([A-Za-z0-9_.-]+\.svg)\s*$/);
            const name = nameMatch && nameMatch[1];
            let svg = m[0];
            if (name && fs.existsSync(path.join(REF_DIR, name))) {
                svg = fs.readFileSync(path.join(REF_DIR, name), "utf8");
            }
            svgs.push({ name: name || `inline-${svgs.length + 1}.svg`, svg });
        }
    }
    if (svgs.length === 0) {
        // The reference page lists the sticker SVGs in DOM stacking order.
        const indexHtml = fs.readFileSync(path.join(REF_DIR, "index.html"), "utf8");
        const names = [];
        for (const m of indexHtml.matchAll(/background-image:url\(images\/([^)]+\.svg)\)/g)) {
            if (!names.includes(m[1])) names.push(m[1]);
        }
        for (const name of names.slice(0, COUNT)) {
            const file = path.join(REF_DIR, "images", name);
            if (fs.existsSync(file)) svgs.push({ name, svg: fs.readFileSync(file, "utf8") });
        }
    }
    if (svgs.length === 0 && fs.existsSync(path.join(REF_DIR, "images"))) {
        const num = (f) => parseInt((f.match(/\d+/) || ["0"])[0], 10);
        const files = fs.readdirSync(path.join(REF_DIR, "images"))
            .filter((f) => /\.svg$/i.test(f)).sort((a, b) => num(a) - num(b));
        for (const f of files) {
            svgs.push({ name: f, svg: fs.readFileSync(path.join(REF_DIR, "images", f), "utf8") });
        }
    }
    if (svgs.length !== COUNT) {
        throw new Error(`Expected ${COUNT} sticker SVGs in DOM order, found ${svgs.length}. ` +
            "Check stickers-bundle.txt / docs/reference-site/.");
    }
    return svgs;
}

function svgSize(svg) {
    const tag = (svg.match(/<svg\b[^>]*>/i) || [""])[0];
    const attr = (name) => {
        const m = tag.match(new RegExp(`\\b${name}\\s*=\\s*["']([^"']+)["']`, "i"));
        return m ? m[1].trim() : null;
    };
    const px = (v) => (v && /^[\d.]+(px)?$/i.test(v) ? parseFloat(v) : NaN);
    let w = px(attr("width"));
    let h = px(attr("height"));
    if (!(w > 0) || !(h > 0)) {
        const vb = (attr("viewBox") || "").split(/[\s,]+/).map(Number);
        if (vb.length === 4 && vb[2] > 0 && vb[3] > 0) {
            w = vb[2];
            h = vb[3];
        }
    }
    if (!(w > 0) || !(h > 0)) throw new Error("SVG has no usable width/height/viewBox");
    return { w, h };
}

// ---------------------------------------------------------------------------
// Render one sticker -> raw BGRA
// ---------------------------------------------------------------------------

function renderSticker(browser, entry, index, rotDeg, tmpDir) {
    const { w, h } = svgSize(entry.svg);
    const rad = (rotDeg * Math.PI) / 180;
    const cos = Math.abs(Math.cos(rad));
    const sin = Math.abs(Math.sin(rad));
    // TARGET is the longest side of the finished overlay. Solve against the
    // rotated bounding box so the baked-in angle cannot inflate it past TARGET.
    const span = Math.max(w * cos + h * sin, w * sin + h * cos);
    const scale = TARGET / span;
    const sw = w * scale;
    const sh = h * scale;
    const ow = Math.ceil(sw * cos + sh * sin - 1e-9) + PAD;
    const oh = Math.ceil(sw * sin + sh * cos - 1e-9) + PAD;

    const rootTag = entry.svg.match(/<svg\b[^>]*>/i)[0];
    const stripped = rootTag.replace(/\s(?:width|height)\s*=\s*(?:"[^"]*"|'[^']*')/gi, "");
    const sized = entry.svg.replace(rootTag,
        stripped.replace(/<svg\b/i, `<svg width="${sw}" height="${sh}"`));

    const html = `<!doctype html><html><head><meta charset="utf-8"><style>
 html,body{margin:0;padding:0;background:transparent;overflow:hidden}
 #stage{position:relative;width:${ow}px;height:${oh}px}
 #sticker{position:absolute;left:${(ow - sw) / 2}px;top:${(oh - sh) / 2}px;
 width:${sw}px;height:${sh}px;transform:rotate(${rotDeg}deg);transform-origin:center center}
 #sticker svg{display:block;width:${sw}px;height:${sh}px}
 </style></head><body><div id="stage"><div id="sticker">${sized}</div></div></body></html>`;

    const htmlPath = path.join(tmpDir, `sticker-${pad2(index)}.html`);
    const pngPath = path.join(tmpDir, `sticker-${pad2(index)}.png`);
    fs.writeFileSync(htmlPath, html);
    execFileSync(browser, [
        "--headless=new",
        "--disable-gpu",
        "--disable-extensions",
        "--no-first-run",
        "--no-default-browser-check",
        "--hide-scrollbars",
        "--force-device-scale-factor=1",
        "--force-color-profile=srgb",
        "--default-background-color=00000000",
        `--user-data-dir=${path.join(tmpDir, "profile")}`,
        `--window-size=${ow},${oh}`,
        `--screenshot=${pngPath}`,
        "file:///" + htmlPath.replace(/\\/g, "/"),
    ], { stdio: "ignore", timeout: 30000 });

    const file = `assets/stickers/sticker-${pad2(index)}.bgra`;
    const bgraPath = path.join(OUT_DIR, `sticker-${pad2(index)}.bgra`);
    execFileSync("ffmpeg", [
        "-y", "-loglevel", "error",
        "-i", pngPath,
        "-vf", `crop=${ow}:${oh}:0:0`,
        "-frames:v", "1",
        "-pix_fmt", "bgra",
        "-f", "rawvideo",
        bgraPath,
    ], { stdio: "ignore" });

    const size = fs.statSync(bgraPath).size;
    if (size !== ow * oh * 4) {
        throw new Error(`sticker-${pad2(index)}: expected ${ow * oh * 4} bytes, got ${size}`);
    }
    return { id: index, file, w: ow, h: oh, stride: ow * 4 };
}

// ---------------------------------------------------------------------------
// Generated Lua module
// ---------------------------------------------------------------------------

function writeModule(entries) {
    const lines = [
        "-- Generated by scripts/build-sticker-assets.js. Do not edit by hand.",
        "-- Raw BGRA overlays rendered from the docs/reference-site SVGs in DOM order.",
        "return {",
    ];
    for (const e of entries) {
        lines.push(`    { id = ${e.id}, file = "${e.file}", w = ${e.w}, h = ${e.h}, stride = ${e.stride} },`);
    }
    lines.push("}", "");
    for (const line of lines) {
        if (line.length > 120) throw new Error(`generated Lua line exceeds 120 chars: ${line}`);
    }
    fs.mkdirSync(path.dirname(MODULE_PATH), { recursive: true });
    fs.writeFileSync(MODULE_PATH, lines.join("\n"));
}

function main() {
    const browser = findBrowser();
    assertFfmpeg();
    const trailRotation = loadTrailRotation();
    const stickers = loadStickers();
    fs.mkdirSync(OUT_DIR, { recursive: true });
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mpv-stickers-"));
    const entries = [];
    try {
        stickers.forEach((s, idx) => {
            const i = idx + 1;
            const rot = trailRotation(i);
            const e = renderSticker(browser, s, i, rot, tmpDir);
            entries.push(e);
            console.log(`sticker-${pad2(i)}: ${e.w}x${e.h} rot=${rot.toFixed(2)}deg <- ${s.name}`);
        });
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
    writeModule(entries);
    console.log(`Wrote ${entries.length} overlays to ${path.relative(ROOT, OUT_DIR)}`);
    console.log(`Wrote ${path.relative(ROOT, MODULE_PATH)}`);
}

main();
