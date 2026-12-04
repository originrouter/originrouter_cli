import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { VERSION } from "../constants.js";
import { isUpdateLockActive, readUpdateState, writeUpdateState } from "./state.js";
import { isNewerVersion, parseSemver } from "./semver.js";
import { updateModeFromConfig } from "./settings.js";

export const DEFAULT_NPM_REGISTRY = "https://registry.npmjs.org";
export const NPM_LATEST_URL = `${DEFAULT_NPM_REGISTRY}/@originrouter%2fcli/latest`;
export const UPDATE_CHECK_INTERVAL_MS = 20 * 60 * 60_000;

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

export function resolveNpmLatestUrl({
  env = process.env,
  homeDir = homedir(),
  npmrcPath = null,
} = {}) {
  const envCandidates = [
    env?.["npm_config_@originrouter:registry"],
    env?.["NPM_CONFIG_@ORIGINROUTER:REGISTRY"],
    env?.npm_config_registry,
    env?.NPM_CONFIG_REGISTRY,
  ];
  for (const candidate of envCandidates) {
    const normalized = normalizeRegistryBase(candidate);
    if (normalized) return `${normalized}/@originrouter%2fcli/latest`;
  }
  const resolvedNpmrc = npmrcPath
    || env?.NPM_CONFIG_USERCONFIG
    || env?.npm_config_userconfig
    || (homeDir ? join(homeDir, ".npmrc") : null);
  const npmrcRegistry = readNpmrcRegistry(resolvedNpmrc);
  const base = npmrcRegistry || DEFAULT_NPM_REGISTRY;
  return `${base}/@originrouter%2fcli/latest`;
}

export function updateCheckIsDue(state, {
  now = new Date(),
  intervalMs = UPDATE_CHECK_INTERVAL_MS,
} = {}) {
  const checkedAt = Date.parse(state?.last_checked_at || "");
  return !Number.isFinite(checkedAt) || now.getTime() - checkedAt >= intervalMs;
}

export function buildUpdateStatus({
  config = {},
  state = {},
  currentVersion = VERSION,
  installContext = null,
  lockActive = null,
} = {}) {
  const latestVersion = parseSemver(state.latest_version) ? state.latest_version : null;
  const installedVersion = parseSemver(state.installed_version) ? state.installed_version : null;
  const restartRequired = Boolean(
    installedVersion
    && isNewerVersion(installedVersion, currentVersion)
    && state.last_result === "updated",
  );
  const effectiveVersion = restartRequired ? installedVersion : currentVersion;
  const updateAvailable = latestVersion
    ? isNewerVersion(latestVersion, effectiveVersion)
    : false;
  const effectiveLastResult = state.last_result === "installing" && lockActive === false
    ? "interrupted"
    : (state.last_result || null);
  return {
    current_version: currentVersion,
    effective_version: effectiveVersion,
    installed_version: installedVersion,
    restart_required: restartRequired,
    latest_version: latestVersion,
    update_available: updateAvailable,
    update_in_progress: Boolean(lockActive),
    mode: updateModeFromConfig(config),
    channel: "stable",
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
} = {}) {
  const current = readUpdateState(stateDir);
  const lockActive = isUpdateLockActive(stateDir, { now });
  if (!force && !updateCheckIsDue(current, { now })) {
    return buildUpdateStatus({ config, state: current, currentVersion, installContext, lockActive });
  }
  const latestUrl = registryUrl
    ? `${normalizeRegistryBase(registryUrl) || DEFAULT_NPM_REGISTRY}/@originrouter%2fcli/latest`
    : resolveNpmLatestUrl({ env });
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  timeout.unref?.();
  try {
    const response = await fetchFn(latestUrl, {
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`npm registry returned ${response.status}`);
    const payload = await response.json();
    const latestVersion = String(payload?.version || "").trim();
    if (!parseSemver(latestVersion)) throw new Error("npm registry returned an invalid version");
    const next = writeUpdateState(stateDir, {
      latest_version: latestVersion,
      last_checked_at: now.toISOString(),
      last_check_error: null,
    });
    return buildUpdateStatus({ config, state: next, currentVersion, installContext, lockActive });
  } catch (error) {
    const next = writeUpdateState(stateDir, {
      last_check_attempt_at: now.toISOString(),
      last_check_error: error?.name === "AbortError" ? "update check timed out" : String(error?.message || error),
    });
    const wrapped = new Error(next.last_check_error);
    wrapped.code = "UPDATE_CHECK_FAILED";
    wrapped.status = buildUpdateStatus({ config, state: next, currentVersion, installContext, lockActive });
    throw wrapped;
  } finally {
    clearTimeout(timeout);
  }
}

export function cachedUpdateStatus({ stateDir, config, currentVersion = VERSION, installContext }) {
  return buildUpdateStatus({
    config,
    state: readUpdateState(stateDir),
    currentVersion,
    installContext,
    lockActive: isUpdateLockActive(stateDir),
  });
}
