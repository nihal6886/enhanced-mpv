"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { resolveYtDlpBinary, buildLaunchArgs } = require("../resolve-cache");
const { ytdlHookScriptOpt, buildScriptOptsValue } = require("../mpv-options");
const { planLaunchArgs } = require("../index");

const LOCALAPPDATA = path.join("C:", "Users", "tester", "AppData", "Local");
const UNPACKED = path.join(LOCALAPPDATA, "EnhancedMPV", "yt-dlp", "yt-dlp.exe");
const PIPE = "\\\\.\\pipe\\enhanced-ytdlp-test";

test("resolves YT_DLP_PATH, then the Windows unpacked build, then PATH", () => {
  const exists = (candidate) => candidate === UNPACKED;
  assert.equal(resolveYtDlpBinary({
    env: { YT_DLP_PATH: "C:\\custom\\yt-dlp.exe", LOCALAPPDATA },
    platform: "win32",
    existsSync: exists,
  }), "C:\\custom\\yt-dlp.exe");
  assert.equal(resolveYtDlpBinary({
    env: { LOCALAPPDATA },
    platform: "win32",
    existsSync: exists,
  }), UNPACKED);
  assert.equal(resolveYtDlpBinary({
    env: { LOCALAPPDATA },
    platform: "win32",
    existsSync: () => false,
  }), "yt-dlp");
});

test("skips the unpacked build off Windows and honors a configured directory", () => {
  assert.equal(resolveYtDlpBinary({
    env: { LOCALAPPDATA },
    platform: "linux",
    existsSync: () => true,
  }), "yt-dlp");

  const dir = path.join("D:", "Tools", "ytdlp");
  const custom = path.join(dir, "yt-dlp.exe");
  assert.equal(resolveYtDlpBinary({
    env: {},
    platform: "win32",
    existsSync: (candidate) => candidate === custom,
    unpackedDir: dir,
  }), custom);

  const unsafe = "D:\\Tools\r\n-bad";
  assert.equal(resolveYtDlpBinary({
    env: {},
    platform: "win32",
    existsSync: () => true,
    unpackedDir: unsafe,
  }), "yt-dlp");
});

test("mpv script-opts merge the ytdl_hook path without dropping the ladder", () => {
  assert.equal(buildScriptOptsValue({}), "stream-controller-ladder=1");
  assert.equal(ytdlHookScriptOpt("yt-dlp"), null);
  assert.equal(ytdlHookScriptOpt("C:\\Tools\\yt-dlp.exe"), "ytdl_hook-ytdl_path=C:\\Tools\\yt-dlp.exe");
  assert.equal(buildScriptOptsValue({ ytdlPath: "C:\\Tools\\yt-dlp.exe" }),
    "stream-controller-ladder=1,ytdl_hook-ytdl_path=C:\\Tools\\yt-dlp.exe");

  const args = planLaunchArgs(PIPE, [], null, {}, {
    resolveYtDlpBinary: () => "C:\\Tools\\yt-dlp.exe",
  });
  assert.equal(args.filter((arg) => arg.startsWith("--script-opts=")).join("|"),
    "--script-opts=stream-controller-ladder=1,ytdl_hook-ytdl_path=C:\\Tools\\yt-dlp.exe");
});

test("no resolved path ever drops stream-controller-ladder=1 or injects an unsafe path", () => {
  const cases = [
    { name: "default PATH binary", resolve: () => "yt-dlp" },
    { name: "comma in path", resolve: () => "C:\\Tools,Old\\yt-dlp.exe" },
    { name: "flag-like path", resolve: () => "--script-opts=bad" },
    { name: "probe throws", resolve: () => { throw new Error("probe failed"); } },
  ];
  for (const entry of cases) {
    const args = planLaunchArgs(PIPE, [], null, {}, { resolveYtDlpBinary: entry.resolve });
    const opts = args.filter((arg) => arg.startsWith("--script-opts="));
    assert.deepEqual(opts, ["--script-opts=stream-controller-ladder=1"], entry.name);
  }
});

test("thin ytdl launches hand ytdl_hook the resolved binary, direct launches do not", () => {
  const base = {
    playUrl: "https://video.test/watch?v=abc",
    ipcPipe: PIPE,
    ytdlPath: "C:\\Tools\\yt-dlp.exe",
  };
  const ytdlArgs = buildLaunchArgs({ ...base, useYtdl: true });
  assert.ok(ytdlArgs.includes("--script-opts=ytdl_hook-ytdl_path=C:\\Tools\\yt-dlp.exe"));
  const directArgs = buildLaunchArgs({ ...base, useYtdl: false });
  assert.equal(directArgs.some((arg) => arg.startsWith("--script-opts=")), false);
});
