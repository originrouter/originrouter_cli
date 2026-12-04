import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { readApiToken } from "../persistence/authToken.js";
import { DEFAULT_BIND_ADDRESS } from "../local/localApi.js";
import { loopbackDialHost } from "../local/localApiHttp.js";
import { getStateDir, readDaemonState } from "../persistence/state.js";
import { isServiceInstalled, isServiceStoppedByUser } from "../commands/service.js";
import { verifyPackageIntegrity } from "../utils/installIntegrity.js";
import { spawnCommand } from "../utils/spawn.js";
import { inheritSystemProxyEnv } from "../utils/systemProxy.js";
import { VERSION } from "../constants.js";
import { cachedUpdateStatus, checkForUpdate } from "./checker.js";
import { detectInstallContext, readInstalledVersion } from "./installContext.js";
import {
  cleanupStaleStagingDirs,
  commitStagedSlot,
  createStagingDir,
  defaultSmokeTestSlot,
  managedLayout,
  readActiveManagedState,
  readActiveManagedVersion,
  removeDirBestEffort,
  switchManagedSlot,
} from "./managedSlots.js";
import { compareSemver, parseSemver } from "./semver.js";
import {
  acquireUpdateLock,
  isUpdateLockActive,
  readUpdateState,
  writeUpdateState,
} from "./state.js";

const ACTIVE_RUN_STATES = new Set(["designing", "planning", "executing", "running"]);
const TERMINAL_SESSION_STATES = new Set(["completed", "failed", "cancelled", "stopped", "exited"]);
const DEFAULT_INSTALLER_TIMEOUT_MS = 15 * 60_000;
const TRANSIENT_INSTALL_RETRY_PATTERN = /ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|ECONNREFUSED|EPIPE|socket hang up|fetch failed|network timeout|network error|502 Bad Gateway|503 Service Unavailable|504 Gateway Timeout|ERR_SOCKET_TIMEOUT|TLS/i;

export function isTransientInstallError(error) {
  if (!error) return false;
  if ([
    "UPDATE_INTERRUPTED",
    "UPDATE_LOCKED",
    "UPDATE_SERVICE_STOP_FAILED",
    "UPDATE_POST_INSTALL_VERSION_MISMATCH",
    "UPDATE_INTEGRITY_FAILED",
    "EACCES",
    "EPERM",
  ].includes(error.code)) {
    return false;
  }
  if (["ECONNRESET", "ETIMEDOUT", "EAI_AGAIN", "ENOTFOUND", "ECONNREFUSED", "UPDATE_TIMEOUT"].includes(error.code)) {
    return true;
  }
  const detail = `${error.message || ""}\n${error.install_stderr || ""}`;
  return TRANSIENT_INSTALL_RETRY_PATTERN.test(detail);
}

export async function runInstallerWithRetry(command, args, options = {}) {
  const maxRetries = Number.isInteger(options.maxRetries) ? Math.max(0, options.maxRetries) : 2;
  const retryDelayMs = Number.isFinite(options.retryDelayMs) ? Math.max(0, options.retryDelayMs) : 3_000;
  const sleepFn = options.sleepFn || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  let lastError;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      return await runInstaller(command, args, options);
    } catch (error) {
      lastError = error;
      if (attempt >= maxRetries || !isTransientInstallError(error)) {
        throw error;
      }
      const waitMs = retryDelayMs * (attempt + 1);
      safeWrite(
        options.progressStream ?? process.stderr,
        `Network error during install (${error.code || "transient"}); retrying (${attempt + 1}/${maxRetries}) in ${Math.max(1, Math.round(waitMs / 1000))}s...\n`,
      );
      if (waitMs > 0) await sleepFn(waitMs);
    }
  }
  throw lastError;
}

export function resolveInstallerTimeoutMs(env = process.env) {
  const raw = Number(env?.ORIGINROUTER_INSTALL_TIMEOUT_MS);
  if (Number.isFinite(raw) && raw >= 30_000) return Math.floor(raw);
  return DEFAULT_INSTALLER_TIMEOUT_MS;
}

// Build child env for npm installs during update/repair:
//   - Inherits explicit proxy env vars, ORIGINROUTER_PROXY, or OS static proxy
//     (critical for users behind local proxies, e.g. in mainland China).
//   - Forces npm to include optionalDependencies so platform native binaries
//     like @anthropic-ai/claude-agent-sdk-win32-x64 are never silently omitted.
export function buildUpdateInstallerEnv(baseEnv = process.env, {
  npmPrefix = null,
  clearNpmPrefix = false,
  currentPlatform = process.platform,
} = {}) {
  const env = inheritSystemProxyEnv({ ...baseEnv }, currentPlatform);
  delete env.npm_config_omit;
  delete env.NPM_CONFIG_OMIT;
  env.npm_config_include = "optional";
  if (clearNpmPrefix) {
    delete env.npm_config_prefix;
    delete env.NPM_CONFIG_PREFIX;
  } else if (npmPrefix) {
    env.npm_config_prefix = npmPrefix;
  }
  return env;
}

function safeWrite(stream, chunk) {
  try {
    stream?.write?.(chunk);
  } catch {
    // Ignore EPIPE / EIO if the controlling terminal closed mid-update.
  }
}

function localApiBaseUrl(state) {
  if (!state?.localApiPort) return null;
  const host = loopbackDialHost(state.localApiBindAddress || DEFAULT_BIND_ADDRESS);
  const formatted = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  return `http://${formatted}:${state.localApiPort}`;
}

function processIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

async function localApiJson(path, { fetchFn, state, token, signal }) {
  const baseUrl = localApiBaseUrl(state);
  if (!baseUrl || !token) return null;
  const response = await fetchFn(`${baseUrl}${path}`, {
    headers: { Authorization: `Bearer ${token}` },
    signal,
  });
  if (!response.ok) throw new Error(`Local API returned ${response.status}`);
  const payload = await response.json();
  return payload?.data || payload;
}

export async function inspectUpdateActivity({
  stateDir = getStateDir(),
  fetchFn = globalThis.fetch,
  timeoutMs = 3_000,
} = {}) {
  const state = readDaemonState(stateDir);
  const token = readApiToken(stateDir);
  if (!localApiBaseUrl(state) || !token || !processIsAlive(Number(state?.pid))) {
    return { daemon_running: false, active: false, reason: null };
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const [sessions, agents, collaborations] = await Promise.all([
      localApiJson("/sessions", { fetchFn, state, token, signal: controller.signal }),
      localApiJson("/agent/local/sessions", { fetchFn, state, token, signal: controller.signal }),
      localApiJson("/collaboration/local/runs?limit=200", { fetchFn, state, token, signal: controller.signal }),
    ]);
    const activeSession = (sessions?.sessions || []).find(
      (item) => !TERMINAL_SESSION_STATES.has(String(item?.status || "").toLowerCase()),
    );
    if (activeSession) {
      return { daemon_running: true, active: true, reason: "active_agent_session" };
    }
    const activeAgent = (agents?.sessions || []).find(
      (item) => !TERMINAL_SESSION_STATES.has(String(item?.status || "").toLowerCase()),
    );
    if (activeAgent) {
      return { daemon_running: true, active: true, reason: "active_managed_agent" };
    }
    const activeRun = (collaborations?.runs || []).find((item) =>
      ACTIVE_RUN_STATES.has(String(item?.state || "").toLowerCase()));
    if (activeRun) {
      return { daemon_running: true, active: true, reason: "active_collaboration" };
    }
    return { daemon_running: true, active: false, reason: null };
  } catch {
    return { daemon_running: true, active: true, reason: "daemon_activity_unknown" };
  } finally {
    clearTimeout(timeout);
  }
}

function classifyUpdateFailure(error) {
  const detail = `${error?.message || ""}\n${error?.install_stderr || ""}`;
  if (error?.code === "UPDATE_INTERRUPTED") return "interrupted";
  if (error?.code === "UPDATE_LOCKED") return "lock_contention";
  if (error?.code === "UPDATE_TIMEOUT") return "install_timeout";
  if (error?.code === "UPDATE_POST_INSTALL_VERSION_MISMATCH") return "post_install_version_mismatch";
  if (error?.code === "UPDATE_INTEGRITY_FAILED") return "integrity_check_failed";
  if (error?.code === "UPDATE_CHECK_FAILED") return "registry_unavailable";
  if (error?.code === "UPDATE_SERVICE_STOP_FAILED") return "service_stop_failed";
  if (["EACCES", "EPERM"].includes(error?.code) || /not writable|permission denied|EACCES/i.test(detail)) {
    return "no_permissions";
  }
  if (["ENOTFOUND", "EAI_AGAIN", "ECONNRESET", "ETIMEDOUT"].includes(error?.code)
    || /ENOTFOUND|EAI_AGAIN|ECONNRESET|ETIMEDOUT|network/i.test(detail)) return "network";
  return "install_failed";
}

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

// npm dropped its own progress UI years ago: a global install of this
// package can sit silently for minutes on a slow network, which reads as a
// hung command. While the installer runs we draw a moving status line —
// a spinner plus elapsed time on a TTY, a periodic heartbeat otherwise.
// Everything goes to stderr, never stdout: `update install --json` must
// keep stdout parseable by a caller.
function startInstallProgress(label, {
  stream = process.stderr,
  tickMs = 150,
  heartbeatMs = 20_000,
  now = () => Date.now(),
} = {}) {
  const noop = { stop() {}, writeNotice() {} };
  if (!label || !stream) return noop;
  const startedAt = now();
  const elapsed = () => `${Math.max(0, Math.round((now() - startedAt) / 1000))}s`;
  let stopped = false;
  if (stream.isTTY) {
    let frame = 0;
    const paint = () => {
      if (stopped) return;
      safeWrite(stream, `\r${SPINNER_FRAMES[frame % SPINNER_FRAMES.length]} ${label}… ${elapsed()}\x1b[K`);
      frame += 1;
    };
    paint();
    const timer = setInterval(paint, tickMs);
    timer.unref?.();
    return {
      writeNotice(message) {
        if (stopped) return;
        safeWrite(stream, `\r\x1b[K${message}\n`);
        paint();
      },
      stop() {
        if (stopped) return;
        stopped = true;
        clearInterval(timer);
        safeWrite(stream, "\r\x1b[K");
      },
    };
  }
  const timer = setInterval(() => {
    if (stopped) return;
    safeWrite(stream, `${label}… still running, ${elapsed()} elapsed\n`);
  }, heartbeatMs);
  timer.unref?.();
  return {
    writeNotice(message) {
      if (stopped) return;
      safeWrite(stream, `${message}\n`);
    },
    stop() {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
    },
  };
}

function signalInstaller(child, signal) {
  if (process.platform === "win32" && Number.isInteger(child?.pid) && child.pid > 0) {
    const args = ["/pid", String(child.pid), "/T"];
    if (signal === "SIGKILL") args.push("/F");
    const result = spawnSync("taskkill", args, { stdio: "ignore", windowsHide: true });
    if (result.status === 0 || result.status === 128) return true;
  }
  if (process.platform !== "win32" && Number.isInteger(child?.pid) && child.pid > 0) {
    try {
      process.kill(-child.pid, signal);
      return true;
    } catch (error) {
      if (error?.code === "ESRCH") return true;
    }
  }
  try {
    return child?.kill?.(signal) !== false;
  } catch {
    return false;
  }
}

function forceKillInstaller(child) {
  return signalInstaller(child, "SIGKILL");
}

function makeInterruptedError(signal, { terminationConfirmed = true, recoveryCommand = null } = {}) {
  const hint = recoveryCommand
    ? ` If the CLI is incomplete, run: ${recoveryCommand}`
    : "";
  const error = new Error(`OriginRouter update was interrupted (${signal}).${hint}`);
  error.code = "UPDATE_INTERRUPTED";
  error.signal = signal;
  error.exitCode = signal === "SIGINT" ? 130 : 143;
  error.termination_confirmed = terminationConfirmed;
  error.keep_update_lock = !terminationConfirmed;
  return error;
}

export function runInstaller(command, args, {
  spawnFn = spawnCommand,
  stdio = ["inherit", "inherit", "pipe"],
  timeoutMs = resolveInstallerTimeoutMs(),
  killGraceMs = 2_000,
  forceKillWaitMs = 2_000,
  onSpawn = () => {},
  env = process.env,
  progressLabel = null,
  progressStream = process.stderr,
  progressTickMs,
  progressHeartbeatMs,
  signalTarget = process,
  interruptMode = "immediate",
  recoveryCommand = null,
} = {}) {
  return new Promise((resolve, reject) => {
    const child = spawnFn(command, args, {
      stdio,
      shell: false,
      windowsHide: true,
      detached: process.platform !== "win32",
      env: { ...env, npm_config_yes: "true" },
    });
    onSpawn(child);
    const progress = startInstallProgress(progressLabel, {
      stream: progressStream,
      ...(progressTickMs != null ? { tickMs: progressTickMs } : {}),
      ...(progressHeartbeatMs != null ? { heartbeatMs: progressHeartbeatMs } : {}),
    });
    let stderrTail = "";
    child.stderr?.on?.("data", (chunk) => {
      const text = String(chunk);
      safeWrite(process.stderr, text);
      stderrTail = `${stderrTail}${text}`.slice(-8_192);
    });
    let exited = false;
    let terminating = false;
    let settled = false;
    let deferNoticeShown = false;
    const exitWaiters = new Set();

    const finishResolve = (value) => {
      if (settled) return;
      settled = true;
      cleanupSignals();
      clearTimeout(timer);
      progress.stop();
      resolve(value);
    };
    const finishReject = (error) => {
      if (settled) return;
      settled = true;
      cleanupSignals();
      clearTimeout(timer);
      progress.stop();
      reject(error);
    };

    const markExited = () => {
      progress.stop();
      exited = true;
      for (const waiter of exitWaiters) waiter();
      exitWaiters.clear();
    };
    const waitForExit = (durationMs) => {
      if (exited) return Promise.resolve(true);
      return new Promise((done) => {
        let waitTimer;
        const finish = () => {
          clearTimeout(waitTimer);
          exitWaiters.delete(finish);
          done(exited);
        };
        waitTimer = setTimeout(finish, durationMs);
        exitWaiters.add(finish);
      });
    };

    const terminate = async (kind, signal = "SIGTERM") => {
      if (terminating || settled) return;
      terminating = true;
      clearTimeout(timer);
      progress.stop();
      signalInstaller(child, "SIGTERM");
      if (!await waitForExit(killGraceMs)) {
        forceKillInstaller(child);
        await waitForExit(forceKillWaitMs);
      }
      if (kind === "timeout") {
        const error = new Error("OriginRouter update timed out; the installer was terminated.");
        error.code = "UPDATE_TIMEOUT";
        error.termination_confirmed = exited;
        error.keep_update_lock = !exited;
        finishReject(error);
        return;
      }
      finishReject(makeInterruptedError(signal, {
        terminationConfirmed: exited,
        recoveryCommand,
      }));
    };

    // During a package-manager global install, killing npm mid-reify can leave
    // the `or` bin shim unlinked. Because the installer runs in its own
    // process group on Unix, catching the first interactive Ctrl+C lets us
    // protect the active install while giving the user an explicit second
    // Ctrl+C escape hatch that terminates the whole process group cleanly.
    const onSigint = () => {
      if (terminating || settled) return;
      if (interruptMode === "defer-then-force" && progressStream?.isTTY && !deferNoticeShown) {
        deferNoticeShown = true;
        const notice = [
          "Update is actively modifying files; interrupting now may leave `or` unusable.",
          "Waiting for the package manager to finish safely… (Press Ctrl+C again to force cancel)",
        ].join("\n");
        if (progressLabel) progress.writeNotice(notice);
        else safeWrite(progressStream, `\n${notice}\n`);
        return;
      }
      void terminate("interrupt", "SIGINT");
    };
    const onSigterm = () => {
      if (terminating || settled) return;
      void terminate("interrupt", "SIGTERM");
    };
    const onSighup = () => {
      if (terminating || settled) return;
      if (interruptMode === "defer-then-force") {
        // Terminal window closed mid-install: stop drawing to the closed TTY
        // and let the installer, verification, service refresh, and lock
        // release finish cleanly instead of bricking `or`.
        progress.stop();
        return;
      }
      void terminate("interrupt", "SIGHUP");
    };

    const attachSignals = () => {
      if (!signalTarget?.on) return;
      signalTarget.on("SIGINT", onSigint);
      signalTarget.on("SIGTERM", onSigterm);
      if (process.platform !== "win32") signalTarget.on("SIGHUP", onSighup);
    };
    const cleanupSignals = () => {
      if (!signalTarget?.off) return;
      signalTarget.off("SIGINT", onSigint);
      signalTarget.off("SIGTERM", onSigterm);
      if (process.platform !== "win32") signalTarget.off("SIGHUP", onSighup);
    };
    attachSignals();

    const timer = setTimeout(() => {
      void terminate("timeout", "SIGTERM");
    }, timeoutMs);

    child.once("error", (error) => {
      markExited();
      if (!terminating) finishReject(error);
    });
    child.once("exit", (code, signal) => {
      markExited();
      if (terminating) return;
      if (code === 0) finishResolve({ code, signal, interrupt_deferred: deferNoticeShown });
      else {
        const error = new Error(
          `Update command failed${signal ? ` with signal ${signal}` : ` with exit code ${code}`}.`,
        );
        error.code = "UPDATE_INSTALL_FAILED";
        error.install_stderr = stderrTail;
        finishReject(error);
      }
    });
  });
}

async function runInstalledServiceCommand({
  installContext,
  stateDir,
  args,
  extraEnv = null,
  spawnFn = spawnCommand,
  currentPlatform = process.platform,
}) {
  let cliEntry = null;
  if (installContext?.method === "managed" && installContext?.managed_root) {
    const layout = managedLayout(installContext.managed_root);
    const preferred = currentPlatform === "win32" ? layout.launcherPath : layout.originrouterBinPath;
    if (existsSync(preferred)) cliEntry = preferred;
  }
  if (!cliEntry) {
    const root = installContext.package_json_path
      ? dirname(installContext.package_json_path) : installContext.package_root;
    if (!root) throw new Error("Cannot locate the installed CLI to manage its service.");
    cliEntry = join(root, "bin", "originrouter.js");
  }
  // A fresh process reads the newly installed/activated files rather than using
  // the update command's already-imported, previous-version service module.
  // For managed installs, invoking the stable launcher path ensures launchd,
  // systemd, and Windows Task Scheduler keep pointing at a version-independent path.
  await runInstaller(process.execPath, [cliEntry, "service", ...args], {
    spawnFn,
    timeoutMs: 180_000,
    env: {
      ...process.env,
      ORIGINROUTER_HOME: stateDir,
      ORIGINROUTER_DISABLE_UPDATE_CHECK: "1",
      ...(extraEnv || {}),
    },
  });
}

export function refreshInstalledService({ start, ...options }) {
  return runInstalledServiceCommand({ ...options, args: ["refresh", ...(start ? ["--start"] : [])] });
}

export function stopInstalledService(options) {
  return runInstalledServiceCommand({
    ...options,
    args: ["stop"],
    extraEnv: { ORIGINROUTER_INTERNAL_SERVICE_STOP: "1" },
  });
}

export function startInstalledService(options) {
  return runInstalledServiceCommand({ ...options, args: ["start"] });
}

export function shouldStartServiceAfterUpdate({
  stateDir,
  daemonRunning,
  automatic = false,
  readDaemonStateFn = readDaemonState,
  serviceStoppedByUserFn = isServiceStoppedByUser,
} = {}) {
  if (daemonRunning) return true;
  if (automatic) return false;
  if (serviceStoppedByUserFn(stateDir)) return false;
  const recorded = readDaemonStateFn(stateDir);
  const pid = Number(recorded?.pid);
  // A recorded daemon.state.json with a dead PID and no explicit user stop
  // marker indicates an unexpected exit (e.g., crash or pre-0.7.1 exit-0 on
  // auth context change). Self-heal it during a manual update.
  return Number.isInteger(pid) && pid > 0;
}

function waitForActiveUpdateRelease({
  stateDir,
  waitTimeoutMs = 5 * 60_000,
  pollIntervalMs = 500,
  progressStream = process.stderr,
  signalTarget = process,
} = {}) {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const progress = startInstallProgress(
      "Another OriginRouter update is already running; waiting for it to finish",
      { stream: progressStream },
    );
    let done = false;
    let pollTimer;
    const onInterrupt = (signal) => {
      if (done) return;
      done = true;
      cleanup();
      reject(makeInterruptedError(signal, {
        terminationConfirmed: true,
      }));
    };
    const onSigint = () => onInterrupt("SIGINT");
    const onSigterm = () => onInterrupt("SIGTERM");
    const cleanup = () => {
      clearTimeout(pollTimer);
      progress.stop();
      if (signalTarget?.off) {
        signalTarget.off("SIGINT", onSigint);
        signalTarget.off("SIGTERM", onSigterm);
      }
    };
    if (signalTarget?.on) {
      signalTarget.on("SIGINT", onSigint);
      signalTarget.on("SIGTERM", onSigterm);
    }
    const tick = () => {
      if (done) return;
      if (!isUpdateLockActive(stateDir)) {
        done = true;
        cleanup();
        resolve(true);
        return;
      }
      if (Date.now() - startedAt >= waitTimeoutMs) {
        done = true;
        cleanup();
        resolve(false);
        return;
      }
      pollTimer = setTimeout(tick, pollIntervalMs);
    };
    tick();
  });
}

async function reconcileCompletedInstall({
  stateDir,
  config,
  installContext,
  checked,
  fetchFn,
  spawnFn,
  refreshServiceFn,
  serviceInstalledFn,
}) {
  let lock;
  try {
    lock = acquireUpdateLock(stateDir, { targetVersion: VERSION, phase: "reconciling" });
  } catch (error) {
    if (error?.code === "UPDATE_LOCKED") {
      return { updated: false, reason: "already_current", status: checked };
    }
    throw error;
  }
  let releaseLock = true;
  try {
    const activity = await inspectUpdateActivity({ stateDir, fetchFn });
    const serviceWasInstalled = serviceInstalledFn();
    const shouldStart = shouldStartServiceAfterUpdate({
      stateDir,
      daemonRunning: activity.daemon_running,
      automatic: false,
    });
    let service_restarted = false;
    let service_refreshed = false;
    let service_restart_error = null;
    if (serviceWasInstalled && !activity.active) {
      try {
        await refreshServiceFn({ installContext, stateDir, start: shouldStart, spawnFn });
        service_refreshed = true;
        service_restarted = shouldStart;
      } catch (error) {
        service_restart_error = String(error?.message || error);
        if (error?.keep_update_lock) releaseLock = false;
      }
    }
    writeUpdateState(stateDir, {
      last_result: service_restart_error ? "service_refresh_failed" : "updated",
      last_error: service_restart_error,
      last_failure_kind: service_restart_error ? "service_refresh_failed" : null,
      installed_version: VERSION,
      installed_at: new Date().toISOString(),
      service_restart_error,
    });
    return {
      updated: false,
      reason: "already_current",
      reconciled: true,
      service_restarted,
      service_refreshed,
      service_restart_error,
      status: cachedUpdateStatus({ stateDir, config, installContext }),
    };
  } finally {
    if (releaseLock) lock.release();
  }
}

export async function healMissingPlatformPackages({
  packageRoot,
  prefixDir,
  command = "npm",
  currentPlatform = process.platform,
  env = process.env,
  spawnFn = spawnCommand,
  integrityCheckFn = verifyPackageIntegrity,
  timeoutMs = resolveInstallerTimeoutMs(),
  killGraceMs = 2_000,
  forceKillWaitMs = 2_000,
  onSpawn = () => {},
  progressStream = process.stderr,
  signalTarget = process,
} = {}) {
  const initial = integrityCheckFn(packageRoot, {
    currentPlatform,
    env,
    loadNative: false,
    allowFallbackClaude: false,
  });
  const targetPrefixDir = initial?.healPrefixDir || prefixDir;
  if (!initial || initial.ok || !(initial.missingPackages?.length > 0) || command !== "npm" || !targetPrefixDir) {
    return { healed: false, integrity: initial };
  }
  const healEnv = buildUpdateInstallerEnv(env, { clearNpmPrefix: true, currentPlatform });
  await runInstallerWithRetry(command, [
    "install",
    "--prefix",
    targetPrefixDir,
    "--no-audit",
    "--no-fund",
    "--no-save",
    "--include=optional",
    ...initial.missingPackages,
  ], {
    spawnFn,
    env: healEnv,
    timeoutMs,
    killGraceMs,
    forceKillWaitMs,
    onSpawn,
    progressLabel: `Installing missing platform package(s): ${initial.missingPackages.join(", ")}`,
    progressStream,
    signalTarget,
    interruptMode: "immediate",
  });
  const verified = integrityCheckFn(packageRoot, {
    currentPlatform,
    env,
    loadNative: false,
    allowFallbackClaude: false,
  });
  return { healed: Boolean(verified?.ok), integrity: verified };
}

export async function installLatestVersion({
  stateDir = getStateDir(),
  config = {},
  installContext = detectInstallContext(),
  fetchFn = globalThis.fetch,
  spawnFn = spawnCommand,
  refreshServiceFn = refreshInstalledService,
  stopServiceFn = stopInstalledService,
  startServiceFn = startInstalledService,
  serviceInstalledFn = isServiceInstalled,
  currentPlatform = process.platform,
  readInstalledVersionFn = readInstalledVersion,
  smokeTestFn = defaultSmokeTestSlot,
  integrityCheckFn = verifyPackageIntegrity,
  installerTimeoutMs,
  installerKillGraceMs,
  installerForceKillWaitMs,
  signalTarget = process,
  progressStream = process.stderr,
  waitForLock = true,
  lockWaitTimeoutMs = 5 * 60_000,
  lockPollIntervalMs = 500,
  forceCheck = true,
  automatic = false,
  repair = false,
} = {}) {
  const checked = forceCheck
    ? await checkForUpdate({ stateDir, config, fetchFn, force: true, installContext })
    : cachedUpdateStatus({ stateDir, config, installContext });
  const targetVersion = checked.latest_version || VERSION;
  let effectiveRepair = repair;
  if (!checked.update_available && !effectiveRepair) {
    const rawState = readUpdateState(stateDir);
    if (rawState.last_result === "installing" && !isUpdateLockActive(stateDir)) {
      return reconcileCompletedInstall({
        stateDir,
        config,
        installContext,
        checked,
        fetchFn,
        spawnFn,
        refreshServiceFn,
        serviceInstalledFn,
      });
    }
    let integrity = null;
    if (installContext?.package_root && existsSync(installContext.package_root)) {
      try {
        integrity = integrityCheckFn(installContext.package_root, {
          currentPlatform,
          loadNative: false,
          allowFallbackClaude: false,
        });
      } catch {}
    }
    // Foolproof self-healing: when a user runs `originrouter update` manually
    // and we detect missing/mismatched runtime dependencies on the current
    // version, automatically repair them instead of asking for a second command.
    if (
      integrity
      && integrity.ok === false
      && !automatic
      && installContext?.command
      && installContext?.writable
      && (integrity.missingPackages?.length > 0)
    ) {
      effectiveRepair = true;
    } else {
      return {
        updated: false,
        reason: "already_current",
        status: checked,
        ...(integrity ? {
          integrity_ok: integrity.ok,
          missing_packages: integrity.missingPackages || [],
          integrity_summary: integrity.ok ? null : integrity.summary,
        } : {}),
      };
    }
  }
  if (!installContext.command) {
    const error = new Error(
      "This OriginRouter CLI is running from a source checkout or unsupported installation. Update it with the tool that installed it.",
    );
    error.code = "UPDATE_INSTALL_METHOD_UNSUPPORTED";
    writeUpdateState(stateDir, {
      last_attempt_at: new Date().toISOString(),
      last_result: "failed",
      last_error: error.message,
      last_failure_kind: "unsupported_install_method",
    });
    throw error;
  }
  if (automatic && !installContext.writable) {
    return { updated: false, reason: "install_directory_not_writable", status: checked };
  }
  if (!installContext.writable) {
    const error = new Error(
      `The global ${installContext.method || "package manager"} install directory is not writable. OriginRouter will not invoke sudo; configure a user-writable global prefix, then run ${installContext.command_string || "the package-manager update command"}.`,
    );
    error.code = "EACCES";
    writeUpdateState(stateDir, {
      last_attempt_at: new Date().toISOString(),
      last_result: "failed",
      last_error: error.message,
      last_failure_kind: "no_permissions",
    });
    throw error;
  }

  let lock;
  let waitedForActiveUpdate = false;
  for (let lockAttempt = 0; lockAttempt < 2; lockAttempt += 1) {
    try {
      lock = acquireUpdateLock(stateDir, {
        targetVersion,
        phase: "preflight",
      });
      break;
    } catch (error) {
      if (error?.code !== "UPDATE_LOCKED") {
        writeUpdateState(stateDir, {
          last_attempt_at: new Date().toISOString(),
          last_result: "failed",
          last_error: String(error?.message || error),
          last_failure_kind: classifyUpdateFailure(error),
        });
        throw error;
      }
      // Never overwrite update-state.json on lock contention: another updater
      // owns the active state transition.
      if (!waitForLock || automatic) {
        return {
          updated: false,
          reason: "update_in_progress",
          active_update: error.lock || null,
          status: cachedUpdateStatus({ stateDir, config, installContext }),
        };
      }
      if (lockAttempt === 0) {
        const released = await waitForActiveUpdateRelease({
          stateDir,
          waitTimeoutMs: lockWaitTimeoutMs,
          pollIntervalMs: lockPollIntervalMs,
          progressStream,
          signalTarget,
        });
        if (!released) throw error;
        waitedForActiveUpdate = true;
        const diskVersion = readInstalledVersionFn(installContext);
        if (parseSemver(diskVersion) && compareSemver(diskVersion, checked.latest_version) >= 0) {
          return {
            updated: false,
            reason: "already_current",
            waited_for_active_update: true,
            installed_version: diskVersion,
            restart_required: compareSemver(diskVersion, VERSION) > 0,
            status: cachedUpdateStatus({ stateDir, config, installContext }),
          };
        }
        continue;
      }
      throw error;
    }
  }

  const isManaged = installContext.method === "managed" && Boolean(installContext.managed_root);
  let releaseLock = true;
  let serviceStoppedBeforeInstall = false;
  let stagingDir = null;
  let activity = { daemon_running: false, active: false, reason: null };
  try {
    activity = await inspectUpdateActivity({ stateDir, fetchFn });
    if (activity.active) {
      return { updated: false, reason: activity.reason, status: checked };
    }
    const serviceWasInstalled = serviceInstalledFn();
    // Decide whether the refreshed service should start BEFORE any pre-install
    // stop on Windows can delete daemon.state.json.
    const shouldStartService = shouldStartServiceAfterUpdate({
      stateDir,
      daemonRunning: activity.daemon_running,
      automatic,
    });

    writeUpdateState(stateDir, {
      last_attempt_at: new Date().toISOString(),
      last_result: "installing",
      target_version: targetVersion,
      last_error: null,
      last_failure_kind: null,
    });

    let installedVersion;
    let previousSlotVersion = null;
    let integrityRepaired = false;
    if (isManaged) {
      // Managed immutable versioned slots: install into an isolated staging
      // directory without touching the live version or stopping the daemon.
      // Ctrl+C cancels cleanly and removes the staging directory with zero
      // impact on the active CLI binary or running background service.
      cleanupStaleStagingDirs(installContext.managed_root);
      stagingDir = createStagingDir(installContext.managed_root, targetVersion);
      lock.setPhase("staging");
      const stagingArgs = [
        "install",
        "--prefix",
        stagingDir,
        "--no-audit",
        "--no-fund",
        "--no-save",
        "--include=optional",
        `@originrouter/cli@${targetVersion}`,
      ];
      const stagingEnv = buildUpdateInstallerEnv(process.env, {
        clearNpmPrefix: true,
        currentPlatform,
      });
      await runInstallerWithRetry(installContext.command, stagingArgs, {
        spawnFn,
        env: stagingEnv,
        timeoutMs: installerTimeoutMs,
        killGraceMs: installerKillGraceMs,
        forceKillWaitMs: installerForceKillWaitMs,
        onSpawn: (child) => lock.setInstallerPid(child?.pid),
        progressLabel: `Staging @originrouter/cli@${targetVersion} into isolated slot`,
        progressStream,
        signalTarget,
        interruptMode: "immediate",
      });
      lock.setPhase("verifying");
      const stagedPkgRoot = join(stagingDir, "node_modules", "@originrouter", "cli");
      const healResult = await healMissingPlatformPackages({
        packageRoot: stagedPkgRoot,
        prefixDir: stagingDir,
        command: installContext.command,
        currentPlatform,
        env: stagingEnv,
        spawnFn,
        integrityCheckFn,
        timeoutMs: installerTimeoutMs,
        killGraceMs: installerKillGraceMs,
        forceKillWaitMs: installerForceKillWaitMs,
        onSpawn: (child) => lock.setInstallerPid(child?.pid),
        progressStream,
        signalTarget,
      });
      integrityRepaired = healResult.healed;
      const committed = commitStagedSlot(installContext.managed_root, stagingDir, {
        expectedVersion: targetVersion,
        platformName: currentPlatform,
        currentRunningVersion: VERSION,
        smokeTestFn,
        integrityCheckFn,
      });
      stagingDir = null;
      installedVersion = committed.version;
      previousSlotVersion = committed.previous_version;
    } else {
      const installArgs = installContext.args.map((arg) =>
        arg === "@originrouter/cli@latest" ? `@originrouter/cli@${targetVersion}` : arg);
      const recoveryCommand = [installContext.command, ...installArgs].join(" ");
      if (currentPlatform === "win32" && serviceWasInstalled) {
        // Windows cannot remove a loaded native module. Release the old daemon
        // before npm replaces its directory, then restore its prior running state
        // through the newly installed CLI below.
        lock.setPhase("stopping_service");
        try {
          await stopServiceFn({ installContext, stateDir, spawnFn });
          serviceStoppedBeforeInstall = true;
        } catch (error) {
          error.message = `Cannot stop the previous background service before updating: ${error.message}`;
          error.code = "UPDATE_SERVICE_STOP_FAILED";
          throw error;
        }
      }
      lock.setPhase("installing");
      const installerEnv = buildUpdateInstallerEnv(process.env, {
        npmPrefix: installContext.method === "npm" ? installContext.npm_prefix : null,
        currentPlatform,
      });
      await runInstallerWithRetry(installContext.command, installArgs, {
        spawnFn,
        env: installerEnv,
        timeoutMs: installerTimeoutMs,
        killGraceMs: installerKillGraceMs,
        forceKillWaitMs: installerForceKillWaitMs,
        onSpawn: (child) => lock.setInstallerPid(child?.pid),
        progressLabel: `Installing @originrouter/cli@${targetVersion} with ${installContext.command}`,
        progressStream,
        signalTarget,
        interruptMode: "defer-then-force",
        recoveryCommand,
      });
      lock.setPhase("verifying");
      installedVersion = readInstalledVersionFn(installContext);
      if (!parseSemver(installedVersion) || compareSemver(installedVersion, targetVersion) < 0) {
        const error = new Error(
          `The update command completed, but ${targetVersion} could not be verified at ${installContext.package_json_path || installContext.package_root}.`,
        );
        error.code = "UPDATE_POST_INSTALL_VERSION_MISMATCH";
        throw error;
      }
      if (installContext.package_root && existsSync(installContext.package_root)) {
        const healResult = await healMissingPlatformPackages({
          packageRoot: installContext.package_root,
          prefixDir: installContext.package_root,
          command: installContext.command,
          currentPlatform,
          env: installerEnv,
          spawnFn,
          integrityCheckFn,
          timeoutMs: installerTimeoutMs,
          killGraceMs: installerKillGraceMs,
          forceKillWaitMs: installerForceKillWaitMs,
          onSpawn: (child) => lock.setInstallerPid(child?.pid),
          progressStream,
          signalTarget,
        });
        integrityRepaired = healResult.healed;
        if (healResult.integrity && healResult.integrity.ok === false) {
          const error = new Error(
            `OriginRouter CLI ${installedVersion} installed, but dependency verification failed: ${healResult.integrity.summary}.`,
          );
          error.code = "UPDATE_INTEGRITY_FAILED";
          error.integrity = healResult.integrity;
          error.missingPackages = healResult.integrity.missingPackages || [];
          throw error;
        }
      }
    }

    let service_restarted = false;
    let service_refreshed = false;
    let service_restart_error = null;
    if (serviceWasInstalled) {
      lock.setPhase("refreshing_service");
      try {
        await refreshServiceFn({
          installContext,
          stateDir,
          start: shouldStartService,
          spawnFn,
          currentPlatform,
        });
        service_refreshed = true;
        service_restarted = shouldStartService;
      } catch (error) {
        service_restart_error = String(error?.message || error);
        if (error?.keep_update_lock) releaseLock = false;
      }
    }
    const state = writeUpdateState(stateDir, {
      latest_version: checked.latest_version,
      target_version: null,
      last_result: service_restart_error ? "service_refresh_failed" : "updated",
      last_error: service_restart_error,
      last_failure_kind: service_restart_error ? "service_refresh_failed" : null,
      installed_version: installedVersion,
      previous_version: previousSlotVersion,
      installed_at: new Date().toISOString(),
      dismissed_version: null,
      service_restart_error,
    });
    return {
      updated: true,
      repaired: effectiveRepair,
      integrity_repaired: integrityRepaired,
      from_version: VERSION,
      to_version: targetVersion,
      previous_version: previousSlotVersion,
      atomic_slot: isManaged,
      waited_for_active_update: waitedForActiveUpdate,
      daemon_was_running: activity.daemon_running,
      service_restarted,
      service_recovered: Boolean(!activity.daemon_running && service_restarted),
      service_refreshed,
      service_restart_error,
      restart_required: compareSemver(installedVersion, VERSION) > 0,
      status: cachedUpdateStatus({ stateDir, config, installContext }),
      state,
    };
  } catch (error) {
    if (error?.keep_update_lock) releaseLock = false;
    if (stagingDir) {
      removeDirBestEffort(stagingDir);
      stagingDir = null;
    }
    if (serviceStoppedBeforeInstall && activity.daemon_running) {
      // Best-effort restore of the previously running Windows service so an
      // interrupted or failed install does not leave the daemon permanently off.
      try {
        await startServiceFn({ installContext, stateDir, spawnFn });
      } catch {}
    }
    writeUpdateState(stateDir, {
      last_result: error?.code === "UPDATE_INTERRUPTED" ? "interrupted" : "failed",
      last_error: String(error?.message || error),
      last_failure_kind: classifyUpdateFailure(error),
    });
    throw error;
  } finally {
    if (stagingDir) removeDirBestEffort(stagingDir);
    if (releaseLock) lock.release();
  }
}

export async function rollbackManagedUpdate({
  stateDir = getStateDir(),
  config = {},
  installContext = detectInstallContext(),
  targetVersion = null,
  fetchFn = globalThis.fetch,
  spawnFn = spawnCommand,
  refreshServiceFn = refreshInstalledService,
  serviceInstalledFn = isServiceInstalled,
  currentPlatform = process.platform,
} = {}) {
  if (installContext?.method !== "managed" || !installContext?.managed_root) {
    const error = new Error(
      "Instant rollback is only available for managed OriginRouter installations (installed via the official installer).",
    );
    error.code = "UPDATE_ROLLBACK_UNSUPPORTED";
    throw error;
  }
  const managedRoot = installContext.managed_root;
  const activeState = readActiveManagedState(managedRoot);
  const fromVersion = readActiveManagedVersion(managedRoot) || activeState?.version || VERSION;
  const rollbackTarget = targetVersion || activeState?.previous_version;
  if (!rollbackTarget || rollbackTarget === fromVersion) {
    const error = new Error("No previous OriginRouter version is available to roll back to.");
    error.code = "UPDATE_ROLLBACK_UNAVAILABLE";
    throw error;
  }

  const lock = acquireUpdateLock(stateDir, {
    targetVersion: rollbackTarget,
    phase: "rolling_back",
  });
  let releaseLock = true;
  try {
    const activity = await inspectUpdateActivity({ stateDir, fetchFn });
    if (activity.active) {
      return {
        rolled_back: false,
        reason: activity.reason,
        from_version: fromVersion,
        to_version: rollbackTarget,
        status: cachedUpdateStatus({ stateDir, config, installContext }),
      };
    }
    const switched = switchManagedSlot(managedRoot, rollbackTarget, { platformName: currentPlatform });
    const serviceWasInstalled = serviceInstalledFn();
    const shouldStartService = shouldStartServiceAfterUpdate({
      stateDir,
      daemonRunning: activity.daemon_running,
      automatic: false,
    });
    let service_restarted = false;
    let service_refreshed = false;
    let service_restart_error = null;
    if (serviceWasInstalled) {
      lock.setPhase("refreshing_service");
      try {
        await refreshServiceFn({
          installContext,
          stateDir,
          start: shouldStartService,
          spawnFn,
          currentPlatform,
        });
        service_refreshed = true;
        service_restarted = shouldStartService;
      } catch (error) {
        service_restart_error = String(error?.message || error);
        if (error?.keep_update_lock) releaseLock = false;
      }
    }
    const state = writeUpdateState(stateDir, {
      last_result: service_restart_error ? "service_refresh_failed" : "rolled_back",
      last_error: service_restart_error,
      last_failure_kind: service_restart_error ? "service_refresh_failed" : null,
      installed_version: switched.version,
      previous_version: switched.previous_version,
      dismissed_version: fromVersion,
      service_restart_error,
    });
    return {
      rolled_back: true,
      from_version: fromVersion,
      to_version: switched.version,
      daemon_was_running: activity.daemon_running,
      service_restarted,
      service_recovered: Boolean(!activity.daemon_running && service_restarted),
      service_refreshed,
      service_restart_error,
      status: cachedUpdateStatus({ stateDir, config, installContext }),
      state,
    };
  } finally {
    if (releaseLock) lock.release();
  }
}
