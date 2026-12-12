"use strict";

// Exercise the actual mpv Lua/IPC transaction with a simulated browser clock.
// Null VO cannot verify compositor focus or physical audio output.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const assert = require("node:assert/strict");
const { start, stop } = require("../fixtures/server");
const { handle, launchPlanned } = require("../../native-host/index");
const { sendIpc } = require("../../native-host/mpv-launcher");

async function main() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "mpv-handoff-"));
  process.env.ENHANCED_MPV_CONFIG_DIR = temp;
  process.env.ENHANCED_MPV_CACHE_DIR = temp;
  const fixture = await start();
  try {
    for (const [label, candidates, fallback] of [
      ["MP4", [{ url: fixture.urls.mp4, kind: "mp4" }]],
      ["HLS", [{ url: fixture.urls.master, kind: "hls-master" }]],
      ["split HLS", [{ url: fixture.urls.splitVideo, kind: "hls-video-only" },
        { url: fixture.urls.splitAudio, kind: "hls-audio-only" }]],
      ["loader", [{ url: fixture.urls.mp4, kind: "mp4" }], "initial"],
      ["lost lock", [{ url: fixture.urls.mp4, kind: "mp4" }], "late"],
    ]) {
      const source = candidates[0].url;
      const pipe = require("../../native-host/resolve-cache").uniqueIpcPipe(process.pid, 1);
      const stages = [];
      const commands = [];
      let mutedBefore, mutedAfter, returnRequestedAt, returnMs;
      let returnAttempts = 0;
      let loaderPaints = 0;
      let loaderBypasses = 0;
      const launchAt = performance.now();
      let commitMs, firstFrameMs;
      const receive = async (event) => {
        if (event.event === "first-frame") firstFrameMs = event.ms;
        if (event.event !== "handoff") return;
        if (event.stage === "position") assert.equal(event.advancing, true);
        stages.push(event.stage);
        console.log("mpv handoff " + event.stage);
        const control = (op, position) => handle({ action: "handoffControl", launchId: event.launchId, op, position });
        if (event.stage === "unlocked") {
          mutedBefore = (await sendIpc(["get_property", "mute"], pipe)).data;
          await control("loader", 0);
        } else if (event.stage === "position" && fallback === "late") {
          await control("commit", event.position + 5);
        } else if (event.stage === "position" && stages.length === 1) {
          mutedBefore = (await sendIpc(["get_property", "mute"], pipe)).data;
          await control("align", 1);
        } else if (event.stage === "position") {
          await control("commit", event.position);
        } else if (event.stage === "committed") {
          commitMs = Math.round(performance.now() - launchAt);
          mutedAfter = (await sendIpc(["get_property", "mute"], pipe)).data;
          await control("finish");
          returnRequestedAt = performance.now();
          await sendIpc(["script-message", "enhanced-mpv-browser-return"], pipe);
        } else if (event.stage === "return-request") {
          await control("beginReturn");
        } else if (event.stage === "return") {
          assert.equal((await sendIpc(["get_property", "pause"], pipe)).data, true);
          if (++returnAttempts === 1) {
            await control("returnFailed");
            // IPC acknowledges script-message delivery before Lua has necessarily run.
            const deadline = performance.now() + 750;
            while ((await sendIpc(["get_property", "pause"], pipe)).data !== false) {
              assert.ok(performance.now() < deadline, "mpv did not resume after a rejected return");
              await new Promise((resolve) => setTimeout(resolve, 10));
            }
            returnRequestedAt = performance.now();
            await sendIpc(["script-message", "enhanced-mpv-browser-return"], pipe);
          } else {
            returnMs = Math.round(performance.now() - returnRequestedAt);
            await control("returned");
          }
        }
      };
      const watchdog = setTimeout(() => { void sendIpc(["quit"], pipe); }, 15000);
      await launchPlanned({ action: "launchHandoff", handoffSource: source, handoffLoader: fallback === "initial",
        intent: { candidates: candidates.map((item) => ({ ...item,
          headers: { Referer: fixture.appOrigin + "/watch", Origin: fixture.appOrigin } })) } },
      (event) => commands.push(receive(event)), {
        ipcPipe: pipe, allowLoopback: true, originStrategy: false, idleQuitGraceMs: 300,
        extraMpvArgs: ["--config-dir=" + path.resolve(__dirname, "../../mpv-config"),
          "--vo=null", "--ao=null", "--msg-level=loading_screen=info"],
        spawn(bin, args, options) {
          const child = require("node:child_process").spawn(bin, args, options);
          for (const input of [child.stdout, child.stderr].filter(Boolean)) {
            require("node:readline").createInterface({ input }).on("line", (line) => {
              if (line.includes("enhanced-mpv-loading:") && line.endsWith("overlay visible")) loaderPaints++;
              if (line.includes("enhanced-mpv-loading:") && line.endsWith("browser owns startup")) loaderBypasses++;
            });
          }
          return child;
        },
      }).finally(() => clearTimeout(watchdog));
      await Promise.all(commands);
      const startup = fallback === "initial" ? ["unlocked"] :
        fallback === "late" ? ["position", "unlocked"] : ["position", "position"];
      assert.deepEqual(stages, [...startup, "committed", "return-request", "return", "return-request", "return"]);
      assert.equal(mutedBefore, true);
      assert.equal(mutedAfter, false);
      if (fallback) assert.ok(loaderPaints > 0, "Paper & Ink must paint on loss of lock");
      else assert.equal(loaderPaints, 0, "the aligned entry must reveal directly");
      assert.equal(loaderBypasses, fallback === "initial" ? 0 : 1);
      console.log(JSON.stringify({ label, commitMs, firstFrameMs, loaderPaints, loaderBypasses, returnMs }));
    }
  } finally {
    await stop(fixture);
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

main().catch((error) => { console.error(error.message); process.exitCode = 1; });
