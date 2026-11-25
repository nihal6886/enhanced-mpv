"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { dispatchPlay, executeColdLaunch } = require("../launch-daemon");

test("executeColdLaunch sends set_property pause false after loadfile with ytdl=yes for page URLs", async () => {
  const sentBatches = [];
  const sentSingle = [];
  const ok = await executeColdLaunch(
    { id: "yt-dub", url: "https://www.youtube.com/watch?v=O8yWDJDyu70", title: "Dubbed" },
    12,
    "Dubbed",
    {
      ensureStandbyMpv: async () => {},
      connectPersistentSocket: async () => ({}),
      sendPersistentIpcBatch: async (cmds) => {
        sentBatches.push(cmds);
        return cmds.map(() => ({ error: "success" }));
      },
      sendPersistentIpc: async (cmd) => {
        sentSingle.push(cmd);
        return { error: "success" };
      },
    },
  );
  assert.equal(ok, true);
  assert.equal(sentBatches.length, 1);
  const cmds = sentBatches[0];
  const loadfileIdx = cmds.findIndex((c) => c[0] === "loadfile");
  const unpauseIdx = cmds.findIndex((c) => c[0] === "set_property" && c[1] === "pause" && c[2] === false);
  assert.ok(loadfileIdx >= 0, "loadfile command must be sent");
  assert.equal(unpauseIdx, loadfileIdx + 1, "set_property pause false must follow loadfile");
  assert.equal(cmds[loadfileIdx][1], "https://www.youtube.com/watch?v=O8yWDJDyu70");
  assert.equal(cmds[loadfileIdx][4].ytdl, "yes");
  assert.ok(sentSingle.some((c) => c[0] === "script-message" && c[1] === "enhanced-mpv-loading"));
});

test("dispatchPlay hands page URL to executeColdLaunch when resolver returns null (multi-language fallback)", async () => {
  const launched = [];
  const result = await dispatchPlay(
    { url: "https://www.youtube.com/watch?v=O8yWDJDyu70", title: "Dubbed", tabId: 42 },
    {
      resolveSession: async () => null,
      executeColdLaunch: async (candidate, startTime, title) => {
        launched.push({ candidate, startTime, title });
        return true;
      },
    },
  );
  assert.equal(result.status, 200);
  assert.equal(result.body.ok, true);
  assert.equal(launched.length, 1);
  assert.equal(launched[0].candidate.url, "https://www.youtube.com/watch?v=O8yWDJDyu70");
});

test("dispatchPlay falls back to executeColdLaunch with page URL on resolver error or timeout", async () => {
  const launched = [];
  const result = await dispatchPlay(
    { url: "https://www.youtube.com/watch?v=jNQXAC9IVRw", title: "Zoo", tabId: 43 },
    {
      resolveSession: async () => { throw new Error("yt-dlp resolver timed out"); },
      executeColdLaunch: async (candidate, startTime, title) => {
        launched.push({ candidate, startTime, title });
        return true;
      },
    },
  );
  assert.equal(result.status, 200);
  assert.equal(result.body.ok, true);
  assert.equal(launched.length, 1);
  assert.equal(launched[0].candidate.url, "https://www.youtube.com/watch?v=jNQXAC9IVRw");
});

test("executeColdLaunch keeps ytdl=yes for direct stream URLs so @ytdl_hook stays loaded", async () => {
  const sentBatches = [];
  const ok = await executeColdLaunch(
    { id: "yt-direct", url: "https://rr2---sn.googlevideo.com/videoplayback?id=1", title: "Direct" },
    0,
    "Direct",
    {
      ensureStandbyMpv: async () => {},
      connectPersistentSocket: async () => ({}),
      sendPersistentIpcBatch: async (cmds) => {
        sentBatches.push(cmds);
        return cmds.map(() => ({ error: "success" }));
      },
      sendPersistentIpc: async () => ({ error: "success" }),
    },
  );
  assert.equal(ok, true);
  const loadfileCmd = sentBatches[0].find((c) => c[0] === "loadfile");
  assert.equal(loadfileCmd[4].ytdl, "yes");
});

test.after(() => {
  setTimeout(() => process.exit(0), 50).unref();
});
