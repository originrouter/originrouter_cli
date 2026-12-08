import { execFileSync } from "node:child_process";

import { scheduleForceKill } from "./processTreeKill.js";
import {
  CMD_SHIM_PATTERN,
  resolveWindowsCmdExe,
  resolveWindowsCommand,
  toWindowsCommandLine,
} from "../utils/spawn.js";

export function ttyUsesOutputPostprocessing({ input = process.stdin, exec = execFileSync } = {}) {
  if (!input?.isTTY) return false;
  try {
    const settings = String(exec("stty", ["-a"], {
      encoding: "utf8",
      stdio: [input, "pipe", "ignore"],
    }) || "");
    return /(?:^|[\s;])opost(?:[\s;]|$)/.test(settings)
      && !/(?:^|[\s;])-opost(?:[\s;]|$)/.test(settings);
  } catch {
    return false;
  }
}

export function disableOuterTtyOutputPostprocessing({
  input = process.stdin,
  output = process.stdout,
  platform = process.platform,
  exec = execFileSync,
} = {}) {
  if (platform === "win32" || !input?.isTTY || !output?.isTTY) return false;
  if (!ttyUsesOutputPostprocessing({ input, exec })) return false;
  try {
    exec("stty", ["-opost"], {
      stdio: [input, "ignore", "ignore"],
    });
    return true;
  } catch {
    return false;
  }
}

export function restoreOuterTtyOutputPostprocessing({
  input = process.stdin,
  platform = process.platform,
  exec = execFileSync,
} = {}) {
  if (platform === "win32" || !input?.isTTY) return false;
  try {
    exec("stty", ["opost"], {
      stdio: [input, "ignore", "ignore"],
    });
    return true;
  } catch {
    return false;
  }
}

export function disableNestedPtyOutputPostprocessing(
  terminal,
  {
    platform = process.platform,
    exec = execFileSync,
  } = {},
) {
  const ttyPath = terminal?._pty;
  if (
    typeof ttyPath !== "string"
    || !/^\/dev\/(?:tty[^/]*|pts\/\d+)$/.test(ttyPath)
  ) {
    return false;
  }
  const pathFlag = platform === "darwin" || platform === "freebsd" ? "-f" : "-F";
  try {
    exec("stty", [pathFlag, ttyPath, "-opost"], {
      stdio: ["ignore", "ignore", "ignore"],
    });
    return true;
  } catch {
    return false;
  }
}

// Pure helper: pick what node-pty should spawn. On Windows, ConPTY launches
// through CreateProcess, which — unlike PowerShell or the spawnCommand path —
// never resolves bare names against PATH/PATHEXT and cannot execute .cmd/.bat
// shims directly (npm installs `claude`/`codex` as .cmd shims).
//
// Two node-pty Windows quirks require care here:
//   1. Passing a bare "cmd.exe" hits path_util::get_shell_path() in conpty.cc,
//      which has an upstream bug: if `file_exists(filename)` matches in cwd
//      (e.g. elevated cmd.exe starting in C:\Windows\System32), it returns an
//      empty string and throws "File not found: ". Always pass an absolute
//      cmd.exe path so PathIsRelativeW is false.
//   2. Passing `args` as a string[] runs argsToCommandLine()'s character loop,
//      which escapes every `"` into `\"` even when outer quotes are already
//      present — turning `"/c" "\"C:\...\claude.cmd ...\""` into
//      `/c \"C:\...\claude.cmd ...\"` so cmd.exe rejects it. Passing `args` as
//      a single pre-formatted CommandLine string triggers node-pty's verbatim
//      `isCommandLine(args)` path instead (matching windowsVerbatimArguments).
export function resolvePtySpawnTarget(
  command,
  args,
  { platform = process.platform, env = process.env } = {},
) {
  if (platform !== "win32") {
    return { command, args };
  }
  const resolved = resolveWindowsCommand(command, env);
  if (CMD_SHIM_PATTERN.test(resolved)) {
    return {
      command: resolveWindowsCmdExe(env),
      args: `/d /s /c "${toWindowsCommandLine(resolved, args)}"`,
    };
  }
  return { command: resolved, args };
}

export function formatPtySpawnError(error, { command, targetCommand, platform = process.platform } = {}) {
  const message = error instanceof Error ? error.message : String(error || "");
  if (platform === "win32" && /^File not found:\s*/i.test(message)) {
    const missing = message.replace(/^File not found:\s*/i, "").trim() || command || targetCommand || "executable";
    const wrapped = new Error(
      `Command "${missing}" was not found on PATH. Run \`originrouter setup\` to install missing agent runtimes, or ensure "${command || missing}" is available on PATH.`,
      { cause: error },
    );
    wrapped.code = "ENOENT";
    return wrapped;
  }
  return error;
}

// Work around an upstream node-pty@1.1.0 Windows ConPTY handle leak:
// When a ConPTY child exits naturally, WindowsPtyAgent._cleanUpProcess()
// destroys `_outSocket` (emitting `exit`) but never disposes
// `_conoutSocketWorker` (a worker_threads.Worker holding an open named-pipe
// net.Server) and never destroys `_inSocket`. Both stay ref'd on the event
// loop, hanging non-process.exit() callers (like `node --test`) and leaking
// threads/fds in long-running daemons.
export function disposeWindowsConptyResources(terminal) {
  const agent = terminal?._agent;
  if (!agent) return false;

  let cleaned = false;

  if (agent._closeTimeout) {
    clearTimeout(agent._closeTimeout);
    agent._closeTimeout = null;
    cleaned = true;
  }

  const conout = agent._conoutSocketWorker;
  if (conout) {
    if (conout._drainTimeout) {
      clearTimeout(conout._drainTimeout);
      conout._drainTimeout = null;
    }
    conout._isDisposed = true;
    const worker = conout._worker;
    if (worker && typeof worker.terminate === "function") {
      try { worker.unref?.(); } catch {}
      try { Promise.resolve(worker.terminate()).catch(() => {}); } catch {}
      cleaned = true;
    } else if (typeof conout.dispose === "function") {
      try { conout.dispose(); } catch {}
      cleaned = true;
    }
  }

  for (const socket of [agent._inSocket, agent._outSocket]) {
    if (socket && typeof socket.destroy === "function" && !socket.destroyed) {
      try {
        if (typeof socket.on === "function" && socket.listenerCount?.("error") === 0) {
          socket.on("error", () => {});
        }
        socket.destroy();
      } catch {}
      cleaned = true;
    }
  }

  return cleaned;
}

export class PtyExecutor {
  constructor({ forceKillMs } = {}) {
    this.terminal = null;
    this._exited = false;
    this._stopTimer = null;
    this._inputGeneration = 0;
    // SIGTERM→SIGKILL escalation window. Injected so unit tests can use a
    // short window (mirrors CodexAppServerClient.forceKillMs).
    this.forceKillMs = forceKillMs;
  }

  async start({
    command,
    args = [],
    cwd,
    env,
    cols = 100,
    rows = 30,
    relayToParentTty = false,
    outerTtyRawOutput = false,
    onOutput,
    onExit,
    onError,
  }) {
    // The exit flag starts fresh for a (re)started session.
    this._exited = false;
    this._inputGeneration += 1;
    if (this._stopTimer) { clearTimeout(this._stopTimer); this._stopTimer = null; }

    let pty;
    try {
      pty = await import("node-pty");
    } catch {
      throw new Error("node-pty is not installed. Install it before using --executor pty.");
    }

    const target = resolvePtySpawnTarget(command, args, { env: env || process.env });
    try {
      this.terminal = pty.spawn(target.command, target.args, {
        name: "xterm-256color",
        cols,
        rows,
        cwd,
        env,
      });
    } catch (error) {
      throw formatPtySpawnError(error, { command, targetCommand: target.command });
    }

    // A PTY slave normally applies OPOST/ONLCR before its master receives
    // output. When the parent TTY already switched to -opost (the standard
    // PTY-proxy setup used by localAgentSession), leave the inner PTY at its
    // default so cooked children convert LF -> CRLF once while raw-output
    // TUIs like agy can disable OPOST on the inner slave and emit bare LFs
    // without the outer TTY turning them back into CRLF. Fall back to
    // disabling the inner layer only when the outer TTY still applies OPOST.
    if (relayToParentTty && !outerTtyRawOutput && ttyUsesOutputPostprocessing()) {
      disableNestedPtyOutputPostprocessing(this.terminal);
    }

    const terminal = this.terminal;
    terminal.onData((data) => onOutput(data));
    terminal.onExit((event) => {
      this._exited = true;
      this._inputGeneration += 1;
      if (this._stopTimer) { clearTimeout(this._stopTimer); this._stopTimer = null; }
      disposeWindowsConptyResources(terminal);
      onExit?.({ code: event.exitCode, signal: event.signal });
    });
    terminal.on("error", (error) => onError?.(error));

    return {
      pid: this.terminal.pid,
      executor: "pty",
    };
  }

  write(data) {
    this.terminal?.write(data);
  }

  async submitMessage(data, { bracketedPaste = false } = {}) {
    const terminal = this.terminal, generation = this._inputGeneration;
    if (!terminal || this._exited) return false;
    const text = String(data || "");
    terminal.write(bracketedPaste ? `\x1b[200~${text}\x1b[201~` : text);
    // Claude/Codex distinguish a standalone Enter key from a newline that is
    // part of a pasted input chunk. Keep them as separate PTY writes.
    await new Promise((resolve) => setTimeout(resolve, 30));
    if (this._exited || this.terminal !== terminal || this._inputGeneration !== generation) return false;
    terminal.write("\r");
    return true;
  }

  resize(cols, rows) {
    this.terminal?.resize(cols, rows);
  }

  interrupt() {
    this._inputGeneration += 1;
    this.write("\x03");
  }

  stop() {
    this._inputGeneration += 1;
    const terminal = this.terminal;
    if (this._exited) {
      disposeWindowsConptyResources(terminal);
      return;
    }
    const pid = terminal?.pid;
    if (!terminal || !Number.isInteger(pid) || pid <= 0) {
      disposeWindowsConptyResources(terminal);
      return;
    }

    if (this._stopTimer) { clearTimeout(this._stopTimer); this._stopTimer = null; }

    // Keep node-pty's own teardown (closes the master fd; a no-op if the
    // child already exited) so the PTY resources are released even when the
    // child ignores the signal below.
    if (typeof terminal.kill === "function") {
      try { terminal.kill(); } catch {}
    }

    // Graceful SIGTERM to the whole process group first. If the session the
    // forkpty() child leads is still alive after the escalation window, hard
    // kill it with SIGKILL. The exit handler clears the timer on a real exit,
    // so a fast exit never waits the full window. pty children are session
    // leaders, so groupLead=true lets -pid reach the whole tree.
    this._stopTimer = scheduleForceKill(pid, {
      groupLead: true,
      graceMs: this.forceKillMs,
      isExited: () => this._exited,
    });
  }
}
