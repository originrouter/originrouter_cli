import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { resolve } from "node:path";

import {
  createRuntimeEventReporter,
  startAgentSessionHeartbeat,
  startApprovalDecisionPolling,
} from "../agent/bridgeReporter.js";
import { createAdapter } from "../adapters/createAdapter.js";
import {
  buildAgentProviderEnv,
  buildClaudeSettingsOverride,
  resolveClaudeContextEnv,
} from "../config/claudeConfig.js";
import { loadEffortCatalogue } from "../runtime/modelEffortCatalog.js";
import { clearRoute, replaceAgentRoutes, setRoute } from "../config/routes.js";
import { createExecutor } from "../executors/createExecutor.js";
import { staticProxyStatusFn } from "../proxy/snapshot.js";
import { appendSessionStart, patchSessionExit } from "../persistence/sessionLog.js";
import { ensureStateDir, readConfig, writeConfig } from "../persistence/state.js";
import {
  rollbackCompatibilityPack,
  setCompatibilityPatchEnabled,
} from "../compatibility/patchStore.js";
import { checkCompatibilityPack, refreshCompatibilityPack } from "../compatibility/updater.js";
import { compatibilityStatus } from "../compatibility/status.js";
import { DEFAULT_PROXY_PORT, DEFAULT_REMOTE_SHARE_PROXY_PORT } from "../constants.js";
import { buildProviderConfigEvent } from "../util/providerConfigEvent.js";
import { handleRemoteCodingRequest } from "./remoteCodingServer.js";
import { protectOriginrouterCodingEnv } from "../runtime/originrouterCodingAuthProxy.js";
import { assessRegisteredWorkspaceForUnattended } from "../runtime/unattendedWorkspaceReadiness.js";
import { setAgentDetailDefault } from "../runtime/agentDetailProfile.js";
import { agentDefaultsSnapshotFromConfig, setAgentDefaults } from "../runtime/agentDefaults.js";
import {
  agentSessionLifecycleSnapshotFromConfig,
  setAgentSessionLifecycle,
} from "../runtime/agentSessionLifecycle.js";
import {
  claudeRuntimeSnapshotFromConfig,
  setClaudeRuntime,
} from "../runtime/agentClaudeRuntime.js";
import { buildAuditEvidenceBundle } from "../inquiry/auditEvidenceAdapter.js";
import { AiAuditQueryPlanner } from "../runtime/aiAuditQueryPlanner.js";
import { browseAgentWorkspaces, expandWorkspaceBrowsePath, requireRegisteredOrSafeWorkspacePath } from "./workspaceBrowser.js";
import { isForeignRelayFrame } from "../collaboration/collaborationRuntimeUtils.js";
import {
  approvalPolicyCapabilities,
  evaluateApprovalRequest,
  validateApprovalPolicy,
} from "../runtime/approvalPolicy.js";
import {
  listApprovalPolicyRevisions,
  rollbackApprovalPolicy,
} from "../runtime/approvalPolicyStore.js";

import { cachedUpdateStatus, checkForUpdate } from "../update/checker.js";
import {
  inspectUpdateActivity, isWritableManagedInstall,
  performInProcessManagedRestartUpdate, performInProcessManagedRestartRollback,
} from "../update/coordinator.js";
import { spawnDetachedUpdate } from "../update/detached.js";
import { detectInstallContext } from "../update/installContext.js";
import { setUpdateConfig, updateChannelFromConfig, updateModeFromConfig } from "../update/settings.js";
import { completeUpdateOperation, isUpdateOperationRunning, readUpdateState, writeUpdateState } from "../update/state.js";

function summarizeUpdateBlockers(activity) {
  if (!activity.details || activity.reason === "daemon_activity_unknown") return null;
  return Object.fromEntries(["managed_agents", "sessions", "collaborations"].map(
    (key) => [key, activity.details[key]?.length ?? 0],
  ));
}

export class SessionManager {
  constructor({
    relayClient,
    deviceId,
    defaultExecutor,
    proxyManager = null,
    remoteShareProxyManager = null,
    remoteCodingIdentity = null,
    startApprovalDecisionPollingFn = startApprovalDecisionPolling,
    createAdapterFn = createAdapter,
    createExecutorFn = createExecutor,
    buildAgentProviderEnvFn = buildAgentProviderEnv,
    auditStore = null,
    agentCatalog = null,
    checkRemoteAgentResume = null,
    managedAgentSupervisor = null,
    agentBudgetStore = null,
    runtimeTaskStore = null,
    runtimeSupervisor = null,
    scheduledTaskScheduler = null,
    remoteEnvironmentService = null,
    onLocalControlChanged = null,
    stateDir = ensureStateDir(),
    compatibilityAutomaticUpdates = true,
    updatesInstallContextFn = detectInstallContext,
    updatesInspectActivityFn = inspectUpdateActivity,
    updatesCheckFn = checkForUpdate,
    updatesSpawnFn = spawnDetachedUpdate,
    updatesManagedInstallFn = performInProcessManagedRestartUpdate,
    updatesManagedRollbackFn = performInProcessManagedRestartRollback,
    requestDaemonRestartForUpdate = null,
    telemetry = null,
  }) {
    this.relayClient = relayClient;
    this.deviceId = deviceId;
    this.defaultExecutor = defaultExecutor;
    this.proxyManager = proxyManager;
    this.remoteShareProxyManager = remoteShareProxyManager;
    this.remoteCodingIdentity = remoteCodingIdentity;
    this.startApprovalDecisionPollingFn = startApprovalDecisionPollingFn;
    this.createAdapterFn = createAdapterFn;
    this.createExecutorFn = createExecutorFn;
    this.buildAgentProviderEnvFn = buildAgentProviderEnvFn;
    this.auditStore = auditStore;
    this.agentCatalog = agentCatalog;
    this.checkRemoteAgentResume = checkRemoteAgentResume;
    this.managedAgentSupervisor = managedAgentSupervisor;
    this.agentBudgetStore = agentBudgetStore;
    this.runtimeTaskStore = runtimeTaskStore;
    this.runtimeSupervisor = runtimeSupervisor;
    this.scheduledTaskScheduler = scheduledTaskScheduler;
    this.remoteEnvironmentService = remoteEnvironmentService;
    this.onLocalControlChanged = onLocalControlChanged;
    this.onAgentBudgetsChanged = null;
    this.stateDir = stateDir;
    this.compatibilityAutomaticUpdates = compatibilityAutomaticUpdates;
    this.updatesInstallContextFn = updatesInstallContextFn;
    this.updatesInspectActivityFn = updatesInspectActivityFn;
    this.updatesCheckFn = updatesCheckFn;
    this.updatesSpawnFn = updatesSpawnFn;
    this.updatesManagedInstallFn = updatesManagedInstallFn;
    this.updatesManagedRollbackFn = updatesManagedRollbackFn;
    this.requestDaemonRestartForUpdate = requestDaemonRestartForUpdate;
    this.updatesRequestActive = false;
    this.telemetry = telemetry;
    this.auditQueryPlanner = new AiAuditQueryPlanner({
      stateDir,
      onTelemetry: (fact, context) => this.enqueueAiTelemetryFact(fact, context),
    });
    this.lastCompatibilityOperation = null;
    this.sessions = new Map();
    // Stage 9.2: per-requestId abort controllers for in-flight remote
    // coding fetches. The cancel event aborts the underlying fetch so
    // the worker's local proxy can clean up.
    this.activeRemoteRequests = new Map();
    this.recentRemoteRequests = new Map();
  }

  enqueueAiTelemetryFact(fact = {}, context = {}) {
    const runId = String(context?.runId || context?.run_id || "");
    if (!/^acr_/.test(runId) || !this.telemetry?.queue?.enqueue) return;
    const result = this.telemetry.queue.enqueue({
      eventId: `ai_${randomUUID().replaceAll("-", "")}`,
      idempotencyKey: fact.idempotencyKey || context?.idempotencyKey
        || `ai:${runId}:${context?.sessionId || ""}:${fact.type || "invocation"}:${fact.responseId || Date.now()}`,
      eventType: fact.type || "ai.invocation",
      occurredAt: new Date().toISOString(),
      runId,
      sessionId: context?.sessionId || "",
      provider: fact.provider,
      model: fact.model,
      responseId: fact.responseId,
      durationMs: fact.durationMs,
      payload: {
        ...(fact.payload || {}),
        duration_ms: fact.durationMs,
        response_id: fact.responseId,
      },
    }, {
      runId,
      sessionId: context?.sessionId || "",
      providerType: "originrouter",
      providerSource: "originrouter-coding",
      trainingEligible: true,
      bundleOrigin: "collaboration_run",
      controlOrigin: "cli",
    });
    if (result.inserted) this.telemetry.uploader?.schedule?.();
  }

  async resolveLocalProxyUrl() {
    if (!this.remoteShareProxyManager) return null;
    const status = await this.remoteShareProxyManager.status();
    if (status && status.state === "running" && status.port) {
      return `http://${status.host || "127.0.0.1"}:${status.port}`;
    }
    return null;
  }

  updatesStatus(activeBlockers = null) {
    return {
      ...cachedUpdateStatus({
        stateDir: this.stateDir,
        config: readConfig(),
        installContext: this.updatesInstallContextFn(),
      }),
      active_blockers: activeBlockers,
    };
  }

  async updatesStatusWithActivity() {
    const activity = await this.updatesInspectActivityFn({
      stateDir: this.stateDir, timeoutMs: 1_000, includeDetails: true,
    }).catch(() => null);
    return this.updatesStatus(activity ? summarizeUpdateBlockers(activity) : null);
  }

  notifyUpdatesChanged() {
    void Promise.resolve().then(() => this.onLocalControlChanged?.()).catch(() => {});
  }

  async setUpdatesConfig(payload) {
    const config = readConfig();
    let next;
    try {
      next = setUpdateConfig(config, payload);
    } catch (error) {
      return { http_status: 400, ok: false, error: error.message, updates: this.updatesStatus() };
    }
    writeConfig(next);
    const channelChanged = updateChannelFromConfig(config) !== updateChannelFromConfig(next);
    const modeChanged = updateModeFromConfig(config) !== updateModeFromConfig(next);
    if (channelChanged) {
      writeUpdateState(this.stateDir, {
        latest_version: null, latest_channel: null, staged_version: null,
        staged_at: null, staged_channel: null, last_checked_at: null,
        last_check_error: null, next_check_after: null, consecutive_check_failures: 0,
      });
    }
    const updates = this.updatesStatus();
    if (channelChanged || (modeChanged && updates.mode !== "off")) {
      void this.checkUpdatesNow().catch(() => {}).finally(() => this.notifyUpdatesChanged());
    }
    this.notifyUpdatesChanged();
    return { http_status: 200, ok: true, updates };
  }

  checkUpdatesNow() {
    return this.daemonUpdateScheduler?.triggerCheckNow() ?? this.updatesCheckFn({
      stateDir: this.stateDir, config: readConfig(), installContext: this.updatesInstallContextFn(), force: true,
    });
  }

  async runUpdatesAction(action, options = {}) {
    const stateDir = this.stateDir;
    const operationId = options.operation_id ?? randomUUID();
    const conflict = (reason, error, activity = null) => ({
      http_status: 409, ok: false, reason, error,
      ...(activity ? { activity_reason: activity.reason, active_blockers: summarizeUpdateBlockers(activity) } : {}),
      updates: this.updatesStatus(activity ? summarizeUpdateBlockers(activity) : null),
    });
    if (typeof operationId !== "string" || !/^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}$/.test(operationId)
      || [options.force, options.repair].some((value) => value !== undefined && typeof value !== "boolean")) {
      return { http_status: 400, ok: false, error: "Invalid update action options.", updates: this.updatesStatus() };
    }

    const status = this.updatesStatus();
    const installContext = this.updatesInstallContextFn();
    const previousOperation = readUpdateState(stateDir).last_operation;
    if (action === "install" && (!status.can_install || status.blocked_reason)) {
      return conflict(status.blocked_reason ?? "unsupported_install_method", "This installation cannot be updated remotely.");
    }
    if (action === "rollback" && (!status.can_rollback || !isWritableManagedInstall(installContext))) {
      return conflict("rollback_unavailable", "No previous CLI version is available.");
    }
    if (action !== "check" && previousOperation?.id === operationId && previousOperation.action === action
      && (isUpdateOperationRunning(previousOperation) || previousOperation.state === "succeeded")) {
      return { http_status: 202, ok: true, accepted: true, operation_id: operationId, updates: status };
    }
    // The config-triggered check can start staging before the App asks for
    // the same channel's result. Checking the registry can run alongside it.
    const blockingLock = status.update_in_progress && !(action === "check" && status.state === "staging");
    if (this.updatesRequestActive || blockingLock || isUpdateOperationRunning(previousOperation)) {
      return conflict("update_in_progress", "Another CLI update operation is running.");
    }

    const inProcess = Boolean(this.requestDaemonRestartForUpdate)
      && isWritableManagedInstall(installContext);
    this.updatesRequestActive = true;
    try {
      if (action !== "check" && !options.force) {
        const activity = await this.updatesInspectActivityFn({ stateDir, includeDetails: true });
        if (activity.active) return conflict("active_work_present", "Active work is running on this device.", activity);
        if (this.updatesStatus().update_in_progress) {
          return conflict("update_in_progress", "Another CLI update operation is running.");
        }
      }

      writeUpdateState(stateDir, {
        last_operation: {
          id: operationId, action, state: "running", started_at: new Date().toISOString(),
          pid: process.pid,
        },
      });
      if (action === "check") {
        try {
          await this.checkUpdatesNow();
          completeUpdateOperation(stateDir, operationId, "succeeded");
          return { http_status: 200, ok: true, updates: this.updatesStatus() };
        } catch (error) {
          const message = String(error?.message || error);
          completeUpdateOperation(stateDir, operationId, "failed", message);
          return conflict("update_check_failed", message);
        } finally {
          this.notifyUpdatesChanged();
        }
      }

      const onError = (error) => {
        completeUpdateOperation(stateDir, operationId, "failed", String(error?.message || error));
        this.notifyUpdatesChanged();
      };
      if (inProcess) {
        const run = action === "install" ? this.updatesManagedInstallFn : this.updatesManagedRollbackFn;
        setImmediate(() => {
          Promise.resolve().then(() => run({
            stateDir, config: readConfig(), installContext, operationId,
            force: options.force === true, repair: options.repair === true,
            requestDaemonRestartForUpdate: this.requestDaemonRestartForUpdate,
            inspectActivityFn: this.updatesInspectActivityFn,
          })).catch(onError).finally(() => this.notifyUpdatesChanged());
        });
        this.notifyUpdatesChanged();
        return { http_status: 202, ok: true, accepted: true, operation_id: operationId, updates: this.updatesStatus() };
      }
      const onStarted = (pid) => {
        const operation = readUpdateState(stateDir).last_operation;
        if (operation?.id === operationId && operation.state === "running"
          && Number.isInteger(pid) && operation.pid !== pid) {
          writeUpdateState(stateDir, { last_operation: { ...operation, pid } });
        }
      };
      try {
        const child = this.updatesSpawnFn([
          `__run-remote-${action}`,
          ...(options.force ? ["--force"] : []),
          ...(options.repair && action === "install" ? ["--repair"] : []),
          "--operation-id", operationId,
        ], { stateDir, onError, onStarted, installMethod: installContext.method });
        onStarted(child?.pid);
      } catch (error) {
        onError(error);
        return conflict("update_launch_failed", String(error?.message || error));
      }
      this.notifyUpdatesChanged();
      return { http_status: 202, ok: true, accepted: true, operation_id: operationId, updates: this.updatesStatus() };
    } finally {
      this.updatesRequestActive = false;
    }
  }

  compatibilityStatus() {
    return compatibilityStatus(this.stateDir, {
      automaticUpdates: this.compatibilityAutomaticUpdates,
      lastOperation: this.lastCompatibilityOperation,
    });
  }

  async runCompatibilityAction(action, operationId = `compat-${Date.now()}`) {
    const startedAt = new Date().toISOString();
    this.lastCompatibilityOperation = {
      id: operationId,
      action,
      state: "running",
      started_at: startedAt,
      completed_at: null,
      message: "",
    };
    try {
      let result;
      if (action === "check") {
        result = await checkCompatibilityPack({ stateDir: this.stateDir });
      } else if (action === "update") {
        result = await refreshCompatibilityPack({ stateDir: this.stateDir });
      } else if (action === "rollback") {
        result = rollbackCompatibilityPack(this.stateDir);
        if (!result.rolledBack) throw new Error("No previous compatibility bundle is available.");
      } else {
        throw new Error(`Unsupported compatibility action '${action}'.`);
      }
      this.lastCompatibilityOperation = {
        id: operationId,
        action,
        state: "succeeded",
        started_at: startedAt,
        completed_at: new Date().toISOString(),
        message: action === "check"
          ? (result.update_available ? `Revision ${result.latest_revision} is available.` : "Compatibility patches are current.")
          : action === "update"
            ? (result.installed ? `Revision ${result.pack?.revision} installed.` : "Compatibility patches are current.")
            : `Rolled back to revision ${result.pack?.revision}.`,
      };
      await this.onLocalControlChanged?.();
      return { ok: true, result, compatibility: this.compatibilityStatus() };
    } catch (error) {
      this.lastCompatibilityOperation = {
        id: operationId,
        action,
        state: "failed",
        started_at: startedAt,
        completed_at: new Date().toISOString(),
        message: String(error?.message || error).slice(0, 512),
      };
      await this.onLocalControlChanged?.();
      return { ok: false, error: this.lastCompatibilityOperation.message, compatibility: this.compatibilityStatus() };
    }
  }

  async setCompatibilityPatchEnabled(
    patchId,
    enabled,
    operationId = `compat-${Date.now()}`,
  ) {
    const normalizedPatchId = String(patchId || "").trim();
    const current = this.compatibilityStatus();
    if (!current.patches.some((patch) => patch.id === normalizedPatchId)) {
      throw new Error(`Unknown compatibility patch '${normalizedPatchId}'.`);
    }
    const startedAt = new Date().toISOString();
    this.lastCompatibilityOperation = {
      id: operationId,
      action: enabled ? "patch_enable" : "patch_disable",
      state: "running",
      started_at: startedAt,
      completed_at: null,
      message: "",
    };
    try {
      setCompatibilityPatchEnabled(this.stateDir, normalizedPatchId, enabled);
      this.lastCompatibilityOperation = {
        id: operationId,
        action: enabled ? "patch_enable" : "patch_disable",
        state: "succeeded",
        started_at: startedAt,
        completed_at: new Date().toISOString(),
        message: enabled
          ? `Compatibility patch '${normalizedPatchId}' enabled.`
          : `Compatibility patch '${normalizedPatchId}' disabled.`,
      };
      await this.onLocalControlChanged?.();
      return { ok: true, compatibility: this.compatibilityStatus() };
    } catch (error) {
      this.lastCompatibilityOperation = {
        id: operationId,
        action: enabled ? "patch_enable" : "patch_disable",
        state: "failed",
        started_at: startedAt,
        completed_at: new Date().toISOString(),
        message: String(error?.message || error).slice(0, 512),
      };
      await this.onLocalControlChanged?.();
      return {
        ok: false,
        error: this.lastCompatibilityOperation.message,
        compatibility: this.compatibilityStatus(),
      };
    }
  }

  async handleRemoteCodingEvent(envelope) {
    const requestId = String(envelope?.requestId || "");
    const now = Date.now();
    for (const [seenRequestId, expiresAt] of this.recentRemoteRequests) {
      if (expiresAt <= now) this.recentRemoteRequests.delete(seenRequestId);
    }
    if (!requestId || this.activeRemoteRequests.has(requestId) || this.recentRemoteRequests.has(requestId)) {
      await this.relayClient.send("remote.coding.response.error", {
        requestId,
        code: "e2ee_replay_detected",
        message: "duplicate remote coding request rejected",
      });
      return;
    }
    const controller = new AbortController();
    this.activeRemoteRequests.set(requestId, controller);
    try {
      const config = readConfig();
      await handleRemoteCodingRequest(envelope, {
        relayClient: this.relayClient,
        localProxyUrl: await this.resolveLocalProxyUrl(),
        signal: controller.signal,
        deviceId: this.deviceId,
        e2eeIdentity: this.remoteCodingIdentity,
      });
    } finally {
      this.activeRemoteRequests.delete(requestId);
      this.recentRemoteRequests.set(requestId, Date.now() + 5 * 60_000);
    }
  }

  cancelRemoteCodingRequest(requestId) {
    const controller = this.activeRemoteRequests.get(requestId);
    if (controller) {
      try { controller.abort(); } catch {}
      this.activeRemoteRequests.delete(requestId);
    }
  }

  async restartRouteModeProxy() {
    if (!this.proxyManager || typeof this.proxyManager.restart !== "function") {
      return { ok: false, error: "proxy_manager_unavailable" };
    }
    const status = await this.proxyManager.status();
    const port = status && status.port ? status.port : undefined;
    return this.proxyManager.restart({ mode: "route", port });
  }

  async startRouteModeProxy(port = DEFAULT_PROXY_PORT) {
    if (!this.proxyManager || typeof this.proxyManager.start !== "function") {
      return { ok: false, error: "proxy_manager_unavailable" };
    }
    const parsedPort = Number.parseInt(port, 10);
    return this.proxyManager.start({
      mode: "route",
      port: Number.isFinite(parsedPort) ? parsedPort : DEFAULT_PROXY_PORT,
    });
  }

  async restartRouteModeProxyIfRunning() {
    if (!this.proxyManager || typeof this.proxyManager.status !== "function") return;
    const status = await this.proxyManager.status();
    if (status && status.state === "running" && status.mode === "route") {
      await this.restartRouteModeProxy();
    }
  }

  async handleLocalControlEvent(payload) {
    const updateAction = String(payload.type || "").match(/^local_control\.updates\.(config\.set|check|install|rollback)$/)?.[1];
    if (updateAction) {
      const result = updateAction === "config.set"
        ? await this.setUpdatesConfig(payload)
        : await this.runUpdatesAction(updateAction, payload);
      return { action: `updates.${updateAction}`, persisted: result.ok, ...result };
    }
    const compatibilityMatch = String(payload.type || "").match(/^local_control\.compatibility\.(check|update|rollback)$/);
    if (compatibilityMatch) {
      const result = await this.runCompatibilityAction(
        compatibilityMatch[1],
        String(payload.operation_id || `compat-${Date.now()}`),
      );
      return {
        action: `compatibility.${compatibilityMatch[1]}`,
        persisted: result?.ok === true,
        error: result?.error || "",
      };
    }
    if (payload.type === "local_control.compatibility.patch.set") {
      const result = await this.setCompatibilityPatchEnabled(
        payload.patch_id,
        payload.enabled === true,
        String(payload.operation_id || `compat-${Date.now()}`),
      );
      return {
        action: "compatibility.patch.set",
        persisted: result?.ok === true,
        error: result?.error || "",
      };
    }
    if (payload.type === "local_control.litellm.start") {
      const result = await this.startRouteModeProxy(payload.port);
      if (!result?.ok) throw new Error(result?.error || "agent proxy start failed");
      return { action: "litellm.start", persisted: true };
    }
    if (payload.type === "local_control.litellm.restart") {
      const result = await this.restartRouteModeProxy();
      if (!result?.ok) throw new Error(result?.error || "agent proxy restart failed");
      return { action: "litellm.restart", persisted: true };
    }
    if (payload.type === "local_control.remote_share.start") {
      if (!this.remoteShareProxyManager) throw new Error("remote share proxy manager unavailable");
      const result = await this.remoteShareProxyManager.start({
        mode: "share",
        providerNames: payload.providers,
        port: payload.port || DEFAULT_REMOTE_SHARE_PROXY_PORT,
      });
      if (!result?.ok) throw new Error(result?.error || "remote share start failed");
      const config = readConfig();
      writeConfig({
        ...config,
        remoteShare: {
          enabled: true,
          providers: payload.providers,
          port: payload.port || DEFAULT_REMOTE_SHARE_PROXY_PORT,
          e2eePolicy: "required",
        },
      });
      const saved = readConfig()?.remoteShare || {};
      if (
        saved.enabled !== true
        || JSON.stringify(saved.providers || []) !== JSON.stringify(payload.providers || [])
      ) {
        throw new Error("remote share settings did not persist");
      }
      return { action: "remote_share.start", persisted: true };
    }
    if (payload.type === "local_control.remote_share.stop") {
      if (!this.remoteShareProxyManager) throw new Error("remote share proxy manager unavailable");
      const result = await this.remoteShareProxyManager.stop();
      if (!result?.ok) throw new Error(result?.error || "remote share stop failed");
      const config = readConfig();
      writeConfig({
        ...config,
        remoteShare: {
          ...(config.remoteShare || {}),
          enabled: false,
        },
      });
      if (readConfig()?.remoteShare?.enabled !== false) {
        throw new Error("remote share stop setting did not persist");
      }
      return { action: "remote_share.stop", persisted: true };
    }
    if (payload.type === "local_control.remote_share.restart") {
      if (!this.remoteShareProxyManager) throw new Error("remote share proxy manager unavailable");
      const result = await this.remoteShareProxyManager.restart({
        mode: "share",
        providerNames: payload.providers,
        port: payload.port || DEFAULT_REMOTE_SHARE_PROXY_PORT,
      });
      if (!result?.ok) throw new Error(result?.error || "remote share restart failed");
      const config = readConfig();
      writeConfig({
        ...config,
        remoteShare: {
          enabled: true,
          providers: payload.providers,
          port: payload.port || DEFAULT_REMOTE_SHARE_PROXY_PORT,
          e2eePolicy: "required",
        },
      });
      const saved = readConfig()?.remoteShare || {};
      if (
        saved.enabled !== true
        || JSON.stringify(saved.providers || []) !== JSON.stringify(payload.providers || [])
      ) {
        throw new Error("remote share settings did not persist");
      }
      return { action: "remote_share.restart", persisted: true };
    }
    if (payload.type === "local_control.routes.replace") {
      const agent = String(payload.agent || "");
      const config = readConfig();
      const next = replaceAgentRoutes(
        config,
        agent,
        payload.routes && typeof payload.routes === "object" ? payload.routes : {},
      );
      writeConfig(next);
      const persisted = readConfig()?.routes?.[agent] || {};
      for (const [slot, requested] of Object.entries(payload.routes || {})) {
        const actual = persisted[slot];
        if (requested == null) {
          if (actual != null) throw new Error(`route ${agent}.${slot} was not cleared`);
          continue;
        }
        if (
          actual?.provider !== requested.provider
          || (requested.model != null
            && String(actual?.model || "") !== String(requested.model))
        ) {
          throw new Error(`route ${agent}.${slot} did not persist`);
        }
      }
      await this.restartRouteModeProxyIfRunning();
      await this.onLocalControlChanged?.();
      return { action: "routes.replace", persisted: true };
    }
    if (payload.type === "local_control.route.set") {
      const provider = String(payload.provider || "").trim();
      if (!provider) throw new Error("route provider is required");
      const agent = String(payload.agent || "");
      const slot = String(payload.slot || "");
      const config = readConfig();
      const next = setRoute(config, agent, slot, {
        provider,
        model: payload.model || undefined,
      });
      writeConfig(next);
      const actual = readConfig()?.routes?.[agent]?.[slot];
      if (
        actual?.provider !== provider
        || (payload.model != null
          && String(actual?.model || "") !== String(payload.model))
      ) {
        throw new Error(`route ${agent}.${slot} did not persist`);
      }
      await this.restartRouteModeProxyIfRunning();
      await this.onLocalControlChanged?.();
      return { action: "route.set", persisted: true };
    }
    if (payload.type === "local_control.route.clear") {
      const agent = String(payload.agent || "");
      const slot = String(payload.slot || "");
      const config = readConfig();
      const next = clearRoute(config, agent, slot);
      writeConfig(next);
      if (readConfig()?.routes?.[agent]?.[slot] != null) {
        throw new Error(`route ${agent}.${slot} was not cleared`);
      }
      await this.restartRouteModeProxyIfRunning();
      await this.onLocalControlChanged?.();
      return { action: "route.clear", persisted: true };
    }
    if (payload.type === "local_control.agent_detail.set") {
      writeConfig(setAgentDetailDefault(readConfig(), payload.profile));
      const actual = readConfig()?.agent?.detailProfile;
      if (actual !== payload.profile) throw new Error("agent detail profile did not persist");
      return { action: "agent_detail.set", persisted: true };
    }
    if (payload.type === "local_control.agent_budgets.set") {
      if (!this.agentBudgetStore) throw new Error("Agent budget store unavailable");
      const persisted = this.agentBudgetStore.setPolicies(payload.budgets || {});
      if (!persisted || typeof persisted !== "object") {
        throw new Error("Agent budget policies did not persist");
      }
      this.onAgentBudgetsChanged?.();
      await this.onLocalControlChanged?.();
      return { action: "agent_budgets.set", persisted: true };
    }
    if (payload.type === "local_control.agent_defaults.set") {
      const next = setAgentDefaults(readConfig(), payload, {
        ...(this.stateDir ? { stateDir: this.stateDir } : {}),
        deviceId: this.deviceId,
      });
      writeConfig(next);
      const snapshot = agentDefaultsSnapshotFromConfig(readConfig());
      await this.onLocalControlChanged?.();
      return { action: "agent_defaults.set", persisted: true, agentDefaults: snapshot };
    }
    if (payload.type === "local_control.session_lifecycle.set") {
      const next = setAgentSessionLifecycle(readConfig(), payload);
      writeConfig(next);
      const snapshot = agentSessionLifecycleSnapshotFromConfig(readConfig());
      await this.onLocalControlChanged?.();
      return { action: "session_lifecycle.set", persisted: true, sessionLifecycle: snapshot };
    }
    if (payload.type === "local_control.claude_runtime.set") {
      const next = setClaudeRuntime(readConfig(), payload);
      writeConfig(next);
      const snapshot = claudeRuntimeSnapshotFromConfig(readConfig());
      await this.onLocalControlChanged?.();
      return { action: "claude_runtime.set", persisted: true, claudeRuntime: snapshot };
    }
    throw new Error(`unsupported local-control command: ${String(payload.type || "")}`);
  }

  async handleLocalControlEventWithResult(payload) {
    const operationId = String(payload.operation_id || "").trim();
    try {
      const details = await this.handleLocalControlEvent(payload);
      if (!operationId) return details;
      await this.relayClient.send("local_control.result", {
        operation_id: operationId,
        target_device_id: this.deviceId,
        command_type: String(payload.type || ""),
        state: details?.persisted === false ? "failed" : "succeeded",
        persisted: details?.persisted === true,
        ...(details?.error ? { error: String(details.error).slice(0, 512) } : {}),
        ...(details?.action?.startsWith("updates.") ? {
          http_status: details.http_status,
          updates: details.updates,
          ...(details.accepted ? { accepted: true } : {}),
          ...(details.reason ? { reason: details.reason } : {}),
          ...(details.activity_reason ? { activity_reason: details.activity_reason } : {}),
          ...(details.active_blockers ? { active_blockers: details.active_blockers } : {}),
        } : {}),
      });
      return details;
    } catch (error) {
      if (operationId) {
        try {
          await this.relayClient.send("local_control.result", {
            operation_id: operationId,
            target_device_id: this.deviceId,
            command_type: String(payload.type || ""),
            state: "failed",
            persisted: false,
            error: String(error?.message || error).slice(0, 512),
          });
        } catch (sendError) {
          console.error(`[local-control] failed to report result: ${sendError.message || String(sendError)}`);
        }
      }
      throw error;
    }
  }

  async startSession(payload) {
    const sessionId = payload.sessionId || `session-${Date.now()}`;
    if (this.sessions.has(sessionId)) return;

    const cwd = payload.cwd || process.cwd();
    const command = payload.command || "bash";
    const args = payload.args || [];
    const agent = payload.agent || (command === "claude" || command === "codex" ? command : "terminal");
    const adapter = this.createAdapterFn({ agent, command, args, cwd, sessionId });
    const executorKind = this.defaultExecutor;
    const executor = this.createExecutorFn(executorKind);

    const session = {
      id: sessionId,
      agent,
      cwd,
      status: "starting",
      adapter,
      executor,
      createdAt: new Date().toISOString(),
    };
    session.exitPromise = new Promise((resolve) => {
      session.resolveExit = resolve;
    });
    this.sessions.set(sessionId, session);

    const send = (type, extra = {}) => {
      this.relayClient.send(type, {
        sessionId,
        ...extra,
      }).catch((error) => {
        console.error(`[relay] ${error.message}`);
      });
    };
    let resolvedProvider = null;
    let providerSource = "";
    // The provider's own conversation id, learned from the adapter's
    // `agent.session_id` frame (claude emits one on SDK init). Declared here,
    // above the reporter, because the reporter's getter closes over it.
    let nativeSessionId = "";
    const runtimeReporter = createRuntimeEventReporter({
      sessionId,
      agentType: agent,
      nativeSessionId: () => nativeSessionId,
      title: payload.title || `${agent} session`,
      deviceName: payload.deviceName || "",
      telemetryQueue: this.telemetry?.queue,
      telemetryUploader: this.telemetry?.uploader,
      telemetryContext: () => ({
        providerSource,
        providerType: resolvedProvider?.type,
        provider: resolvedProvider?.name,
        model: payload.model || resolvedProvider?.model,
        deviceId: this.deviceId,
        conversationId: payload.conversationId || sessionId,
        runId: payload.runId || sessionId,
        bundleOrigin: String(payload.runId || "").startsWith("acr_")
          ? "collaboration_run"
          : "direct_wrapper",
        trainingEligible: false,
        controlOrigin: "app_remote",
      }),
    });
    const report = (type, extra = {}) => {
      if (type !== "session.started" && type !== "session.exited" && type !== "session.error" && type !== "agent.event") {
        return Promise.resolve();
      }
      return runtimeReporter.report(type, extra);
    };

    const cleanupSession = () => {
      if (typeof session.stopSessionHeartbeat === "function") {
        session.stopSessionHeartbeat();
        session.stopSessionHeartbeat = null;
      }
      if (typeof session.stopApprovalPolling === "function") {
        session.stopApprovalPolling();
        session.stopApprovalPolling = null;
      }
      if (session.scanTimer) {
        clearInterval(session.scanTimer);
        session.scanTimer = null;
      }
      if (!session.cleanedUp && typeof adapter.cleanup === "function") {
        session.cleanedUp = true;
        adapter.cleanup();
      }
      if (session.originrouterCodingProxy) {
        session.originrouterCodingProxy.stop().catch(() => {});
        session.originrouterCodingProxy = null;
      }
    };

    const finalizeSession = async ({ code, signal }) => {
      if (session.finalized) return session.exitPromise;
      session.finalized = true;
      session.status = "exited";
      cleanupSession();
      try {
        patchSessionExit({
          sessionId,
          status: "exited",
          code,
          signal,
          exitedAt: new Date().toISOString(),
        });
      } catch (error) {
        console.error(`[session-log] ${error.message}`);
      }
      try {
        this.agentCatalog?.finishSession(sessionId, {
          status: code === 0 && !signal ? "completed" : "stopped",
          exitCode: code,
          exitSignal: signal,
          exitedAt: new Date().toISOString(),
        });
      } catch (error) {
        console.error(`[agent-catalog] ${error.message}`);
      }
      send("session.exited", { code, signal });
      this.sessions.delete(sessionId);
      try {
        await report("session.exited", { code, signal });
      } finally {
        session.resolveExit?.();
      }
    };
    session.finalize = finalizeSession;

    try {
      // Provider resolution goes through the same entry point as localAgentSession.
      // `payload.provider` is the forward-looking remote-supplied override; falls
      // back to currentProvider[agent] when absent. PROVIDER_UNSUPPORTED is a
      // hard error — we surface it as session.error and refuse to launch, never
      // silently fall back to legacy config.claude.
      //
      // Stage 4: when the daemon has a ProxyManager, take a fresh snapshot of
      // the proxy state and pass it in. If the proxy is running for the
      // target openai-compatible provider, buildAgentProviderEnv routes through
      // it instead of throwing.
      let providerResult;
      const currentConfig = readConfig();
      let claudeContextEnv = null;
      try {
        const proxySnapshot = this.proxyManager
          ? await this.proxyManager.status()
          : null;
        providerResult = await this.buildAgentProviderEnvFn(agent, currentConfig, {
          provider: payload.provider,
          // The session id rides along as the route credential, so the gateway
          // in front of the agent can apply this session's model override. The
          // PTY runtime asks for the same alias every transport does; without
          // the credential the gateway cannot tell which session a request
          // belongs to, and the override never reaches it.
          sessionId,
          proxyStatus: staticProxyStatusFn(proxySnapshot),
        });
        const stateDir = ensureStateDir();
        const effortCatalogue = (agent === "claude" || agent === "codex")
          && providerResult.source === "originrouter-coding"
          ? await loadEffortCatalogue({ stateDir }).catch(() => [])
          : [];
        const protectedResult = await protectOriginrouterCodingEnv(agent, providerResult, {
          stateDir,
          runId: payload.runId,
          // Same reason: the proxy resolves the alias against this session's
          // own override.
          sessionId,
          effortCatalogue,
        });
        providerResult = protectedResult.providerResult;
        session.originrouterCodingProxy = protectedResult.proxy;
        if (agent === "claude") {
          claudeContextEnv = resolveClaudeContextEnv({
            config: currentConfig,
            providerResult,
            catalogue: effortCatalogue,
          });
        }
      } catch (providerErr) {
        if (providerErr.code === "PROVIDER_UNSUPPORTED") {
          send("session.error", { message: providerErr.message });
          throw providerErr;
        }
        throw providerErr;
      }
      const providerEnv = {
        ...providerResult.env,
        ...(claudeContextEnv || {}),
      };
      resolvedProvider = providerResult.provider;
      providerSource = providerResult.source;
      if (typeof adapter.setRoutedModel === "function") {
        adapter.setRoutedModel(providerEnv.OPENAI_MODEL);
      }
      if (typeof adapter.setClaudeContextEnv === "function" && claudeContextEnv) {
        adapter.setClaudeContextEnv(claudeContextEnv);
      }
      // Must precede beforeStart(): the Claude adapter writes its --settings
      // file there, and that file carries the transport override that keeps a
      // stale ~/.claude/settings.json from replacing the resolved route.
      if (typeof adapter.setSettingsOverride === "function") {
        adapter.setSettingsOverride(buildClaudeSettingsOverride(providerResult, {
          contextEnv: claudeContextEnv,
        }));
      }

      // Runs after provider resolution so the adapter has the resolved route
      // before it writes any launch-time file, and so the child sees the
      // routed env rather than the daemon's own.
      if (typeof adapter.beforeStart === "function") {
        await adapter.beforeStart({
          cwd,
          env: { ...process.env, ...providerEnv },
          sessionId,
          relayClient: this.relayClient,
          send,
        });
      }

      const launch = adapter.buildLaunch();
      const metadata = adapter.describe();

      const started = await executor.start({
        command: launch.command,
        args: launch.args,
        cwd,
        env: { ...process.env, ...providerEnv, ...launch.env },
        cols: payload.cols,
        rows: payload.rows,
        onOutput: (data) => {
          send("terminal.output", { data });
          for (const event of adapter.handleOutput(data)) {
            // Claude announces its id as `agent.session_id` (SDK init); the
            // codex JSONL scanner announces it as `agent.session.start`
            // (`session_meta`). Both are the provider's own conversation id.
            if (
              (event.type === "agent.session_id" || event.type === "agent.session.start")
              && event.sessionId
            ) {
              nativeSessionId = String(event.sessionId).slice(0, 191);
            }
            this.auditStore?.appendEvent({ sessionId, cwd, agent, runId: payload.runId || sessionId }, event);
            this.agentCatalog?.recordEvent(sessionId, event);
            send("agent.event", { event });
            report("agent.event", { event });
          }
        },
        onExit: ({ code, signal }) => {
          void finalizeSession({ code, signal });
        },
        onError: (error) => {
          send("session.error", { message: error.message });
          report("session.error", { message: error.message });
        },
      });

      session.status = "running";
      session.pid = started.pid;
      session.executorKind = started.executor;
      session.stopApprovalPolling = this.startApprovalDecisionPollingFn({
        sessionId,
        onDecision: async (decisionPayload) => {
          const applied = this.handleEvent(decisionPayload);
          if (applied !== false) {
            await report("agent.event", {
              event: {
                type: "agent.permission.resolved",
                callId: decisionPayload.interactionId,
                decision: decisionPayload.decision,
              },
            });
          }
          return applied;
        },
      });
      send("session.started", {
        command: launch.command,
        args: launch.args,
        cwd,
        agent,
        metadata,
        providerConfig: agent === "claude" ? buildProviderConfigEvent(resolvedProvider, providerSource) : undefined,
        executor: started.executor,
        pid: started.pid,
        tmuxSession: started.tmuxSession,
      });
      report("session.started", {
        executor: started.executor,
        pid: started.pid,
      });
      session.stopSessionHeartbeat = startAgentSessionHeartbeat({ sessionId });

      try {
        appendSessionStart({
          sessionId,
          deviceId: this.deviceId,
          agent,
          command: launch.command,
          args: launch.args,
          cwd,
          pid: started.pid,
          executor: started.executor,
          runtime: undefined,
          startedBy: payload.startedBy || "remote",
          startedAt: new Date().toISOString(),
          status: "running",
        });
      } catch (error) {
        console.error(`[session-log] ${error.message}`);
      }
      try {
        this.agentCatalog?.upsertSession({
          sessionId,
          conversationId: payload.conversationId || sessionId,
          runId: payload.runId || sessionId,
          deviceId: this.deviceId,
          agent,
          title: payload.title || `${agent} session`,
          cwd,
          pid: started.pid,
          runtime: metadata?.runtime,
          provider: resolvedProvider?.name,
          model: payload.model || resolvedProvider?.model,
          permissionProfile: payload.permissionProfile || "manual",
          startedBy: payload.startedBy || "remote",
          startedAt: session.createdAt,
          status: "running",
        });
      } catch (error) {
        console.error(`[agent-catalog] ${error.message}`);
      }

      if (typeof adapter.scanStructuredEvents === "function") {
        session.scanTimer = setInterval(() => {
          for (const event of adapter.scanStructuredEvents()) {
            this.auditStore?.appendEvent({ sessionId, cwd, agent, runId: payload.runId || sessionId }, event);
            this.agentCatalog?.recordEvent(sessionId, event);
            send("agent.event", { event });
            report("agent.event", { event });
          }
        }, 1000);
      }
    } catch (error) {
      session.status = "error";
      try {
        this.agentCatalog?.finishSession(sessionId, {
          status: "failed",
          exitedAt: new Date().toISOString(),
        });
      } catch {}
      cleanupSession();
      send("session.error", { message: error.message });
      report("session.error", { message: error.message }).finally(() => {
        session.resolveExit?.();
      });
      this.sessions.delete(sessionId);
    }
  }

  async shutdown(signal = "SIGTERM") {
    for (const controller of this.activeRemoteRequests.values()) {
      try { controller.abort(); } catch {}
    }
    this.activeRemoteRequests.clear();

    const exits = [];
    const sessions = [...this.sessions.values()];
    for (const session of sessions) {
      exits.push(session.exitPromise);
      try {
        session.executor.stop();
      } catch {
        session.resolveExit?.();
      }
    }
    if (exits.length === 0) return;
    await Promise.race([
      Promise.allSettled(exits),
      new Promise((resolve) => setTimeout(resolve, 1500)),
    ]);
    for (const session of sessions) {
      if (session.finalized) continue;
      await Promise.race([
        session.finalize({ code: null, signal }),
        new Promise((resolve) => setTimeout(resolve, 1500)),
      ]);
    }
  }

  async replyToWorkspaceRequest(request, type, result) {
    const payload = { requestId: String(request.requestId || "").slice(0, 96), ...result };
    const delivery = this.relayClient.replyToWorkspaceRequest
      ? await this.relayClient.replyToWorkspaceRequest(request, type, payload)
      : await this.relayClient.send(type, payload);
    const receipt = delivery?.data || delivery;
    if (receipt?.accepted === false) {
      console.error(`[agent-workspace] ${type} delivery failed: ${receipt.reason || "relay_rejected"}`);
    }
  }

  handleEvent(payload) {
    if (payload.type === "remote_environments.request") {
      const requestId = String(payload.requestId || "").slice(0, 96);
      if (!requestId) return false;
      Promise.resolve().then(() => {
        if (!this.remoteEnvironmentService) throw Object.assign(new Error("remote environments are unavailable"), {code:"REMOTE_ENV_UNAVAILABLE"});
        return this.remoteEnvironmentService.handle(String(payload.action || ""), payload.body || {});
      }).then((result) => this.relayClient.send("remote_environments.result", {requestId, ...result}))
        .catch((error) => this.relayClient.send("remote_environments.result", {
          requestId, error:error.message || "remote environment request failed",
          reason:String(error.code || "remote_env_request_failed").toLowerCase(),
        })).catch(() => {});
      return true;
    }
    if (payload.type === "scheduled_tasks.request") {
      const requestId = String(payload.requestId || "").slice(0, 96);
      if (!requestId) return false;
      Promise.resolve().then(() => {
        if (!this.scheduledTaskScheduler) throw Object.assign(new Error("scheduled tasks are unavailable"), { code:"SCHEDULED_TASKS_UNAVAILABLE" });
        return this.scheduledTaskScheduler.handle(String(payload.action || ""), payload.body || {});
      }).then((result) => this.relayClient.send("scheduled_tasks.result", { requestId, ...result }))
        .catch((error) => this.relayClient.send("scheduled_tasks.result", {
          requestId, error:error.message || "scheduled task request failed",
          reason:String(error.code || "scheduled_task_request_failed").toLowerCase(),
        })).catch((error) => console.error(`[scheduled-tasks] ${error.message}`));
      return true;
    }
    if (payload.type === "runtime_tasks.request") {
      // The cards hold the messages a user wants sent to their Agents, so
      // they travel only inside the E2EE envelope (see
      // PROTECTED_DEVICE_MESSAGE_TYPES), like the approval policy calls.
      const requestId = String(payload.requestId || "").slice(0, 96);
      if (!requestId) return false;
      Promise.resolve().then(() => {
        if (!this.runtimeTaskStore) {
          throw Object.assign(new Error("runtime tasks are unavailable"), { code: "RUNTIME_TASKS_UNAVAILABLE" });
        }
        return this.runtimeTaskStore.handle(String(payload.action || ""), payload.body || {}, {
          onChanged: (snapshot) => this.runtimeSupervisor?.onConfigUpdated(snapshot),
        });
      }).then((result) => this.relayClient.send("runtime_tasks.result", {
        requestId,
        ...result,
      })).catch((error) => this.relayClient.send("runtime_tasks.result", {
        requestId,
        error: error.message || "runtime task request failed",
        reason: String(error.code || "runtime_task_request_failed").toLowerCase(),
        ...(Number.isInteger(error.revision) ? { revision: error.revision } : {}),
      })).catch((error) => {
        console.error(`[runtime-tasks] ${error.message}`);
      });
      return true;
    }
    if (payload.type?.startsWith("approval.policy.")) {
      const requestId = String(payload.requestId || "").slice(0, 96);
      if (!requestId) return false;
      const respond = (type, body) => this.relayClient.send(type, {
        requestId,
        ...body,
      }).catch((error) => {
        console.error(`[approval-policy] ${error.message}`);
      });
      if (payload.type === "approval.policy.capabilities") {
        respond("approval.policy.capabilities.result", approvalPolicyCapabilities());
        return true;
      }
      if (payload.type === "approval.policy.validate") {
        Promise.resolve().then(() => validateApprovalPolicy(payload.policy))
          .then((result) => respond("approval.policy.validate.result", result))
          .catch((error) => respond("approval.policy.validate.result", {
            error: error.message || "approval policy validation failed",
            reason: error.code || "approval_policy_validation_failed",
          }));
        return true;
      }
      if (payload.type === "approval.policy.simulate") {
        Promise.resolve().then(() => evaluateApprovalRequest(
          payload.request,
          payload.policy,
          {
            workspace: payload.workspace || process.cwd(),
            stateDir: ensureStateDir(),
          },
        )).then((result) => respond("approval.policy.simulate.result", {
          effect: result.effect,
          policy_id: result.policyId,
          revision: result.revision,
          declarations: result.declarations,
          decisions: result.decisions.map((decision) => ({
            action: decision.atom.action,
            risk: decision.atom.risk,
            confidence: decision.atom.confidence,
            effect: decision.effect,
            matched_rules: decision.matchedRules,
            fallback: decision.fallback,
            resource_kind: decision.atom.resource?.kind || null,
          })),
        })).catch((error) => respond("approval.policy.simulate.result", {
          error: error.message || "approval policy simulation failed",
          reason: error.code || "approval_policy_simulation_failed",
        }));
        return true;
      }
      if (payload.type === "approval.policy.revisions") {
        Promise.resolve().then(() => listApprovalPolicyRevisions(
          payload.policyId,
          { stateDir: ensureStateDir() },
        )).then((revisions) => respond("approval.policy.revisions.result", {
          revisions,
        })).catch((error) => respond("approval.policy.revisions.result", {
          error: error.message || "approval policy revision list failed",
          reason: error.code || "approval_policy_revision_list_failed",
        }));
        return true;
      }
      if (payload.type === "approval.policy.rollback") {
        Promise.resolve().then(() => rollbackApprovalPolicy(
          payload.policyId,
          payload.revision,
          {
            stateDir: ensureStateDir(),
            expectedRevision: payload.expectedRevision || null,
          },
        )).then((restored) => respond("approval.policy.rollback.result", {
          policy: restored.summary,
        })).catch((error) => respond("approval.policy.rollback.result", {
          error: error.message || "approval policy rollback failed",
          reason: error.code || "approval_policy_rollback_failed",
        }));
        return true;
      }
      return false;
    }
    if (payload.type === "agent.workspace.list") {
      isForeignRelayFrame(payload, this.deviceId);
      const requestId = String(payload.requestId || "").slice(0, 96);
      if (!requestId || !this.agentCatalog) return false;
      Promise.resolve().then(async () => {
        const workspaces = this.agentCatalog.listWorkspaces({
          search: payload.search || "",
          deviceId: this.deviceId,
          limit: payload.limit,
        }).map((workspace) => {
          let readiness = null;
          try {
            readiness = assessRegisteredWorkspaceForUnattended(workspace, {
              catalog: this.agentCatalog,
              deviceId: this.deviceId,
            });
          } catch (error) {
            readiness = {
              status: "blocked",
              remote_eligible: false,
              code: error?.code || "WORKSPACE_UNATTENDED_UNAVAILABLE",
              summary: error?.message || "The workspace is not available for unattended execution.",
              action: null,
            };
          }
          return {
            ...workspace,
            unattended_execution: readiness,
          };
        });
        return {
          workspaces,
          launchCapabilities: await this.managedAgentSupervisor?.launchCapabilities?.(),
        };
      }).catch((error) => ({
        error: error.message || "workspace list failed",
        reason: error.code || "workspace_list_failed",
      })).then((result) => this.replyToWorkspaceRequest(payload, "agent.workspace.list.result", result))
        .catch((error) => {
          console.error(`[agent-workspace] ${error.message}`);
        });
      return true;
    }
    if (payload.type === "agent.workspace.browse") {
      // The relay's envelope decided this frame was delivered here; the
      // payload's own `targetDeviceId` is the sender restating it, and it is
      // absent from every frame the App sends. A peer name still gets a log
      // line — it means a sender or routing bug, and without it those look
      // exactly like a device that simply never answers.
      //
      // Logged but not acted on: these are replies to a request someone is
      // holding a pending promise for, so staying quiet turns a sender bug
      // into the 30-second timeout this whole path was rewritten to avoid.
      isForeignRelayFrame(payload, this.deviceId);
      const requestId = String(payload.requestId || "").slice(0, 96);
      if (!requestId || !this.agentCatalog) return false;
      Promise.resolve().then(() => {
        return browseAgentWorkspaces({
          path: payload.path,
          query: payload.query,
          limit: payload.limit,
          catalog: this.agentCatalog,
          deviceId: this.deviceId,
          remote: true,
        });
      }).catch((error) => ({
        error: error.message || "workspace browse failed",
        reason: error.code || "workspace_browse_failed",
      })).then((result) => this.replyToWorkspaceRequest(payload, "agent.workspace.page", result))
        .catch((error) => {
          console.error(`[agent-workspace] ${error.message}`);
        });
      return true;
    }
    if (payload.type === "agent.workspace.trust") {
      // As with browse: a foreign `targetDeviceId` is worth a trace, but the
      // caller is waiting on this answer, so answer it.
      isForeignRelayFrame(payload, this.deviceId);
      const requestId = String(payload.requestId || "").slice(0, 96);
      if (!requestId || !this.agentCatalog) return false;
      Promise.resolve().then(async () => {
        const requested = String(payload.path || "").trim();
        if (!requested) {
          const error = new Error("workspace path is required");
          error.code = "WORKSPACE_NOT_FOUND";
          throw error;
        }
        const context = { catalog: this.agentCatalog, deviceId: this.deviceId };
        const path = resolve(expandWorkspaceBrowsePath(requested));
        let registered = requireRegisteredOrSafeWorkspacePath(path, context);
        let canonical;
        try {
          canonical = await realpath(path);
        } catch (error) {
          if (error.code === "ENOENT") error.code = "WORKSPACE_NOT_FOUND";
          throw error;
        }
        if (canonical !== path) registered = requireRegisteredOrSafeWorkspacePath(canonical, context);
        const workspace = registered?.trusted ? registered
          : this.agentCatalog.trustWorkspace(canonical, { deviceId: this.deviceId });
        return { workspace: {
          ...workspace,
          unattended_execution: assessRegisteredWorkspaceForUnattended(workspace, {
            catalog: this.agentCatalog,
            deviceId: this.deviceId,
          }),
        } };
      }).catch((error) => ({
        error: error.message || "workspace trust failed",
        reason: error.code || "workspace_trust_failed",
      })).then((result) => this.replyToWorkspaceRequest(payload, "agent.workspace.trust.result", result))
        .catch((error) => {
          console.error(`[agent-workspace] ${error.message}`);
        });
      return true;
    }
    if (payload.type === "agent.launch.request") {
      isForeignRelayFrame(payload, this.deviceId);
      const requestId = String(payload.requestId || "").slice(0, 96);
      const launchId = String(payload.launchId || payload.launch_id || "").slice(0, 96);
      const sessionId = String(payload.sessionId || payload.session_id || "").slice(0, 64);
      const replyLaunchResult = (body) => {
        if (!requestId) return Promise.resolve();
        const replySessionId = payload.__originrouterE2eeSessionId;
        return this.relayClient.send("agent.launch.result", {
          requestId,
          ...(launchId ? { launchId } : {}),
          ...(sessionId ? { sessionId } : {}),
          ...body,
          ...(replySessionId ? { targetDeviceId: payload.__originrouterSourceDeviceId } : {}),
        }, replySessionId ? { replySessionId } : undefined).catch((sendError) => {
          console.error(`[agent-launch] reply failed: ${sendError.message}`);
        });
      };
      if (!this.managedAgentSupervisor) {
        if (!requestId) return false;
        replyLaunchResult({
          accepted: false,
          code: "MANAGED_LAUNCH_UNAVAILABLE",
          reason: "MANAGED_LAUNCH_UNAVAILABLE",
          error: "Remote Agent launch is not enabled on this device.",
        });
        return true;
      }
      Promise.resolve()
        .then(() => this.checkRemoteAgentResume?.(payload))
        .then(() => this.managedAgentSupervisor.start(payload))
        .then((launched) => replyLaunchResult({
          ...launched,
          accepted: true,
        }))
        .catch((error) => {
          const code = String(error?.code || "LAUNCH_FAILED");
          const message = String(error?.message || "Agent launch failed.");
          console.error(`[agent-launch] ${code}: ${message}`);
          return replyLaunchResult({
            accepted: false,
            code,
            reason: code,
            error: message,
          });
        });
      return true;
    }
    if (payload.type === "session.start") {
      this.startSession(payload);
      return;
    }

    // Stage 9.2: worker-side remote coding routing. These events do not
    // carry a sessionId and are routed by requestId to a per-request
    // fetch to the worker's local proxy.
    if (payload.type === "remote.coding.request") {
      this.handleRemoteCodingEvent(payload);
      return;
    }
    if (payload.type === "remote.coding.request.cancel") {
      this.cancelRemoteCodingRequest(payload.requestId);
      return;
    }

    if (payload.type === "agent.audit.request") {
      const sessionId = String(payload.sessionId || "").slice(0, 64);
      const requestId = String(payload.requestId || "").slice(0, 96);
      const category = ["approval", "change"].includes(payload.category)
        ? payload.category
        : "";
      if (!sessionId || !requestId || !this.auditStore) return false;
      const page = this.auditStore.list(sessionId, {
        category,
        beforeCursor: payload.beforeCursor,
        limit: payload.limit,
      });
      this.relayClient.send("agent.audit.page", {
        sessionId,
        requestId,
        category,
        ...page,
      }).catch((error) => {
        console.error(`[audit] ${error.message}`);
      });
      return true;
    }

    if (payload.type === "agent.inquiry.request") {
      const sessionId = String(payload.sessionId || "").slice(0, 64);
      const requestId = String(payload.requestId || "").slice(0, 96);
      if (!sessionId || !requestId || !this.auditStore) return false;
      Promise.resolve().then(async () => {
        let queryPlan = null;
        try {
          queryPlan = await this.auditQueryPlanner.plan({
            queryId: payload.query_id,
            domain: payload.domain,
            query: payload.query,
            telemetryContext: {
              runId: payload.runId || payload.run_id,
              sessionId,
            },
          });
        } catch {}
        const evidenceBundle = buildAuditEvidenceBundle({
          auditStore: this.auditStore,
          sessionId,
          request: {
            protocol_version: payload.protocol_version,
            query_id: payload.query_id,
            domain: payload.domain,
            query: payload.query,
            scope: payload.scope,
            top_k: payload.top_k,
            token_budget: payload.token_budget,
            query_plan: queryPlan,
          },
        });
        this.enqueueAiTelemetryFact({
          type: "audit.evidence.answered",
          provider: "originrouter",
          payload: {
            success: true,
            task_kind: "evidence_qa",
            evidence_ref_count: evidenceBundle.evidence?.length || 0,
            status: evidenceBundle.abstained ? "abstained" : "answered",
            metadata: { mode: payload.domain },
          },
        }, {
          runId: payload.runId || payload.run_id,
          sessionId,
          idempotencyKey: `ai:${payload.runId || payload.run_id}:${sessionId}:audit.evidence.answered:${payload.query_id || requestId}`,
        });
        return this.relayClient.send("agent.inquiry.page", {
          sessionId,
          requestId,
          domain: evidenceBundle.domain,
          queryId: evidenceBundle.query_id,
          evidenceBundle,
        });
      }).catch((error) => this.relayClient.send("agent.inquiry.page", {
          sessionId,
          requestId,
          domain: String(payload.domain || ""),
          queryId: String(payload.query_id || ""),
          error: error.code || error.message || "invalid_inquiry_request",
        })).catch((sendError) => {
          console.error(`[inquiry] ${sendError.message}`);
        });
      return true;
    }

    if (typeof payload.type === "string" && payload.type.startsWith("local_control.")) {
      if (payload.type === "local_control.result") return false;
      this.handleLocalControlEventWithResult(payload).catch((error) => {
        console.error(`[local-control] ${error.message || String(error)}`);
      });
      return true;
    }

    const session = this.sessions.get(payload.sessionId);
    if (!session) return false;

    if (payload.type === "terminal.input") {
      session.executor.write(payload.data || "");
    }

    if (payload.type === "terminal.resize") {
      session.executor.resize(payload.cols, payload.rows);
    }

    if (payload.type === "terminal.interrupt") {
      session.executor.interrupt();
    }

    if (payload.type === "agent.permission.resolve") {
      if (typeof session.adapter.resolvePermission === "function") {
        return session.adapter.resolvePermission(payload);
      } else if (payload.data) {
        session.executor.write(payload.data);
        return true;
      }
      return false;
    }

    if (payload.type === "session.stop") {
      if (session.scanTimer) {
        clearInterval(session.scanTimer);
        session.scanTimer = null;
      }
      if (typeof session.stopApprovalPolling === "function") {
        session.stopApprovalPolling();
        session.stopApprovalPolling = null;
      }
      if (!session.cleanedUp && typeof session.adapter.cleanup === "function") {
        session.cleanedUp = true;
        session.adapter.cleanup();
      }
      session.executor.stop();
      return true;
    }
    return true;
  }
}
