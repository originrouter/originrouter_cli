import { readFileSync as readAttachmentFile } from "node:fs";
import { attachmentRefForClient } from "../attachments/sessionAttachmentStore.js";
import { materializeIncomingAttachments, validateIncomingAttachmentRefs } from "../attachments/ossAttachmentTransfer.js";
import { initialAttachmentDraftKey } from "../local/localAttachmentRoutes.js";
import { permissionStateForResume, resolvePersistedPermissionConfiguration } from "../runtime/agentAutonomyConfiguration.js";
import { agentDefaultsFromConfig } from "../runtime/agentDefaults.js";
import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureStateDir, readConfig } from "../persistence/state.js";
import { prepareManagedLaunchProvider } from "../config/managedAgentProvider.js";
import { buildAgentProviderEnv } from "../config/claudeConfig.js";
import { routeProviderForRead } from "../config/routes.js";
import { readLocalProxySnapshot } from "../proxy/snapshot.js";
import {
  findPriorConversationSessionModel,
  getSessionModel,
  modelTransportForRoute,
  validatePriorSessionModel,
} from "../proxy/sessionModels.js";
import { isCollaborationSessionPayload } from "../runtime/agentSessionKind.js";
import { isCodexAppServerAvailable } from "../adapters/codex/appServerClient.js";
import { detectClaudeAgentSdkAvailability, detectCliAvailability } from "../utils/detect.js";
import { normalizeAgentEffort } from "../runtime/agentEffort.js";
import { agyManagedCommand } from '../adapters/agy/nativeLaunch.js';
import { findLiveAgySession } from '../adapters/agy/conversationLog.js';
import { agyProcessAlive } from '../adapters/agy/processIdentity.js';
import { findLiveClaudeSession } from '../local/claudeLiveSessions.js';
import { liveThreadLockHolder, threadLocksDir } from '../local/threadLock.js';
import {
  deployApprovalPolicyBundle,
  readApprovalPolicy,
} from "../runtime/approvalPolicyStore.js";
import {
  aiReviewPolicyFromPayload,
  encodeAiReviewPolicyEnvironment,
} from "../runtime/aiReviewPolicy.js";
import {
  assessRegisteredWorkspaceForUnattended,
  requireRemoteWorkspacePathPreflight,
} from "../runtime/unattendedWorkspaceReadiness.js";

const AGENTS = new Set(["claude", "codex", "agy"]);
const PERMISSION_PROFILES = new Set([
  "manual",
  "guarded",
  "ai_review",
  "custom",
  "unrestricted",
]);

function safeText(value, maxLength) {
  return String(value ?? "").trim().slice(0, maxLength);
}

function launchError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

export class ManagedAgentSupervisor {
  constructor({
    catalog,
    deviceId,
    deviceName = "",
    relayUrl,
    registry = null,
    attachmentTransfers = null,
    reportLaunchingFn = null,
    agentBudgetStore = null,
    spawnFn = spawn,
    findLiveConversationHolderFn = null,
    nodePath = process.execPath,
    binPath = fileURLToPath(new URL("../../bin/originrouter.js", import.meta.url)),
    fdaGranted = undefined,
  }) {
    this.catalog = catalog;
    this.deviceId = deviceId;
    this.deviceName = deviceName;
    this.relayUrl = relayUrl;
    this.registry = registry;
    this.attachmentTransfers = attachmentTransfers;
    this.reportLaunchingFn = reportLaunchingFn;
    this.agentBudgetStore = agentBudgetStore;
    this.spawnFn = spawnFn;
    this.findLiveConversationHolderFn = findLiveConversationHolderFn;
    this.nodePath = nodePath;
    this.binPath = binPath;
    this.fdaGranted = fdaGranted;
    this.launches = new Map();
    this.pendingLaunches = new Map();
    this.capabilityRead = null;
    this.capabilityReadExpiresAt = 0;
  }

  _findLiveConversationHolder({ conversationId = "", agentType = "", nativeSessionId = "" } = {}) {
    if (typeof this.findLiveConversationHolderFn === "function") {
      return this.findLiveConversationHolderFn({ conversationId, agentType, nativeSessionId });
    }
    const registryHolder = this.registry?.findActiveSessionByConversation?.({
      conversationId,
      agentType,
      nativeSessionId,
    });
    if (registryHolder) return registryHolder;
    const nativeId = safeText(nativeSessionId, 191);
    if (!nativeId) return null;
    try {
      const lockDir = threadLocksDir(this.catalog?.stateDir || ensureStateDir());
      const lockHolder = liveThreadLockHolder(nativeId, {
        dir: lockDir,
        ...(agentType === "agy" ? { isAlive: agyProcessAlive } : {}),
      });
      if (lockHolder) return lockHolder;
    } catch {}
    try {
      if (agentType === "claude") {
        const claudeHolder = findLiveClaudeSession(nativeId);
        if (claudeHolder) return claudeHolder;
      } else if (agentType === "agy") {
        const agyHolder = findLiveAgySession(nativeId);
        if (agyHolder) return agyHolder;
      }
    } catch {}
    return null;
  }

  launchCapabilities() {
    if (this.capabilityRead && Date.now() < this.capabilityReadExpiresAt) {
      return this.capabilityRead;
    }
    this.capabilityReadExpiresAt = Date.now() + 15_000;
    const checks = [
      ["claude", detectClaudeAgentSdkAvailability().then((result) => result.available)],
      ["codex", isCodexAppServerAvailable({ timeoutMs: 1500 })],
      ["agy", detectCliAvailability("agy", { timeoutMs: 1500 }).then((result) => result.available)],
    ];
    this.capabilityRead = Promise.all(
      checks.map(async ([agent, available]) => (await available.catch(() => false)) ? agent : null),
    ).then((runtimes) => ({
      runtimes: runtimes.filter(Boolean),
      permissionProfiles: [...PERMISSION_PROFILES],
    }));
    return this.capabilityRead;
  }

  async start(payload = {}) {
    const launchId = safeText(payload.launchId || payload.launch_id, 96);
    const sessionId = safeText(payload.sessionId || payload.session_id, 64);
    const agent = safeText(payload.agentType || payload.agent_type, 32).toLowerCase();
    const pending = this.pendingLaunches.get(launchId);
    if (pending) {
      if (pending.sessionId !== sessionId || pending.agent !== agent) {
        throw launchError("LAUNCH_ID_CONFLICT", "This launch id is already associated with a different Agent request.");
      }
      return { ...await pending.result, duplicate: true };
    }
    const result = this.startOnce(payload, { launchId, sessionId, agent });
    this.pendingLaunches.set(launchId, { sessionId, agent, result });
    try {
      return await result;
    } finally {
      this.pendingLaunches.delete(launchId);
    }
  }

  async startOnce(payload, { launchId, sessionId, agent }) {
    let conversationId = safeText(
      payload.conversationId || payload.conversation_id || sessionId,
      96,
    );
    const runId = safeText(payload.runId || payload.run_id || sessionId, 96);
    const workspaceReference = safeText(
      payload.workspaceId || payload.workspace_id || payload.cwd,
      4096,
    );
    const initialMessage = safeText(
      payload.initialMessage || payload.initial_message,
      8192,
    );
    let permissionProfile = safeText(
      payload.permissionProfile || payload.permission_profile || "manual",
      32,
    ).toLowerCase();
    const savedConversationId = safeText(payload.resumeConversationId || payload.resume_conversation_id, 96);
    const inheritPermission = savedConversationId &&
      (payload.inheritPermission === true || payload.inherit_permission === true ||
       (!payload.permissionProfile && !payload.permission_profile));
    const savedPermission = inheritPermission
      ? permissionStateForResume(this.catalog, savedConversationId) : null;
    if (savedPermission) {
      permissionProfile = savedPermission.profile;
      payload = { ...payload, allowedScopes: savedPermission.allowedScopes || [],
        policyBundle: savedPermission.policyBundle, aiReviewPolicy: savedPermission.aiReviewPolicy,
        policyId: savedPermission.policyBundle?.id || "", policyRevision: savedPermission.policyBundle?.revision || "" };
    }
    let approvalPolicy = null;
    let aiReviewPolicy = null;
    const resumeConversationId = safeText(
      payload.resumeConversationId || payload.resume_conversation_id,
      96,
    );
    const nativeSessionId = safeText(
      payload.nativeSessionId || payload.native_session_id,
      191,
    );
    if (!launchId || !sessionId || !conversationId || !runId) {
      throw launchError("INVALID_LAUNCH_REQUEST", "Launch identifiers are required.");
    }
    if (!AGENTS.has(agent)) {
      throw launchError("UNSUPPORTED_AGENT", `Unsupported Agent: ${agent || "unknown"}`);
    }
    this.catalog.requireUndeletedIdentity?.({ conversationId: resumeConversationId || conversationId,
      sessionId, agent, nativeSessionId });
    if (agent === 'agy' && isCollaborationSessionPayload(payload)) throw launchError('UNSUPPORTED_AGENT', 'Antigravity collaboration is not supported.');
    let nativeConfig = agent === 'agy' || payload.nativeConfig === true || payload.native_config === true;
    if (nativeConfig && payload.provider) throw launchError('INVALID_PROVIDER', 'Native sessions cannot select an OriginRouter model provider.');
    const deviceBudget = this.agentBudgetStore?.status("device");
    const agentBudget = this.agentBudgetStore?.status("agent", agent);
    if (deviceBudget?.blocked || agentBudget?.blocked) {
      throw launchError(
        "AGENT_BUDGET_EXHAUSTED",
        `The ${agent} budget is exhausted on this device.`,
      );
    }
    if (!PERMISSION_PROFILES.has(permissionProfile)) {
      throw launchError(
        "INVALID_PERMISSION_PROFILE",
        `Unsupported permission profile: ${permissionProfile}`,
      );
    }
    if (permissionProfile === "custom") {
      try {
        const bundle = payload.policyBundle || payload.policy_bundle;
        const policyId = safeText(payload.policyId || payload.policy_id, 64);
        const bundledId = safeText(bundle?.id || bundle?.content?.id || "", 64);
        approvalPolicy = savedPermission?.policyBundle
          ? resolvePersistedPermissionConfiguration(savedPermission).approvalPolicy
          : (policyId === "protected" || bundledId === "protected")
            ? readApprovalPolicy("protected", { stateDir: ensureStateDir() })
          : bundle
          ? deployApprovalPolicyBundle(bundle, { stateDir: ensureStateDir() })
          : policyId
            ? readApprovalPolicy(policyId, { stateDir: ensureStateDir() })
            : null;
        const expectedRevision = safeText(
          payload.policyRevision || payload.policy_revision,
          128,
        ).replace(/^sha256:/, "");
        if (approvalPolicy && expectedRevision && approvalPolicy.revision !== expectedRevision) {
          throw launchError(
            "APPROVAL_POLICY_REVISION_NOT_FOUND",
            "The selected approval policy revision is not installed on this device.",
          );
        }
      } catch (error) {
        if (error?.code === "APPROVAL_POLICY_REVISION_NOT_FOUND") throw error;
        throw launchError(
          error?.code || "APPROVAL_POLICY_INVALID",
          error?.message || "The approval policy could not be deployed.",
        );
      }
    }
    if (permissionProfile === "ai_review") {
      const inlinePolicy = aiReviewPolicyFromPayload(payload, { required: false });
      if (inlinePolicy) {
        aiReviewPolicy = inlinePolicy;
      } else {
        const deviceDefaults = agentDefaultsFromConfig(readConfig());
        if (deviceDefaults.permissionProfile === "ai_review" && deviceDefaults.aiReviewPolicy) {
          aiReviewPolicy = deviceDefaults.aiReviewPolicy;
        } else {
          aiReviewPolicy = aiReviewPolicyFromPayload(payload, { required: true });
        }
      }
    }
    if (!workspaceReference) {
      throw launchError("WORKSPACE_REQUIRED", "A trusted workspace is required.");
    }
    // A raw path delivered from another device must be classified before any
    // catalog lookup can resolve or stat it. A workspace id is safe to look up
    // as metadata only and is checked below once its canonical path is known.
    // If an absolute path was already locally authorized in SQLite (pure
    // metadata lookup, zero filesystem syscalls), defer to
    // `assessRegisteredWorkspaceForUnattended` below so subject & access checks
    // run without falsely blocking an already-authorized protected directory.
    if (isAbsolute(workspaceReference)) {
      const registered = this.catalog?.getRegisteredWorkspaceWithoutFilesystem?.(
        workspaceReference,
        { deviceId: this.deviceId },
      );
      const preflightReadiness = assessRegisteredWorkspaceForUnattended(
        registered || { canonical_path: workspaceReference, device_id: this.deviceId },
        {
          checkAccess: false,
          catalog: this.catalog,
          deviceId: this.deviceId,
          fdaGranted: this.fdaGranted,
        },
      );
      if (!preflightReadiness.remote_eligible) {
        try {
          requireRemoteWorkspacePathPreflight(workspaceReference, {
            fdaGranted: this.fdaGranted,
          });
        } catch (error) {
          throw launchError(
            error?.code || "WORKSPACE_UNATTENDED_UNAVAILABLE",
            error?.message || "The workspace requires local authorization before remote use.",
          );
        }
      }
    }
    if (Boolean(resumeConversationId) !== Boolean(nativeSessionId)) {
      throw launchError(
        "INVALID_RESUME_REQUEST",
        "Both the OriginRouter conversation id and native Agent session id are required to resume.",
      );
    }
    const existing = this.launches.get(launchId);
    if (existing) return { ...existing, duplicate: true };
    const persisted = this.catalog?.getLaunchReceipt?.(launchId);
    if (persisted) {
      if (persisted.sessionId !== sessionId || persisted.agentType !== agent) {
        throw launchError(
          "LAUNCH_ID_CONFLICT",
          "This launch id is already associated with a different Agent request.",
        );
      }
      const launchProvider = getSessionModel(ensureStateDir(), sessionId)?.launchProvider;
      return {
        ...persisted,
        ...(persisted.accepted ? { launchStage: "process_started" } : {}),
        ...(launchProvider ? { launchProvider } : {}),
        duplicate: true,
      };
    }
    let workspace = this.catalog?.getWorkspace(workspaceReference, {
      deviceId: this.deviceId,
    });
    if (workspace?.trusted !== true) {
      const inheritedWorkspace = this.catalog?.getTrustedWorkspaceForPath?.(
        workspaceReference,
        { deviceId: this.deviceId },
      );
      if (inheritedWorkspace?.trusted === true) {
        // Materialize the selected child as its own workspace so launches and
        // history retain the real cwd while access remains inherited.
        workspace = this.catalog.trustWorkspace(
          inheritedWorkspace.canonical_path,
          { deviceId: this.deviceId },
        );
      }
    }
    if (!workspace) {
      throw launchError(
        "WORKSPACE_NOT_FOUND",
        "The requested workspace is not registered on this device.",
      );
    }
    if (!workspace.trusted) {
      throw launchError(
        "WORKSPACE_NOT_TRUSTED",
        "The requested workspace has not been trusted for remote Agent launches.",
      );
    }
    const applicability = aiReviewPolicy?.applicability;
    if (applicability &&
        ((applicability.device_id && applicability.device_id !== this.deviceId) ||
         (applicability.workspace_reference && ![workspaceReference, workspace.workspace_id, workspace.canonical_path].includes(applicability.workspace_reference)))) {
      throw launchError('AI_REVIEW_POLICY_NOT_APPLICABLE', 'The AI approval template does not apply to this device or workspace.');
    }
    // A detached collaboration cannot answer an OS privacy or credential
    // dialog. Refuse before spawn so the remote controller gets a useful,
    // recoverable error rather than a Run that appears to be frozen.
    try {
      const readiness = assessRegisteredWorkspaceForUnattended(workspace, {
        catalog: this.catalog,
        deviceId: this.deviceId,
        fdaGranted: this.fdaGranted,
      });
      if (!readiness.remote_eligible) {
        const error = new Error(`${readiness.summary} ${readiness.action}`);
        error.code = readiness.code;
        throw error;
      }
    } catch (error) {
      throw launchError(
        error?.code || "WORKSPACE_UNATTENDED_UNAVAILABLE",
        error?.message || "The workspace is not available for unattended execution.",
      );
    }
    let resumeConversation = null;
    if (resumeConversationId) {
      resumeConversation = this.catalog?.getConversation(resumeConversationId);
      if (!resumeConversation) {
        throw launchError(
          "RESUME_CONVERSATION_NOT_FOUND",
          "The requested Agent conversation is not recorded on this device.",
        );
      }
      if (resumeConversation.agent_type !== agent) {
        throw launchError(
          "RESUME_AGENT_MISMATCH",
          "The requested conversation belongs to a different Agent.",
        );
      }
      if (resumeConversation.native_session_id !== nativeSessionId) {
        throw launchError(
          "RESUME_SESSION_MISMATCH",
          "The native Agent session id does not match the local Catalog.",
        );
      }
      if (resumeConversation.workspace_id !== workspace.workspace_id) {
        throw launchError(
          "RESUME_WORKSPACE_MISMATCH",
          "The requested conversation belongs to a different workspace.",
        );
      }
      // Single-writer guard: never spawn a duplicate `--resume` process while
      // a live TUI or managed run already holds this conversation/native thread
      // on this device (otherwise two writers interleave into the same native
      // transcript file).
      const activeHolder = this._findLiveConversationHolder({
        conversationId: resumeConversationId,
        agentType: agent,
        nativeSessionId,
      });
      if (activeHolder) {
        const error = launchError(
          "CONVERSATION_ALREADY_ACTIVE",
          "This conversation is already running on this device.",
        );
        if (activeHolder.sessionId) error.activeSessionId = activeHolder.sessionId;
        throw error;
      }
      conversationId = resumeConversationId;
      const priorRuns = Array.isArray(resumeConversation.runs) ? resumeConversation.runs : [];
      const lastSuccessfulRun = priorRuns.find(
        (run) => run && run.status !== "failed" && run.status !== "starting",
      ) || priorRuns[0];
      nativeConfig ||= lastSuccessfulRun?.native_config === 1
        || priorRuns.some((run) => run?.native_config === 1 && run?.status !== "failed");
      if (nativeConfig && payload.provider) throw launchError('INVALID_PROVIDER', 'Native sessions cannot select an OriginRouter model provider.');
    }

    const command = agent === 'agy' ? agyManagedCommand(resumeConversation)
      : { claude: 'claude-sdk', codex: 'codex-app-server' }[agent];
    const args = [
      this.binPath,
      command,
      "--originrouter-session",
      sessionId,
      "--originrouter-conversation",
      conversationId,
      "--originrouter-run",
      runId,
      "--originrouter-device",
      this.deviceId,
      "--originrouter-relay",
      this.relayUrl,
      "--originrouter-autonomy",
      permissionProfile,
      "--originrouter-workspace",
      workspace.workspace_id,
    ];
    if (nativeConfig) args.push('--native-config');
    const taskId = safeText(payload.taskId || payload.task_id, 195);
    if (taskId) args.push("--originrouter-task", taskId);
    const startedBy = nativeSessionId
      ? "app-resume"
      : safeText(payload.startedBy || payload.started_by, 64) || "app-remote";
    const collaborationWorker = isCollaborationSessionPayload({
      ...payload, runId, sessionId, startedBy,
    });
    if (collaborationWorker) {
      args.push("--originrouter-session-kind", "collaboration");
    }
    if (payload.telemetryOwner === true || payload.telemetryOwner === false) {
      args.push("--originrouter-telemetry-owner", payload.telemetryOwner ? "1" : "0");
    }
    const requestedLaunchProvider = safeText(payload.launchProvider || payload.launch_provider, 191);
    if (requestedLaunchProvider && (nativeConfig || nativeSessionId)) {
      throw launchError("LAUNCH_PROVIDER_UNAVAILABLE", "The selected provider is incompatible with this launch.");
    }
    let inheritedModel = null;
    const preferredProvider = safeText(payload.provider, 191);
    const preferredModel = safeText(payload.model, 191);
    if (!nativeConfig && !preferredModel && resumeConversation) {
      const previous = findPriorConversationSessionModel(ensureStateDir(), this.catalog, {
        agent, conversationId: resumeConversation.conversation_id,
      });
      if (previous && (!preferredProvider || preferredProvider === previous.provider)) {
        const config = readConfig();
        const routes = config.routes?.[agent];
        if (previous.launchProvider) {
          try {
            const prior = prepareManagedLaunchProvider(
              config, agent, previous.provider, previous.model, readLocalProxySnapshot(),
            );
            inheritedModel = validatePriorSessionModel(prior.config, previous, {
              source: modelTransportForRoute(prior.config, agent), routes: prior.config.routes?.[agent],
            });
          } catch {
            // The model picked by the previous run may no longer be available.
          }
        } else {
          inheritedModel = validatePriorSessionModel(config, previous, {
            source: modelTransportForRoute(config, agent), routes,
          });
        }
      }
    }
    const launchProvider = (inheritedModel?.launchProvider ? inheritedModel.provider : null) || requestedLaunchProvider;
    const provider = inheritedModel?.provider || preferredProvider;
    const model = inheritedModel?.model || preferredModel;
    if (launchProvider) {
      if (provider && provider !== launchProvider) {
        throw launchError("LAUNCH_PROVIDER_UNAVAILABLE", "The selected provider is incompatible with this launch.");
      }
      const config = readConfig();
      const planned = prepareManagedLaunchProvider(config, agent, launchProvider, model, readLocalProxySnapshot());
      if (routeProviderForRead(config.providers[launchProvider])?.type === "originrouter") {
        try {
          await buildAgentProviderEnv(agent, planned.config);
        } catch (error) {
          throw launchError("LAUNCH_PROVIDER_UNAVAILABLE", error.message);
        }
      }
      args.push("--originrouter-launch-provider", launchProvider);
    }
    if (provider) args.push("--provider", provider);
    if (model) args.push("--model", model);
    // The reasoning level the run opens on. It is forwarded raw rather than
    // judged here: which levels a model takes is the session's question, not
    // the supervisor's, and the session answers it against the same cascade
    // the App drew its rows from. A word that is not a level at all is
    // dropped at this boundary, and a native session is never told one —
    // its catalogue belongs to the running official process, so there is
    // nothing a launch can pin.
    const effort = normalizeAgentEffort(payload.effort || payload.effort_level);
    if (effort && !nativeConfig && command !== 'agy') {
      args.push("--effort", effort);
    }
    const initialRefs = validateIncomingAttachmentRefs(payload.initialAttachments, {
      allowOss: Boolean(payload.__originrouterE2eeSessionId),
    });
    const launchMessageId = `launch:${sessionId}`;
    let initialAttachments = [];
    if (initialRefs.length) {
      const { store, serverClient } = this.attachmentTransfers || {};
      if (!store || !this.registry || collaborationWorker) throw new Error("attachment_launch_unavailable");
      for (const ref of initialRefs.filter(ref => ref.transport === "local")) {
        if (store.getAttachment(conversationId, ref.attachmentId)) continue;
        const draft = store.getAttachment(initialAttachmentDraftKey(sessionId), ref.attachmentId);
        if (!draft || draft.ref.sha256 !== ref.sha256 || draft.ref.size !== ref.size) {
          throw new Error("attachment_draft_unavailable");
        }
        store.stageBuffer({ ...draft.ref, conversationKey: conversationId, buffer: readAttachmentFile(draft.localPath), messageId: launchMessageId });
      }
      const staged = await materializeIncomingAttachments({
        conversationKey: conversationId, attachments: initialRefs, store, serverClient, messageId: launchMessageId,
      });
      initialAttachments = staged.map(item => attachmentRefForClient(item, { local: true }));
    } else if (initialMessage) args.push(command === 'agy' ? '--prompt-interactive' : '--prompt', initialMessage);
    const title = safeText(payload.title, 256) || resumeConversation?.title || `${agent} session`;
    if (title) args.push("--originrouter-title", title);
    if (nativeSessionId) args.push("--resume", nativeSessionId);
    if (permissionProfile === "custom") {
      if (approvalPolicy) {
        args.push("--originrouter-policy", approvalPolicy.policy.id);
      }
      const scopes = Array.isArray(payload.allowedScopes || payload.allowed_scopes)
        ? (payload.allowedScopes || payload.allowed_scopes)
            .map((item) => safeText(item, 64))
            .filter(Boolean)
        : [];
      if (!approvalPolicy && scopes.length) args.push("--originrouter-auto-allow", scopes.join(","));
    }

    const child = this.spawnFn(this.nodePath, args, {
      cwd: workspace.canonical_path,
      env: {
        ...process.env,
        ORIGINROUTER_MANAGED_AGENT: "1",
        ...(command === 'agy' ? { ORIGINROUTER_AGY_TRUSTED_CWD: workspace.canonical_path } : {}),
        ORIGINROUTER_PERMISSION_CONVERSATION_ID: savedPermission ? savedConversationId : "",
        ...(aiReviewPolicy
          ? {
              ORIGINROUTER_AI_REVIEW_POLICY_B64:
                encodeAiReviewPolicyEnvironment(aiReviewPolicy),
            }
          : {}),
      },
      detached: false,
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: true,
    });
    let stderrTail = "";
    child.stderr?.on?.("data", (chunk) => {
      const text = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk || "");
      if (!text) return;
      stderrTail = (stderrTail + text).slice(-4096);
    });
    child.stderr?.unref?.();
    await new Promise((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
    child.unref?.();
    const result = {
      launchId,
      sessionId,
      conversationId,
      runId,
      agentType: agent,
      workspaceId: workspace.workspace_id,
      workspacePath: workspace.canonical_path,
      pid: Number(child.pid) || null,
      ...(launchProvider ? { launchProvider } : {}),
      accepted: true,
      launchStage: "process_started",
      duplicate: false,
    };
    this.catalog?.upsertSession({
      sessionId,
      sessionKind: collaborationWorker ? "collaboration" : "interactive",
      conversationId,
      runId,
      agent,
      title,
      deviceId: this.deviceId,
      workspaceId: workspace.workspace_id,
      workspaceName: workspace.display_name,
      workspaceTrusted: true,
      cwd: workspace.canonical_path,
      pid: child.pid,
      runtime: command,
      nativeConfig,
      provider,
      model,
      permissionProfile,
      startedBy,
      status: "starting",
    });
    try {
      this.registry?.registerLaunching?.({
        sessionId,
        sessionKind: collaborationWorker ? "collaboration" : "interactive",
        conversationId,
        runId,
        agent,
        runtime: command,
        title,
        deviceId: this.deviceId,
        deviceName: this.deviceName,
        cwd: workspace.canonical_path,
        pid: child.pid,
        nativeSessionId,
        nativeConfig,
        permissionProfile,
        initialMessage: initialAttachments.length ? "" : initialMessage,
        isResume: Boolean(resumeConversationId),
      });
      if (initialAttachments.length) {
        this.registry.enqueueCommand(sessionId, {
          type: "agent.message", sessionId, message: initialMessage, messageId: launchMessageId, attachments: initialAttachments,
        });
        if (initialRefs.some(ref => ref.transport === "local")) {
          try { this.attachmentTransfers.store.deleteConversationAttachments(initialAttachmentDraftKey(sessionId)); }
          catch { /* The normal attachment cache policy removes an orphaned draft. */ }
        }
      }
    } catch (error) {
      if (initialAttachments.length) {
        child.kill?.();
        throw error;
      }
    }
    this.catalog?.recordLaunchReceipt?.(result);
    this.launches.set(launchId, result);
    if (!collaborationWorker && typeof this.reportLaunchingFn === "function") {
      try {
        void Promise.resolve(this.reportLaunchingFn({
          sessionId,
          agentType: agent,
          nativeSessionId,
          title,
          deviceName: this.deviceName,
          workspaceDisplayPath: workspace.display_name || workspace.canonical_path,
        })).catch(() => {});
      } catch {}
    }
    child.once("error", () => {
      this.catalog?.finishSession(sessionId, { status: "failed" });
      if (this.registry?.sessionFacts?.(sessionId)?.status === "starting") {
        try {
          this.registry.unregister(sessionId, { status: "failed" });
        } catch {}
      }
      this.launches.delete(launchId);
    });
    child.once("exit", (code, signal) => {
      const recordedRun = this.catalog
        ?.getConversation?.(conversationId)
        ?.runs?.find((item) => item.originrouter_session_id === sessionId);
      const recordedStatus = safeText(recordedRun?.status, 32);
      const activeStatuses = new Set([
        "starting",
        "running",
        "waiting_approval",
        "waiting_input",
        "waiting_device",
      ]);
      const alreadyFinalized = Boolean(recordedStatus && !activeStatuses.has(recordedStatus));
      const exitStatus = alreadyFinalized
        ? recordedStatus
        : code === 0 && !signal
          ? "completed"
          : "failed";
      const stderrSummary = stderrTail.trim();
      if (exitStatus === "failed" && stderrSummary) {
        console.error(`[managed-agent] ${agent} (${sessionId}) exited (${code ?? signal}): ${stderrSummary}`);
      }
      this.catalog?.finishSession(sessionId, {
        status: exitStatus,
        exitCode: code,
        exitSignal: signal,
        ...(alreadyFinalized && exitStatus === "stopped" ? { preserveActivityAt: true } : {}),
      });
      if (this.registry?.sessionFacts?.(sessionId)?.status === "starting") {
        if (exitStatus === "failed" && stderrSummary) {
          try {
            this.registry.appendEvent?.(sessionId, {
              type: "session.error",
              provider: agent,
              runtime: command,
              sessionId,
              message: stderrSummary.slice(0, 2048),
            });
            this.registry.appendEvent?.(sessionId, {
              type: "agent.task.failed",
              provider: agent,
              error: stderrSummary.slice(0, 2048),
            });
          } catch {}
        }
        try {
          this.registry.unregister(sessionId, { status: exitStatus });
        } catch {}
      }
      this.launches.delete(launchId);
    });
    return result;
  }
}
