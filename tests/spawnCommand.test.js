// Stage 8.6: offline coverage for src/utils/spawn.js.
//
// What this file proves:
//   1. buildSpawnOptions() with no argument returns SPAWN_DEFAULTS
//      (shell:false, windowsHide:true).
//   2. buildSpawnOptions() shell default is exactly false.
//   3. buildSpawnOptions() windowsHide default is exactly true.
//   4. buildSpawnOptions() merges caller-supplied options with
//      defaults; caller options win on conflict.
//   5. spawnCommand() composes real options and launches a real
//      child process (we use process.execPath with `-e` so the test
//      is fully offline / cross-platform).
//
// The helper is split into buildSpawnOptions (pure) + spawnCommand
// (thin wrapper) precisely so this test file does not need to
// monkey-patch node:child_process.spawn — ESM static imports
// cannot be reliably monkey-patched.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { buildSpawnOptions, spawnCommand, SPAWN_DEFAULTS } from "../src/utils/spawn.js";

// ---- 1. buildSpawnOptions() defaults: equals SPAWN_DEFAULTS ----

{
  const opts = buildSpawnOptions();
  assert.deepEqual(opts, { shell: false, windowsHide: true });
  assert.equal(opts.shell, SPAWN_DEFAULTS.shell);
  assert.equal(opts.windowsHide, SPAWN_DEFAULTS.windowsHide);
}

// ---- 2. buildSpawnOptions() shell default ----

{
  const opts = buildSpawnOptions();
  assert.equal(opts.shell, false);
}

// ---- 3. buildSpawnOptions() windowsHide default ----

{
  const opts = buildSpawnOptions();
  assert.equal(opts.windowsHide, true);
}

// ---- 4. buildSpawnOptions() caller override / merge ----

{
  const callerEnv = { FOO: "1" };
  const callerStdio = ["pipe", "pipe", "pipe"];
  const opts = buildSpawnOptions({
    env: callerEnv,
    stdio: callerStdio,
  });
  // Defaults preserved.
  assert.equal(opts.shell, false);
  assert.equal(opts.windowsHide, true);
  // Caller-supplied options merged in.
  assert.equal(opts.env, callerEnv);
  assert.deepEqual(opts.stdio, callerStdio);
}

// Caller option overrides default on key conflict.
{
  const opts = buildSpawnOptions({ windowsHide: false });
  assert.equal(opts.windowsHide, false,
    "caller-supplied windowsHide must override the default");
}

// Empty caller options still produces defaults.
{
  const opts = buildSpawnOptions({});
  assert.equal(opts.shell, false);
  assert.equal(opts.windowsHide, true);
}

// ---- 5. spawnCommand() real smoke ----

{
  // Spawn node itself to print `process.exit(0)`. The child should
  // exit with code 0 within a few seconds. We use a manual promise
  // around spawn() (not spawnCommand) to verify that
  // spawnCommand returns the same kind of ChildProcess; if this
  // smoke regresses, the wrapper composition is broken.
  const child = spawnCommand(process.execPath, [
    "-e",
    "process.stdout.write('spawn-ok'); process.exit(0);",
  ]);
  let stdout = "";
  child.stdout.on("data", (c) => { stdout += c.toString("utf8"); });
  const exitCode = await new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("exit", (code) => resolve(code));
    setTimeout(() => reject(new Error("child did not exit within 5s")), 5_000);
  });
  assert.equal(exitCode, 0);
  assert.equal(stdout, "spawn-ok");
}

// spawnCommand() returns a node ChildProcess whose options include
// the merged defaults. We assert via the same direct-spawn pattern
// to verify the composition path without monkey-patching: we just
// spawn node, capture the merged options through env-passed probe
// values, and check the child actually ran with them.
{
  // Use process.execPath with a probe script that reads env vars
  // we passed via buildSpawnOptions. If buildSpawnOptions did not
  // merge correctly, the env vars would not be there.
  const opts = buildSpawnOptions({
    env: { ...process.env, ORIGINROUTER_SPAWN_PROBE: "1" },
  });
  const child = spawn(process.execPath, ["-e",
    "process.stdout.write(process.env.ORIGINROUTER_SPAWN_PROBE || 'missing'); process.exit(0);",
  ], opts);
  let stdout = "";
  child.stdout.on("data", (c) => { stdout += c.toString("utf8"); });
  const exitCode = await new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("exit", (code) => resolve(code));
    setTimeout(() => reject(new Error("child did not exit within 5s")), 5_000);
  });
  assert.equal(exitCode, 0);
  assert.equal(stdout, "1", "buildSpawnOptions env must reach the child process");
}

console.log("spawn command tests ok");

// ---- Windows shim hardening (pure-function coverage) ----
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  execCommandFile,
  quoteWindowsArgument,
  resolveChildProcessTarget,
  resolveWindowsCmdExe,
  resolveWindowsCommand,
  spawnCommand as spawnCommandNamed,
} from "../src/utils/spawn.js";

{
  // quoteWindowsArgument: plain tokens pass through, spaced/empty/metacharacters get quoted.
  assert.equal(quoteWindowsArgument("--global"), "--global");
  assert.equal(quoteWindowsArgument(""), '""');
  assert.equal(quoteWindowsArgument("a b"), '"a b"');
  assert.equal(quoteWindowsArgument('he said "hi"'), '"he said \\"hi\\""');
  assert.equal(quoteWindowsArgument("https://example.test/?a=1&b=2"), '"https://example.test/?a=1&b=2"');
}

{
  // resolveWindowsCmdExe: absolute ComSpec wins, otherwise SystemRoot\System32\cmd.exe.
  assert.equal(
    resolveWindowsCmdExe({ ComSpec: "C:\\Windows\\System32\\cmd.exe" }),
    "C:\\Windows\\System32\\cmd.exe",
  );
  assert.equal(
    resolveWindowsCmdExe({ comspec: '"D:\\Custom\\cmd.exe"' }),
    "D:\\Custom\\cmd.exe",
  );
  assert.equal(
    resolveWindowsCmdExe({ ComSpec: "cmd.exe", SystemRoot: "E:\\Win" }),
    "E:\\Win\\System32\\cmd.exe",
  );
}

{
  // resolveWindowsCommand: qualified paths and extensioned names are kept.
  assert.equal(resolveWindowsCommand("/usr/bin/node"), "/usr/bin/node");
  assert.equal(resolveWindowsCommand("C:\\tools\\x.cmd"), "C:\\tools\\x.cmd");
  assert.equal(resolveWindowsCommand("npm.cmd"), "npm.cmd");
  assert.equal(resolveWindowsCommand("definitely-not-a-real-command-xyz"), "definitely-not-a-real-command-xyz");
}

{
  // resolveChildProcessTarget routes Windows .cmd shims (e.g. codex app-server, agy)
  // through absolute cmd.exe with windowsVerbatimArguments: true using the caller's env.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "or-spawn-win-"));
  try {
    const codexShim = path.join(dir, "codex.cmd");
    const agyShim = path.join(dir, "agy.cmd");
    fs.writeFileSync(codexShim, "");
    fs.writeFileSync(agyShim, "");
    const env = {
      Path: `"${dir}"`,
      PATHEXT: ".EXE;.CMD",
      ComSpec: "C:\\Windows\\System32\\cmd.exe",
    };

    const codexTarget = resolveChildProcessTarget(
      "codex",
      ["app-server", "-c", 'model_provider="originrouter_1"', "--listen", "stdio://"],
      { env },
      { currentPlatform: "win32" },
    );
    assert.equal(codexTarget.command, "C:\\Windows\\System32\\cmd.exe");
    assert.equal(codexTarget.options.windowsVerbatimArguments, true);
    assert.equal(codexTarget.options.windowsHide, true);
    assert.deepEqual(codexTarget.args, [
      "/d",
      "/s",
      "/c",
      `"${codexShim} app-server -c "model_provider=\\"originrouter_1\\"" --listen stdio://"`,
    ]);

    const agyTarget = resolveChildProcessTarget(
      "agy",
      ["models"],
      { env },
      { currentPlatform: "win32" },
    );
    assert.equal(agyTarget.command, "C:\\Windows\\System32\\cmd.exe");
    assert.deepEqual(agyTarget.args, ["/d", "/s", "/c", `"${agyShim} models"`]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

{
  // execCommandFile executes a real command cleanly and captures stdout.
  const { stdout } = await execCommandFile(process.execPath, [
    "-e",
    "process.stdout.write('exec-ok')",
  ]);
  assert.equal(stdout, "exec-ok");
}

{
  // spawnCommand on a non-existent shim must never throw synchronously and
  // must settle asynchronously. Off Windows the child never starts, so spawn
  // emits an error event (the EINVAL/ENOENT contract). On Windows the shim
  // routes through cmd.exe, which starts fine and exits nonzero instead.
  const child = spawnCommandNamed("definitely-not-real-xyz.cmd", ["--version"]);
  const outcome = await new Promise((resolve) => {
    child.once("error", () => resolve("error"));
    child.once("exit", (code) => resolve(code === 0 ? "exit-zero" : "exit-nonzero"));
    setTimeout(() => resolve("timeout"), 15_000);
  });
  if (process.platform === "win32") {
    assert.equal(outcome, "exit-nonzero", "cmd.exe shim route must exit nonzero for a missing command");
  } else {
    assert.equal(outcome, "error", "shim spawn must emit error asynchronously");
  }
}

console.log("spawn command tests ok");
