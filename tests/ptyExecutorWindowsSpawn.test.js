// Coverage for Windows spawn-target resolution and error handling in PtyExecutor.
//
// What this file proves:
//   1. Off Windows, the spawn target passes through unchanged.
//   2. On Windows, a bare name (claude / codex / agy) resolving to a .cmd/.bat
//      shim is routed through an absolute cmd.exe path with a verbatim string
//      command line (NOT an argv array) so:
//        - node-pty's ConPTY never runs path_util::get_shell_path("cmd.exe"),
//          which returns "" and throws "File not found: " when cwd is
//          C:\Windows\System32 (default for elevated cmd.exe).
//        - node-pty's argsToCommandLine() takes its verbatim isCommandLine()
//          branch instead of escaping the /c quotes into `\"...\"`.
//   3. On Windows, a bare name resolving to a real .exe is replaced with its
//      absolute path, honoring env.Path (case-insensitive), quoted PATH entries,
//      and dynamic PATHEXT.
//   4. formatPtySpawnError() turns node-pty's opaque "File not found: " into an
//      actionable ENOENT naming the missing command.
//   5. When `originrouter claude` fails to spawn its agent binary, the CLI
//      cleans up its timers/servers and exits promptly instead of hanging until
//      Ctrl+C.
//   6. On real Windows (CI windows-2022), PtyExecutor actually spawns a .cmd
//      shim from C:\Windows\System32 and receives its output cleanly.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";

import {
  disposeWindowsConptyResources,
  formatPtySpawnError,
  PtyExecutor,
  resolvePtySpawnTarget,
} from "../src/executors/ptyExecutor.js";

const require = createRequire(import.meta.url);
const { argsToCommandLine } = require("node-pty/lib/windowsPtyAgent");

const WIN_ENV = {
  ComSpec: "C:\\Windows\\System32\\cmd.exe",
  SystemRoot: "C:\\Windows",
  PATHEXT: ".COM;.EXE;.BAT;.CMD",
};

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const cliBin = path.join(repoRoot, "bin", "originrouter.js");

function withFakeInstallDir(files, run, { quotedPath = false, extraEnv = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "or-pty-win-"));
  try {
    for (const name of files) {
      fs.writeFileSync(path.join(dir, name), "");
    }
    const env = {
      ...WIN_ENV,
      ...extraEnv,
      Path: quotedPath ? `"${dir}"` : dir,
    };
    run(dir, env);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("non-Windows platforms pass the spawn target through unchanged", () => {
  for (const platform of ["darwin", "linux", "freebsd"]) {
    for (const agent of ["claude", "codex", "agy"]) {
      assert.deepEqual(
        resolvePtySpawnTarget(agent, ["--settings", "x.json"], { platform }),
        { command: agent, args: ["--settings", "x.json"] },
      );
    }
  }
});

test("Windows routes claude/codex/agy .cmd shims through absolute cmd.exe with verbatim string args", () => {
  withFakeInstallDir(["claude.cmd", "codex.cmd", "agy.cmd"], (dir, env) => {
    for (const agent of ["claude", "codex", "agy"]) {
      const shimPath = path.join(dir, `${agent}.cmd`);
      const args = [
        "--plugin-dir",
        "C:\\Users\\mhx\\.originrouter\\tmp\\claude-hooks\\turn-BcA6Zf",
        "--settings",
        "C:\\Users\\mhx\\.originrouter\\tmp\\claude-hooks\\session-hook-5148.json",
      ];
      const target = resolvePtySpawnTarget(agent, args, { platform: "win32", env });

      // Must be an absolute cmd.exe path so node-pty skips get_shell_path().
      assert.equal(target.command, "C:\\Windows\\System32\\cmd.exe");
      assert.ok(path.win32.isAbsolute(target.command));

      // Must be a verbatim string so node-pty does NOT escape quotes into `\"`.
      assert.equal(typeof target.args, "string");
      assert.equal(
        target.args,
        `/d /s /c "${shimPath} --plugin-dir C:\\Users\\mhx\\.originrouter\\tmp\\claude-hooks\\turn-BcA6Zf --settings C:\\Users\\mhx\\.originrouter\\tmp\\claude-hooks\\session-hook-5148.json"`,
      );

      // Verify against node-pty's real Windows argsToCommandLine() implementation.
      const commandLine = argsToCommandLine(target.command, target.args);
      assert.equal(
        commandLine,
        `C:\\Windows\\System32\\cmd.exe /d /s /c "${shimPath} --plugin-dir C:\\Users\\mhx\\.originrouter\\tmp\\claude-hooks\\turn-BcA6Zf --settings C:\\Users\\mhx\\.originrouter\\tmp\\claude-hooks\\session-hook-5148.json"`,
      );
      assert.ok(!commandLine.includes('\\"'), "node-pty must not escape /c outer quotes");
    }
  });
});

test("Windows cmd.exe shim quoting handles spaces and non-ASCII paths without node-pty double-escaping", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "or pty win 孟皇薪 "));
  try {
    const shimPath = path.join(dir, "claude.cmd");
    fs.writeFileSync(shimPath, "");
    const env = { ...WIN_ENV, Path: dir };
    const target = resolvePtySpawnTarget(
      "claude",
      ["--settings", "C:\\Users\\孟皇薪\\.originrouter\\tmp\\claude-hooks\\session-hook-23988.json"],
      { platform: "win32", env },
    );
    const commandLine = argsToCommandLine(target.command, target.args);
    assert.equal(
      commandLine,
      `C:\\Windows\\System32\\cmd.exe /d /s /c ""${shimPath}" --settings C:\\Users\\孟皇薪\\.originrouter\\tmp\\claude-hooks\\session-hook-23988.json"`,
    );
    assert.ok(!commandLine.includes('\\"'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Windows honors quoted PATH entries and falls back to SystemRoot when ComSpec is absent", () => {
  withFakeInstallDir(
    ["codex.cmd"],
    (dir, env) => {
      const target = resolvePtySpawnTarget("codex", ["--version"], { platform: "win32", env });
      assert.equal(target.command, "D:\\Win\\System32\\cmd.exe");
      assert.equal(target.args, `/d /s /c "${path.join(dir, "codex.cmd")} --version"`);
    },
    {
      quotedPath: true,
      extraEnv: { ComSpec: "", SystemRoot: "D:\\Win" },
    },
  );
});

test("Windows replaces a bare name resolving to a real .exe executable with its path", () => {
  withFakeInstallDir(["claude.exe", "codex.exe", "agy.exe"], (dir, env) => {
    for (const agent of ["claude", "codex", "agy"]) {
      const target = resolvePtySpawnTarget(agent, ["--version"], { platform: "win32", env });
      assert.equal(target.command, path.join(dir, `${agent}.exe`));
      assert.deepEqual(target.args, ["--version"]);
    }
  });
});

test("Windows passes an unresolved bare name through unchanged", () => {
  withFakeInstallDir([], (_dir, env) => {
    assert.deepEqual(
      resolvePtySpawnTarget("missing-agent", [], { platform: "win32", env }),
      { command: "missing-agent", args: [] },
    );
  });
});

test("Windows routes an explicit .cmd path through absolute cmd.exe", () => {
  withFakeInstallDir([], (dir, env) => {
    const shimPath = path.join(dir, "claude.cmd");
    const target = resolvePtySpawnTarget(shimPath, [], { platform: "win32", env });
    assert.equal(target.command, "C:\\Windows\\System32\\cmd.exe");
    assert.equal(target.args, `/d /s /c "${shimPath}"`);
  });
});

test("formatPtySpawnError turns opaque Windows File not found: into an actionable error", () => {
  const raw = new Error("File not found: ");
  const formatted = formatPtySpawnError(raw, {
    command: "claude",
    targetCommand: "claude",
    platform: "win32",
  });
  assert.equal(formatted.code, "ENOENT");
  assert.match(formatted.message, /Command "claude" was not found on PATH/);
  assert.match(formatted.message, /originrouter setup/);
  assert.equal(formatted.cause, raw);

  // Non-Windows or unrelated errors pass through untouched.
  assert.equal(formatPtySpawnError(raw, { command: "claude", platform: "darwin" }), raw);
  const other = new Error("EACCES");
  assert.equal(formatPtySpawnError(other, { command: "claude", platform: "win32" }), other);
});

test("originrouter claude cleans up and exits promptly when executor.start() rejects (no Ctrl+C hang)", { timeout: 15_000 }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "or-claude-startup-fail-"));
  const emptyBin = fs.mkdtempSync(path.join(os.tmpdir(), "or-empty-path-"));
  try {
    // On Windows, pty.spawn() rejects synchronously when `claude` is missing.
    // On Unix, pty.fork() succeeds and exits asynchronously, so `--executor tmux`
    // with an empty PATH exercises the exact same post-beforeStart executor.start()
    // rejection path (hook server + approval polling already active).
    const cliArgs = process.platform === "win32"
      ? [cliBin, "claude", "--native-config"]
      : [cliBin, "claude", "--native-config", "--originrouter-executor", "tmux"];
    const result = await new Promise((resolveRun, rejectRun) => {
      const child = spawn(
        process.execPath,
        cliArgs,
        {
          cwd: home,
          env: {
            ...process.env,
            ORIGINROUTER_HOME: home,
            PATH: emptyBin,
            Path: emptyBin,
            NO_COLOR: "1",
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => { stdout += chunk.toString("utf8"); });
      child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        rejectRun(new Error(`originrouter claude hung after startup failure.\nstdout: ${stdout}\nstderr: ${stderr}`));
      }, 8_000);
      child.on("close", (code) => {
        clearTimeout(timer);
        resolveRun({ code, stdout, stderr });
      });
    });

    assert.notEqual(result.code, 0, "failed executor.start() must exit non-zero");
    assert.ok(result.stderr.trim().length > 0, "failed executor.start() must report an error");
    if (process.platform === "win32") {
      assert.match(result.stderr, /Command "claude" was not found on PATH/);
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(emptyBin, { recursive: true, force: true });
  }
});

test(
  "real Windows ConPTY executes a .cmd shim from C:\\Windows\\System32 without quoting or File not found errors",
  { skip: process.platform !== "win32", timeout: 20_000 },
  async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "or pty real "));
    try {
      const shimPath = path.join(dir, "fake-claude.cmd");
      fs.writeFileSync(shimPath, "@echo off\r\necho SHIM_OK %*\r\n");

      const system32 = path.win32.join(process.env.SystemRoot || "C:\\Windows", "System32");
      const previousCwd = process.cwd();
      let output = "";
      const executor = new PtyExecutor();

      process.chdir(system32);
      try {
        const exitCode = await new Promise((resolveExit, rejectExit) => {
          const timer = setTimeout(() => {
            executor.stop();
            rejectExit(new Error(`Timed out waiting for ConPTY child. Output so far: ${output}`));
          }, 15_000);

          executor.start({
            command: "fake-claude",
            args: [
              "--plugin-dir",
              "C:\\Users\\mhx\\.originrouter\\tmp\\turn-1",
              "--settings",
              "C:\\Users\\mhx\\.originrouter\\tmp\\hook.json",
            ],
            cwd: system32,
            env: {
              ...process.env,
              PATH: `${dir};${process.env.PATH || ""}`,
            },
            onOutput: (chunk) => { output += chunk; },
            onExit: ({ code }) => {
              clearTimeout(timer);
              resolveExit(code);
            },
            onError: (err) => {
              clearTimeout(timer);
              rejectExit(err);
            },
          }).catch((err) => {
            clearTimeout(timer);
            rejectExit(err);
          });
        });

        assert.equal(exitCode, 0, `expected exit 0, got ${exitCode}. Output: ${output}`);
        assert.match(output, /SHIM_OK/);
        assert.match(output, /--plugin-dir/);
        assert.match(output, /--settings/);
        assert.doesNotMatch(output, /不是内部或外部命令|is not recognized/i);

        // Missing command must produce a readable error naming the command.
        await assert.rejects(
          () => new PtyExecutor().start({
            command: "definitely-missing-originrouter-agent-xyz",
            args: [],
            cwd: system32,
            env: process.env,
            onOutput: () => {},
          }),
          /Command "definitely-missing-originrouter-agent-xyz" was not found on PATH/,
        );
      } finally {
        executor.stop();
        process.chdir(previousCwd);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
);

test("disposeWindowsConptyResources terminates leaked ConoutConnection worker and destroys _inSocket", async () => {
  // Simulate node-pty@1.1.0's WindowsPtyAgent after a natural child exit:
  // _outSocket is already destroyed, while _conoutSocketWorker._worker runs
  // forever and _inSocket stays open/undestroyed.
  const worker = new Worker("setInterval(() => {}, 60_000);", { eval: true });
  const exitPromise = new Promise((resolve) => worker.once("exit", resolve));
  let drainFired = false;
  const drainTimeout = setTimeout(() => { drainFired = true; }, 60_000);
  let closeFired = false;
  const closeTimeout = setTimeout(() => { closeFired = true; }, 60_000);

  let inSocketDestroyed = false;
  let errorListeners = 0;
  const inSocket = {
    destroyed: false,
    listenerCount(ev) { return ev === "error" ? errorListeners : 0; },
    on(ev) { if (ev === "error") errorListeners += 1; },
    destroy() {
      inSocketDestroyed = true;
      this.destroyed = true;
    },
  };
  const outSocket = { destroyed: true, destroy() { throw new Error("already destroyed"); } };

  const fakeTerminal = {
    _agent: {
      _closeTimeout: closeTimeout,
      _conoutSocketWorker: {
        _isDisposed: false,
        _drainTimeout: drainTimeout,
        _worker: worker,
      },
      _inSocket: inSocket,
      _outSocket: outSocket,
    },
  };

  assert.equal(disposeWindowsConptyResources(fakeTerminal), true);
  await exitPromise;

  assert.equal(fakeTerminal._agent._conoutSocketWorker._isDisposed, true);
  assert.equal(fakeTerminal._agent._conoutSocketWorker._drainTimeout, null);
  assert.equal(fakeTerminal._agent._closeTimeout, null);
  assert.equal(inSocketDestroyed, true);
  assert.equal(errorListeners, 1);
  assert.equal(drainFired, false);
  assert.equal(closeFired, false);

  // Unix terminals without _agent return false cleanly.
  assert.equal(disposeWindowsConptyResources({ pid: 123 }), false);
});

test("disposeWindowsConptyResources falls back to conout.dispose() when _worker is absent", () => {
  let disposed = 0;
  const fakeTerminal = {
    _agent: {
      _conoutSocketWorker: {
        _isDisposed: false,
        dispose() { disposed += 1; },
      },
      _inSocket: null,
      _outSocket: null,
    },
  };

  assert.equal(disposeWindowsConptyResources(fakeTerminal), true);
  assert.equal(disposed, 1);
});

test("PtyExecutor.stop() after natural exit cleans up Windows ConPTY handles without re-killing pid", () => {
  const executor = new PtyExecutor({ forceKillMs: 5 });
  let killCalls = 0;
  let inSocketDestroyed = false;
  let workerTerminated = false;
  executor.terminal = {
    pid: 4242,
    kill() { killCalls += 1; },
    _agent: {
      _conoutSocketWorker: {
        _worker: {
          unref() {},
          terminate() {
            workerTerminated = true;
            return Promise.resolve(0);
          },
        },
      },
      _inSocket: {
        destroyed: false,
        destroy() {
          inSocketDestroyed = true;
          this.destroyed = true;
        },
      },
    },
  };
  executor._exited = true;

  executor.stop();
  assert.equal(killCalls, 0);
  assert.equal(executor._stopTimer, null);
  assert.equal(workerTerminated, true);
  assert.equal(inSocketDestroyed, true);
});
