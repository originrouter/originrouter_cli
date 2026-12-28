import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";

import { copyWorkspaceSelection } from "../src/commands/agentWorkspace/terminalSelection.js";

// A child process whose behaviour each test chooses.
function fakeSpawn(behaviour) {
  const spawned = [];
  const spawnFn = (cmd, args) => {
    const child = new EventEmitter();
    child.stdin = new EventEmitter();
    let hold = null;
    child.killed = false;
    child.kill = () => {
      child.killed = true;
      if (hold) {
        clearInterval(hold);
        hold = null;
      }
    };
    child.stdin.end = () => {
      const mode = behaviour(cmd);
      if (mode === "ok") setImmediate(() => child.emit("close", 0));
      if (mode === "missing") setImmediate(() => child.emit("error", Object.assign(new Error("ENOENT"), { code: "ENOENT" })));
      if (mode === "epipe") setImmediate(() => child.stdin.emit("error", Object.assign(new Error("EPIPE"), { code: "EPIPE" })));
      if (mode === "hang") hold = setInterval(() => {}, 1000);
    };
    spawned.push({ cmd, args, child });
    return child;
  };
  return { spawnFn, spawned };
}

const tty = () => ({ isTTY: true, written: [], write(value) { this.written.push(value); } });

test("headless Linux skips X and Wayland tools and uses OSC 52", async () => {
  const { spawnFn, spawned } = fakeSpawn(() => "ok");
  const output = tty();
  assert.equal(await copyWorkspaceSelection("hello", output, { spawnFn, platform: "linux", env: {} }), true);
  assert.equal(spawned.length, 0);
  assert.equal(output.written[0], `\x1b]52;c;${Buffer.from("hello").toString("base64")}\x07`);
});

test("OSC 52 is not written to a non-TTY or for an oversized selection", async () => {
  const { spawnFn } = fakeSpawn(() => "ok");
  const pipe = { isTTY: false, written: [], write(value) { this.written.push(value); } };
  assert.equal(await copyWorkspaceSelection("hello", pipe, { spawnFn, platform: "linux", env: {} }), false);
  assert.equal(pipe.written.length, 0);
  const output = tty();
  assert.equal(await copyWorkspaceSelection("x".repeat(65537), output, { spawnFn, platform: "linux", env: {} }), false);
  assert.equal(output.written.length, 0);
});

test("a broken pipe or missing tool falls through to the next tool without throwing", async () => {
  const { spawnFn, spawned } = fakeSpawn((cmd) => (cmd === "wl-copy" ? "epipe" : cmd === "xclip" ? "missing" : "ok"));
  assert.equal(await copyWorkspaceSelection("hello", tty(), { spawnFn, platform: "linux", env: { DISPLAY: ":0" } }), true);
  assert.deepEqual(spawned.map((item) => item.cmd), ["wl-copy", "xclip", "xsel"]);
});

test("a tool that never exits is killed after the timeout", async () => {
  const { spawnFn, spawned } = fakeSpawn(() => "hang");
  const output = tty();
  const result = await copyWorkspaceSelection("hello", output, { spawnFn, platform: "linux", env: { WAYLAND_DISPLAY: "wayland-0" }, timeoutMs: 5 });
  assert.equal(result, true, "falls back to OSC 52 once every tool timed out");
  assert.equal(spawned.length, 3);
  assert.ok(spawned.every((item) => item.child.killed));
});

test("macOS and Windows use their own clipboard tool", async () => {
  for (const [platform, cmd] of [["darwin", "pbcopy"], ["win32", "clip"]]) {
    const { spawnFn, spawned } = fakeSpawn(() => "ok");
    assert.equal(await copyWorkspaceSelection("hi", null, { spawnFn, platform, env: {} }), true);
    assert.deepEqual(spawned.map((item) => item.cmd), [cmd]);
  }
});
