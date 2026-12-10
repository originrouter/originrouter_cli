import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { platform } from "node:os";

// Stage 8.6 spawn defaults cleanup + Windows .cmd shim hardening. This
// helper is NOT a full cross-spawn replacement. It adds these defaults to
// the child_process.spawn options passed by call sites:
//   - shell: false  — already what every candidate site passes
//                     today; centralized so future sites inherit it.
//   - windowsHide: true — Windows-only flag (no-op on macOS/Linux)
//                     that prevents a console window from flashing
//                     when an agent process is spawned on Windows.
//
// Windows .cmd/.bat shims (npm-installed commands like npm.cmd, claude.cmd,
// codex.cmd) cannot run through CreateProcess: Node >= 18.20 throws EINVAL
// (CVE-2024-27980 hardening) and spawn never finds them by bare name.
// spawnCommand routes those shims through cmd.exe and resolves bare names
// against PATH/PATHEXT so shim scripts are found.

const IS_WINDOWS = platform() === "win32";
export const CMD_SHIM_PATTERN = /\.(cmd|bat)$/i;
const DEFAULT_WINDOWS_PATHEXT = ".COM;.EXE;.BAT;.CMD";

function getWindowsEnvVar(env, name) {
    if (!env || typeof env !== "object") return "";
    if (Object.prototype.hasOwnProperty.call(env, name) && env[name] != null) {
        return String(env[name]);
    }
    const target = name.toLowerCase();
    for (const [key, value] of Object.entries(env)) {
        if (key.toLowerCase() === target && value != null) {
            return String(value);
        }
    }
    return "";
}

function windowsExecutableExtensions(env = process.env) {
    return (getWindowsEnvVar(env, "PATHEXT") || DEFAULT_WINDOWS_PATHEXT)
        .split(";")
        .map((entry) => entry.trim().toLowerCase())
        .filter(Boolean);
}

// Always return an absolute path to cmd.exe on Windows. Passing a bare
// "cmd.exe" to node-pty triggers an upstream path_util::get_shell_path() bug
// whenever cwd is C:\Windows\System32 (the default for elevated terminals):
// file_exists(L"cmd.exe") matches .\cmd.exe and returns an empty string,
// making ConPTY throw "File not found: ".
export function resolveWindowsCmdExe(env = process.env) {
    const comSpec = getWindowsEnvVar(env, "ComSpec").trim().replace(/^"(.*)"$/, "$1");
    if (comSpec && path.win32.isAbsolute(comSpec)) {
        return comSpec;
    }
    const systemRoot = (getWindowsEnvVar(env, "SystemRoot").trim().replace(/^"(.*)"$/, "$1")) || "C:\\Windows";
    return path.win32.join(systemRoot, "System32", "cmd.exe");
}

export const SPAWN_DEFAULTS = Object.freeze({
    shell: false,
    windowsHide: true,
});

// Pure function: caller options override defaults. This is the
// part tests cover directly — no spawn() involved. Splitting
// buildSpawnOptions out from spawnCommand keeps the option-merge
// logic testable without monkey-patching node:child_process.spawn
// (which is a static ESM import that cannot be reliably patched).
export function buildSpawnOptions(options = {}) {
    return {
        ...SPAWN_DEFAULTS,
        ...options,
    };
}

// Quote a single argument per the MS C runtime rules Node uses when building
// a Windows command line. Also quotes bare tokens containing cmd.exe
// metacharacters (& | < > ^ ( )) so unspaced URLs or expressions stay inside
// quotes when routed through `cmd.exe /d /s /c`.
export function quoteWindowsArgument(value) {
    if (value !== "" && !/[\s"&|<>^()]/.test(value)) return value;
    return `"${value.replace(/(\\*)"/g, "$1\\\"").replace(/(\\+)$/, "$1$1")}"`;
}

export function toWindowsCommandLine(command, args) {
    return [command, ...args].map(quoteWindowsArgument).join(" ");
}

// Resolve a bare command name (e.g. "claude") to a real executable on PATH.
// Returns the input unchanged when it already has an extension/path or when
// nothing is found (the spawn will fail with ENOENT as before).
//
// Do NOT reimplement this with `where.exe`: measured on a real Windows box,
// `where npm` lists the extensionless Unix shell script (unrunnable via
// CreateProcess) BEFORE npm.cmd. Probing PATH x PATHEXT in order is what
// makes this land on the .cmd shim.
export function resolveWindowsCommand(command, env = process.env) {
    if (
        path.win32.isAbsolute(command)
        || path.posix.isAbsolute(command)
        || command.includes("/")
        || command.includes("\\")
        || path.extname(command)
    ) {
        return command;
    }
    const extensions = windowsExecutableExtensions(env);
    const directories = getWindowsEnvVar(env, "PATH")
        .split(";")
        .map((entry) => entry.trim().replace(/^"(.*)"$/, "$1"))
        .filter(Boolean);
    for (const directory of directories) {
        for (const extension of extensions) {
            const candidate = path.join(directory, `${command}${extension}`);
            try {
                if (fs.statSync(candidate).isFile()) return candidate;
            } catch {
                // Not here; keep scanning.
            }
        }
    }
    return command;
}

// Standard npm `cmd-shim` scripts invoke `%_prog% "%dp0%\node_modules\...\bin.js" %*`.
// Resolving that JS entrypoint directly onto node.exe avoids routing complex
// arguments (such as Codex `-c key="value"` or JSON arrays) through cmd.exe,
// where `\"` is not an escape and `%VAR%` expands inside double quotes, and
// prevents cmd.exe from orphaning grandchild processes on kill.
export function resolveNpmNodeShim(shimPath, env = process.env) {
  let content;
  try {
    content = fs.readFileSync(shimPath, "utf8");
  } catch {
    return null;
  }
  if (!content || !/%dp0%|%~dp0/i.test(content)) return null;
  const match = content.match(/"(?:%dp0%|%~dp0)\\([^"\r\n]+\.(?:c|m)?js)"\s+%\*/i);
  if (!match) return null;
  const shimDir = path.win32.dirname(shimPath);
  const relativeScript = match[1].replaceAll("\\", path.sep);
  const scriptPath = path.join(shimDir, relativeScript);
  try {
    if (!fs.statSync(scriptPath).isFile()) return null;
  } catch {
    return null;
  }
  const siblingNode = path.join(shimDir, "node.exe");
  let nodeBinary = null;
  try {
    if (fs.statSync(siblingNode).isFile()) nodeBinary = siblingNode;
  } catch {}
  if (!nodeBinary) {
    const resolvedNode = resolveWindowsCommand("node", env);
    if (resolvedNode !== "node") nodeBinary = resolvedNode;
    else if (process.platform === "win32") nodeBinary = process.execPath;
    else nodeBinary = "node.exe";
  }
  return { command: nodeBinary, scriptPath };
}

// Pure helper shared by spawnCommand and execCommandFile: on Windows, resolves
// bare names against PATH/PATHEXT and routes .cmd/.bat shims through an
// absolute cmd.exe with windowsVerbatimArguments so Node does not escape the
// pre-quoted /c command line.
export function resolveChildProcessTarget(
    command,
    args,
    options = {},
    { currentPlatform = platform() } = {},
) {
    const mergedOptions = buildSpawnOptions(options);
    if (currentPlatform !== "win32" || mergedOptions.shell) {
        return { command, args, options: mergedOptions };
    }
    const env = mergedOptions.env || process.env;
    const resolved = resolveWindowsCommand(command, env);
    if (!CMD_SHIM_PATTERN.test(resolved)) {
        return { command: resolved, args, options: mergedOptions };
    }
    const npmShim = resolveNpmNodeShim(resolved, env);
    if (npmShim) {
        return {
            command: npmShim.command,
            args: [npmShim.scriptPath, ...args],
            options: mergedOptions,
        };
    }
    // Route the shim through cmd.exe. windowsVerbatimArguments passes our
    // pre-quoted single /c argument through untouched; /s tells cmd to strip
    // exactly the outer quotes we add around the whole command line.
    return {
        command: resolveWindowsCmdExe(env),
        args: ["/d", "/s", "/c", `"${toWindowsCommandLine(resolved, args)}"`],
        options: {
            ...mergedOptions,
            windowsVerbatimArguments: true,
        },
    };
}

// Thin wrapper that applies SPAWN_DEFAULTS, resolves Windows command shims,
// and delegates to node:child_process.spawn. Caller-supplied options win.
export function spawnCommand(command, args, options = {}) {
    const target = resolveChildProcessTarget(command, args, options, {
        currentPlatform: IS_WINDOWS ? "win32" : platform(),
    });
    return spawn(target.command, target.args, target.options);
}

// Promise-based execFile equivalent that applies the same Windows PATH/PATHEXT
// resolution and .cmd/.bat shim routing as spawnCommand.
export function execCommandFile(command, args = [], options = {}) {
    const target = resolveChildProcessTarget(command, args, options, {
        currentPlatform: IS_WINDOWS ? "win32" : platform(),
    });
    return new Promise((resolve, reject) => {
        execFile(target.command, target.args, target.options, (error, stdout, stderr) => {
            if (error) {
                error.stdout = stdout;
                error.stderr = stderr;
                reject(error);
                return;
            }
            resolve({ stdout, stderr });
        });
    });
}
