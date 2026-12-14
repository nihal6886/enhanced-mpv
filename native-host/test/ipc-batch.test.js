"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { openIpcSession } = require("../ipc-batch");

class FakeSocket extends EventEmitter {
  constructor() {
    super();
    this.writes = [];
    this.destroyed = false;
  }
  write(data) { this.writes.push(data); return true; }
  end() {}
  destroy() { this.destroyed = true; this.emit("close"); }
  feed(message) { this.emit("data", Buffer.from(JSON.stringify(message) + "\n", "utf8")); }
}

function makeSession() {
  const socket = new FakeSocket();
  const session = openIpcSession("\\\\.\\pipe\\test", { connect: () => socket });
  return { socket, session };
}

function frames(socket) {
  return socket.writes.flatMap((chunk) => chunk.split("\n").filter(Boolean).map((line) => JSON.parse(line)));
}

test("batches independent commands into one write and restores caller order", async () => {
  const { socket, session } = makeSession();
  const pending = session.batchSend([
    ["get_property", "duration"],
    ["get_property", "filename"],
    ["get_property", "sid"],
  ], 1000);
  assert.equal(socket.writes.length, 1, "three commands must share one socket write");
  const sent = frames(socket);
  assert.equal(sent.length, 3);

  socket.feed({ request_id: sent[2].request_id, error: "success", data: 3 });
  socket.feed({ request_id: sent[0].request_id, error: "success", data: 100 });
  socket.feed({ request_id: sent[1].request_id, error: "success", data: "a.m3u8" });
  const replies = await pending;

  assert.deepEqual(replies.map((reply) => reply.data), [100, "a.m3u8", 3]);
  assert.equal(session.pendingCount, 0);
  session.close();
});

test("a timed-out batch rejects once and leaves the session usable", async () => {
  const { socket, session } = makeSession();
  const pending = session.batchSend([["get_property", "duration"]], 20);
  const sent = frames(socket);
  await assert.rejects(pending, /ipc timeout/);
  assert.equal(session.pendingCount, 0);

  // A late reply is dropped, not routed into the next command.
  socket.feed({ request_id: sent[0].request_id, error: "success", data: 99 });
  const next = session.batchSend([["get_property", "filename"]], 500);
  const nextSent = frames(socket).at(-1);
  socket.feed({ request_id: nextSent.request_id, error: "success", data: "b.m3u8" });
  assert.equal((await next)[0].data, "b.m3u8");
  session.close();
});

test("close rejects pending commands and rejects later sends", async () => {
  const { session } = makeSession();
  const pending = session.batchSend([["get_property", "duration"]], 1000);
  session.close();
  await assert.rejects(pending, /ipc session closed/);
  await assert.rejects(session.send(["get_property", "duration"]), /ipc session closed/);
  assert.equal(session.closed, true);
});

test("forwards mpv events by name", async () => {
  const { socket, session } = makeSession();
  const seen = [];
  session.onEvent("file-loaded", (message) => seen.push(message));
  session.onEvent("*", (message) => seen.push(message));
  socket.feed({ event: "file-loaded", playlist_entry_id: 1 });
  socket.feed({ event: "property-change", id: 2, name: "filename", data: "x" });
  assert.equal(seen[0].event, "file-loaded");
  assert.equal(seen.some((message) => message.event === "property-change"), true);
  session.close();
});

test("file-loaded resolves from observed idle-active plus filename", async () => {
  const { socket, session } = makeSession();
  const pending = session.waitForFileLoadedEvent(500);
  const observes = frames(socket).filter((frame) => frame.command[0] === "observe_property");
  assert.equal(observes.length, 2);

  socket.feed({ event: "property-change", id: 2, name: "filename", data: "video.m3u8" });
  socket.feed({ event: "property-change", id: 1, name: "idle-active", data: false });
  assert.equal(await pending, true);
  session.close();
});

test("file-loaded event wins even when the properties are slow", async () => {
  const { socket, session } = makeSession();
  const pending = session.waitForFileLoadedEvent(500);
  socket.feed({ event: "file-loaded" });
  assert.equal(await pending, true);
  session.close();
});

test("file-loaded times out cleanly when nothing loads", async () => {
  const { session } = makeSession();
  assert.equal(await session.waitForFileLoadedEvent(20), false);
  assert.equal(session.pendingCount, 2, "observe replies are still outstanding");
  session.close();
  assert.equal(session.pendingCount, 0);
});

test("a scoped file-loaded wait rejects the previous entry and remembers a matching early event", async () => {
  const { socket, session } = makeSession();
  const expected = { index: 0, url: "https://media.example.test/new/video.m3u8", previousIds: new Set([9]) };
  let playlist = [{ id: 9, filename: "https://media.example.test/old/video.m3u8", playing: true }];
  const write = socket.write.bind(socket);
  socket.write = (chunk) => {
    write(chunk);
    for (const line of chunk.trim().split("\n")) {
      const { command, request_id } = JSON.parse(line);
      const data = command[1] === "playlist" ? playlist : null;
      queueMicrotask(() => socket.feed({ request_id, error: "success", data }));
    }
  };
  socket.feed({ event: "start-file", playlist_entry_id: 9 });
  const stale = session.waitForFileLoadedEvent(30, expected);
  socket.feed({ event: "file-loaded" });
  assert.equal(await stale, false);
  playlist = [{ id: 10, filename: expected.url, playing: true }];
  socket.feed({ event: "start-file", playlist_entry_id: 10 });
  socket.feed({ event: "file-loaded" });
  assert.equal(await session.waitForFileLoadedEvent(100, expected), true);
  assert.equal(expected.entryId, 10);
  socket.feed({ event: "start-file", playlist_entry_id: 11 });
  playlist = [{ id: 11, filename: expected.url, playing: true }];
  assert.equal(await session.ownsFileLoad(expected), false);
  session.close();
});

test("currentLoad tracks generation across start, loaded, end and close", async () => {
  const { socket, session } = makeSession();
  assert.deepEqual(session.currentLoad(), { id: null, generation: 0, loaded: false });
  socket.feed({ event: "start-file", playlist_entry_id: 41 });
  assert.deepEqual(session.currentLoad(), { id: 41, generation: 1, loaded: false });
  socket.feed({ event: "file-loaded", playlist_entry_id: 41 });
  assert.deepEqual(session.currentLoad(), { id: 41, generation: 1, loaded: true });
  socket.feed({ event: "start-file", playlist_entry_id: 42 });
  assert.deepEqual(session.currentLoad(), { id: 42, generation: 2, loaded: false },
    "a same-path replacement advances the generation instead of satisfying the old load");
  socket.feed({ event: "file-loaded", playlist_entry_id: 42 });
  socket.feed({ event: "end-file", playlist_entry_id: 42 });
  assert.equal(session.currentLoad().id, null);
  assert.equal(session.currentLoad().loaded, false);
  assert.equal(session.currentLoad().generation, 3);
  session.close();
  assert.deepEqual(session.currentLoad(), { id: null, generation: 3, loaded: false });
});

test("late connect confirms the current entry twice", async () => {
  const { socket, session } = makeSession();
  const expected = { index: 0, url: "https://media.example.test/video.m3u8" };
  let playlistReads = 0;
  const write = socket.write.bind(socket);
  socket.write = (chunk) => {
    write(chunk);
    for (const line of chunk.trim().split("\n")) {
      const { command, request_id } = JSON.parse(line);
      let data = null;
      if (command[1] === "playlist") {
        playlistReads++;
        data = [{ id: 77, filename: expected.url, playing: true }];
      } else if (command[1] === "time-pos") {
        data = 12.5;
      }
      queueMicrotask(() => socket.feed({ request_id, error: "success", data }));
    }
  };
  assert.equal(await session.waitForFileLoadedEvent(500, expected), true);
  assert.ok(playlistReads >= 2, "the scoped readiness poll confirms identity twice");
  assert.equal(expected.entryId, 77);
  session.close();
});

function autoReply(socket, handler) {
  const write = socket.write.bind(socket);
  socket.write = (chunk) => {
    write(chunk);
    for (const line of chunk.trim().split("\n")) {
      if (!line) continue;
      const { command, request_id } = JSON.parse(line);
      const data = handler(command);
      if (data === "hold") continue;
      queueMicrotask(() => socket.feed({ request_id, error: "success", data }));
    }
  };
}

test("a late scoped poll publishes the same loaded entry to the session and scope", async () => {
  const { createLoadScope } = require("../load-scope");
  const { socket, session } = makeSession();
  const url = "https://media.example.test/video.m3u8";
  const expected = { index: 0, url };
  autoReply(socket, (command) => {
    if (command[1] === "playlist") return [{ id: 1, filename: url, playing: true }];
    if (command[1] === "time-pos") return 12.5;
    return null;
  });
  // ID-less file-loaded alone proves nothing (the QA page capture).
  socket.feed({ event: "file-loaded" });
  assert.deepEqual(session.currentLoad(), { id: null, generation: 0, loaded: false });

  assert.equal(await session.waitForFileLoadedEvent(500, expected), true);
  assert.equal(expected.entryId, 1);
  assert.deepEqual(session.currentLoad(), { id: 1, generation: 0, loaded: true },
    "the poll publishes loaded identity in generation 0 before resolving");

  const scope = createLoadScope({ session, expected });
  assert.equal(await scope.loaded(500), true, "the scope accepts the published identity");
  assert.equal(await scope.owns(), true);
  assert.equal((await scope.send(["get_property", "sid"])).error, "success",
    "a guarded send runs on the published load");

  // A delayed ID-less notification for the same load cannot erase the proof.
  socket.feed({ event: "file-loaded" });
  assert.deepEqual(session.currentLoad(), { id: 1, generation: 0, loaded: true });
  assert.equal(await scope.owns(), true);

  // Replacement start, matching end and close each revoke ownership.
  socket.feed({ event: "start-file", playlist_entry_id: 2 });
  assert.deepEqual(session.currentLoad(), { id: 2, generation: 1, loaded: false });
  assert.equal(await scope.owns(), false, "replacement start revokes the published proof");
  socket.feed({ event: "file-loaded", playlist_entry_id: 2 });
  socket.feed({ event: "end-file", playlist_entry_id: 2 });
  assert.equal(session.currentLoad().loaded, false);
  session.close();
  assert.deepEqual(session.currentLoad(), { id: null, generation: 2, loaded: false });
  assert.equal(session.pendingCount, 0);
});

test("a stale or incomplete poll cannot publish a loaded entry", async (t) => {
  const url = "https://media.example.test/video.m3u8";
  const playing = (id) => [{ id, filename: url, playing: true }];

  await t.test("withheld confirming reply after a generation advance", async () => {
    const { socket, session } = makeSession();
    const expected = { index: 0, url };
    let playlistReads = 0;
    let heldRequestId = null;
    autoReply(socket, (command) => {
      if (command[1] === "playlist") {
        playlistReads++;
        return playlistReads === 1 ? playing(1) : "hold";
      }
      if (command[1] === "time-pos") return 2.0;
      return null;
    });
    // Capture the withheld request id from the raw write stream.
    const writeFrames = socket.write.bind(socket);
    socket.write = (chunk) => {
      for (const line of chunk.trim().split("\n")) {
        if (!line) continue;
        const { command, request_id } = JSON.parse(line);
        if (command[1] === "playlist") heldRequestId = request_id;
      }
      writeFrames(chunk);
    };
    const pending = session.waitForFileLoadedEvent(150, expected);
    await new Promise((resolve) => setTimeout(resolve, 20));
    socket.feed({ event: "start-file", playlist_entry_id: 9 });
    assert.ok(heldRequestId != null, "the confirming playlist reply is withheld");
    socket.feed({ request_id: heldRequestId, error: "success", data: playing(1) });
    assert.equal(await pending, false,
      "a generation advance before the confirming reply lands blocks promotion");
    assert.equal(expected.entryId, undefined);
    assert.equal(session.currentLoad().loaded, false);
    session.close();
    assert.equal(session.pendingCount, 0, "pending replies are cleaned up on close");
  });

  const noPublish = async (label, { events = [], playlist, timePos = 1, previousIds } = {}) => {
    await t.test(label, async () => {
      const { socket, session } = makeSession();
      const expected = { index: 0, url, ...(previousIds ? { previousIds } : {}) };
      autoReply(socket, (command) => {
        if (command[1] === "playlist") return playlist;
        if (command[1] === "time-pos") return timePos;
        return null;
      });
      for (const event of events) socket.feed(event);
      assert.equal(await session.waitForFileLoadedEvent(80, expected), false, label);
      assert.equal(expected.entryId, undefined, label + ": entryId stays unpinned");
      assert.equal(session.currentLoad().loaded, false, label + ": nothing published");
      session.close();
      assert.equal(session.pendingCount, 0);
    });
  };

  await noPublish("previous entry id", { playlist: playing(1), previousIds: new Set([1]) });
  await noPublish("ended entry id", {
    events: [{ event: "end-file", playlist_entry_id: 5 }], playlist: playing(5),
  });
  await noPublish("invalid time-pos", { playlist: playing(1), timePos: null });
  await noPublish("missing playlist id", { playlist: [{ filename: url, playing: true }] });
  await noPublish("observed start without file-loaded", {
    events: [{ event: "start-file", playlist_entry_id: 1 }], playlist: playing(1),
  });
});
