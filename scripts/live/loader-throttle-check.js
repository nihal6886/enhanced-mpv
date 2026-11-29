"use strict";

// Reproduces the cold remote-buffer case with a deliberately slow fixture.
// Usage: node scripts/live/loader-throttle-check.js [bytesPerSecond] [logPath] [extra mpv args]
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const { start, stop } = require("../fixtures/server");

const bps = Number(process.argv[2] || 20000);
const logPath = process.argv[3] || path.join(__dirname, "..", "..", "docs", "diagnosis", "evidence", "loader-throttle.log");
const root = path.join(__dirname, "..", "..");

(async () => {
  const fixture = await start({ slowBytesPerSecond: bps,
    slowSeekDelayMs: Number(process.env.FIXTURE_SEEK_DELAY_MS) || 0 });
  const lines = [];
  const child = spawn("mpv", [
    "--config-dir=" + path.join(root, "mpv-config"),
    "--force-window=immediate",
    "--keep-open=no",
    "--ao=null",
    "--autofit=800x500",
    "--start=10",
    "--msg-level=all=warn,loading_screen=info,loader_probe=info",
    "--script=" + path.join(__dirname, "loader-probe.lua"),
    ...(process.argv[4] || "").split(/\s+/).filter(Boolean),
    fixture.urls.mp4,
  ], { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
  const collect = (data) => {
    for (const line of String(data).split(/\r?\n/)) if (line.trim()) lines.push(line);
  };
  child.stdout.on("data", collect);
  child.stderr.on("data", collect);
  const result = await new Promise((resolve) => {
    const kill = setTimeout(() => child.kill(), 30000);
    child.on("exit", (code) => { clearTimeout(kill); resolve(code); });
  });
  await stop(fixture);
  const tagged = lines.filter((line) => /PROBE |enhanced-mpv-loading|Lua error/.test(line));
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  fs.writeFileSync(logPath, tagged.join("\n") + "\n");
  console.log(JSON.stringify({ bps, exit: result, logPath, tagged: tagged.length,
    loader: tagged.filter((l) => l.includes("enhanced-mpv-loading")),
    ready: tagged.filter((l) => l.includes("real frame ready")),
    pfcTicks: tagged.filter((l) => l.includes("pfc=true")).length,
  }, null, 2));
})().catch((err) => { console.error(err); process.exitCode = 1; });
