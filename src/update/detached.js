import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { toWindowsCommandLine } from "../utils/spawn.js";

const CLI_ENTRY = fileURLToPath(new URL("../../bin/originrouter.js", import.meta.url));
const MUTATING_ACTIONS = new Set(["__apply-staged", "__run-remote-install", "__run-remote-rollback"]);

export function spawnDetachedUpdate(args, {
  stateDir, env = process.env, spawnFn = spawn, onError = () => {}, onStarted = () => {},
  installMethod, currentPlatform = process.platform, cwd = homedir(),
} = {}) {
  const mutating = MUTATING_ACTIONS.has(args[0]);
  const isolate = mutating && ["npm", "pnpm", "bun"].includes(installMethod);
  const childEnv = {
    ...env,
    ORIGINROUTER_HOME: stateDir,
    ORIGINROUTER_DISABLE_UPDATE_CHECK: "1",
    ...(mutating ? { ORIGINROUTER_NON_INTERACTIVE_SERVICE: "1" } : {}),
  };
  const nodeArgs = [CLI_ENTRY, "update", ...args];
  const options = { cwd, env: childEnv, detached: true, stdio: "ignore", windowsHide: true };
  const startPlain = () => {
    const child = spawnFn(process.execPath, nodeArgs, options);
    child.on("error", onError);
    child.unref();
    if (child.pid) onStarted(child.pid);
    return child;
  };

  if (isolate && currentPlatform === "win32") {
    // WMI creates this updater outside the scheduled task's process tree.
    const command = toWindowsCommandLine(process.execPath, [
      ...nodeArgs, "--originrouter-service-home", stateDir, "--originrouter-non-interactive-service",
    ]);
    const quote = (value) => "'" + value.replaceAll("'", "''") + "'";
    const script = [
      "$ErrorActionPreference = 'Stop'",
      "$startup = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ShowWindow = [uint16]0}",
      "$result = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{",
      "CommandLine = " + quote(command),
      "CurrentDirectory = " + quote(cwd),
      "ProcessStartupInformation = $startup",
      "}",
      "if ($result.ReturnValue -ne 0) { throw ('Could not launch the CLI updater (Win32_Process.Create: ' + $result.ReturnValue + ')') }",
      "[Console]::WriteLine($result.ProcessId)",
    ].join("\n");
    const encoded = Buffer.from(script, "utf16le").toString("base64");
    const child = spawnFn("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], {
      ...options, stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    let errors = "";
    let spawnError = false;
    child.stdout.on("data", (chunk) => { output = (output + chunk).slice(-2_000); });
    child.stderr.on("data", (chunk) => { errors = (errors + chunk).slice(-2_000); });
    child.once("error", (error) => {
      spawnError = true;
      onError(error);
    });
    child.once("close", (code) => {
      if (spawnError) return;
      const pid = Number(output.trim());
      if (code === 0 && Number.isSafeInteger(pid) && pid > 0) onStarted(pid);
      else onError(new Error(errors.trim() || "Windows could not launch the detached CLI updater."));
    });
    child.unref();
    return null;
  }

  if (isolate && currentPlatform === "linux" && env.INVOCATION_ID) {
    const unit = "originrouter-updater-" + randomBytes(6).toString("hex");
    const scoped = spawnFn("systemd-run", [
      "--user", "--scope", "--quiet", "--unit=" + unit, "--", process.execPath, ...nodeArgs,
    ], { ...options, stdio: ["ignore", "ignore", "pipe"] });
    let output = "";
    let fellBack = false;
    const fallback = () => {
      if (fellBack) return;
      fellBack = true;
      try { startPlain(); } catch (error) { onError(error); }
    };
    scoped.stderr.on("data", (chunk) => { output = (output + chunk).slice(-2_000); });
    scoped.once("error", (error) => {
      if (["ENOENT", "EACCES"].includes(error?.code)) fallback();
      else onError(error);
    });
    scoped.once("close", (code) => {
      if (code && /Failed to (?:connect to bus|start transient scope unit|create bus connection)|systemd-run:.*(?:unknown option|unrecognized option)/i.test(output)) fallback();
    });
    scoped.unref();
    return scoped;
  }

  return startPlain();
}
