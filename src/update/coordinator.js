import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, realpathSync, unlinkSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { readApiToken } from "../persistence/authToken.js";
import { DEFAULT_BIND_ADDRESS } from "../local/localApi.js";
import { loopbackDialHost } from "../local/localApiHttp.js";
import { getStateDir, readDaemonState } from "../persistence/state.js";
import { isServiceInstalled, isServiceStoppedByUser, isSupervisedDaemonProcess } from "../commands/service.js";
import { atomicWriteFileSync, renameSyncWithWindowsRetry } from "../utils/atomicFile.js";
import { verifyPackageIntegrity } from "../utils/installIntegrity.js";
import { spawnCommand } from "../utils/spawn.js";
import { inheritSystemProxyEnv } from "../utils/systemProxy.js";
import { VERSION } from "../constants.js";
import { buildUpdateStatus, cachedUpdateStatus, checkForUpdate } from "./checker.js";
import { detectInstallContext, readInstalledVersion } from "./installContext.js";
import {
  cleanupStaleStagingDirs,
  commitStagedSlot,
  createStagingDir,
  defaultSmokeTestSlot,
  managedLayout,
  isValidSlotDir,
  pruneManagedSlots,
  readActiveManagedState,
  readActiveManagedVersion,
  removeDirBestEffort,
  resolveActiveSlotPackageRoot,
  switchManagedSlot,
  verifyStagedSlot,
} from "./managedSlots.js";
import {
  NPM_UPDATE_LOCK,
  canUseStagedNpmUpdate,
  cleanupStaleNpmUpdateDirs,
  createNpmStagingDir,
  resolveNpmStagePaths,
  restoreNpmRetiredInstall,
  swapStagedNpmInstall,
  verifyStagedNpmPackage,
} from "./npmStaging.js";
import { updateChannelFromConfig, updateModeFromConfig } from "./settings.js";
import { compareSemver, parseSemver } from "./semver.js";
import {
  acquireUpdateLock,
  completeUpdateOperation,
  isUpdateLockActive,
  readUpdateState,
  writeUpdateState,
} from "./state.js";

const ACTIVE_RUN_STATES = new Set(["designing", "planning", "executing", "running"]);
const TERMINAL_SESSION_STATES = new Set(["completed", "failed", "cancelled", "stopped", "exited"]);
const REOPENABLE_AGENTS = new Set(["claude", "codex", "agy"]);
const VALID_PERMISSION_PROFILES = new Set(["manual", "guarded", "ai_review", "custom", "unrestricted"]);
const INTERACTIVE_STARTED_BY = new Set(["local-wrapper", "local-sdk", "local-app-server"]);
const MANAGED_STARTED_BY = new Set(["app-remote", "app-resume", "app-clear", "scheduled-task", "update-reopen"]);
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
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      return await runInstaller(command, args, options);
    } catch (error) {
      if (error?.interrupt_deferred && !error.keep_update_lock) {
        throw makeInterruptedError("SIGINT", options);
      }
      if (attempt >= maxRetries || error?.keep_update_lock || !isTransientInstallError(error)) {
        throw error;
      }
      const waitMs = retryDelayMs * (attempt + 1);
      safeWrite(
        options.progressStream ?? process.stderr,
        `Network error during install (${error.code || "transient"}); retrying (${attempt + 1}/${maxRetries}) in ${Math.max(1, Math.round(waitMs / 1000))}s...\n`,
      );
      if (waitMs > 0) await interruptibleSleep(waitMs, options);
    }
  }
}

function interruptibleSleep(ms, { signalTarget = process, sleepFn, ...options }) {
  return new Promise((resolve, reject) => {
    let timer;
    const cleanup = () => {
      clearTimeout(timer);
      signalTarget?.off?.("SIGINT", onInt);
      signalTarget?.off?.("SIGTERM", onTerm);
      signalTarget?.off?.("SIGHUP", onHup);
    };
    const cancel = (signal) => {
      cleanup();
      reject(makeInterruptedError(signal, options));
    };
    const onInt = () => cancel("SIGINT");
    const onTerm = () => cancel("SIGTERM");
    const onHup = () => cancel("SIGHUP");
    signalTarget?.on?.("SIGINT", onInt);
    signalTarget?.on?.("SIGTERM", onTerm);
    if (process.platform !== "win32") signalTarget?.on?.("SIGHUP", onHup);
    const done = () => { cleanup(); resolve(); };
    if (!sleepFn) {
      timer = setTimeout(done, ms);
    } else {
      Promise.resolve().then(() => sleepFn(ms)).then(done, (error) => {
        cleanup();
        reject(error);
      });
    }
  });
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

async function localApiPostJson(path, body, { fetchFn, state, token, signal }) {
  const baseUrl = localApiBaseUrl(state);
  if (!baseUrl || !token) return null;
  const response = await fetchFn(`${baseUrl}${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body ?? {}),
    signal,
  });
  if (!response.ok) {
    let detail = "";
    try {
      const payload = await response.json();
      detail = payload?.error || payload?.message || "";
    } catch {}
    throw new Error(detail || `Local API returned ${response.status}`);
  }
  const payload = await response.json().catch(() => ({}));
  return payload?.data || payload;
}

function summarizeActiveSession(item) {
  return {
    session_id: String(item?.session_id || item?.sessionId || item?.id || ""),
    title: String(item?.title || item?.command || ""),
    status: String(item?.status || "running"),
    pid: Number(item?.pid) || null,
    workspace_path: String(item?.workspace_path || item?.cwd || ""),
  };
}

function summarizeActiveManagedAgent(item) {
  const agentType = String(item?.agent_type || item?.agent || "").toLowerCase();
  const status = String(item?.status || "running").toLowerCase();
  const turnState = String(item?.turn_state || item?.turnState || "").toLowerCase();
  const startedBy = String(item?.started_by || item?.startedBy || "");
  const managedHeadless = typeof item?.managed_headless === "boolean"
    ? item.managed_headless
    : MANAGED_STARTED_BY.has(startedBy)
      ? true
      : INTERACTIVE_STARTED_BY.has(startedBy)
        ? false
        : null;
  return {
    session_id: String(item?.session_id || item?.sessionId || ""),
    conversation_id: String(item?.conversation_id || item?.conversationId || ""),
    native_session_id: String(item?.native_session_id || item?.nativeSessionId || ""),
    agent_type: agentType || "agent",
    title: String(item?.title || ""),
    status,
    turn_state: turnState || (status === "running" ? "running" : status),
    idle: status === "running" && turnState === "idle",
    pid: Number(item?.pid) || null,
    runtime: String(item?.runtime || ""),
    started_by: startedBy,
    managed_headless: managedHeadless,
    workspace_id: String(item?.workspace_id || item?.workspaceId || ""),
    workspace_path: String(item?.workspace_path || item?.cwd || ""),
    workspace_display_path: String(item?.workspace_display_path || item?.workspace_path || item?.cwd || ""),
    model: item?.model || null,
    model_provider: item?.model_provider || null,
    model_source: item?.model_source || null,
    effort: item?.effort || null,
    autonomy_profile: String(item?.autonomy_profile || ""),
  };
}

function summarizeActiveCollaboration(item) {
  return {
    run_id: String(item?.run_id || item?.id || ""),
    title: String(item?.title || item?.objective || ""),
    state: String(item?.state || "running"),
  };
}

function buildManualReopenCommand(agent) {
  const type = REOPENABLE_AGENTS.has(agent?.agent_type) ? agent.agent_type : "claude";
  const nativeId = String(agent?.native_session_id || "").trim();
  let cmd;
  if (type === "codex") {
    if (agent?.runtime === "codex-app-server") {
      cmd = nativeId ? `originrouter codex-terminal --resume ${nativeId}` : "originrouter codex-terminal";
    } else {
      cmd = nativeId ? `originrouter codex resume ${nativeId}` : "originrouter codex";
    }
  } else {
    cmd = nativeId ? `originrouter ${type} --resume ${nativeId}` : `originrouter ${type}`;
  }
  const dir = String(agent?.workspace_display_path || agent?.workspace_path || "").trim();
  if (dir) {
    const quoted = /\s/.test(dir) ? JSON.stringify(dir) : dir;
    return `cd ${quoted} && ${cmd}`;
  }
  return cmd;
}

function defaultKillProcess(pid, signal) {
  if (process.platform === "win32" && Number.isInteger(pid) && pid > 0) {
    const args = ["/pid", String(pid), "/T"];
    if (signal === "SIGKILL") args.push("/F");
    const result = spawnSync("taskkill", args, { stdio: "ignore", windowsHide: true });
    if (result.status === 0 || result.status === 128) return true;
  }
  try {
    process.kill(pid, signal);
    return true;
  } catch (error) {
    return error?.code === "ESRCH";
  }
}

export async function inspectUpdateActivity({
  stateDir = getStateDir(),
  fetchFn = globalThis.fetch,
  timeoutMs = 3_000,
  includeDetails = false,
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
    const activeSessions = (sessions?.sessions || [])
      .filter((item) => !TERMINAL_SESSION_STATES.has(String(item?.status || "").toLowerCase()))
      .map(summarizeActiveSession);
    const activeAgents = (agents?.sessions || [])
      .filter((item) => !TERMINAL_SESSION_STATES.has(String(item?.status || "").toLowerCase()))
      .map(summarizeActiveManagedAgent);
    const activeRuns = (collaborations?.runs || [])
      .filter((item) => ACTIVE_RUN_STATES.has(String(item?.state || "").toLowerCase()))
      .map(summarizeActiveCollaboration);
    const details = includeDetails
      ? {
          sessions: activeSessions,
          managed_agents: activeAgents,
          collaborations: activeRuns,
        }
      : null;
    if (activeSessions.length > 0) {
      return {
        daemon_running: true,
        active: true,
        reason: "active_agent_session",
        ...(details ? { details } : {}),
      };
    }
    if (activeAgents.length > 0) {
      return {
        daemon_running: true,
        active: true,
        reason: "active_managed_agent",
        ...(details ? { details } : {}),
      };
    }
    if (activeRuns.length > 0) {
      return {
        daemon_running: true,
        active: true,
        reason: "active_collaboration",
        ...(details ? { details } : {}),
      };
    }
    return {
      daemon_running: true,
      active: false,
      reason: null,
      ...(details ? { details } : {}),
    };
  } catch {
    return {
      daemon_running: true,
      active: true,
      reason: "daemon_activity_unknown",
      ...(includeDetails ? { details: { sessions: [], managed_agents: [], collaborations: [] } } : {}),
    };
  } finally {
    clearTimeout(timeout);
  }
}

export async function forceStopUpdateActivity({
  stateDir = getStateDir(),
  fetchFn = globalThis.fetch,
  activity = null,
  progressStream = process.stderr,
  sleepFn = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  killFn = defaultKillProcess,
  stopTimeoutMs = 5_000,
  pollIntervalMs = 200,
  requestTimeoutMs = 3_000,
  abortSignal,
  continueStopping = () => true,
} = {}) {
  const empty = {
    stopped_agents: [],
    stopped_sessions: [],
    paused_collaborations: [],
    remaining_agents: [],
  };
  const state = readDaemonState(stateDir);
  const token = readApiToken(stateDir);
  if (!localApiBaseUrl(state) || !token || !processIsAlive(Number(state?.pid))) {
    return empty;
  }
  if (activity?.reason === "daemon_activity_unknown") {
    safeWrite(
      progressStream,
      "Warning: could not query active sessions from the local service; continuing because --force was specified.\n",
    );
    return empty;
  }
  const details = activity?.details || (await inspectUpdateActivity({
    stateDir,
    fetchFn,
    timeoutMs: requestTimeoutMs,
    includeDetails: true,
  })).details;
  if (!details) return empty;

  const withTimeout = async (fn) => {
    abortSignal?.throwIfAborted();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), requestTimeoutMs);
    try {
      return await fn(abortSignal ? AbortSignal.any([abortSignal, controller.signal]) : controller.signal);
    } finally {
      clearTimeout(timer);
    }
  };

  const stoppedAgents = [];
  for (const rawAgent of details.managed_agents || []) {
    abortSignal?.throwIfAborted();
    if (!continueStopping()) break;
    if (!rawAgent.session_id) continue;
    let enriched = { ...rawAgent };
    // Enrich missing metadata from the local catalog endpoint (covers older
    // daemons such as 0.7.0 that omitted started_by/pid/managed_headless/workspace_id,
    // and captures the latest native_session_id before stopping).
    if (
      enriched.conversation_id
      && (enriched.managed_headless == null || !enriched.pid || !enriched.workspace_id || !enriched.native_session_id)
    ) {
      try {
        const catalogPayload = await withTimeout((signal) => localApiJson(
          `/agent/catalog/conversations/${encodeURIComponent(enriched.conversation_id)}`,
          { fetchFn, state, token, signal },
        ));
        const conv = catalogPayload?.conversation;
        const matchingRun = (conv?.runs || []).find(
          (run) => run?.originrouter_session_id === enriched.session_id,
        ) || conv?.runs?.[0];
        if (conv) {
          if (!enriched.workspace_id && conv.workspace_id) enriched.workspace_id = String(conv.workspace_id);
          if (!enriched.native_session_id && conv.native_session_id) {
            enriched.native_session_id = String(conv.native_session_id);
          }
        }
        if (matchingRun) {
          if (!enriched.started_by && matchingRun.started_by) enriched.started_by = String(matchingRun.started_by);
          if (!enriched.pid && Number(matchingRun.pid) > 0) enriched.pid = Number(matchingRun.pid);
          if (enriched.managed_headless == null) {
            if (MANAGED_STARTED_BY.has(enriched.started_by)) enriched.managed_headless = true;
            else if (INTERACTIVE_STARTED_BY.has(enriched.started_by)) enriched.managed_headless = false;
          }
          if (matchingRun.native_config === 1 || matchingRun.native_config === true) {
            enriched.native_config = true;
          }
          if (!enriched.model_provider && matchingRun.provider) enriched.model_provider = matchingRun.provider;
          if (!enriched.model && matchingRun.model) enriched.model = matchingRun.model;
        }
      } catch {}
    }
    const reopenable = Boolean(
      enriched.managed_headless === true
      && REOPENABLE_AGENTS.has(enriched.agent_type)
      && (enriched.workspace_id || enriched.workspace_path),
    );
    enriched.reopenable = reopenable;
    if (!reopenable) {
      enriched.manual_reopen_command = buildManualReopenCommand(enriched);
    }
    try {
      await withTimeout((signal) => localApiPostJson(
        `/agent/local/sessions/${encodeURIComponent(enriched.session_id)}/stop`,
        {},
        { fetchFn, state, token, signal },
      ));
    } catch {}
    stoppedAgents.push(enriched);
  }

  const stoppedSessions = [];
  for (const session of details.sessions || []) {
    abortSignal?.throwIfAborted();
    if (!continueStopping()) break;
    if (!session.session_id) continue;
    try {
      await withTimeout((signal) => localApiPostJson(
        `/sessions/${encodeURIComponent(session.session_id)}/stop`,
        {},
        { fetchFn, state, token, signal },
      ));
    } catch {
      try {
        await withTimeout((signal) => localApiPostJson(
          `/sessions/${encodeURIComponent(session.session_id)}/interrupt`,
          {},
          { fetchFn, state, token, signal },
        ));
      } catch {}
    }
    stoppedSessions.push(session);
  }

  const pausedCollaborations = [];
  for (const run of details.collaborations || []) {
    abortSignal?.throwIfAborted();
    if (!continueStopping()) break;
    if (!run.run_id) continue;
    try {
      await withTimeout((signal) => localApiPostJson(
        `/collaboration/local/runs/${encodeURIComponent(run.run_id)}/pause`,
        {},
        { fetchFn, state, token, signal },
      ));
      pausedCollaborations.push(run);
    } catch {}
  }

  const targetIds = new Set(stoppedAgents.map((item) => item.session_id));
  let remainingIds = new Set(targetIds);
  if (targetIds.size > 0) {
    safeWrite(
      progressStream,
      `Stopping ${targetIds.size} active Agent session${targetIds.size === 1 ? "" : "s"} before updating…\n`,
    );
    const deadline = Date.now() + Math.max(0, stopTimeoutMs);
    while (remainingIds.size > 0 && Date.now() < deadline && continueStopping()) {
      abortSignal?.throwIfAborted();
      if (pollIntervalMs > 0) await sleepFn(pollIntervalMs);
      try {
        const snapshot = await withTimeout((signal) => localApiJson(
          "/agent/local/sessions",
          { fetchFn, state, token, signal },
        ));
        const stillLive = new Set(
          (snapshot?.sessions || [])
            .filter((item) => !TERMINAL_SESSION_STATES.has(String(item?.status || "").toLowerCase()))
            .map((item) => String(item?.session_id || item?.sessionId || "")),
        );
        remainingIds = new Set([...targetIds].filter((id) => stillLive.has(id)));
      } catch {
        break;
      }
    }
    if (remainingIds.size > 0 && continueStopping()) {
      abortSignal?.throwIfAborted();
      for (const agent of stoppedAgents) {
        abortSignal?.throwIfAborted();
        if (!continueStopping()) break;
        if (!remainingIds.has(agent.session_id)) continue;
        const pid = Number(agent.pid);
        if (Number.isInteger(pid) && pid > 1 && pid !== process.pid) {
          killFn(pid, "SIGTERM");
        }
      }
      if (pollIntervalMs > 0) await sleepFn(Math.min(1_500, Math.max(pollIntervalMs, 500)));
      for (const agent of stoppedAgents) {
        abortSignal?.throwIfAborted();
        if (!continueStopping()) break;
        if (!remainingIds.has(agent.session_id)) continue;
        const pid = Number(agent.pid);
        if (Number.isInteger(pid) && pid > 1 && pid !== process.pid && processIsAlive(pid)) {
          killFn(pid, "SIGKILL");
        }
        try {
          await withTimeout((signal) => localApiPostJson(
            `/agent/local/sessions/${encodeURIComponent(agent.session_id)}/unregister`,
            { status: "stopped" },
            { fetchFn, state, token, signal },
          ));
          remainingIds.delete(agent.session_id);
        } catch {}
      }
    }
  }

  return {
    stopped_agents: stoppedAgents,
    stopped_sessions: stoppedSessions,
    paused_collaborations: pausedCollaborations,
    remaining_agents: [...remainingIds],
  };
}

export async function reopenStoppedUpdateActivity({
  stateDir = getStateDir(),
  fetchFn = globalThis.fetch,
  stopped = null,
  progressStream = process.stderr,
  sleepFn = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  readyTimeoutMs = 10_000,
  pollIntervalMs = 250,
  requestTimeoutMs = 5_000,
  previousDaemonPid = null,
  expectNewDaemon = false,
  abortSignal,
} = {}) {
  const allStopped = stopped?.stopped_agents || [];
  const seenConversations = new Set();
  const reopenCandidates = [];
  for (const item of allStopped) {
    if (!item.reopenable) continue;
    const dedupeKey = item.conversation_id || item.session_id;
    if (dedupeKey && seenConversations.has(dedupeKey)) continue;
    if (dedupeKey) seenConversations.add(dedupeKey);
    reopenCandidates.push(item);
  }
  const manualReopen = allStopped.filter((item) => !item.reopenable);
  const pausedCollaborations = stopped?.paused_collaborations || [];
  const summary = {
    reopened_agents: [],
    reopen_failed_agents: [],
    manual_reopen_agents: manualReopen,
    resumed_collaborations: [],
    resume_failed_collaborations: [],
  };
  if (reopenCandidates.length === 0 && pausedCollaborations.length === 0) {
    return summary;
  }

  const withTimeout = async (fn) => {
    abortSignal?.throwIfAborted();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), requestTimeoutMs);
    try {
      return await fn(abortSignal ? AbortSignal.any([abortSignal, controller.signal]) : controller.signal);
    } finally {
      clearTimeout(timer);
    }
  };

  let readyState = null;
  let readyToken = null;
  const shouldWaitForPidChange = Boolean(
    expectNewDaemon
    && Number.isInteger(previousDaemonPid)
    && previousDaemonPid > 0
    && previousDaemonPid !== process.pid,
  );
  const deadline = Date.now() + Math.max(0, readyTimeoutMs);
  while (true) {
    abortSignal?.throwIfAborted();
    const state = readDaemonState(stateDir);
    const token = readApiToken(stateDir);
    const currentPid = Number(state?.pid);
    const pidMatchesExpected = !shouldWaitForPidChange || currentPid !== previousDaemonPid;
    if (localApiBaseUrl(state) && token && pidMatchesExpected && processIsAlive(currentPid)) {
      try {
        await withTimeout((signal) => localApiJson("/agent/local/sessions", {
          fetchFn,
          state,
          token,
          signal,
        }));
        readyState = state;
        readyToken = token;
        break;
      } catch {}
    }
    if (Date.now() >= deadline) break;
    if (pollIntervalMs > 0) await sleepFn(pollIntervalMs);
  }

  if (!readyState || !readyToken) {
    for (const agent of reopenCandidates) {
      summary.reopen_failed_agents.push({
        ...agent,
        error: "Background service was not ready in time to reopen this session.",
      });
    }
    for (const run of pausedCollaborations) {
      summary.resume_failed_collaborations.push({
        ...run,
        error: "Background service was not ready in time to resume this collaboration.",
      });
    }
    return summary;
  }

  if (reopenCandidates.length > 0) {
    safeWrite(
      progressStream,
      `Reopening ${reopenCandidates.length} background Agent session${reopenCandidates.length === 1 ? "" : "s"}…\n`,
    );
  }

  for (const agent of reopenCandidates) {
    abortSignal?.throwIfAborted();
    const sessionId = `sess_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
    const hasResumeIdentity = Boolean(agent.conversation_id && agent.native_session_id);
    const nativeConfig = agent.native_config === true
      || agent.model_source === "native"
      || agent.agent_type === "agy";
    const launchBody = {
      launchId: `update-reopen-${randomUUID()}`,
      sessionId,
      agentType: agent.agent_type,
      ...(agent.workspace_id
        ? { workspaceId: agent.workspace_id }
        : { cwd: agent.workspace_path }),
      title: agent.title || `${agent.agent_type} session`,
      startedBy: "update-reopen",
      ...(hasResumeIdentity
        ? {
            conversationId: agent.conversation_id,
            resumeConversationId: agent.conversation_id,
            nativeSessionId: agent.native_session_id,
            inheritPermission: true,
          }
        : {
            conversationId: sessionId,
            permissionProfile: VALID_PERMISSION_PROFILES.has(agent.autonomy_profile)
              ? agent.autonomy_profile
              : "manual",
          }),
      ...(nativeConfig
        ? { nativeConfig: true }
        : hasResumeIdentity
          // Resumed sessions inherit their persisted launchProvider/native_config
          // from ManagedAgentSupervisor; sending `provider` here can conflict
          // with native_config or a pinned launchProvider.
          ? {}
          : {
              ...(agent.model_provider ? { provider: agent.model_provider } : {}),
              ...(agent.model ? { model: agent.model } : {}),
            }),
      ...(agent.effort && !nativeConfig && agent.agent_type !== "agy" ? { effort: agent.effort } : {}),
    };
    try {
      const result = await withTimeout((signal) => localApiPostJson(
        "/agent/local/launch",
        launchBody,
        { fetchFn, state: readyState, token: readyToken, signal },
      ));
      summary.reopened_agents.push({
        ...agent,
        new_session_id: result?.launch?.sessionId || sessionId,
        pid: result?.launch?.pid || null,
      });
    } catch (error) {
      summary.reopen_failed_agents.push({
        ...agent,
        error: String(error?.message || error),
      });
    }
  }

  for (const run of pausedCollaborations) {
    abortSignal?.throwIfAborted();
    try {
      await withTimeout((signal) => localApiPostJson(
        `/collaboration/local/runs/${encodeURIComponent(run.run_id)}/resume`,
        {},
        { fetchFn, state: readyState, token: readyToken, signal },
      ));
      summary.resumed_collaborations.push(run);
    } catch (error) {
      summary.resume_failed_collaborations.push({
        ...run,
        error: String(error?.message || error),
      });
    }
  }

  return summary;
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

function makeInterruptedError(signal, {
  terminationConfirmed = true, recoveryCommand = null, existingIntact = false,
} = {}) {
  const hint = existingIntact ? " Your existing installation was not modified." : recoveryCommand
    ? ` If the CLI is incomplete, run: ${recoveryCommand}`
    : "";
  const error = new Error(`OriginRouter update was interrupted (${signal}).${hint}`);
  error.code = "UPDATE_INTERRUPTED";
  error.signal = signal;
  error.exitCode = signal === "SIGINT" ? 130 : signal === "SIGHUP" ? 129 : 143;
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
  existingIntact = false,
  abortSignal = null,
} = {}) {
  return new Promise((resolve, reject) => {
    if (abortSignal?.aborted) {
      reject(abortSignal.reason);
      return;
    }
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
      safeWrite(progressStream, text);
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
        error.interrupt_deferred = deferNoticeShown;
        finishReject(error);
        return;
      }
      finishReject(makeInterruptedError(signal, {
        terminationConfirmed: exited,
        recoveryCommand,
        existingIntact,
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

    const onAbort = () => { void terminate("interrupt", abortSignal.reason?.signal || "SIGTERM"); };
    const attachSignals = () => {
      if (!signalTarget?.on) return;
      signalTarget.on("SIGINT", onSigint);
      signalTarget.on("SIGTERM", onSigterm);
      if (process.platform !== "win32") signalTarget.on("SIGHUP", onSighup);
    };
    const cleanupSignals = () => {
      abortSignal?.removeEventListener("abort", onAbort);
      if (!signalTarget?.off) return;
      signalTarget.off("SIGINT", onSigint);
      signalTarget.off("SIGTERM", onSigterm);
      if (process.platform !== "win32") signalTarget.off("SIGHUP", onSighup);
    };
    attachSignals();
    abortSignal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      void terminate("timeout", "SIGTERM");
    }, timeoutMs);

    child.once("error", (error) => {
      markExited();
      error.interrupt_deferred = deferNoticeShown;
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
        error.interrupt_deferred = deferNoticeShown;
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
  signalTarget = process,
  abortSignal,
  onSpawn,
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
    signalTarget,
    abortSignal,
    onSpawn,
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
  if (automatic && serviceStoppedByUserFn(stateDir)) return false;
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
  filename,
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
      if (!isUpdateLockActive(stateDir, { filename })) {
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

async function acquireInstallLocks({
  stateDir, scopeDir, targetVersion, phase, wait, waitTimeoutMs, pollIntervalMs, progressStream, signalTarget,
}) {
  const deadline = Date.now() + waitTimeoutMs;
  let waited = false;
  while (true) {
    let stateLock;
    let scopeLock;
    try {
      stateLock = acquireUpdateLock(stateDir, { targetVersion, phase });
      if (scopeDir) scopeLock = acquireUpdateLock(scopeDir, { targetVersion, phase, filename: NPM_UPDATE_LOCK });
      return { stateLock, scopeLock, waited };
    } catch (error) {
      stateLock?.release();
      if (error?.code !== "UPDATE_LOCKED") throw error;
      if (!wait) return { active: error };
      const remaining = deadline - Date.now();
      if (remaining <= 0 || !await waitForActiveUpdateRelease({
        stateDir: stateLock ? scopeDir : stateDir,
        filename: stateLock ? NPM_UPDATE_LOCK : undefined,
        waitTimeoutMs: remaining,
        pollIntervalMs,
        progressStream,
        signalTarget,
      })) throw error;
      waited = true;
    }
  }
}

function protectUpdateActivation(signalTarget, progressStream) {
  const abort = new AbortController();
  let pending = null;
  let swapping = false;
  const handle = (signal) => {
    if (pending) {
      abort.abort(makeInterruptedError(signal));
      return;
    }
    pending = signal;
    safeWrite(progressStream, swapping
      ? "Update is switching versions or restoring service. Waiting for it to finish safely. Press Ctrl+C again to force exit.\n"
      : "Update interrupted before switching versions. Restoring stopped services and Agent sessions. Press Ctrl+C again to force exit.\n");
  };
  const onInt = () => handle("SIGINT");
  const onTerm = () => handle("SIGTERM");
  const onHup = () => handle("SIGHUP");
  signalTarget?.on?.("SIGINT", onInt);
  signalTarget?.on?.("SIGTERM", onTerm);
  if (process.platform !== "win32") signalTarget?.on?.("SIGHUP", onHup);
  const check = () => {
    abort.signal.throwIfAborted();
    if (pending && !swapping) throw makeInterruptedError(pending);
  };
  return {
    check,
    beginSwap() { check(); swapping = true; },
    get beforeSwapSignal() { return swapping ? null : pending; },
    get signal() { return pending; },
    abortSignal: abort.signal,
    async waitFor(operation) {
      abort.signal.throwIfAborted();
      let rejectOnAbort;
      const cancelled = new Promise((resolve, reject) => {
        rejectOnAbort = () => reject(abort.signal.reason);
        abort.signal.addEventListener("abort", rejectOnAbort, { once: true });
      });
      try {
        return await Promise.race([cancelled, operation()]);
      } finally {
        abort.signal.removeEventListener("abort", rejectOnAbort);
      }
    },
    release() {
      signalTarget?.off?.("SIGINT", onInt);
      signalTarget?.off?.("SIGTERM", onTerm);
      signalTarget?.off?.("SIGHUP", onHup);
    },
  };
}

function assertInstalledVersion(installedVersion, targetVersion, installContext) {
  if (parseSemver(installedVersion) && compareSemver(installedVersion, targetVersion) >= 0) return;
  const path = installContext.package_json_path || installContext.package_root;
  throw Object.assign(new Error(`The update command completed, but ${targetVersion} could not be verified at ${path}.`),
    { code: "UPDATE_POST_INSTALL_VERSION_MISMATCH" });
}

function npmRecoveryHint(scopeDir, prefix, currentPlatform) {
  if (currentPlatform === "win32") {
    const quote = (value) => "'" + value.replaceAll("'", "''") + "'";
    const install = prefix
      ? `npm.cmd install --global --prefix ${quote(prefix)} @originrouter/cli`
      : "npm.cmd install --global @originrouter/cli";
    return `In PowerShell, run: Get-ChildItem -Force -Directory -LiteralPath ${quote(scopeDir)} -Filter '.cli-*' | Remove-Item -Recurse -Force; ${install}`;
  }
  const quote = (value) => "'" + value.replaceAll("'", "'\"'\"'") + "'";
  const install = prefix ? `npm install --global --prefix ${quote(prefix)} @originrouter/cli` : "npm install --global @originrouter/cli";
  return `Run: rm -rf -- ${quote(scopeDir)}/.cli-* && ${install}`;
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
  heldLock,
  onInstallerSpawn,
  keepLocks,
}) {
  let lock = heldLock;
  try {
    lock ||= acquireUpdateLock(stateDir, { targetVersion: VERSION, phase: "reconciling" });
    if (heldLock) heldLock.setPhase("reconciling");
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
        await refreshServiceFn({ installContext, stateDir, start: shouldStart, spawnFn, onSpawn: onInstallerSpawn });
        service_refreshed = true;
        service_restarted = shouldStart;
      } catch (error) {
        service_restart_error = String(error?.message || error);
        if (error?.keep_update_lock) {
          releaseLock = false;
          keepLocks?.();
        }
      }
    }
    writeUpdateState(stateDir, {
      rolled_back_from: null,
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
    if (!heldLock && releaseLock) lock.release();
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
  existingIntact = false,
  isolated = false,
} = {}) {
  const initial = integrityCheckFn(packageRoot, {
    currentPlatform,
    env,
    loadNative: false,
    allowFallbackClaude: false,
    isolated,
  });
  const targetPrefixDir = initial?.healPrefixDir || prefixDir;
  if (!initial || initial.ok || !(initial.missingPackages?.length > 0) || command !== "npm" || !targetPrefixDir) {
    return { healed: false, integrity: initial };
  }
  if (isolated) {
    const inside = relative(realpathSync(packageRoot), realpathSync(targetPrefixDir));
    if (inside === ".." || inside.startsWith(".." + sep) || isAbsolute(inside)) {
      throw Object.assign(new Error("Cannot repair staged dependencies outside the staged CLI package."),
        { code: "UPDATE_INTEGRITY_FAILED", integrity: initial, missingPackages: initial.missingPackages });
    }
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
    ...(progressStream ? {} : { stdio: ["ignore", "ignore", "pipe"] }),
    progressLabel: `Installing missing platform package(s): ${initial.missingPackages.join(", ")}`,
    progressStream,
    signalTarget,
    interruptMode: "immediate",
    existingIntact,
  });
  const verified = integrityCheckFn(packageRoot, {
    currentPlatform,
    env,
    loadNative: false,
    allowFallbackClaude: false,
    isolated,
  });
  return { healed: Boolean(verified?.ok), integrity: verified };
}

async function prepareManagedSlot({
  stateDir, config, installContext, targetVersion, lock,
  spawnFn, currentPlatform, smokeTestFn, integrityCheckFn,
  installerTimeoutMs, installerKillGraceMs, installerForceKillWaitMs,
  progressStream, signalTarget, repair = false,
}) {
  const root = installContext.managed_root;
  const slotPath = managedLayout(root).slotDir(targetVersion);
  const channel = updateChannelFromConfig(config);
  const verification = { expectedVersion: targetVersion, platformName: currentPlatform, smokeTestFn, integrityCheckFn };
  const recordStaged = () => writeUpdateState(stateDir, {
    staged_version: targetVersion,
    staged_channel: channel,
    staged_at: new Date().toISOString(),
    last_error: null,
    last_failure_kind: null,
  });
  if (!repair && isValidSlotDir(slotPath)) {
    let verified;
    try { verified = verifyStagedSlot(slotPath, verification); } catch {}
    if (verified && compareSemver(verified.version, targetVersion) === 0) {
      recordStaged();
      return { staged: true, reused: true, version: targetVersion, integrity_repaired: false };
    }
  }

  lock.setPhase("staging");
  cleanupStaleStagingDirs(root);
  const stagingDir = createStagingDir(root, targetVersion);
  try {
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
      ...(progressStream ? {} : { stdio: ["ignore", "ignore", "pipe"] }),
      progressLabel: `Staging @originrouter/cli@${targetVersion} into isolated slot`,
      progressStream,
      signalTarget,
      interruptMode: "immediate",
    });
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
    const staged = commitStagedSlot(root, stagingDir, { ...verification, activate: false });
    recordStaged();
    return { staged: true, reused: false, version: targetVersion, integrity_repaired: healResult.healed };
  } finally {
    removeDirBestEffort(stagingDir);
  }
}

async function prepareNpmStaging({
  stageDir, paths, installContext, targetVersion, currentPlatform, smokeTestFn, integrityCheckFn, installer,
}) {
  const env = buildUpdateInstallerEnv(process.env, { clearNpmPrefix: true, currentPlatform });
  await runInstallerWithRetry(installContext.command, [
    "install", "--global", "--prefix", stageDir, "--no-audit", "--no-fund", "--include=optional",
    `@originrouter/cli@${targetVersion}`,
  ], {
    ...installer, env, interruptMode: "immediate", existingIntact: true,
    progressLabel: `Staging @originrouter/cli@${targetVersion} with ${installContext.command}`,
  });
  const packageRoot = join(stageDir, paths.stagedCliSubpath);
  const { healed } = await healMissingPlatformPackages({
    ...installer, env, packageRoot, prefixDir: packageRoot, command: installContext.command,
    currentPlatform, integrityCheckFn, existingIntact: true, isolated: true,
  });
  const verified = verifyStagedNpmPackage(stageDir, {
    expectedVersion: targetVersion, currentPlatform, integrityCheckFn, env,
    smokeTestFn: currentPlatform === process.platform || smokeTestFn !== defaultSmokeTestSlot ? smokeTestFn : null,
  });
  return { ...verified, healed };
}

export async function stageManagedUpdate({
  stateDir = getStateDir(),
  config = {},
  installContext = detectInstallContext(),
  targetVersion,
  spawnFn = spawnCommand,
  currentPlatform = process.platform,
  smokeTestFn = defaultSmokeTestSlot,
  integrityCheckFn = verifyPackageIntegrity,
  progressStream = null,
  signalTarget = null,
  ...installerOptions
} = {}) {
  if (installContext?.method !== "managed" || !installContext.managed_root || !installContext.writable) {
    return { staged: false, reason: "managed_install_unavailable" };
  }
  if (!parseSemver(targetVersion)) throw new Error("A valid version is required for staging.");
  let lock;
  try {
    lock = acquireUpdateLock(stateDir, { targetVersion, phase: "staging" });
  } catch (error) {
    if (error?.code === "UPDATE_LOCKED") return { staged: false, reason: "update_in_progress" };
    throw error;
  }
  try {
    return await prepareManagedSlot({
      stateDir, config, installContext, targetVersion, lock, spawnFn, currentPlatform,
      smokeTestFn, integrityCheckFn, progressStream, signalTarget, ...installerOptions,
    });
  } catch (error) {
    writeUpdateState(stateDir, {
      last_attempt_at: new Date().toISOString(),
      last_result: "failed",
      last_error: String(error?.message || error),
      last_failure_kind: classifyUpdateFailure(error),
      target_version: targetVersion,
    });
    throw error;
  } finally {
    lock.release();
  }
}

const MANUAL_RESTART_MESSAGE = "Updated on disk. Restart the manually started daemon to apply.";
const PENDING_REOPEN_TTL_MS = 15 * 60_000;

function pendingReopenPath(stateDir) {
  return join(stateDir, "update-pending-reopen.json");
}

export async function completeManagedUpdateOnDaemonStart({
  stateDir, runningVersion = VERSION, reopenActivityFn = reopenStoppedUpdateActivity,
} = {}) {
  const state = readUpdateState(stateDir);
  const operation = state.last_operation;
  let changed = false;
  if (state.installed_version === runningVersion) {
    if (state.restart_required) {
      writeUpdateState(stateDir, { restart_required: false });
      changed = true;
    }
    if (operation?.state === "running" && operation.restart_requested_at
      && ["install", "rollback"].includes(operation.action)) {
      changed = completeUpdateOperation(stateDir, operation.id, "succeeded") || changed;
    }
  }

  const pendingPath = pendingReopenPath(stateDir);
  const claimedPath = pendingPath + "." + process.pid + ".claimed";
  try {
    renameSyncWithWindowsRetry(pendingPath, claimedPath);
  } catch (error) {
    if (error?.code === "ENOENT") return changed;
    throw error;
  }
  let pending;
  try {
    pending = JSON.parse(readFileSync(claimedPath, "utf8"));
  } finally {
    unlinkSync(claimedPath);
  }
  const age = Date.now() - Date.parse(pending.created_at);
  const rolledBack = state.last_result === "auto_rolled_back" && state.installed_version === runningVersion
    && state.rolled_back_from === pending.target_version;
  if (age >= 0 && age <= PENDING_REOPEN_TTL_MS && pending.stopped
    && (pending.target_version === runningVersion || rolledBack)) {
    await reopenActivityFn({ stateDir, stopped: pending.stopped, expectNewDaemon: false });
    changed = true;
  }
  return changed;
}

export function isWritableManagedInstall(installContext) {
  return installContext?.method === "managed" && Boolean(installContext.managed_root && installContext.writable);
}

export function performInProcessManagedRestartUpdate(options) {
  return performManagedDaemonAction("install", options);
}

export function performInProcessManagedRestartRollback(options) {
  return performManagedDaemonAction("rollback", options);
}

async function performManagedDaemonAction(action, {
  stateDir, config = {}, installContext = detectInstallContext(),
  operationId = null, automatic = false, force = false, repair = false, stagedOnly = false,
  currentVersion = VERSION, currentPlatform = process.platform,
  requestDaemonRestartForUpdate, isSupervisedDaemonProcessFn = isSupervisedDaemonProcess,
  inspectActivityFn = inspectUpdateActivity, forceStopActivityFn = forceStopUpdateActivity,
  reopenActivityFn = reopenStoppedUpdateActivity, fetchFn = globalThis.fetch,
  spawnFn = spawnCommand, smokeTestFn = defaultSmokeTestSlot, integrityCheckFn = verifyPackageIntegrity,
} = {}) {
  const finish = (state, message = null) => {
    if (operationId) completeUpdateOperation(stateDir, operationId, state, message);
  };
  const fail = (reason) => {
    finish("failed", reason);
    return { updated: false, rolled_back: false, reason };
  };
  const install = action === "install";
  if (!isWritableManagedInstall(installContext)) return fail("managed_install_unavailable");
  const managedRoot = installContext.managed_root;
  const layout = managedLayout(managedRoot);
  const context = { stateDir, config, currentVersion, installContext };
  let lock;
  let stopped;
  let pendingWritten = false;
  let switched;
  let fromVersion;
  let restart = false;
  try {
    if (automatic && (updateModeFromConfig(config) !== "auto" || !isSupervisedDaemonProcessFn(stateDir))) {
      return fail("automatic_update_disabled");
    }
    let status = cachedUpdateStatus(context);
    if (install && !stagedOnly && !status.latest_version) {
      status = await checkForUpdate({ ...context, fetchFn, force: true });
    }
    fromVersion = readActiveManagedVersion(managedRoot) || currentVersion;
    let targetVersion = status.previous_version;
    if (install) {
      if (stagedOnly) targetVersion = status.staged_version;
      else targetVersion = status.update_available ? status.latest_version : repair ? fromVersion : null;
    }
    if (install && !stagedOnly && !repair && (!targetVersion || compareSemver(targetVersion, fromVersion) <= 0)) {
      finish("succeeded");
      return { updated: false, reason: "already_current" };
    }
    if (!targetVersion || (!install && targetVersion === fromVersion)) {
      return fail(install ? "staged_update_unavailable" : "rollback_unavailable");
    }
    if (automatic && (status.failed_versions.includes(targetVersion) || status.dismissed_version === targetVersion)) {
      return fail("automatic_update_disabled");
    }

    lock = acquireUpdateLock(stateDir, {
      targetVersion, phase: install ? stagedOnly ? "activating" : "staging" : "rolling_back",
    });
    const activeState = readActiveManagedState(managedRoot);
    if (activeState?.version !== fromVersion || (!install && activeState.previous_version !== targetVersion)) {
      return fail("active_version_changed");
    }
    if (install && !stagedOnly) {
      await prepareManagedSlot({
        stateDir, config, installContext, targetVersion, lock, spawnFn, currentPlatform,
        smokeTestFn, integrityCheckFn, progressStream: null, signalTarget: null, repair,
      });
    } else if (!isValidSlotDir(layout.slotDir(targetVersion))
      || (stagedOnly && readUpdateState(stateDir).staged_version !== targetVersion)) {
      return fail(install ? "staged_update_unavailable" : "rollback_unavailable");
    }
    lock.setPhase(install ? "activating" : "rolling_back");
    const activity = await inspectActivityFn({ stateDir, fetchFn, includeDetails: true });
    if (activity.active && !force) return fail(activity.reason);
    if (automatic && !isSupervisedDaemonProcessFn(stateDir)) return fail("service_stopped_by_user");
    if (activity.active) {
      stopped = await forceStopActivityFn({ stateDir, fetchFn, activity, progressStream: null });
      atomicWriteFileSync(pendingReopenPath(stateDir), JSON.stringify({
        operation_id: operationId, target_version: targetVersion, created_at: new Date().toISOString(), stopped,
      }) + "\n", { mode: 0o600 });
      pendingWritten = true;
    }

    switched = switchManagedSlot(managedRoot, targetVersion, {
      platformName: currentPlatform, pendingVerification: install,
    });
    restart = Boolean(requestDaemonRestartForUpdate && isSupervisedDaemonProcessFn(stateDir));
    const state = readUpdateState(stateDir);
    const operation = state.last_operation;
    writeUpdateState(stateDir, {
      staged_version: null, staged_at: null, staged_channel: null, target_version: null,
      installed_version: switched.version, previous_version: switched.previous_version,
      installed_at: new Date().toISOString(), restart_required: true,
      last_result: install ? "updated" : "rolled_back",
      last_error: null, last_failure_kind: null, service_restart_error: null,
      dismissed_version: install ? null : fromVersion,
      ...(install ? { rolled_back_from: null } : {}),
      ...(install && !automatic ? {
        failed_versions: (Array.isArray(state.failed_versions) ? state.failed_versions : [])
          .filter((version) => version !== targetVersion),
      } : {}),
      ...(restart && operationId && operation?.id === operationId && operation.state === "running" ? {
        last_operation: { ...operation, restart_requested_at: new Date().toISOString() },
      } : {}),
    });
    if (!restart) finish("succeeded", MANUAL_RESTART_MESSAGE);
    if (install) {
      try { pruneManagedSlots(managedRoot, { keepVersions: [currentVersion] }); } catch {}
    }
  } catch (error) {
    if (!switched && stopped) {
      if (pendingWritten) {
        try { unlinkSync(pendingReopenPath(stateDir)); } catch {}
      }
      try { await reopenActivityFn({ stateDir, fetchFn, stopped, expectNewDaemon: false }); } catch {}
    }
    if (error?.code === "UPDATE_LOCKED") return fail("update_in_progress");
    finish("failed", String(error?.message || error));
    if (lock) {
      writeUpdateState(stateDir, {
        last_result: "failed", last_error: String(error?.message || error),
        last_failure_kind: classifyUpdateFailure(error),
      });
    }
    throw error;
  } finally {
    lock?.release();
  }
  if (restart) requestDaemonRestartForUpdate();
  return { updated: install, rolled_back: !install, from_version: fromVersion,
    to_version: switched.version, restart_required: true };
}

export async function activateStagedManagedUpdate(options = {}) {
  return installLatestVersion({ ...options, stagedOnly: true, forceCheck: false, waitForLock: false });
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
  stagedOnly = false,
  force = false,
  forceStopActivityFn = forceStopUpdateActivity,
  reopenActivityFn = reopenStoppedUpdateActivity,
} = {}) {
  const isManaged = installContext.method === "managed" && Boolean(installContext.managed_root);
  const isStagedNpm = canUseStagedNpmUpdate(installContext);
  const npmPaths = installContext.method === "npm" && resolveNpmStagePaths(installContext, currentPlatform);
  const stagesUpdate = isManaged || isStagedNpm;
  let lock;
  let scopeLock;
  let waitedForActiveUpdate = false;
  let releaseLock = true;
  let serviceStoppedBeforeInstall = false;
  let activity = { daemon_running: false, active: false, reason: null };
  let forcedStop = null;
  let activation;
  let obsoleteBackup;
  let installedVersion;
  let swappedOnDisk = false;
  let installerStarted = false;
  let recordFailure = false;
  const setInstallerPid = (child) => {
    lock.setInstallerPid(child?.pid);
    scopeLock?.setInstallerPid(child?.pid);
  };
  const acquire = async (targetVersion) => {
    const result = await acquireInstallLocks({
      stateDir, scopeDir: npmPaths?.scopeDir, targetVersion,
      phase: stagedOnly ? "activating" : "preflight", wait: waitForLock && !automatic,
      waitTimeoutMs: lockWaitTimeoutMs, pollIntervalMs: lockPollIntervalMs, progressStream, signalTarget,
    });
    ({ stateLock: lock, scopeLock } = result);
    waitedForActiveUpdate = result.waited;
    return result.active;
  };
  const lockedResult = (error) => ({
    updated: false, reason: "update_in_progress", active_update: error.lock || null,
    status: cachedUpdateStatus({ stateDir, config, installContext }),
  });
  const entryPath = installContext.package_root
    ? join(npmPaths?.liveCliDir || installContext.package_root, "bin", "originrouter.js") : null;
  let entryExistedBefore = Boolean(entryPath && existsSync(entryPath));
  let versionReadableBefore = entryExistedBefore && Boolean(parseSemver(readInstalledVersion(installContext)));
  const entryIntact = () => {
    if (isManaged) {
      const root = resolveActiveSlotPackageRoot(installContext.managed_root);
      return Boolean(root && existsSync(join(root, "bin", "originrouter.js")));
    }
    if (!entryExistedBefore && !isStagedNpm) return true;
    return existsSync(entryPath) && (!(versionReadableBefore || isStagedNpm)
      || Boolean(parseSemver(readInstalledVersionFn(installContext))));
  };
  const serviceCommand = async (fn, args = {}) => {
    const builtin = [refreshInstalledService, startInstalledService, stopInstalledService].includes(fn);
    const options = {
      installContext, stateDir, spawnFn, currentPlatform, onSpawn: setInstallerPid, ...args,
      ...(activation ? { signalTarget: null, abortSignal: activation.abortSignal } : {}),
    };
    if (!activation || builtin) return fn(options);
    return activation.waitFor(() => fn(options));
  };
  const agentAction = (fn, args) => activation
    ? activation.waitFor(() => fn({ ...args, abortSignal: activation.abortSignal })) : fn(args);
  const deferred = (checked) => ({
    updated: false, reason: activity.reason, activity_details: activity.details || null, status: checked,
  });
  const completedWhileWaiting = (checked) => {
    if (!waitedForActiveUpdate || !parseSemver(checked.latest_version)) return null;
    const diskVersion = readInstalledVersionFn(installContext);
    if (!parseSemver(diskVersion) || compareSemver(diskVersion, checked.latest_version) < 0) return null;
    return {
      updated: false,
      reason: "already_current",
      waited_for_active_update: true,
      installed_version: diskVersion,
      restart_required: compareSemver(diskVersion, VERSION) > 0,
      status: checked,
    };
  };
  const stopAgents = async () => {
    lock.setPhase("stopping_agents");
    forcedStop = await agentAction(forceStopActivityFn, {
      stateDir, fetchFn, activity, progressStream,
      ...(activation ? { continueStopping: () => !activation.beforeSwapSignal } : {}),
    });
    activation?.check();
  };
  const stopWindowsService = async (serviceWasInstalled) => {
    if (currentPlatform !== "win32" || !serviceWasInstalled) return;
    lock.setPhase("stopping_service");
    try {
      await serviceCommand(stopServiceFn);
      serviceStoppedBeforeInstall = true;
    } catch (error) {
      if (activation?.beforeSwapSignal) serviceStoppedBeforeInstall = true;
      if (error?.code === "UPDATE_INTERRUPTED") throw error;
      error.message = `Cannot stop the previous background service before updating: ${error.message}`;
      error.code = "UPDATE_SERVICE_STOP_FAILED";
      throw error;
    }
    activation?.check();
  };
  const prepareActivation = async (checked, previousState) => {
    activation = protectUpdateActivation(signalTarget, progressStream);
    await new Promise((resolve) => setImmediate(resolve));
    activation.check();
    if (automatic || force) {
      activity = await activation.waitFor(() => inspectUpdateActivity({ stateDir, fetchFn, includeDetails: true }));
      activation.check();
      const stoppedByUser = automatic && isServiceStoppedByUser(stateDir);
      if (stoppedByUser || (activity.active && !force)) {
        writeUpdateState(stateDir, previousState);
        return stoppedByUser
          ? { updated: false, reason: "service_stopped_by_user", status: checked }
          : deferred(checked);
      }
    }
    if (activity.active && force) await stopAgents();
    return null;
  };
  try {
    // With a shared npm prefix, even the registry check must wait for both
    // locks so a contending updater cannot write its state before backing off.
    if (npmPaths && installContext.writable && installContext.command) {
      const active = await acquire();
      if (active) return lockedResult(active);
    }
    if (forceCheck) await checkForUpdate({ stateDir, config, fetchFn, force: true, installContext });
    const checked = lock
      ? buildUpdateStatus({ config, state: readUpdateState(stateDir), installContext })
      : cachedUpdateStatus({ stateDir, config, installContext });
    const completed = completedWhileWaiting(checked);
    if (completed) return completed;
    const targetVersion = stagedOnly
      ? checked.staged_version
      : checked.update_available ? checked.latest_version : checked.effective_version;
    if (stagedOnly && (!targetVersion || checked.state !== "ready_to_activate")) {
      return { updated: false, reason: checked.update_in_progress ? "update_in_progress" : "staged_update_unavailable", status: checked };
    }
    if (automatic && checked.failed_versions.includes(targetVersion)) {
      return { updated: false, reason: "automatic_update_disabled", status: checked };
    }
    let effectiveRepair = repair;
    if (!stagedOnly && !checked.update_available && !effectiveRepair) {
      const rawState = readUpdateState(stateDir);
      if (rawState.last_result === "installing" && (lock || !isUpdateLockActive(stateDir))) {
        return await reconcileCompletedInstall({
          stateDir,
          config,
          installContext,
          checked,
          fetchFn,
          spawnFn,
          refreshServiceFn,
          serviceInstalledFn,
          heldLock: lock,
          onInstallerSpawn: lock ? setInstallerPid : undefined,
          keepLocks: () => { releaseLock = false; },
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

    if (!lock) {
      const active = await acquire(targetVersion);
      if (active) return lockedResult(active);
      const completed = completedWhileWaiting(checked);
      if (completed) return completed;
    } else {
      lock.update({ target_version: targetVersion });
      scopeLock?.update({ target_version: targetVersion });
    }
    recordFailure = true;
    if (automatic && isServiceStoppedByUser(stateDir)) {
      return { updated: false, reason: "service_stopped_by_user", status: checked };
    }
    if (stagedOnly && (readUpdateState(stateDir).staged_version !== targetVersion
      || !isManaged || !isValidSlotDir(managedLayout(installContext.managed_root).slotDir(targetVersion)))) {
      return { updated: false, reason: "staged_update_unavailable", status: checked };
    }
    activity = await inspectUpdateActivity({ stateDir, fetchFn, includeDetails: true });
    if (automatic && isServiceStoppedByUser(stateDir)) {
      return { updated: false, reason: "service_stopped_by_user", status: checked };
    }
    if (activity.active) {
      if (!force) return deferred(checked);
    }
    if (npmPaths) {
      if (isStagedNpm) lock.setPhase("staging");
      const { restored } = cleanupStaleNpmUpdateDirs(npmPaths.scopeDir, {
        binDir: npmPaths.binDir, currentPlatform,
      });
      entryExistedBefore ||= restored;
      versionReadableBefore ||= restored;
    }
    if (activity.active && !stagesUpdate) await stopAgents();
    const serviceWasInstalled = serviceInstalledFn();
    // Decide whether the refreshed service should start BEFORE any pre-install
    // stop on Windows can delete daemon.state.json.
    let shouldStartService = shouldStartServiceAfterUpdate({
      stateDir,
      daemonRunning: activity.daemon_running,
      automatic,
    });

    const attempt = {
      last_attempt_at: new Date().toISOString(),
      last_result: "installing",
      target_version: targetVersion,
      last_error: null,
      last_failure_kind: null,
    };
    const previousState = readUpdateState(stateDir);
    const previousAttempt = Object.fromEntries(Object.keys(attempt).map((key) => [key, previousState[key]]));
    writeUpdateState(stateDir, attempt);

    const installer = {
      spawnFn,
      timeoutMs: installerTimeoutMs,
      killGraceMs: installerKillGraceMs,
      forceKillWaitMs: installerForceKillWaitMs,
      onSpawn: setInstallerPid,
      ...(progressStream ? {} : { stdio: ["ignore", "ignore", "pipe"] }),
      progressStream,
      signalTarget,
    };

    let previousSlotVersion = null;
    let integrityRepaired = false;
    if (isManaged) {
      const staged = stagedOnly ? { version: targetVersion, integrity_repaired: false }
        : await prepareManagedSlot({
            stateDir, config, installContext, targetVersion, lock, spawnFn, currentPlatform,
            smokeTestFn, integrityCheckFn, installerTimeoutMs, installerKillGraceMs,
            installerForceKillWaitMs, progressStream, signalTarget, repair: effectiveRepair,
          });
      const cancelled = await prepareActivation(checked, previousAttempt);
      if (cancelled) return cancelled;
      shouldStartService = shouldStartServiceAfterUpdate({
        stateDir, daemonRunning: activity.daemon_running, automatic,
      });
      lock.setPhase("activating");
      activation.beginSwap();
      const switched = switchManagedSlot(installContext.managed_root, staged.version, {
        platformName: currentPlatform,
        pendingVerification: true,
      });
      integrityRepaired = staged.integrity_repaired;
      installedVersion = switched.version;
      previousSlotVersion = switched.previous_version;
      swappedOnDisk = true;
      pruneManagedSlots(installContext.managed_root, { keepVersions: [VERSION] });
    } else if (isStagedNpm) {
      const stageDir = createNpmStagingDir(npmPaths.scopeDir);
      try {
        const verified = await prepareNpmStaging({
          stageDir, paths: npmPaths, installContext, targetVersion, currentPlatform,
          smokeTestFn, integrityCheckFn, installer,
        });
        const cancelled = await prepareActivation(checked, previousAttempt);
        if (cancelled) return cancelled;
        shouldStartService = shouldStartServiceAfterUpdate({
          stateDir, daemonRunning: activity.daemon_running, automatic,
        });
        await stopWindowsService(serviceWasInstalled);
        lock.setPhase("installing");
        activation.beginSwap();
        const swapped = swapStagedNpmInstall({
          ...npmPaths, stageDir, stagedCliDir: verified.stagedCliDir, currentPlatform, signalTarget: null,
          deferBackupCleanup: true,
          verifyInstalled() {
            lock.setPhase("verifying");
            installedVersion = readInstalledVersionFn(installContext) || verified.version;
            assertInstalledVersion(installedVersion, targetVersion, installContext);
          },
        });
        obsoleteBackup = swapped.backupDir;
        integrityRepaired = verified.healed;
        swappedOnDisk = true;
      } catch (error) {
        if (error?.keep_update_lock) releaseLock = false;
        throw error;
      } finally {
        if (releaseLock) removeDirBestEffort(stageDir);
      }
    } else {
      const installArgs = installContext.args.map((arg) =>
        arg === "@originrouter/cli@latest" ? `@originrouter/cli@${targetVersion}` : arg);
      const recoveryCommand = [installContext.command, ...installArgs].join(" ");
      await stopWindowsService(serviceWasInstalled);
      lock.setPhase("installing");
      const installerEnv = buildUpdateInstallerEnv(process.env, {
        npmPrefix: installContext.method === "npm" ? installContext.npm_prefix : null,
        currentPlatform,
      });
      installerStarted = true;
      await runInstallerWithRetry(installContext.command, installArgs, {
        ...installer,
        env: installerEnv,
        killGraceMs: installerKillGraceMs ?? 10_000,
        progressLabel: `Installing @originrouter/cli@${targetVersion} with ${installContext.command}`,
        interruptMode: "defer-then-force",
        recoveryCommand,
      });
      lock.setPhase("verifying");
      installedVersion = readInstalledVersionFn(installContext);
      assertInstalledVersion(installedVersion, targetVersion, installContext);
      if (installContext.package_root && existsSync(installContext.package_root)) {
        const healResult = await healMissingPlatformPackages({
          ...installer,
          packageRoot: installContext.package_root,
          prefixDir: installContext.package_root,
          command: installContext.command,
          currentPlatform,
          env: installerEnv,
          integrityCheckFn,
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
    if (activation) {
      // Let Node deliver any OS signal queued during the synchronous switch.
      await new Promise((resolve) => setImmediate(resolve));
      activation.abortSignal.throwIfAborted();
    }

    let service_restarted = false;
    let service_refreshed = false;
    let service_restart_error = null;
    const previousDaemonPid = Number(readDaemonState(stateDir)?.pid) || null;
    if (serviceWasInstalled) {
      lock.setPhase("refreshing_service");
      try {
        await serviceCommand(refreshServiceFn, { start: shouldStartService });
        service_refreshed = true;
        service_restarted = shouldStartService;
        serviceStoppedBeforeInstall = false;
      } catch (error) {
        if (error?.keep_update_lock) releaseLock = false;
        if (activation?.abortSignal.aborted) throw error;
        service_restart_error = String(error?.message || error);
      }
    }
    let reopened = null;
    if (forcedStop && (service_restarted || (activity.daemon_running && !serviceWasInstalled))) {
      lock.setPhase("reopening_agents");
      reopened = await agentAction(reopenActivityFn, {
        stateDir,
        fetchFn,
        stopped: forcedStop,
        progressStream,
        previousDaemonPid,
        expectNewDaemon: service_restarted,
      });
    } else if (forcedStop) {
      const reasonText = service_restart_error || "Background service is not running.";
      reopened = {
        reopened_agents: [],
        reopen_failed_agents: (forcedStop.stopped_agents || [])
          .filter((item) => item.reopenable)
          .map((item) => ({ ...item, error: reasonText })),
        manual_reopen_agents: (forcedStop.stopped_agents || []).filter((item) => !item.reopenable),
        resumed_collaborations: [],
        resume_failed_collaborations: (forcedStop.paused_collaborations || [])
          .map((item) => ({ ...item, error: reasonText })),
      };
    }
    const currentState = readUpdateState(stateDir);
    const rolledBack = isManaged && readActiveManagedState(installContext.managed_root)?.rolled_back_from === installedVersion;
    if (rolledBack) {
      return { updated: false, reason: "auto_rolled_back", status: cachedUpdateStatus({ stateDir, config, installContext }) };
    }
    const state = writeUpdateState(stateDir, {
      ...(isManaged ? { staged_version: null, staged_at: null, staged_channel: null } : {}),
      ...(automatic ? {} : {
        failed_versions: (Array.isArray(currentState.failed_versions) ? currentState.failed_versions : [])
          .filter((version) => version !== installedVersion),
      }),
      target_version: null,
      rolled_back_from: null,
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
      forced: Boolean(force),
      repaired: effectiveRepair,
      integrity_repaired: integrityRepaired,
      from_version: VERSION,
      to_version: targetVersion,
      previous_version: previousSlotVersion,
      atomic_slot: isManaged,
      staged_swap: isStagedNpm,
      ...(activation?.signal ? { interrupted_after_swap: activation.signal } : {}),
      waited_for_active_update: waitedForActiveUpdate,
      daemon_was_running: activity.daemon_running,
      service_restarted,
      service_recovered: Boolean(!activity.daemon_running && service_restarted),
      service_refreshed,
      service_restart_error,
      ...(forcedStop ? {
        stopped_agents: forcedStop.stopped_agents || [],
        stopped_sessions: forcedStop.stopped_sessions || [],
        paused_collaborations: forcedStop.paused_collaborations || [],
      } : {}),
      ...(reopened ? {
        reopened_agents: reopened.reopened_agents || [],
        reopen_failed_agents: reopened.reopen_failed_agents || [],
        manual_reopen_agents: reopened.manual_reopen_agents || [],
        resumed_collaborations: reopened.resumed_collaborations || [],
        resume_failed_collaborations: reopened.resume_failed_collaborations || [],
      } : {}),
      restart_required: compareSemver(installedVersion, VERSION) > 0,
      status: cachedUpdateStatus({ stateDir, config, installContext }),
      state,
    };
  } catch (caught) {
    if (!recordFailure) throw caught;
    let error = caught;
    if (error?.keep_update_lock) releaseLock = false;
    if (activation?.beforeSwapSignal && error?.code !== "UPDATE_INTERRUPTED") {
      error = makeInterruptedError(activation.beforeSwapSignal, { terminationConfirmed: releaseLock });
    }
    if (npmPaths && installerStarted && releaseLock) {
      let restored;
      try { restored = restoreNpmRetiredInstall(installContext, { currentPlatform }); } catch {}
      if (restored?.restored) {
        error.message += ` Previous OriginRouter CLI ${restored.version} was restored automatically.`;
      } else if (entryExistedBefore && !entryIntact()) {
        error.message = error.message.split(" If the CLI is incomplete, run:")[0] + " "
          + npmRecoveryHint(npmPaths.scopeDir, installContext.npm_prefix, currentPlatform);
      }
    }
    if (serviceStoppedBeforeInstall && activity.daemon_running && entryIntact() && !activation?.abortSignal.aborted) {
      // Best-effort restore of the previously running Windows service so an
      // interrupted or failed install does not leave the daemon permanently off.
      try {
        await serviceCommand(startServiceFn);
      } catch (restoreError) {
        if (restoreError?.keep_update_lock) releaseLock = false;
      }
    }
    if (forcedStop && activity.daemon_running) {
      // Best-effort reopen of background sessions we stopped before a failed update.
      if (!entryIntact()) {
        safeWrite(progressStream, "Skipping Agent session reopen because the installed OriginRouter CLI is incomplete.\n");
      } else if (!activation?.abortSignal.aborted) {
        try {
          await agentAction(reopenActivityFn, { stateDir, fetchFn, stopped: forcedStop, progressStream });
        } catch {}
      }
    }
    const message = String(error?.message || error);
    writeUpdateState(stateDir, {
      last_result: error?.code === "UPDATE_INTERRUPTED" ? "interrupted" : "failed",
      last_error: message,
      last_failure_kind: classifyUpdateFailure(error),
      ...(swappedOnDisk && installedVersion ? {
        installed_version: installedVersion,
        installed_at: new Date().toISOString(),
        service_restart_error: message,
      } : {}),
    });
    throw error;
  } finally {
    removeDirBestEffort(obsoleteBackup);
    if (releaseLock) {
      scopeLock?.release();
      lock?.release();
    }
    activation?.release();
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
  force = false,
  progressStream = process.stderr,
  forceStopActivityFn = forceStopUpdateActivity,
  reopenActivityFn = reopenStoppedUpdateActivity,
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
  let forcedStop = null;
  try {
    const activity = await inspectUpdateActivity({ stateDir, fetchFn, includeDetails: true });
    if (activity.active) {
      if (!force) {
        return {
          rolled_back: false,
          reason: activity.reason,
          activity_details: activity.details || null,
          from_version: fromVersion,
          to_version: rollbackTarget,
          status: cachedUpdateStatus({ stateDir, config, installContext }),
        };
      }
      lock.setPhase("stopping_agents");
      forcedStop = await forceStopActivityFn({
        stateDir,
        fetchFn,
        activity,
        progressStream,
      });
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
    const previousDaemonPid = Number(readDaemonState(stateDir)?.pid) || null;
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
    let reopened = null;
    if (forcedStop && (service_restarted || (activity.daemon_running && !serviceWasInstalled))) {
      lock.setPhase("reopening_agents");
      reopened = await reopenActivityFn({
        stateDir,
        fetchFn,
        stopped: forcedStop,
        progressStream,
        previousDaemonPid,
        expectNewDaemon: service_restarted,
      });
    } else if (forcedStop) {
      const reasonText = service_restart_error || "Background service is not running.";
      reopened = {
        reopened_agents: [],
        reopen_failed_agents: (forcedStop.stopped_agents || [])
          .filter((item) => item.reopenable)
          .map((item) => ({ ...item, error: reasonText })),
        manual_reopen_agents: (forcedStop.stopped_agents || []).filter((item) => !item.reopenable),
        resumed_collaborations: [],
        resume_failed_collaborations: (forcedStop.paused_collaborations || [])
          .map((item) => ({ ...item, error: reasonText })),
      };
    }
    const state = writeUpdateState(stateDir, {
      staged_version: null,
      staged_at: null,
      staged_channel: null,
      target_version: null,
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
      forced: Boolean(force),
      from_version: fromVersion,
      to_version: switched.version,
      daemon_was_running: activity.daemon_running,
      service_restarted,
      service_recovered: Boolean(!activity.daemon_running && service_restarted),
      service_refreshed,
      service_restart_error,
      ...(forcedStop ? {
        stopped_agents: forcedStop.stopped_agents || [],
        stopped_sessions: forcedStop.stopped_sessions || [],
        paused_collaborations: forcedStop.paused_collaborations || [],
      } : {}),
      ...(reopened ? {
        reopened_agents: reopened.reopened_agents || [],
        reopen_failed_agents: reopened.reopen_failed_agents || [],
        manual_reopen_agents: reopened.manual_reopen_agents || [],
        resumed_collaborations: reopened.resumed_collaborations || [],
        resume_failed_collaborations: reopened.resume_failed_collaborations || [],
      } : {}),
      status: cachedUpdateStatus({ stateDir, config, installContext }),
      state,
    };
  } finally {
    if (releaseLock) lock.release();
  }
}
