import assert from "node:assert/strict";
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { rotateLogFileIfNeeded } from "../src/utils/logRotation.js";

test("10 MiB rotation retains one backup and skips missing or small files", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "originrouter-log-rotation-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "daemon.out.log");
  const backupPath = path + ".1";
  const options = { maxBytes: 5 };
  assert.deepEqual(rotateLogFileIfNeeded(path, options), { rotated: false });
  writeFileSync(path, "old");
  assert.deepEqual(rotateLogFileIfNeeded(path, options), { rotated: false });
  writeFileSync(path, "first");
  assert.deepEqual(rotateLogFileIfNeeded(path, options), { rotated: true, backupPath });
  assert.equal(readFileSync(backupPath, "utf8"), "first");
  writeFileSync(path, "second");
  assert.deepEqual(rotateLogFileIfNeeded(path, options), { rotated: true, backupPath });
  assert.equal(readFileSync(backupPath, "utf8"), "second");
  assert.equal(existsSync(path), false);
});

test("launchd and systemd can keep appending through the original log descriptor", { skip: process.platform === "win32" }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "originrouter-open-log-"));
  const path = join(dir, "daemon.err.log");
  const fd = openSync(path, "a");
  t.after(() => {
    closeSync(fd);
    rmSync(dir, { recursive: true, force: true });
  });
  writeSync(fd, "earlier output");
  assert.deepEqual(rotateLogFileIfNeeded(path, { maxBytes: 5, openFd: fd }), {
    rotated: true, backupPath: path + ".1",
  });
  writeSync(fd, "current output");
  assert.equal(readFileSync(path, "utf8"), "current output");
  assert.equal(readFileSync(path + ".1", "utf8"), "earlier output");
});
