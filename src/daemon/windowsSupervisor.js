import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { getStateDir } from "../persistence/state.js";
import { rotateLogFileIfNeeded } from "../utils/logRotation.js";
import { buildServiceEnvironmentPath } from "../utils/serviceEnvironmentPath.js";
import { DAEMON_RESTART_EXIT_CODE } from "./daemonPrimitives.js";

const PATH_KEYS = [
  "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment",
  "HKCU\\Environment",
];

export function readWindowsSystemPath({
  exec = execFileSync,
  env = process.env,
  nodePath = process.execPath,
  cliPath = resolve(process.argv[1]),
} = {}) {
  const variables = new Map(Object.entries(env).map(([key, value]) => [key.toLowerCase(), value]));
  const registryPaths = PATH_KEYS.map((key) => {
    try {
      const result = exec("reg.exe", ["query", key, "/v", "Path"], {
        windowsHide: true, stdio: ["ignore", "pipe", "ignore"], timeout: 3_000,
      });
      const text = Buffer.isBuffer(result)
        ? result.toString(result.includes(0) ? "utf16le" : "utf8")
        : String(result);
      const path = text.match(/^\s*Path\s+REG_(?:EXPAND_)?SZ[ \t]+([^\r\n]+)/im)?.[1] || "";
      return path.split(";").map((entry) =>
        entry.replace(/%([^%]+)%/g, (reference, name) => variables.get(name.toLowerCase()) || reference),
      ).filter((entry) => !/%[^%]+%/.test(entry)).join(";");
    } catch {
      return "";
    }
  }).filter(Boolean);
  return buildServiceEnvironmentPath({
    nodePath, cliPath, env, currentPlatform: "win32",
    inheritedPath: registryPaths.join(";") || variables.get("path") || "",
  });
}

function supervisorOptions(args) {
  const options = new Map();
  const supported = new Set(["--originrouter-service-home", "--cli", "--node"]);
  for (let index = 0; index < args.length; index += 2) {
    const [flag, value] = [args[index], args[index + 1]];
    if (!supported.has(flag) || !value || value.startsWith("--")) {
      throw new Error("Invalid daemon-supervisor argument " + flag);
    }
    options.set(flag, value);
  }
  return {
    stateDir: resolve(options.get("--originrouter-service-home") || getStateDir()),
    cliPath: resolve(options.get("--cli") || process.argv[1]),
    nodePath: options.get("--node") || process.execPath,
  };
}

export function hasPendingManagedVerification(cliPath) {
  if (!cliPath) return false;
  try {
    const active = JSON.parse(readFileSync(join(dirname(dirname(resolve(cliPath))), "active-version.json"), "utf8"));
    return Boolean(active.version && active.pending_verification?.version === active.version);
  } catch {
    return false;
  }
}

export async function runWindowsDaemonSupervisor(args, {
  spawnDaemon = spawn,
  readPath = readWindowsSystemPath,
  sleep = delay,
  now = () => performance.now(),
  env = process.env,
} = {}) {
  const { stateDir, cliPath, nodePath } = supervisorOptions(args);
  env.ORIGINROUTER_HOME = stateDir;
  const failedMarker = join(stateDir, "service-start-failed");
  const logsDir = join(stateDir, "logs");
  const outPath = join(logsDir, "daemon.out.log");
  const errPath = join(logsDir, "daemon.err.log");
  let child = null;
  const stopping = new AbortController();
  const signals = ["SIGTERM", "SIGINT", "SIGHUP"].map((signal) => {
    const handler = () => {
      stopping.abort();
      child?.kill(signal);
    };
    return [signal, handler];
  });
  for (const [signal, handler] of signals) process.on(signal, handler);

  let rapid = 0;
  let firstLaunch = true;
  try {
    while (!stopping.signal.aborted && !existsSync(failedMarker)) {
      const freshPath = readPath({ nodePath, cliPath, env });
      const childEnv = Object.fromEntries(Object.entries(env).filter(([key]) => key.toLowerCase() !== "path"));
      childEnv.PATH = freshPath;
      childEnv.ORIGINROUTER_SUPERVISED = "1";
      if (!firstLaunch) delete childEnv.ORIGINROUTER_SUPERVISOR_GUARDED;
      firstLaunch = false;
      mkdirSync(logsDir, { recursive: true, mode: 0o700 });
      rotateLogFileIfNeeded(outPath);
      rotateLogFileIfNeeded(errPath);
      let outFd;
      let errFd;
      const started = now();
      let code;
      try {
        outFd = openSync(outPath, "a");
        errFd = openSync(errPath, "a");
        child = spawnDaemon(nodePath, [cliPath, "daemon", "--originrouter-service-home", stateDir], {
          cwd: homedir(),
          env: childEnv,
          stdio: ["ignore", outFd, errFd],
          windowsHide: true,
        });
        code = await new Promise((resolveExit, reject) => {
          child.once("error", reject);
          child.once("exit", resolveExit);
        });
      } finally {
        child = null;
        if (outFd !== undefined) closeSync(outFd);
        if (errFd !== undefined) closeSync(errFd);
      }
      if (stopping.signal.aborted) return 0;
      if (code === 0) return 0;
      if (code !== DAEMON_RESTART_EXIT_CODE && !hasPendingManagedVerification(cliPath)) return code ?? 1;
      rapid = now() - started < 15_000 ? rapid + 1 : 0;
      if (rapid >= 5) {
        appendFileSync(errPath, "[supervisor] daemon restarted rapidly 5 times; stopping supervisor\n");
        return 1;
      }
      try {
        await sleep(1_000, undefined, { signal: stopping.signal });
      } catch (error) {
        if (!stopping.signal.aborted) throw error;
      }
    }
    return 0;
  } catch (error) {
    const message = "[supervisor] " + error.message + "\n";
    try { appendFileSync(errPath, message); } catch { process.stderr.write(message); }
    return 1;
  } finally {
    for (const [signal, handler] of signals) process.off(signal, handler);
  }
}
