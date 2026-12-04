"use strict";

const fs = require("fs");
const path = require("path");
const { buildStickerSprites } = require("./build-sticker-sprites");

const ROOT = path.resolve(__dirname, "..");
const TOKENS_PATH = path.join(ROOT, "shared", "tokens.json");

function withoutHash(hex) { return hex.replace(/^#/, "").toUpperCase(); }
function assBgr(hex) {
  const rgb = withoutHash(hex);
  return rgb.slice(4, 6) + rgb.slice(2, 4) + rgb.slice(0, 2);
}

function generatedRoot(tokens) {
  const c = tokens.colors;
  const aliases = {
    "--empv-canvas": c.canvas,
    "--empv-bg-canvas": c.bgCanvas,
    "--empv-bg-card": c.bgCard,
    "--empv-ink-primary": c.inkPrimary,
    "--empv-surface": c.surface,
    "--empv-surface-elevated": c.surfaceElevated,
    "--empv-surface-card": c.surfaceCard,
    "--empv-surface-row": c.surfaceRow,
    "--empv-surface-hover": c.surfaceHover,
    "--empv-text": c.text,
    "--empv-text-secondary": c.textSecondary,
    "--empv-muted": c.muted,
    "--empv-dim": c.dim,
    "--empv-accent": c.accent,
    "--empv-accent-bright": c.accentBright,
    "--empv-accent-vivid": c.accentVivid,
    "--empv-info": c.info,
    "--empv-warning": c.warning,
    "--empv-danger": c.danger,
    "--empv-sticker-lime": c.stickerLime,
    "--empv-sticker-cyan": c.stickerCyan,
    "--empv-sticker-coral": c.stickerCoral,
    "--empv-sticker-yellow": c.stickerYellow,
    "--empv-sticker-pink": c.stickerPink,
    "--empv-sticker-cream": c.stickerCream,
    "--empv-border": c.border,
    "--empv-outline": c.outline,
    "--empv-chrome-separator": c.chromeSeparator,
    "--bg-canvas": "var(--empv-canvas)", "--bg": "var(--empv-canvas)",
    "--bg-elev": "var(--empv-surface-elevated)", "--surface-base": "var(--empv-surface)",
    "--surface-elevated": "var(--empv-surface-elevated)", "--surface-card": "var(--empv-surface-card)",
    "--surface-row": "var(--empv-surface-row)", "--surface-hover": "var(--empv-surface-hover)",
    "--fg": "var(--empv-text)", "--text-primary": "var(--empv-text)",
    "--text-secondary": "var(--empv-text-secondary)", "--text-muted": "var(--empv-muted)",
    "--text-dim": "var(--empv-dim)", "--muted": "var(--empv-muted)", "--dim": "var(--empv-dim)",
    "--accent": "var(--empv-accent)", "--emerald": "var(--empv-accent)",
    "--emerald-bright": "var(--empv-accent-bright)", "--emerald-vivid": "var(--empv-accent-vivid)",
    "--sky": "var(--empv-info)", "--amber": "var(--empv-warning)", "--rose": "var(--empv-danger)",
    "--green": "var(--empv-accent)", "--cyan": "var(--empv-info)",
    "--danger": "var(--empv-danger)", "--border": "var(--empv-border)",
    "--border-hairline": "var(--empv-border)", "--border-subtle": "rgba(20,21,20,.06)",
    "--border-bright": "rgba(20,21,20,.24)", "--border-focus": "var(--empv-outline)",
    "--emerald-soft": "rgba(182,229,72,.20)", "--emerald-border": "rgba(20,21,20,.32)",
    "--emerald-glow": "rgba(182,229,72,.30)", "--sky-soft": "rgba(86,203,239,.20)",
    "--sky-border": "rgba(20,21,20,.28)", "--amber-soft": "rgba(246,214,73,.22)",
    "--amber-border": "rgba(20,21,20,.30)", "--rose-soft": "rgba(235,76,66,.16)",
    "--rose-border": "rgba(235,76,66,.40)", "--term-black": "var(--empv-canvas)",
    "--term-elevated": "var(--empv-surface-elevated)", "--term-hover": "var(--empv-surface-hover)",
    "--titlebar-bg": "var(--empv-surface-elevated)", "--titlebar-border": "var(--empv-border)",
    "--text": "var(--empv-text)", "--btn": "var(--empv-surface-hover)", "--btn-fg": "var(--empv-text)",
    "--radius-window": tokens.radii.window + "px", "--radius-panel": tokens.radii.panel + "px",
    "--radius-item": tokens.radii.item + "px", "--radius-btn": tokens.radii.button + "px",
    "--ui-font": tokens.fonts.ui, "--term-font": tokens.fonts.mono,
    "--empv-font-xs": tokens.fontSizes.xs + "px", "--empv-font-sm": tokens.fontSizes.sm + "px",
    "--empv-font-base": tokens.fontSizes.base + "px", "--empv-font-label": tokens.fontSizes.label + "px",
    "--empv-font-lg": tokens.fontSizes.lg + "px", "--empv-space-xs": tokens.spacing.xs + "px",
    "--empv-space-sm": tokens.spacing.sm + "px", "--empv-space-md": tokens.spacing.md + "px",
    "--empv-space-lg": tokens.spacing.lg + "px", "--empv-space-xl": tokens.spacing.xl + "px",
    "--empv-stroke-thin": tokens.strokeWidth.thin + "px", "--empv-stroke-icon": tokens.strokeWidth.icon + "px",
    "--empv-stroke-strong": tokens.strokeWidth.strong + "px",
    "--empv-stroke-chrome-separator": tokens.strokeWidth.chromeSeparator + "px",
  };
  return ":root {\n  color-scheme: light;\n" + Object.entries(aliases)
    .map(([name, value]) => "  " + name + ": " + value + ";")
    .join("\n") + "\n  font-family: var(--ui-font);\n}";
}

function replaceRoot(file, root) {
  const source = fs.readFileSync(file, "utf8");
  if (!/:root\s*\{[^}]*\}/s.test(source)) throw new Error("no root token block in " + path.relative(ROOT, file));
  return source.replace(/:root\s*\{[^}]*\}/s, root);
}

function expectedOutputs() {
  const tokens = JSON.parse(fs.readFileSync(TOKENS_PATH, "utf8"));
  const root = generatedRoot(tokens);
  const lua = [
    "-- Generated by scripts/build-tokens.js. Do not edit.",
    "return {",
    "  rgb = {",
    ...Object.entries(tokens.colors).map(([key, value]) => "    " + key + ' = "' + withoutHash(value) + '",'),
    "  },",
    "  ass = {",
    ...Object.entries(tokens.colors).map(([key, value]) => "    " + key + ' = "' + assBgr(value) + '",'),
    "  },",
    "  stroke = {",
    ...Object.entries(tokens.strokeWidth).map(([key, value]) => "    " + key + " = " + value + ","),
    "  },",
    "  radius = { window = " + tokens.radii.window + ", panel = " + tokens.radii.panel + ", item = " + tokens.radii.item + " },",
    "  font = {",
    "    ui = " + JSON.stringify(tokens.fonts.ui) + ",",
    "    mono = " + JSON.stringify(tokens.fonts.mono) + ",",
    "    ass = " + JSON.stringify(tokens.fonts.ass) + ",",
    "  },",
    "}",
    "",
  ].join("\n");
  const setupBlock = [
    "; EMPV GENERATED TOKENS BEGIN",
    ...Object.entries(tokens.colors).map(([key, value]) => "#define Empv" + key[0].toUpperCase() + key.slice(1) + ' "$' + withoutHash(value) + '"'),
    "#define EmpvRadiusWindow " + tokens.radii.window,
    "#define EmpvRadiusPanel " + tokens.radii.panel,
    "#define EmpvStrokeChromeSeparator " + tokens.strokeWidth.chromeSeparator,
    "; EMPV GENERATED TOKENS END",
  ].join("\n");
  let setup = fs.readFileSync(path.join(ROOT, "installer", "setup.iss"), "utf8");
  const marker = /; EMPV GENERATED TOKENS BEGIN[\s\S]*?; EMPV GENERATED TOKENS END/;
  setup = marker.test(setup)
    ? setup.replace(marker, setupBlock)
    : setup.replace("#define GeckoId \"enhanced-mpv@enhanced-mpv.local\"", "#define GeckoId \"enhanced-mpv@enhanced-mpv.local\"\n\n" + setupBlock);
  return [
    ["browser-extension/theme.css", replaceRoot(path.join(ROOT, "browser-extension", "theme.css"), root)],
    ["browser-extension/popup.html", replaceRoot(path.join(ROOT, "browser-extension", "popup.html"), root)],
    ["installer/onboarding/index.html", replaceRoot(path.join(ROOT, "installer", "onboarding", "index.html"), root)],
    ["mpv-config/scripts/script-modules/design-tokens.lua", lua],
    ["installer/setup.iss", setup],
  ];
}

function buildTokens(check = false) {
  const outputs = expectedOutputs();
  const stale = [];
  for (const [relative, content] of outputs) {
    const file = path.join(ROOT, relative);
    if (check) {
      if (!fs.existsSync(file) || fs.readFileSync(file, "utf8") !== content) stale.push(relative);
    } else {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content, "utf8");
    }
  }
  if (!check) buildStickerSprites();
  if (check && stale.length) throw new Error("Generated token files are stale: " + stale.join(", "));
  return outputs.map(([relative]) => relative);
}

if (require.main === module) {
  try { console.log(buildTokens(process.argv.includes("--check")).join("\n")); }
  catch (err) { console.error(err.message); process.exitCode = 1; }
}

module.exports = { buildTokens, assBgr, expectedOutputs };
