import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { VERSION } from "../constants.js";
import { isUpdateLockActive, isUpdateOperationRunning, readUpdateLock, readUpdateState, writeUpdateState } from "./state.js";
import { compareSemver, isNewerVersion, parseSemver } from "./semver.js";
import { managedLayout, isValidSlotDir, readActiveManagedState } from "./managedSlots.js";
import { updateChannelFromConfig, updateModeFromConfig } from "./settings.js";

export const DEFAULT_NPM_REGISTRY = "https://registry.npmjs.org";
export const NPM_LATEST_URL = `${DEFAULT_NPM_REGISTRY}/@originrouter%2fcli/latest`;
export const UPDATE_CHECK_INTERVAL_MS = 60 * 60_000;

export const CHECK_FAILURE_BACKOFF_MS = Object.freeze([5 * 60_000, 15 * 60_000, 60 * 60_000]);

export function isUpdateCheckDisabledByEnv(env = process.env) {
  return env.ORIGINROUTER_DISABLE_UPDATE_CHECK === "1"
    || [env.NO_UPDATE_NOTIFIER, env.CI].some((value) => ["1", "true"].includes(String(value).toLowerCase()));
}

function normalizeRegistryBase(raw) {
  const trimmed = String(raw || "").trim().replace(/^["']|["']$/g, "").trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.toString().replace(/\/+$/, "");
  } catch {
    return null;
  }
}

function readNpmrcRegistry(npmrcPath) {
  if (!npmrcPath || !existsSync(npmrcPath)) return null;
  let content;
  try {
    content = readFileSync(npmrcPath, "utf8");
  } catch {
    return null;
  }
  let scoped = null;
  let globalRegistry = null;
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    const eqIndex = line.indexOf("=");
    if (eqIndex <= 0) continue;
    const key = line.slice(0, eqIndex).trim().toLowerCase();
    const value = line.slice(eqIndex + 1).trim();
    if (key === "@originrouter:registry") {
      const normalized = normalizeRegistryBase(value);
      if (normalized) scoped = normalized;
    } else if (key === "registry") {
      const normalized = normalizeRegistryBase(value);
      if (normalized) globalRegistry = normalized;
    }
  }
  return scoped || globalRegistry;
}

export function resolveNpmTagUrl(tag, {
  env = process.env,
  homeDir = homedir(),
  npmrcPath = null,
  registryUrl = null,
} = {}) {
  const envCandidates = [
    registryUrl,
    env?.["npm_config_@originrouter:registry"],
    env?.["NPM_CONFIG_@ORIGINROUTER:REGISTRY"],
    env?.npm_config_registry,
    env?.NPM_CONFIG_REGISTRY,
  ];
  for (const candidate of envCandidates) {
    const normalized = normalizeRegistryBase(candidate);
    if (normalized) return `${normalized}/@originrouter%2fcli/${encodeURIComponent(tag)}`;
  }
  const resolvedNpmrc = npmrcPath
    || env?.NPM_CONFIG_USERCONFIG
    || env?.npm_config_userconfig
    || (homeDir ? join(homeDir, ".npmrc") : null);
  const npmrcRegistry = readNpmrcRegistry(resolvedNpmrc);
  const base = npmrcRegistry || DEFAULT_NPM_REGISTRY;
  return `${base}/@originrouter%2fcli/${encodeURIComponent(tag)}`;
}

export function resolveNpmLatestUrl(options) {
  return resolveNpmTagUrl("latest", options);
}

export function updateCheckIsDue(state, {
  now = new Date(),
  intervalMs = UPDATE_CHECK_INTERVAL_MS,
  channel,
} = {}) {
  const attemptedChannel = state?.last_check_attempt_channel ?? state?.latest_channel;
  if (channel && attemptedChannel && attemptedChannel !== channel) return true;
  if (now.getTime() < Date.parse(state?.next_check_after ?? "")) return false;
  if (channel && state?.latest_version && state.latest_channel !== channel) return true;
  const checkedAt = Date.parse(state?.last_checked_at || "");
  return !Number.isFinite(checkedAt) || now.getTime() - checkedAt >= intervalMs;
}

export function buildUpdateStatus({
  config = {},
  state = {},
  currentVersion = VERSION,
  installContext = null,
  lockActive = null,
  lockPhase = null,
  lockTarget = null,
  activeBlockers = null,
} = {}) {
  const channel = updateChannelFromConfig(config);
  const latest = parseSemver(state.latest_version);
  const cacheMatches = state.latest_channel === channel;
  const latestVersion = cacheMatches && latest && (channel === "beta" || !latest.prerelease.length)
    ? state.latest_version : null;
  const managedRoot = installContext?.method === "managed" ? installContext.managed_root : null;
  const active = managedRoot ? readActiveManagedState(managedRoot) : null;
  const layout = managedRoot ? managedLayout(managedRoot) : null;
  const previousVersion = active?.previous_version ?? null;
  const canRollback = Boolean(parseSemver(previousVersion) && isValidSlotDir(layout.slotDir(previousVersion)));
  const stagedVersion = cacheMatches && (!state.staged_channel || state.staged_channel === channel)
    && parseSemver(state.staged_version) && layout && isValidSlotDir(layout.slotDir(state.staged_version))
    ? state.staged_version : null;
  const installedVersion = parseSemver(state.installed_version) ? state.installed_version : null;
  const restartRequired = Boolean(
    installedVersion
    && ((state.restart_required === true && installedVersion !== currentVersion)
      || (isNewerVersion(installedVersion, currentVersion) && state.last_result === "updated")),
  );
  const effectiveVersion = restartRequired ? installedVersion : currentVersion;
  const updateAvailable = latestVersion
    ? isNewerVersion(latestVersion, effectiveVersion)
    : false;
  const effectiveLastResult = state.last_result === "installing" && lockActive === false
    ? "interrupted"
    : (state.last_result || null);
  const { pid: _operationPid, ...operation } = state.last_operation ?? {};
  if (operation.id && operation.state === "running" && !isUpdateOperationRunning(state.last_operation)) {
    operation.state = "failed";
    operation.message = "The update process ended before it reported a result.";
  }
  let status = "idle";
  if (lockActive) {
    status = lockPhase === "staging" ? "staging" : lockPhase === "refreshing_service" ? "restarting" : "installing";
  } else if (stagedVersion && isNewerVersion(stagedVersion, currentVersion)) {
    status = "ready_to_activate";
  } else if (restartRequired) {
    status = "restarting";
  } else if (["auto_rolled_back", "rolled_back"].includes(effectiveLastResult)) {
    status = "rolled_back";
  } else if (["failed", "service_refresh_failed"].includes(effectiveLastResult)) {
    status = "failed";
  }
  return {
    supported: true,
    state: status,
    current_version: currentVersion,
    effective_version: effectiveVersion,
    installed_version: installedVersion,
    restart_required: restartRequired,
    latest_version: latestVersion,
    update_available: updateAvailable,
    update_in_progress: Boolean(lockActive),
    mode: updateModeFromConfig(config),
    channel,
    staged_version: stagedVersion,
    previous_version: previousVersion,
    target_version: lockTarget ?? state.target_version ?? null,
    rolled_back_from: active?.rolled_back_from ?? state.rolled_back_from ?? null,
    can_rollback: canRollback,
    release_notes_url: latestVersion
      ? `https://github.com/originrouter/originrouter_cli/releases/tag/v${latestVersion}` : null,
    failed_versions: Array.isArray(state.failed_versions) ? state.failed_versions.filter(parseSemver).slice(-10) : [],
    active_blockers: activeBlockers,
    last_operation: operation.id ? operation : null,
    last_checked_at: state.last_checked_at || null,
    last_check_attempt_at: state.last_check_attempt_at || null,
    last_check_error: state.last_check_error || null,
    dismissed_version: state.dismissed_version || null,
    last_attempt_at: state.last_attempt_at || null,
    last_result: effectiveLastResult,
    last_update_error: state.last_error || null,
    last_failure_kind: state.last_failure_kind || null,
    install_method: installContext?.method || null,
    install_command: installContext?.command_string || null,
    can_install: Boolean(installContext?.command),
    can_auto_update: Boolean(installContext?.command && installContext?.writable),
    blocked_reason: installContext?.command
      ? (installContext.writable ? null : "install_directory_not_writable")
      : "unsupported_install_method",
  };
}

export async function checkForUpdate({
  stateDir,
  config = {},
  currentVersion = VERSION,
  fetchFn = globalThis.fetch,
  now = new Date(),
  timeoutMs = 5_000,
  force = false,
  installContext = null,
  env = process.env,
  registryUrl = null,
  shouldPersist = () => true,
} = {}) {
  const channel = updateChannelFromConfig(config);
  const current = readUpdateState(stateDir);
  const status = (state) => {
    return statusWithLock(stateDir, { config, state, currentVersion, installContext });
  };
  if (!force && !updateCheckIsDue(current, { now, channel })) return status(current);

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  timeout.unref?.();
  const fetchVersion = async (tag, stableOnly = false) => {
    const response = await fetchFn(resolveNpmTagUrl(tag, { env, registryUrl }), {
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });
    if (tag === "beta" && response.status === 404) return null;
    if (!response.ok) throw new Error(`npm registry returned ${response.status}`);
    const payload = await response.json();
    const version = String(payload?.version || "").trim();
    const parsed = parseSemver(version);
    if (!parsed || (stableOnly && parsed.prerelease.length)) {
      throw new Error(`npm registry returned an invalid ${tag} version`);
    }
    return version;
  };
  try {
    let latestVersion;
    if (channel === "beta") {
      const results = await Promise.allSettled([fetchVersion("latest"), fetchVersion("beta")]);
      const versions = results.flatMap((result) => result.status === "fulfilled" && result.value ? [result.value] : []);
      if (!versions.length) {
        throw results.find((result) => result.status === "rejected")?.reason
          ?? new Error("npm registry returned no valid version");
      }
      latestVersion = versions.reduce((left, right) => compareSemver(left, right) >= 0 ? left : right);
    } else {
      latestVersion = await fetchVersion("latest", true);
    }
    if (!shouldPersist()) return status(readUpdateState(stateDir));
    const timestamp = now.toISOString();
    return status(writeUpdateState(stateDir, {
      latest_version: latestVersion,
      latest_channel: channel,
      last_checked_at: timestamp,
      last_check_attempt_at: timestamp,
      last_check_attempt_channel: channel,
      last_check_error: null,
      consecutive_check_failures: 0,
      next_check_after: null,
    }));
  } catch (error) {
    if (!shouldPersist()) return status(readUpdateState(stateDir));
    const previous = readUpdateState(stateDir);
    const failures = (previous.last_check_attempt_channel === channel
      ? Number(previous.consecutive_check_failures) || 0 : 0) + 1;
    const delay = CHECK_FAILURE_BACKOFF_MS[Math.min(failures, CHECK_FAILURE_BACKOFF_MS.length) - 1];
    const next = writeUpdateState(stateDir, {
      last_check_attempt_at: now.toISOString(),
      last_check_attempt_channel: channel,
      last_check_error: error?.name === "AbortError" ? "update check timed out" : String(error?.message || error),
      consecutive_check_failures: failures,
      next_check_after: new Date(now.getTime() + delay).toISOString(),
    });
    const wrapped = new Error(next.last_check_error);
    wrapped.code = "UPDATE_CHECK_FAILED";
    wrapped.status = status(next);
    throw wrapped;
  } finally {
    clearTimeout(timeout);
  }
}

function statusWithLock(stateDir, options) {
  const lockActive = isUpdateLockActive(stateDir);
  const lock = lockActive ? readUpdateLock(stateDir) : null;
  return buildUpdateStatus({
    ...options, lockActive, lockPhase: lock?.phase, lockTarget: lock?.target_version,
  });
}

export function cachedUpdateStatus({ stateDir, config, currentVersion = VERSION, installContext }) {
  return statusWithLock(stateDir, { config, state: readUpdateState(stateDir), currentVersion, installContext });
}
