import { maskProxyUrl, resolveDaemonProxyConfig } from "../utils/proxyTransport.js";
// Stage 9.8 — `originrouter doctor` 诊断命令。
//
// 跑一组 PASS/FAIL/WARN 检查，30 秒内回答"为什么我的 CLI 不工作"。
// 不修复任何东西，不改 coding-key.json，不发任何改变服务端状态的请求。
//
// 输出格式（颜色由 cliErrors.js 的 _useColor 决定）：
//   ✓ <name>:    <detail>
//   ⚠ <name>:    <detail>
//   ✗ <name>:    <detail>
//   ────────────────────────────────────────
//   Result: <N> passed, <N> warning, <N> failed — <verdict>

import { currentControlUrl } from "../constants.js";
import { readCodingAuth } from "../persistence/codingAuth.js";
import {
  accessTokenFor,
  isOAuthCredentialShape,
  OAUTH_RESOURCES,
} from "../runtime/authContract.js";
import { getStateDir, readConfig, readDaemonState } from "../persistence/state.js";
import { liveDaemonPid } from "../daemon/daemonPrimitives.js";
import { detectInstallContext } from "../update/installContext.js";
import { findOrphanedNpmUpdateArtifacts } from "../update/npmStaging.js";
import { checkLinuxSystemdLinger, isServiceInstalled, isServiceStoppedByUser } from "./service.js";
import {
  detectDuplicateOriginRouterInstalls,
  detectWindowsGitBash,
  verifyPackageIntegrity,
} from "../utils/installIntegrity.js";
import { readWindowsPowerShellPolicy } from "../utils/windowsPowerShellPolicy.js";
import { getAgentRoutes, getRoutes } from "../config/routes.js";
import {
  DEFAULT_ORIGINROUTER_CONTROL_BASE_URL,
  DEFAULT_SURETY_BASE_URL,
} from "../config/providerRoutes.js";
import { AgentCatalog } from "../persistence/agentCatalog.js";
import {
  detectMacosFullDiskAccess,
  detectWindowsCfaState,
} from "../runtime/unattendedWorkspaceReadiness.js";
import { createCredentialVault } from "../remoteEnvironment/credentialVault.js";

const RESET = "\x1b[0m";
const DIM = "\x1b[2m";
const BOLD = "\x1b[1m";
const GREEN = "\x1b[32m";
const YELLOW = "\x1b[33m";
const RED = "\x1b[31m";
const useColor = process.stderr?.isTTY === true && process.stdout?.isTTY === true;
const c = (code) => (useColor ? code : "");

/**
 * @typedef {"pass" | "warn" | "fail" | "skip"} Status
 * @typedef {{ name: string; status: Status; detail: string; next?: string }} CheckResult
 */

/**
 * Run all doctor checks in sequence. Each check is independent; a
 * failure in one does not stop the others.
 *
 * @param {object} [options]
 * @param {string} [options.stateDir]
 * @param {object} [options.config]
 * @param {string} [options.apiBaseUrl]
 * @param {string} [options.suretyBaseUrl]
 * @param {number} [options.timeoutMs=4000]
 * @returns {Promise<CheckResult[]>}
 */
export async function runDoctorChecks(options = {}) {
  const stateDir = options.stateDir || getStateDir();
  const apiBaseUrl = currentControlUrl(options.apiBaseUrl || DEFAULT_ORIGINROUTER_CONTROL_BASE_URL);
  const suretyBaseUrl = options.suretyBaseUrl || _inferSuretyBaseUrl(apiBaseUrl);
  const timeoutMs = options.timeoutMs ?? 4000;
  const config = options.config || _readConfigSafe();

  const [signin, token, surety, gateway] = await Promise.all([
    _checkSignin(stateDir),
    _checkTokenVerify(stateDir),
    _checkReachable(`${suretyBaseUrl}/healthz`, "Surety", timeoutMs),
    _checkReachable(`${apiBaseUrl}/health`, "Gateway", timeoutMs),
  ]);
  const entries = [
    ["signin", signin],
    ["token", token],
    ["coding_key", _checkCodingKeyShape(stateDir)],
    ["background_service", _checkBackgroundService(stateDir)],
    ..._checkLinuxUserLinger().map((check) => ["linux_user_linger", check]),
    ["network_proxy", _checkNetworkProxy()],
    ["runtime_integrity", _checkRuntimeIntegrity()],
    ["permissions", _checkWorkspacePermissions(stateDir)],
    ...(process.platform === "win32" ? [
      ["windows_git_bash", _checkWindowsGitBash()],
      ["windows_powershell_policy", _checkWindowsPowerShellPolicy()],
    ] : []),
    ["cli_installations", _checkDuplicateInstalls()],
    ["update_staging_health", _checkUpdateLeftovers(options.installContext)],
    ["routes", _checkRoutesConfig(config)],
    ["surety", surety],
    ["gateway", gateway],
    ["worker", _checkWorkerConfigured(config)],
  ];
  const summary = { passed: 0, warned: 0, failed: 0, skipped: 0 };
  const countKey = { pass: "passed", warn: "warned", fail: "failed", skip: "skipped" };
  const checks = entries.map(([id, check]) => {
    summary[countKey[check.status]]++;
    return { id, name: check.name, status: check.status, detail: check.detail, action_hint: check.next };
  });
  return { summary, checked_at: new Date().toISOString(), checks };
}

function _checkUpdateLeftovers(installContext = detectInstallContext()) {
  const name = "Update staging health";
  try {
    const paths = findOrphanedNpmUpdateArtifacts(installContext);
    if (!paths.length) return { name, status: "pass", detail: "no leftover update directories" };
    return {
      name, status: "warn", detail: `found leftover update artifacts: ${paths.join(", ")}`,
      next: "The next OriginRouter update will try to restore or clean up these artifacts.",
    };
  } catch (error) {
    return { name, status: "warn", detail: `could not inspect update artifacts: ${error.message}` };
  }
}

export async function runDoctor(options = {}) {
  const { checks } = await runDoctorChecks(options);
  return checks.map(({ name, status, detail, action_hint }) => ({
    name, status, detail, next: action_hint,
  }));
}

/**
 * Pretty-print a list of CheckResult to stdout and write a summary.
 * Returns the overall verdict as a string ("ok" | "warn" | "fail").
 */
export function printDoctorResults(checks, options = {}) {
  if (!options.skipBanner) {
    console.log("");
    console.log(`${c(BOLD)}OriginRouter doctor${c(RESET)}`);
    console.log("");
  }
  let passed = 0, warned = 0, failed = 0, skipped = 0;
  for (const r of checks) {
    if (r.status === "pass") {
      console.log(`${c(GREEN)}✓${c(RESET)} ${r.name.padEnd(18)} ${r.detail}`);
      passed++;
    } else if (r.status === "warn") {
      console.log(`${c(YELLOW)}⚠${c(RESET)} ${r.name.padEnd(18)} ${r.detail}`);
      if (r.next) console.log(`${c(DIM)}  Next: ${r.next}${c(RESET)}`);
      warned++;
    } else if (r.status === "fail") {
      console.log(`${c(RED)}✗${c(RESET)} ${r.name.padEnd(18)} ${r.detail}`);
      if (r.next) console.log(`${c(DIM)}  Next: ${r.next}${c(RESET)}`);
      failed++;
    } else {
      console.log(`${c(DIM)}○ ${r.name.padEnd(18)} ${r.detail}${c(RESET)}`);
      skipped++;
    }
  }
  console.log("");
  console.log(`${c(DIM)}${"─".repeat(48)}${c(RESET)}`);
  let verdict;
  let verdictText;
  if (failed > 0) {
    verdict = "fail";
    verdictText = `${failed} check${failed === 1 ? "" : "s"} failed — fix the items above and run doctor again.`;
  } else if (warned > 0) {
    verdict = "warn";
    verdictText = `${passed} passed, ${warned} warning${warned === 1 ? "" : "s"} — review the affected features above before relying on them.`;
  } else {
    verdict = "ok";
    verdictText = `${passed} passed — everything looks good.`;
  }
  console.log(`${c(BOLD)}Result:${c(RESET)} ${verdictText}`);
  console.log("");
  return verdict;
}

// ---------------------------------------------------------------------------
// Individual checks
// ---------------------------------------------------------------------------

async function _checkSignin(stateDir) {
  const stored = readCodingAuth(stateDir);
  if (!stored) {
    return {
      name: "Sign-in",
      status: "fail",
      detail: "no local credential on disk",
      next: "Run `originrouter login`.",
    };
  }
  if (!isOAuthCredentialShape(stored)) {
    return {
      name: "Sign-in",
      status: "fail",
      detail: "stored credential has an unknown shape",
      next: "Run `originrouter login` again to refresh.",
    };
  }
  const label = stored.deviceName
    ? `${stored.deviceName} (${stored.deviceId})`
    : stored.deviceId;
  return { name: "Sign-in", status: "pass", detail: `signed in as ${label}` };
}

async function _checkTokenVerify(stateDir) {
  const stored = readCodingAuth(stateDir);
  if (!stored) {
    return { name: "Token", status: "skip", detail: "skipped (not signed in)" };
  }
  if (!isOAuthCredentialShape(stored)) {
    return {
      name: "Token",
      status: "fail",
      detail: "stored OAuth credential is malformed",
      next: "Run `originrouter login` again.",
    };
  }

  const now = Date.now();
  if (stored.refreshExpiresAt <= now) {
    return {
      name: "Token",
      status: "fail",
      detail: "refresh token has expired",
      next: "Run `originrouter login` again.",
    };
  }

  const resources = Object.values(OAUTH_RESOURCES);
  const expired = resources.filter((resource) => {
    const token = accessTokenFor(stored, resource);
    return !token || token.expiresAt <= now;
  });
  const refreshMinutes = Math.max(
    0,
    Math.floor((stored.refreshExpiresAt - now) / 60_000),
  );
  if (expired.length > 0) {
    return {
      name: "Token",
      status: "warn",
      detail: `${expired.length} access token(s) need refresh; local refresh expiry is ${refreshMinutes} min away (not server-verified)`,
      next: "Run `originrouter auth verify` before using cloud, relay, or remote-device features.",
    };
  }
  return {
    name: "Token",
    status: "warn",
    detail: `audience tokens are cached; local refresh expiry is ${refreshMinutes} min away (not server-verified)`,
    next: "Run `originrouter auth verify` before relying on cloud, relay, or remote-device features.",
  };
}

function _checkBackgroundService(stateDir) {
  const installed = isServiceInstalled();
  const pid = liveDaemonPid(readDaemonState(stateDir));
  if (pid != null) {
    return {
      name: "Background service",
      status: "pass",
      detail: `running (pid ${pid})`,
    };
  }
  if (!installed) {
    return {
      name: "Background service",
      status: "fail",
      detail: "not installed — device will appear offline in OriginRouter App",
      next: "Run `originrouter setup` (or `originrouter service install && originrouter service start`).",
    };
  }
  const stoppedByUser = isServiceStoppedByUser(stateDir);
  return {
    name: "Background service",
    status: "fail",
    detail: stoppedByUser
      ? "installed but stopped by user — device will appear offline in OriginRouter App"
      : "installed but not running — device will appear offline in OriginRouter App",
    next: "Run `originrouter service start`.",
  };
}

function _checkLinuxUserLinger() {
  if (process.platform !== "linux" || !isServiceInstalled()) return [];
  const { enabled, username } = checkLinuxSystemdLinger();
  if (enabled !== false) return [];
  return [{
    name: "Linux user linger",
    status: "warn",
    detail: "disabled for " + username + " — background service stops after SSH logout",
    next: "Run " + String.fromCharCode(96) + "sudo loginctl enable-linger " + username + String.fromCharCode(96)
      + " so this device stays online after logout.",
  }];
}

function _checkNetworkProxy() {
  const name = "Network proxy";
  try {
    const { httpProxy, unsupportedSocks, source } = resolveDaemonProxyConfig();
    if (httpProxy) return { name, status: "pass", detail: maskProxyUrl(httpProxy) + " (via " + source + ")" };
    if (unsupportedSocks) {
      return {
        name, status: "warn", detail: "SOCKS-only proxy detected (" + unsupportedSocks + ")",
        next: "Configure an HTTP CONNECT proxy address, such as http://127.0.0.1:7890.",
      };
    }
    return { name, status: "pass", detail: "direct (no system or env proxy)" };
  } catch {
    return {
      name, status: "warn", detail: "invalid proxy configuration",
      next: "Set ORIGINROUTER_PROXY to a complete HTTP CONNECT proxy URL.",
    };
  }
}

function _checkRuntimeIntegrity() {
  const integrity = verifyPackageIntegrity(undefined, {
    loadNative: false,
    allowFallbackClaude: true,
  });
  if (!integrity.ok) {
    return {
      name: "Runtime integrity",
      status: "fail",
      detail: integrity.summary,
      next: "Run `originrouter update --repair` to restore missing platform packages.",
    };
  }
  const degraded = integrity.checks.find((item) => item.degraded);
  if (degraded) {
    return {
      name: "Runtime integrity",
      status: "warn",
      detail: degraded.detail,
      next: "Run `originrouter update --repair` to install the bundled SDK binary.",
    };
  }
  return {
    name: "Runtime integrity",
    status: "pass",
    detail: "native modules and Claude Code SDK binary verified",
  };
}

function _checkWindowsGitBash() {
  const bash = detectWindowsGitBash();
  if (bash.available) {
    return {
      name: "Git Bash",
      status: "pass",
      detail: bash.path,
    };
  }
  return {
    name: "Git Bash",
    status: "fail",
    detail: "not found (required by Claude Code on Windows)",
    next: "Install Git for Windows (`winget install --id Git.Git -e` or https://git-scm.com/downloads/win) or set CLAUDE_CODE_GIT_BASH_PATH.",
  };
}

export function _checkWindowsPowerShellPolicy(policyReader = readWindowsPowerShellPolicy) {
  const policy = policyReader();
  const name = "PowerShell scripts";
  if (!policy.applicable || policy.effective === null) {
    return { name, status: "skip", detail: "could not inspect PowerShell execution policy" };
  }
  if (!policy.blocksLocalScripts) {
    return { name, status: "pass", detail: `${policy.effective} (local scripts allowed)` };
  }
  if (policy.gpoLocked) {
    return {
      name,
      status: "warn",
      detail: `${policy.effective} (managed by Windows Group Policy — originrouter works, but bare npm/claude/codex and PowerShell tab completion are blocked)`,
      next: "Use `originrouter claude`, `originrouter codex`, or `.cmd` shims (`npm.cmd`, `claude.cmd`, `codex.cmd`).",
    };
  }
  return {
    name,
    status: "warn",
    detail: `${policy.effective} (originrouter works, but bare npm/claude/codex and PowerShell tab completion are blocked)`,
    next: "Optional: run `Set-ExecutionPolicy -Scope CurrentUser -ExecutionPolicy RemoteSigned` in PowerShell, or use `originrouter claude` / `npm.cmd`.",
  };
}

function _checkDuplicateInstalls() {
  const result = detectDuplicateOriginRouterInstalls();
  if (!result.duplicate) {
    return {
      name: "CLI installations",
      status: "pass",
      detail: result.active ? `single active command (${result.active})` : "no conflicting copies on PATH",
    };
  }
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  return {
    name: "CLI installations",
    status: "warn",
    detail: `multiple originrouter binaries found on PATH: ${result.installations.join(", ")}`,
    next: `Remove the legacy global npm copy (\`${npm} uninstall --global @originrouter/cli\`) so the managed installation takes precedence.`,
  };
}

function _checkCodingKeyShape(stateDir) {
  const stored = readCodingAuth(stateDir);
  if (!stored) {
    return { name: "Coding key file", status: "skip", detail: "no file (not signed in)" };
  }
  if (!isOAuthCredentialShape(stored)) {
    return {
      name: "Coding key file",
      status: "fail",
      detail: "shape check failed",
      next: "Run `originrouter login` to rewrite the file.",
    };
  }
  return {
    name: "Coding key file",
    status: "pass",
    detail: `${stored.kind} shape, fields complete`,
  };
}

function _checkRoutesConfig(config) {
  if (!config) {
    return { name: "Route config", status: "skip", detail: "no config found" };
  }
  const routes = getRoutes(config);
  const codexRoutes = getAgentRoutes(config, "codex");
  const hasClaude = Boolean(routes.main);
  const hasCodex = Boolean(codexRoutes.main);
  // Legacy slot: `claude.small` is no longer a route slot. It stops being read
  // (and therefore stops driving ANTHROPIC_SMALL_FAST_MODEL /
  // ANTHROPIC_DEFAULT_HAIKU_MODEL) the moment this version runs, so surface it
  // once instead of letting a cheap fast model silently become the main model.
  const hasLegacySmall = Boolean(getAgentRoutes(config, "claude").small);
  if (!hasClaude && !hasCodex && !hasLegacySmall) {
    return {
      name: "Route config",
      status: "pass",
      detail: "Claude inherits its environment; Codex route is unset",
    };
  }
  const summary = [];
  if (hasClaude) summary.push("claude");
  if (hasCodex) summary.push("codex");
  return {
    name: "Route config",
    status: hasLegacySmall ? "warn" : "pass",
    detail: hasLegacySmall
      ? `claude.small is no longer a route slot; that model is ignored — set claude.haiku explicitly if you relied on it`
      : `${summary.join(", ")} configured`,
    next: hasLegacySmall
      ? "Run `originrouter route set claude --provider <name> --main-model <m> --haiku <m>` to keep a distinct fast model."
      : undefined,
  };
}

async function _checkReachable(url, label, timeoutMs) {
  try {
    const resp = await fetch(url, {
      method: "GET",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (resp.status >= 500) {
      return {
        name: label,
        status: "fail",
        detail: `HTTP ${resp.status}`,
        next: `${label} is unhealthy. Try again in a minute.`,
      };
    }
    // 2xx, 3xx, 4xx all count as "reachable" for a health probe —
    // a 401 on /health just means the server is up.
    return { name: label, status: "pass", detail: `reachable (${url})` };
  } catch (err) {
    return {
      name: label,
      status: "fail",
      detail: `unreachable: ${err.message || err}`,
      next: `Check the URL (${url}) and your network.`,
    };
  }
}

function _checkWorkspacePermissions(stateDir) {
  let grants = [];
  let catalog = null;
  try {
    catalog = new AgentCatalog({ stateDir });
    grants = catalog.listOsScopeGrants();
  } catch {
    grants = [];
  } finally {
    try { catalog?.close(); } catch {}
  }
  const grantSummary = grants.length > 0
    ? `; granted scopes: ${grants.map((item) => item.scope_id).join(", ")}`
    : "";
  if (process.platform === "darwin") {
    const fda = detectMacosFullDiskAccess();
    return {
      name: "Permissions",
      status: fda ? "pass" : "warn",
      detail: `Full Disk Access: ${fda ? "enabled" : "not granted"}${grantSummary}`,
      ...(fda ? {} : { next: "Optional: enable Full Disk Access in System Settings → Privacy & Security to avoid per-folder prompts." }),
    };
  }
  if (process.platform === "win32") {
    const cfa = detectWindowsCfaState();
    return {
      name: "Permissions",
      status: cfa.enabled ? "warn" : "pass",
      detail: `Controlled Folder Access: ${cfa.enabled ? "enabled" : "disabled"}${grantSummary}`,
      ...(cfa.enabled ? { next: "Allow node.exe in Windows Security → Ransomware protection if protected folders are blocked." } : {}),
    };
  }
  const user = process.env.USER || process.env.LOGNAME || "unknown";
  const vault = createCredentialVault({ stateDir });
  return {
    name: "Permissions",
    status: "pass",
    detail: `user: ${user}; credential store: ${vault.identity()}${grantSummary}`,
  };
}

function _checkWorkerConfigured(config) {
  if (!config) {
    return { name: "Worker", status: "skip", detail: "no config found" };
  }
  const routes = getRoutes(config);
  const codexRoutes = getAgentRoutes(config, "codex");
  const remoteProviders = [];
  if (routes.main?.provider) {
    remoteProviders.push(routes.main.provider);
  }
  if (codexRoutes.main?.provider) {
    remoteProviders.push(codexRoutes.main.provider);
  }
  if (remoteProviders.length === 0) {
    return { name: "Worker", status: "skip", detail: "no remote routes configured" };
  }
  // Stage 9.8: doctor does not actively probe workers — that's the
  // responsibility of the relay. We just confirm at least one remote
  // provider is wired.
  return {
    name: "Worker",
    status: "warn",
    detail: `remote provider(s) configured: ${remoteProviders.join(", ")} — worker liveness checked at request time`,
    next: "If a remote request fails, run `originrouter claude` and watch the relay logs.",
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function _inferSuretyBaseUrl() {
  return process.env.SURETY_BASE_URL || DEFAULT_SURETY_BASE_URL;
}

function _readConfigSafe() {
  try {
    return readConfig();
  } catch {
    return null;
  }
}
