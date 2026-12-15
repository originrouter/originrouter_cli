import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { atomicWriteFileSync, renameSyncWithWindowsRetry } from "../src/utils/atomicFile.js";

test("atomic writes publish text and JSON and clean up when renaming fails", (t) => {
  const root = mkdtempSync(join(tmpdir(), "originrouter-atomic-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "state");
  const target = join(dir, "config.json");
  atomicWriteFileSync(target, "text", { ensureDir: true });
  assert.equal(readFileSync(target, "utf8"), "text");
  atomicWriteFileSync(target, JSON.stringify({ connected: true }), { mode: 0o600 });
  assert.deepEqual(JSON.parse(readFileSync(target, "utf8")), { connected: true });
  assert.throws(() => atomicWriteFileSync(target, "partial", {
    rename: () => { throw Object.assign(new Error(), { code: "ENOENT" }); },
  }), { code: "ENOENT" });
  assert.deepEqual(JSON.parse(readFileSync(target, "utf8")), { connected: true });
  assert.deepEqual(readdirSync(dir), ["config.json"]);
});

for (const [currentPlatform, failures, delays] of [
  ["win32", ["EPERM", "EBUSY"], [10, 25]],
  ["win32", ["EBUSY", "EACCES", "EPERM", "EBUSY"], [10, 25, 50]],
  ["win32", ["ENOENT"], []],
  ["darwin", ["EPERM"], []],
  ["linux", ["EPERM"], []],
]) {
  test(currentPlatform + " rename with " + failures.join(", "), () => {
    let calls = 0;
    const sleeps = [];
    const rename = () => {
      const code = failures[calls++];
      if (code) throw Object.assign(new Error(), { code });
    };
    const run = () => renameSyncWithWindowsRetry("temp", "target", {
      currentPlatform, rename, sleep: (ms) => sleeps.push(ms),
    });
    if (failures.length === 2) run();
    else assert.throws(run, { code: failures.at(-1) });
    assert.equal(calls, delays.length + 1);
    assert.deepEqual(sleeps, delays);
  });
}
