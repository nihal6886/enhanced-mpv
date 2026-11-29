"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const DEFAULT_DIR = path.join(os.tmpdir(), "enhanced-mpv-fixtures");

function mkdir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function runFfmpeg(args) {
  const result = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args], {
    encoding: "utf8",
    timeout: 120000,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error("ffmpeg failed: " + String(result.stderr || result.stdout || "unknown error").trim());
}

function exists(file) {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function normalisePlaylists(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      normalisePlaylists(file);
    } else if (entry.name.endsWith(".m3u8")) {
      fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(/\\/g, "/"), "utf8");
    }
  }
}

function makeMedia(options = {}) {
  const root = options.root || DEFAULT_DIR;
  const mp4 = path.join(root, "fixture.mp4");
  const master = path.join(root, "hls", "master.m3u8");
  const preview = path.join(root, "preview", "preview.m3u8");
  const splitVideo = path.join(root, "split", "video.m3u8");
  const splitAudio = path.join(root, "split", "audio.m3u8");
  if (exists(mp4) && exists(master) && exists(preview) && exists(splitVideo) && exists(splitAudio)) {
    normalisePlaylists(root);
    return { root, mp4, master, preview, splitVideo, splitAudio };
  }

  mkdir(path.join(root, "hls", "v0"));
  mkdir(path.join(root, "hls", "v1"));
  mkdir(path.join(root, "preview"));
  mkdir(path.join(root, "split"));
  runFfmpeg([
    "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=30",
    "-f", "lavfi", "-i", "sine=frequency=1000:sample_rate=48000",
    "-t", "10", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", mp4,
  ]);
  runFfmpeg([
    "-i", mp4, "-filter_complex", "[0:v]split=2[v0][v1]",
    "-map", "[v0]", "-map", "0:a", "-map", "[v1]", "-map", "0:a",
    "-c:v:0", "libx264", "-b:v:0", "500k", "-c:v:1", "libx264", "-b:v:1", "250k", "-c:a", "aac",
    "-f", "hls", "-hls_time", "2", "-hls_list_size", "0", "-master_pl_name", "master.m3u8",
    "-var_stream_map", "v:0,a:0 v:1,a:1", "-hls_segment_filename", path.join(root, "hls", "v%v", "segment_%03d.ts"),
    path.join(root, "hls", "v%v", "index.m3u8"),
  ]);
  runFfmpeg([
    "-t", "5", "-i", mp4, "-c:v", "libx264", "-c:a", "aac", "-f", "hls", "-hls_time", "2",
    "-hls_list_size", "0", "-hls_segment_filename", path.join(root, "preview", "segment_%03d.ts"), preview,
  ]);
  runFfmpeg([
    "-i", mp4, "-map", "0:v", "-c:v", "libx264", "-an", "-f", "hls", "-hls_time", "2",
    "-hls_list_size", "0", "-hls_segment_filename", path.join(root, "split", "video_%03d.ts"), splitVideo,
  ]);
  runFfmpeg([
    "-i", mp4, "-map", "0:a", "-c:a", "aac", "-vn", "-f", "hls", "-hls_time", "2",
    "-hls_list_size", "0", "-hls_segment_filename", path.join(root, "split", "audio_%03d.ts"), splitAudio,
  ]);
  normalisePlaylists(root);
  return { root, mp4, master, preview, splitVideo, splitAudio };
}

if (require.main === module) {
  process.stdout.write(JSON.stringify(makeMedia()) + "\n");
}

module.exports = { DEFAULT_DIR, makeMedia };
