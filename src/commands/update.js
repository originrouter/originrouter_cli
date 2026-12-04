import { VERSION } from "../constants.js";
import { detectShell, refreshCompletion } from "./completion.js";
import { getStateDir, readConfig } from "../persistence/state.js";
import { cachedUpdateStatus, checkForUpdate, updateCheckIsDue } from "../update/checker.js";
import { installLatestVersion, rollbackManagedUpdate } from "../update/coordinator.js";
import { detectInstallContext } from "../update/installContext.js";
import { dismissUpdateVersion, readUpdateState } from "../update/state.js";
import { promptForUpdate } from "../update/prompt.js";
import { updateModeFromConfig } from "../update/settings.js";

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
  console.log(`Update mode:     ${status.mode}`);
  console.log(`Install method:  ${status.install_method || "unknown"}`);
  console.log(`Last checked:    ${status.last_checked_at || "never"}`);
  if (status.update_in_progress) console.log("Update status:   in progress");
  if (status.last_check_error) console.log(`Last check error: ${status.last_check_error}`);
  if (status.last_failure_kind) console.log(`Last update failure: ${status.last_failure_kind}`);
  if (status.last_update_error) console.log(`Last update error: ${status.last_update_error}`);
  if (status.dismissed_version) console.log(`Skipped version: ${status.dismissed_version}`);
  console.log(`Update available: ${status.update_available ? "yes" : "no"}`);
  if (status.blocked_reason) console.log(`Automatic update unavailable: ${status.blocked_reason}`);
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
  console.log("Restart OriginRouter to use the new version.");
}

export async function handleUpdateCommand(args, dependencies = {}) {
  const action = args.find((arg) => !arg.startsWith("-")) || "install";
  const json = args.includes("--json");
  const repair = args.includes("--repair") || action === "repair";
  const stateDir = dependencies.stateDir || getStateDir();
  const config = dependencies.config || readConfig();
  const installContext = dependencies.installContext || detectInstallContext();
  if (action === "status") {
    printStatus(cachedUpdateStatus({ stateDir, config, installContext }), { json });
    return;
  }
  if (action === "check") {
    const status = await checkForUpdate({
      stateDir,
      config,
      installContext,
      force: true,
      fetchFn: dependencies.fetchFn,
    });
    printStatus(status, { json });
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
      repair,
    });
    if (result.service_restart_error) process.exitCode = 1;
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
      console.log(`Update deferred: ${result.reason}.`);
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
      console.log("Restart OriginRouter to use the restored version.");
    } else {
      console.log(`Rollback deferred: ${result.reason}.`);
    }
    return result;
  }
  throw new Error("Usage: originrouter update [status|check|install|repair|rollback] [--repair] [--json]");
}

export async function handleStartupUpdate({
  stateDir = getStateDir(),
  config = readConfig(),
  installContext = detectInstallContext(),
  fetchFn = globalThis.fetch,
  promptFn = promptForUpdate,
  installFn = installLatestVersion,
  interactivePrompt = true,
  shell = null,
  env,
  platformName,
} = {}) {
  const mode = updateModeFromConfig(config);
  if (mode === "off" || process.env.ORIGINROUTER_DISABLE_UPDATE_CHECK === "1") {
    return { continue: true, mode };
  }
  const cached = cachedUpdateStatus({ stateDir, config, installContext });
  const maybeCheckInBackground = () => {
    if (updateCheckIsDue(readUpdateState(stateDir))) {
      void checkForUpdate({ stateDir, config, installContext, fetchFn })
        .catch(() => {});
    }
  };
  if (!interactivePrompt || !cached.update_available || !installContext.command) {
    maybeCheckInBackground();
    return { continue: true, mode, status: cached };
  }

  if (mode === "auto") {
    let result;
    try {
      result = await installFn({
        stateDir,
        config,
        installContext,
        fetchFn,
        forceCheck: false,
        automatic: true,
        waitForLock: false,
      });
    } catch (error) {
      console.log(`Automatic update failed: ${error?.message || error}. Continuing with ${VERSION}.`);
      return { continue: true, mode, error };
    }
    if (result.updated) {
      result.completion = refreshCompletionAfterUpdate({ shell, env, platformName });
      printUpdatedResult(result);
      return { continue: false, mode, result };
    }
    if (result.reason && result.reason !== "already_current") {
      console.log(`Automatic update deferred: ${result.reason}.`);
    }
    return { continue: true, mode, result };
  }

  if (cached.dismissed_version === cached.latest_version) {
    maybeCheckInBackground();
    return { continue: true, mode, status: cached };
  }
  const selection = await promptFn({
    currentVersion: cached.current_version,
    latestVersion: cached.latest_version,
  });
  if (selection === "dismiss") {
    dismissUpdateVersion(stateDir, cached.latest_version);
    maybeCheckInBackground();
    return { continue: true, mode, selection };
  }
  if (selection === "skip") {
    maybeCheckInBackground();
    return { continue: true, mode, selection };
  }
  let result;
  try {
    result = await installFn({
      stateDir,
      config,
      installContext,
      fetchFn,
      forceCheck: false,
    });
  } catch (error) {
    console.log(`Update failed: ${error?.message || error}. Continuing with ${VERSION}.`);
    return { continue: true, mode, selection, error };
  }
  if (result.updated) {
    result.completion = refreshCompletionAfterUpdate({ shell, env, platformName });
    printUpdatedResult(result);
    return { continue: false, mode, selection, result };
  }
  console.log(result.reason === "already_current"
    ? `OriginRouter CLI ${VERSION} is current.`
    : `Update deferred: ${result.reason}.`);
  return { continue: true, mode, selection, result };
}
