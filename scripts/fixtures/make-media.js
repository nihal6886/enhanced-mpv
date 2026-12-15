"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const DEFAULT_DIR = path.join(os.tmpdir(), "enhanced-mpv-fixtures");

function mkdir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function runFfmpeg(args, timeoutMs = 120000, cwd) {
  const result = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args], {
    encoding: "utf8",
    timeout: timeoutMs,
    cwd,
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

// WP-26 deep VOD: 2 s TS chunks with increasing timestamps through 4240 s;
// the requested resume target is 4227 s (inside segment 2113, 4226-4228 s).
const DEEP_SEGMENT_SECONDS = 2;
const DEEP_SEGMENTS = 2120;
const DEEP_TOTAL_SECONDS = DEEP_SEGMENT_SECONDS * DEEP_SEGMENTS;
const DEEP_TARGET_SECONDS = 4227;

function deepTimelineSeconds(text) {
  let total = 0;
  for (const match of String(text || "").matchAll(/^#EXTINF:([0-9]+(?:\.[0-9]+)?),/gm)) {
    total += Number(match[1]);
  }
  return total;
}

function deepSegmentAt(seconds) {
  const index = Math.floor(seconds / DEEP_SEGMENT_SECONDS);
  return {
    index,
    start: index * DEEP_SEGMENT_SECONDS,
    end: (index + 1) * DEEP_SEGMENT_SECONDS,
    name: "segment_" + String(index).padStart(4, "0") + ".ts",
  };
}

function buildDeepPlaylistText() {
  const lines = ["#EXTM3U", "#EXT-X-VERSION:3", "#EXT-X-TARGETDURATION:2", "#EXT-X-MEDIA-SEQUENCE:0"];
  for (let i = 0; i < DEEP_SEGMENTS; i += 1) {
    lines.push("#EXTINF:" + DEEP_SEGMENT_SECONDS.toFixed(6) + ",", deepSegmentAt(i * DEEP_SEGMENT_SECONDS).name);
  }
  lines.push("#EXT-X-ENDLIST", "");
  return lines.join("\n");
}

function makeDeepMedia(options = {}) {
  const root = options.root || DEFAULT_DIR;
  const dir = path.join(root, "deep");
  const index = path.join(dir, "index.m3u8");
  if (exists(index) && deepTimelineSeconds(fs.readFileSync(index, "utf8")) >= DEEP_TOTAL_SECONDS - DEEP_SEGMENT_SECONDS) {
    return { root, dir, deep: index, deepIndex: index };
  }
  mkdir(dir);
  runFfmpeg([
    "-f", "lavfi", "-i", "testsrc2=size=160x90:rate=5",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
    "-t", String(DEEP_TOTAL_SECONDS),
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-g", "10", "-keyint_min", "10", "-sc_threshold", "0", "-bf", "0",
    "-c:a", "aac", "-shortest",
    "-f", "hls", "-hls_time", String(DEEP_SEGMENT_SECONDS), "-hls_list_size", "0",
    "-hls_segment_filename", path.join(dir, "segment_%04d.ts"), index,
  ], 200000);
  const total = deepTimelineSeconds(fs.readFileSync(index, "utf8"));
  if (!Number.isFinite(total) || total < DEEP_TARGET_SECONDS) {
    throw new Error("deep fixture timeline too short: " + total);
  }
  return { root, dir, deep: index, deepIndex: index, deepSeconds: total };
}

function makeMedia(options = {}) {
  const root = options.root || DEFAULT_DIR;
  const mp4 = path.join(root, "fixture.mp4");
  const master = path.join(root, "hls", "master.m3u8");
  const preview = path.join(root, "preview", "preview.m3u8");
  const splitVideo = path.join(root, "split", "video.m3u8");
  const splitAudio = path.join(root, "split", "audio.m3u8");
  const webm = path.join(root, "fixture.webm");
  const dash = path.join(root, "dash", "manifest.mpd");
  if (exists(mp4) && exists(master) && exists(preview) && exists(splitVideo) && exists(splitAudio)
      && exists(webm) && exists(dash) && exists(path.join(root, "dash", "init-stream0.m4s"))) {
    normalisePlaylists(root);
    return { root, mp4, master, preview, splitVideo, splitAudio, webm, dash };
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
  runFfmpeg([
    "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=30",
    "-f", "lavfi", "-i", "sine=frequency=1000:sample_rate=48000",
    "-t", "10", "-c:v", "libvpx", "-deadline", "realtime", "-cpu-used", "5", "-b:v", "400k",
    "-c:a", "libvorbis", "-shortest", webm,
  ]);
  mkdir(path.join(root, "dash"));
  // The DASH muxer writes segments relative to the working directory, not
  // the manifest path, so generate inside the dash directory itself.
  runFfmpeg([
    "-i", mp4, "-map", "0:v", "-map", "0:a",
    "-c:v", "libx264", "-c:a", "aac",
    "-f", "dash", "-seg_duration", "2", "-use_template", "1", "-use_timeline", "0",
    "-adaptation_sets", "id=0,streams=v id=1,streams=a", "manifest.mpd",
  ], 120000, path.join(root, "dash"));
  normalisePlaylists(root);
  return { root, mp4, master, preview, splitVideo, splitAudio, webm, dash };
}

if (require.main === module) {
  process.stdout.write(JSON.stringify(makeMedia()) + "\n");
}

module.exports = {
  DEFAULT_DIR, makeMedia, makeDeepMedia,
  DEEP_SEGMENT_SECONDS, DEEP_SEGMENTS, DEEP_TOTAL_SECONDS, DEEP_TARGET_SECONDS,
  deepTimelineSeconds, deepSegmentAt, buildDeepPlaylistText,
};
