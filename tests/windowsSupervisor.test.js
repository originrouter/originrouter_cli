import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readWindowsSystemPath, runWindowsDaemonSupervisor } from "../src/daemon/windowsSupervisor.js";

function fixture(t, source) {
  const stateDir = mkdtempSync(join(tmpdir(), "originrouter-supervisor O'Brien 中文 "));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const cli = join(stateDir, "child fixture.cjs");
  writeFileSync(cli, source);
  const args = ["--originrouter-service-home", stateDir, "--cli", cli, "--node", process.execPath];
  return { stateDir, args, log: (name) => join(stateDir, "logs", name) };
}

test("supervisor forwards child exit status, anchors cwd, and rotates logs before append", async (t) => {
  const { stateDir, args, log } = fixture(t, [
    "console.log(JSON.stringify({ argv: process.argv.slice(2), home: process.env.ORIGINROUTER_HOME, cwd: process.cwd() }));",
    'console.error("fixture stderr");',
    "process.exitCode = 23;",
  ].join("\n"));
  mkdirSync(join(stateDir, "logs"));
  writeFileSync(log("daemon.out.log"), "old output");
  truncateSync(log("daemon.out.log"), 10 * 1024 * 1024);
  const code = await runWindowsDaemonSupervisor(args, { readPath: () => process.env.PATH, env: { ...process.env } });
  assert.equal(code, 23);
  assert.deepEqual(JSON.parse(readFileSync(log("daemon.out.log"), "utf8")), {
    argv: ["daemon", "--originrouter-service-home", stateDir],
    home: stateDir,
    cwd: homedir(),
  });
  assert.ok(existsSync(log("daemon.out.log.1")));
  assert.match(readFileSync(log("daemon.err.log"), "utf8"), /fixture stderr/);
});

test("five quick restarts trip the circuit breaker and refresh PATH each time", async (t) => {
  const { args, log } = fixture(t, "console.log(process.env.PATH); process.exitCode = 75;");
  let pathReads = 0;
  const sleeps = [];
  const code = await runWindowsDaemonSupervisor(args, {
    readPath: () => "path-" + ++pathReads,
    sleep: async (ms) => { sleeps.push(ms); },
    env: { ...process.env },
  });
  assert.equal(code, 1);
  assert.deepEqual(sleeps, [1000, 1000, 1000, 1000]);
  assert.equal(pathReads, 5);
  assert.equal(readFileSync(log("daemon.out.log"), "utf8").trim().split(/\r?\n/).length, 5);
  assert.match(readFileSync(log("daemon.err.log"), "utf8"), /daemon restarted rapidly 5 times/);
});

test("failed-start marker prevents launching a child", async (t) => {
  const { stateDir, args, log } = fixture(t, "process.exitCode = 23;");
  writeFileSync(join(stateDir, "service-start-failed"), "failed");
  assert.equal(await runWindowsDaemonSupervisor(args, {
    readPath: () => assert.fail("PATH should not be queried"),
    env: {},
  }), 0);
  assert.equal(existsSync(log("daemon.out.log")), false);
});

test("an executable that cannot be spawned logs the error", async (t) => {
  const { stateDir, args, log } = fixture(t, "");
  args[5] = join(stateDir, "absent-node.exe");
  assert.equal(await runWindowsDaemonSupervisor(args, { readPath: () => "", env: {} }), 1);
  assert.match(readFileSync(log("daemon.err.log"), "utf8"), /ENOENT/);
});

test("registry PATH expands environment variables and ignores Windows path casing", () => {
  const calls = [];
  const path = readWindowsSystemPath({
    exec(command, args) {
      assert.equal(command, "reg.exe");
      calls.push(args[1]);
      return args[1].startsWith("HKCU")
        ? "    Path    REG_EXPAND_SZ    c:\\WINDOWS\\SYSTEM32;%USERPROFILE%\\my bin\r\n"
        : Buffer.from("\r\n    Path    REG_EXPAND_SZ    %SystemRoot%\\System32;C:\\bin\r\n", "utf16le");
    },
    nodePath: "C:\\Program Files\\nodejs\\node.exe",
    cliPath: "C:\\OriginRouter\\launcher.cjs",
    env: { SystemRoot: "C:\\Windows", USERPROFILE: "C:\\Users\\alice", APPDATA: "C:\\Users\\alice\\AppData\\Roaming" },
  });
  assert.equal(calls.length, 2);
  assert.deepEqual(path.split(";"), [
    "C:\\Program Files\\nodejs", "C:\\OriginRouter", "C:\\Windows\\System32", "C:\\bin",
    "C:\\Users\\alice\\my bin", "C:\\Users\\alice\\AppData\\Roaming\\npm", "C:\\Users\\alice\\.local\\bin",
  ]);
});
