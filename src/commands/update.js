import { installDaemonProxyTransport } from "../utils/proxyTransport.js";
import { VERSION } from "../constants.js";
import { detectShell, refreshCompletion } from "./completion.js";
import { getStateDir, readConfig, readDaemonState } from "../persistence/state.js";
import { cachedUpdateStatus, checkForUpdate, isUpdateCheckDisabledByEnv, updateCheckIsDue } from "../update/checker.js";
import { spawnDetachedUpdate } from "../update/detached.js";
import { activateStagedManagedUpdate, installLatestVersion, rollbackManagedUpdate } from "../update/coordinator.js";
import { detectInstallContext } from "../update/installContext.js";
import { completeUpdateOperation, readUpdateState, writeUpdateState } from "../update/state.js";
import { updateChannelFromConfig, updateModeFromConfig } from "../update/settings.js";

export const TERMINAL_NOTICE_COOLDOWN_MS = 12 * 60 * 60_000;

const FAILURE_KIND_LABELS = {
  interrupted: "interrupted by user",
  lock_contention: "another update was already running",
  install_timeout: "installer timed out",
  post_install_version_mismatch: "installed version did not match target version",
  integrity_check_failed: "dependency verification failed after install",
  registry_unavailable: "could not reach the npm registry",
  service_stop_failed: "failed to stop the background service before updating",
  service_refresh_failed: "updated, but refreshing the background service failed",
  no_permissions: "install directory is not writable",
  network: "network error during download",
  unsupported_install_method: "installation method cannot be updated automatically",
  install_failed: "package manager installation failed",
};

const BLOCKED_REASON_LABELS = {
  install_directory_not_writable: "install directory is not writable (configure a user-writable global prefix or update manually)",
  unsupported_install_method: "installed from source or an unmanaged path (update with the tool that installed it)",
};

function formatFailureKind(kind) {
  return FAILURE_KIND_LABELS[kind] || String(kind || "").replaceAll("_", " ");
}

function formatBlockedReason(reason) {
  return BLOCKED_REASON_LABELS[reason] || String(reason || "").replaceAll("_", " ");
}

function formatAgentStateTag(agent) {
  if (agent?.idle) return "idle";
  const state = String(agent?.turn_state || agent?.status || "running").toLowerCase();
  return ({
    waiting_approval: "waiting for approval",
    waiting_input: "waiting for input",
    waiting_device: "waiting for device",
    starting: "starting",
    running: "running",
    idle: "idle",
  })[state] || state.replaceAll("_", " ");
}

function formatAgentSummaryLine(agent) {
  const name = agent?.agent_type || "agent";
  const title = agent?.title ? ` — "${agent.title}"` : "";
  const tags = [formatAgentStateTag(agent)];
  if (agent?.managed_headless === true) tags.push("background");
  else if (agent?.managed_headless === false) tags.push("terminal");
  if (Number.isInteger(agent?.pid) && agent.pid > 0) tags.push(`PID ${agent.pid}`);
  return `  • ${name}${title} (${tags.join(", ")})`;
}

export function formatDeferredUpdateLines(result, { action = "update", automatic = false } = {}) {
  const reason = result?.reason || "unknown";
  const details = result?.activity_details || {};
  const cmd = action === "rollback" ? "originrouter update rollback" : "originrouter update";
  const verb = action === "rollback" ? "Rollback" : (automatic ? "Automatic update" : "Update");
  const lines = [];

  if (reason === "active_managed_agent" || reason === "active_agent_session" || reason === "active_collaboration") {
    const agents = details.managed_agents || [];
    const sessions = details.sessions || [];
    const runs = details.collaborations || [];
    const categoriesPresent = [agents.length > 0, sessions.length > 0, runs.length > 0].filter(Boolean).length;

    if (categoriesPresent === 0) {
      if (reason === "active_managed_agent") {
        lines.push(`${verb} paused: an active managed Agent session is still running.`);
      } else if (reason === "active_agent_session") {
        lines.push(`${verb} paused: a local Agent terminal session is still running.`);
      } else {
        lines.push(`${verb} paused: a collaboration run is currently in progress.`);
      }
    } else {
      const parts = [];
      if (agents.length > 0) {
        const allIdle = agents.every((item) => item.idle);
        parts.push(
          `${agents.length} managed Agent session${agents.length === 1 ? "" : "s"} (${allIdle ? "idle" : "active"})`,
        );
      }
      if (sessions.length > 0) {
        parts.push(`${sessions.length} local terminal session${sessions.length === 1 ? "" : "s"}`);
      }
      if (runs.length > 0) {
        parts.push(`${runs.length} collaboration run${runs.length === 1 ? "" : "s"}`);
      }
      if (categoriesPresent === 1 && agents.length > 0) {
        const allIdle = agents.every((item) => item.idle);
        lines.push(
          `${verb} paused: ${agents.length} managed Agent session${agents.length === 1 ? " is" : "s are"} ${allIdle ? "still open (idle)" : "currently running"}.`,
        );
      } else if (categoriesPresent === 1 && sessions.length > 0) {
        lines.push(
          `${verb} paused: ${sessions.length} local Agent terminal session${sessions.length === 1 ? " is" : "s are"} still running.`,
        );
      } else if (categoriesPresent === 1 && runs.length > 0) {
        lines.push(
          `${verb} paused: ${runs.length} collaboration run${runs.length === 1 ? " is" : "s are"} currently in progress.`,
        );
      } else {
        lines.push(`${verb} paused: ${parts.join(", ")} still open.`);
      }

      for (const agent of agents.slice(0, 8)) {
        lines.push(formatAgentSummaryLine(agent));
      }
      if (agents.length > 8) lines.push(`  … and ${agents.length - 8} more managed Agent sessions`);

      for (const session of sessions.slice(0, 8)) {
        const label = session.title || session.session_id || "session";
        const pidText = Number.isInteger(session.pid) && session.pid > 0 ? ` (PID ${session.pid})` : "";
        lines.push(`  • terminal: ${label}${pidText}`);
      }
      if (sessions.length > 8) lines.push(`  … and ${sessions.length - 8} more terminal sessions`);

      for (const run of runs.slice(0, 8)) {
        const label = run.title || run.run_id || "collaboration";
        const stateText = String(run.state || "running").replaceAll("_", " ");
        lines.push(`  • collaboration: ${label} (${stateText})`);
      }
      if (runs.length > 8) lines.push(`  … and ${runs.length - 8} more collaboration runs`);
    }

    if (!automatic) {
      const actionVerb = action === "rollback" ? "roll back" : "update";
      lines.push(
        `Close the active work above and run \`${cmd}\` again, or run \`${cmd} --force\` to stop active agents, ${actionVerb}, and automatically reopen background sessions.`,
      );
    }
    return lines;
  }

  if (reason === "daemon_activity_unknown") {
    lines.push(`${verb} paused: could not check active Agent sessions because the local OriginRouter service did not respond in time.`);
    if (!automatic) {
      lines.push(
        `Check \`originrouter service status\`, or run \`${cmd} --force\` to continue anyway.`,
      );
    }
    return lines;
  }

  if (reason === "install_directory_not_writable") {
    lines.push(`${verb} skipped: the global install directory is not writable.`);
    if (!automatic) {
      lines.push("Configure a user-writable global prefix or update using your package manager.");
    }
    return lines;
  }

  if (reason === "update_in_progress") {
    lines.push("Another OriginRouter update is already in progress.");
    return lines;
  }

  lines.push(`${verb} paused: ${String(reason).replaceAll("_", " ")}.`);
  return lines;
}

function printDeferredUpdate(result, options = {}) {
  for (const line of formatDeferredUpdateLines(result, options)) {
    console.log(line);
  }
}

function printReopenSummary(result) {
  const reopened = result?.reopened_agents || [];
  const reopenFailed = result?.reopen_failed_agents || [];
  const manual = result?.manual_reopen_agents || [];
  const resumed = result?.resumed_collaborations || [];
  const resumeFailed = result?.resume_failed_collaborations || [];

  if (reopened.length > 0) {
    console.log(`Reopened ${reopened.length} background Agent session${reopened.length === 1 ? "" : "s"}:`);
    for (const agent of reopened) {
      const title = agent.title ? ` — "${agent.title}"` : "";
      console.log(`  • ${agent.agent_type || "agent"}${title}`);
    }
  }
  if (reopenFailed.length > 0) {
    console.log(`Could not reopen ${reopenFailed.length} background Agent session${reopenFailed.length === 1 ? "" : "s"}:`);
    for (const agent of reopenFailed) {
      const title = agent.title ? ` — "${agent.title}"` : "";
      console.log(`  • ${agent.agent_type || "agent"}${title}: ${agent.error || "launch failed"}`);
    }
  }
  if (manual.length > 0) {
    console.log(`Stopped ${manual.length} interactive terminal session${manual.length === 1 ? "" : "s"} (reopen manually if needed):`);
    for (const agent of manual) {
      const title = agent.title ? ` — "${agent.title}"` : "";
      const hint = agent.manual_reopen_command ? ` → \`${agent.manual_reopen_command}\`` : "";
      console.log(`  • ${agent.agent_type || "agent"}${title}${hint}`);
    }
  }
  if (resumed.length > 0) {
    console.log(`Resumed ${resumed.length} paused collaboration run${resumed.length === 1 ? "" : "s"}.`);
  }
  if (resumeFailed.length > 0) {
    console.log(`Could not resume ${resumeFailed.length} collaboration run${resumeFailed.length === 1 ? "" : "s"}:`);
    for (const run of resumeFailed) {
      console.log(`  • ${run.title || run.run_id}: ${run.error || "resume failed"}`);
    }
  }
}

function printStatus(status, { json = false } = {}) {
  if (json) {
    console.log(JSON.stringify(status, null, 2));
    return;
  }
  console.log(`Current version: ${status.current_version}`);
  if (status.restart_required) {
    console.log(`Installed version: ${status.installed_version} (restart required)`);
  }
  console.log(`Latest version:  ${status.latest_version || "not checked"}`);
  if (status.staged_version) console.log(`Staged version:  ${status.staged_version}`);
  console.log(`Update mode:     ${status.mode}`);
  console.log(`Update channel:  ${status.channel}`);
  console.log(`Install method:  ${status.install_method || "unknown"}`);
  console.log(`Last checked:    ${status.last_checked_at || "never"}`);
  if (status.update_in_progress) console.log("Update status:   in progress");
  if (status.last_check_error) console.log(`Last check error: ${status.last_check_error}`);
  if (status.last_failure_kind) console.log(`Last update failure: ${formatFailureKind(status.last_failure_kind)}`);
  if (status.last_update_error) console.log(`Last update error: ${status.last_update_error}`);
  if (status.dismissed_version) console.log(`Skipped version: ${status.dismissed_version}`);
  console.log(`Update available: ${status.update_available ? "yes" : "no"}`);
  if (status.blocked_reason) console.log(`Automatic update unavailable: ${formatBlockedReason(status.blocked_reason)}`);
}

// A new CLI can generate a different completion script, and on Windows an
// older version may have installed it into a profile the running PowerShell
// never reads. The block is loaded from the CLI on every shell start, so
// refreshing it keeps completion in step with the upgrade. Only profiles that
// already carry a block are touched — updating the CLI is not consent to
// configure a shell that was never configured.
export function refreshCompletionAfterUpdate({ shell = null, env, platformName } = {}) {
  const resolved = shell || detectShell(env || process.env);
  if (!resolved) return null;
  try {
    const result = refreshCompletion(resolved, { ...(env ? { env } : {}), ...(platformName ? { platformName } : {}) });
    return result.installed ? { shell: resolved, ...result } : null;
  } catch {
    // Completion is a convenience; a failure here must not fail an upgrade.
    return null;
  }
}

function printUpdatedResult(result) {
  console.log(result.repaired
    ? `OriginRouter CLI repaired: ${result.to_version}.`
    : `OriginRouter CLI updated: ${result.from_version} → ${result.to_version}.`);
  if (result.integrity_repaired) {
    console.log("Missing platform runtime packages were restored automatically.");
  }
  if (result.completion?.refreshed?.length) {
    console.log(`Shell completion refreshed for ${result.completion.shell}.`);
  }
  if (result.service_recovered) console.log("OriginRouter service recovered and started.");
  else if (result.service_restarted) console.log("OriginRouter service restarted.");
  else if (result.service_restart_error) {
    console.log(`OriginRouter was updated, but its service configuration or restart failed: ${result.service_restart_error}`);
  }
  else if (result.service_refreshed) console.log("OriginRouter service configuration updated; the service remains stopped. Run `originrouter service start` to start it.");
  else if (result.daemon_was_running) {
    console.log("A manually started daemon is still using the previous version; restart it when safe.");
  }
  printReopenSummary(result);
  console.log("Restart OriginRouter to use the new version.");
}

const KNOWN_UPDATE_FLAGS = new Set(["--json", "--repair", "--force", "-f", "--help", "-h"]);

function printUpdateUsage() {
  console.log(`Usage:
  originrouter update [install] [--force] [--repair] [--json]
  originrouter update status [--json]
  originrouter update check [--json]
  originrouter update repair [--force] [--json]
  originrouter update rollback [--force] [--json]

Options:
  --force, -f   Stop active Agent sessions (and pause collaborations), update,
                and automatically reopen background sessions afterward.
  --repair      Re-verify and restore missing platform runtime dependencies.
  --json        Print machine-readable JSON output.`);
}

export async function handleUpdateCommand(args, dependencies = {}) {
  const action = args.find((arg) => !arg.startsWith("-")) || "install";
  if (args.includes("--help") || args.includes("-h") || action === "help") {
    printUpdateUsage();
    return;
  }
  const internal = ["__apply-staged", "__run-remote-install", "__run-remote-rollback"].includes(action);
  const internalFlags = new Set([
    "--automatic", "--operation-id", "--originrouter-service-home", "--originrouter-non-interactive-service",
  ]);
  const unknownFlag = args.find((arg) => arg.startsWith("-") && !KNOWN_UPDATE_FLAGS.has(arg)
    && !(action === "check" && arg === "--quiet") && !(internal && internalFlags.has(arg)));
  if (unknownFlag) {
    throw new Error(
      `Unknown option '${unknownFlag}' for \`originrouter update\`. Run \`originrouter update --help\` for usage.`,
    );
  }
  if (internal) {
    const homeIndex = args.indexOf("--originrouter-service-home");
    if (homeIndex >= 0) {
      const stateDir = args[homeIndex + 1];
      if (!stateDir || stateDir.startsWith("--")) throw new Error("Missing updater state directory.");
      process.env.ORIGINROUTER_HOME = stateDir;
    }
    if (args.includes("--originrouter-non-interactive-service")) {
      process.env.ORIGINROUTER_NON_INTERACTIVE_SERVICE = "1";
    }
  }
  if (action === "status") return runUpdateCommand(action, args, dependencies);
  const proxyTransport = installDaemonProxyTransport({ log: { log() {}, warn() {} } });
  try {
    return await runUpdateCommand(action, args, dependencies, internal);
  } finally {
    try { await proxyTransport.close(); } catch {}
  }
}

async function runUpdateCommand(action, args, dependencies, internal = false) {
  const json = args.includes("--json");
  const repair = args.includes("--repair") || action === "repair";
  const force = args.includes("--force") || args.includes("-f");
  const stateDir = dependencies.stateDir || getStateDir();
  const config = dependencies.config || readConfig();
  const installContext = dependencies.installContext || detectInstallContext();
  if (internal) {
    const automatic = args.includes("--automatic");
    const operationIndex = args.indexOf("--operation-id");
    const operationId = operationIndex === -1 ? null : args[operationIndex + 1];
    const queued = readUpdateState(stateDir).last_operation;
    if (operationId && queued?.id === operationId && queued.state === "running") {
      writeUpdateState(stateDir, { last_operation: { ...queued, pid: process.pid } });
    }
    // Give the caller time to receive the HTTP/Relay acceptance before a restart.
    await new Promise((resolve) => setTimeout(resolve, 300));
    const activeConfig = dependencies.config || readConfig();
    const options = {
      stateDir, config: activeConfig, installContext,
      fetchFn: dependencies.fetchFn, spawnFn: dependencies.spawnFn,
      refreshServiceFn: dependencies.refreshServiceFn,
      serviceInstalledFn: dependencies.serviceInstalledFn,
      forceStopActivityFn: dependencies.forceStopActivityFn,
      reopenActivityFn: dependencies.reopenActivityFn,
      automatic, force, repair, progressStream: null,
      forceCheck: !automatic && !cachedUpdateStatus({ stateDir, config: activeConfig, installContext }).update_available,
      waitForLock: false,
    };
    if (automatic && updateModeFromConfig(options.config) !== "auto") return;
    const run = action === "__apply-staged" ? activateStagedManagedUpdate
      : action === "__run-remote-install" ? installLatestVersion : rollbackManagedUpdate;
    let state = "failed";
    let message;
    try {
      const result = await run(options);
      const succeeded = !result.service_restart_error
        && (result.updated || result.rolled_back || (result.reason === "already_current" && result.integrity_ok !== false));
      state = succeeded ? "succeeded" : "failed";
      message = result.service_restart_error ?? (succeeded ? null : result.integrity_summary ?? result.reason);
      return result;
    } catch (error) {
      message = String(error?.message || error);
      throw error;
    } finally {
      if (operationId) completeUpdateOperation(stateDir, operationId, state, message ?? null);
    }
  }
  if (action === "status") {
    printStatus(cachedUpdateStatus({ stateDir, config, installContext }), { json });
    return;
  }
  if (action === "check") {
    const quiet = args.includes("--quiet");
    try {
      const status = await checkForUpdate({
        stateDir,
        config,
        installContext,
        force: true,
        fetchFn: dependencies.fetchFn,
      });
      if (!quiet) printStatus(status, { json });
    } catch (error) {
      if (!quiet) throw error;
    }
    return;
  }
  if (action === "install" || action === "now" || action === "repair") {
    const result = await installLatestVersion({
      stateDir,
      config,
      installContext,
      fetchFn: dependencies.fetchFn,
      spawnFn: dependencies.spawnFn,
      refreshServiceFn: dependencies.refreshServiceFn,
      serviceInstalledFn: dependencies.serviceInstalledFn,
      forceStopActivityFn: dependencies.forceStopActivityFn,
      reopenActivityFn: dependencies.reopenActivityFn,
      repair,
      force,
    });
    if (result.service_restart_error) process.exitCode = 1;
    else if (result.interrupted_after_swap) {
      process.exitCode = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 }[result.interrupted_after_swap] ?? 1;
    }
    if (result.updated) {
      result.completion = refreshCompletionAfterUpdate({
        shell: dependencies.shell,
        env: dependencies.env,
        platformName: dependencies.platformName,
      });
    }
    if (json) {
      console.log(JSON.stringify(result, null, 2));
    } else if (result.updated) {
      printUpdatedResult(result);
    } else if (result.reason === "already_current") {
      if (result.waited_for_active_update) {
        const suffix = result.restart_required ? " Restart OriginRouter to use the new version." : "";
        console.log(`OriginRouter CLI ${result.installed_version || VERSION} is now installed.${suffix}`);
      } else if (result.reconciled) {
        console.log(`OriginRouter CLI ${VERSION} is current (recovered previous update state).`);
      } else if (result.integrity_ok === false) {
        console.log(`OriginRouter CLI ${VERSION} is current, but runtime dependencies are incomplete: ${result.integrity_summary || "verification failed"}.`);
        console.log("Run `originrouter update --repair` to restore missing platform packages.");
        process.exitCode = 1;
      } else {
        console.log(`OriginRouter CLI ${VERSION} is current.`);
      }
    } else if (result.reason === "update_in_progress") {
      console.log("Another OriginRouter update is already in progress.");
    } else {
      printDeferredUpdate(result, { action: "update", automatic: false });
    }
    return result;
  }
  if (action === "rollback") {
    const result = await rollbackManagedUpdate({
      stateDir,
      config,
      installContext,
      fetchFn: dependencies.fetchFn,
      spawnFn: dependencies.spawnFn,
      refreshServiceFn: dependencies.refreshServiceFn,
      serviceInstalledFn: dependencies.serviceInstalledFn,
      forceStopActivityFn: dependencies.forceStopActivityFn,
      reopenActivityFn: dependencies.reopenActivityFn,
      force,
    });
    if (result.service_restart_error) process.exitCode = 1;
    if (json) {
      console.log(JSON.stringify(result, null, 2));
    } else if (result.rolled_back) {
      console.log(`OriginRouter CLI rolled back: ${result.from_version} → ${result.to_version}.`);
      if (result.service_restarted) console.log("OriginRouter service restarted.");
      else if (result.service_restart_error) {
        console.log(`OriginRouter was rolled back, but its service restart failed: ${result.service_restart_error}`);
      }
      printReopenSummary(result);
      console.log("Restart OriginRouter to use the restored version.");
    } else {
      printDeferredUpdate(result, { action: "rollback", automatic: false });
    }
    return result;
  }
  throw new Error("Usage: originrouter update [status|check|install|repair|rollback] [--force] [--repair] [--json]");
}

// The daemon launches managed sessions through the same commands as a terminal.
export function isUnattendedSessionLaunch({
  argv = process.argv,
  env = process.env,
} = {}) {
  if (env?.ORIGINROUTER_MANAGED_AGENT === "1") return true;
  return Array.isArray(argv) && argv.includes("--originrouter-session");
}

function daemonIsRunning(stateDir) {
  const pid = Number(readDaemonState(stateDir)?.pid);
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

export function handleStartupUpdate({
  stateDir = getStateDir(),
  config = readConfig(),
  installContext = detectInstallContext(),
  interactivePrompt = true,
  env = process.env,
  argv = process.argv,
  stderr = process.stderr,
  now = new Date(),
  spawnFn,
} = {}) {
  const mode = updateModeFromConfig(config);
  if (mode === "off") return { continue: true, mode };
  if (isUnattendedSessionLaunch({ argv, env })) return { continue: true, mode, unattended: true };
  if (isUpdateCheckDisabledByEnv(env)) return { continue: true, mode };

  const channel = updateChannelFromConfig(config);
  const state = readUpdateState(stateDir);
  const cached = cachedUpdateStatus({ stateDir, config, installContext });
  if (updateCheckIsDue(state, { channel, now }) && !daemonIsRunning(stateDir)) {
    try { spawnDetachedUpdate(["check", "--quiet"], { stateDir, env, spawnFn }); } catch {}
  }

  let version;
  let notice;
  if (mode === "auto" && cached.state === "ready_to_activate") {
    version = cached.staged_version;
    notice = `OriginRouter v${version} is ready and will activate when idle (or run \`originrouter update\`).`;
  } else if (mode === "manual" && cached.update_available && cached.latest_version !== cached.dismissed_version) {
    version = cached.latest_version;
    const label = channel === "beta" ? "Beta update available" : "Update available";
    notice = `${label}: ${cached.current_version} → ${version} — run \`originrouter update\` to upgrade`;
  }

  const notifiedAt = Date.parse(state.last_notified_at ?? "");
  if (notice && interactivePrompt && stderr.isTTY
    && (state.last_notified_version !== version || !Number.isFinite(notifiedAt)
      || now.getTime() - notifiedAt >= TERMINAL_NOTICE_COOLDOWN_MS)) {
    stderr.write(notice + "\n");
    try {
      writeUpdateState(stateDir, { last_notified_version: version, last_notified_at: now.toISOString() });
    } catch {}
  }
  return { continue: true, mode, status: cached };
}
