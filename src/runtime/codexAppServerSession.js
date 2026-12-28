import { appendedInstructions, deviceToolGroups } from "../context/agentInjections.js";
import { estimateTokens, redactText } from "../context/tokenEstimator.js";
import { ATTACHMENT_CAPABILITIES, SessionAttachmentStore } from "../attachments/sessionAttachmentStore.js";
import { buildCodexAppServerInputs, stageMessageAttachments, stagedClientRefs } from "../attachments/attachmentDelivery.js";
import { handleCodexSubagentInput } from "../agent/nativeSubagents.js";
import { NativeModelControl } from './nativeModelControl.js';
import { CodexTurnState, CodexAuthoritativeThreadTracker } from '../adapters/codex/turnState.js';
import { RuntimeOutputSampler, codexStreamDelta } from "./runtimeOutputSampler.js";
import { createAgentPermissionStateTracker } from "./agentPermissionStateTracker.js";
import process from "node:process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { basename } from "node:path";
import {
  CodexAppServerClient,
  CODEX_SERVER_REQUEST_CLOSED,
  isCodexAppServerAvailable,
  isOriginrouterCodexProviderId,
} from "../adapters/codex/appServerClient.js";
import { mapCodexAppServerEvent } from "../adapters/codex/eventMapper.js";
import {
  looksLikePlaceholderTitle,
  safeTitleText,
} from "../agent/agentTitleSource.js";
import { applyConfiguredPricing } from "../collaboration/configuredPricing.js";
import { AgentCatalog, workspaceDisplayPath, isCurrentNativeRename } from "../persistence/agentCatalog.js";
import { checkNativeAgentResume } from "../agent/agentConversationDeletion.js";
import {
  findCodexTranscript,
  readCodexConversationHistory,
  readCodexThreadResumeInfo,
} from "../adapters/codex/jsonlScanner.js";
import { transcriptPendingReason } from "../local/externalAgentRegistry.js";
import {
  acquireThreadLock,
  releaseThreadLock,
  releaseThreadLockOnExit,
  threadLocksDir,
} from "../local/threadLock.js";
import {
  createRuntimeEventReporter,
  captureRelayAccountContext,
  reportAgentConversationMetadata,
  shouldSyncAgentActivitySnapshot,
  startAgentSessionHeartbeat,
  updateAgentActivitySnapshot,
} from "../agent/bridgeReporter.js";
import {
  buildAgentProviderEnv,
  remoteCodingRouteTarget,
  willRouteRemoteCoding,
} from "../config/claudeConfig.js";
import { DEFAULT_DEVICE_ID } from "../constants.js";
import {
  agentInteractionGraceMs,
  agentInteractionTimeoutMsFromConfig,
} from "../config/agentInteractionTimeout.js";
import {
  appendSessionStart,
  patchSessionExit,
} from "../persistence/sessionLog.js";
import {
  ensureDevice,
  ensureStateDir,
  readConfig,
  readLocalApiConfig,
} from "../persistence/state.js";
import { RemoteCodingProxyManager } from "../proxy/remoteCodingProxyManager.js";
import { prepareManagedLaunchProvider } from "../config/managedAgentProvider.js";
import {
  applyLaunchSessionModel,
  clearSessionModel,
  getSessionModel,
  directProvidersForTransport,
  modelControlForTransport,
  resolvePricingTarget,
  seedSessionModelFromDeviceRoute,
  setSessionModel,
  resolveSessionModelTarget,
} from "../proxy/sessionModels.js";
import {
  NOOP_REMOTE_CODING_SNAPSHOT,
  readLocalProxySnapshot,
  snapshotRemoteCodingStatus,
  staticProxyStatusFn,
} from "../proxy/snapshot.js";
import { resolveRelayEndpoint } from "../relay/relayEndpointSelector.js";
import { LocalAgentBridgeClient } from "../local/localAgentBridgeClient.js";
import { TurnStateTracker, isSessionActivityEvent } from "../local/turnStateTracker.js";
import { createTelemetryPipeline } from "../telemetry/index.js";
import { RewindSettingsService } from "../rewind/rewindSettings.js";
import { FileHistoryStore } from "../rewind/fileHistoryStore.js";
import { createTurnRewindHookObserver } from "../rewind/turnRewindHooks.js";
import { createRewindTurnTracker, countTranscriptTurns } from "../rewind/turnTracker.js";
import { codexAgentGatewayConfigArgs } from "../mcp/agentGatewayConfig.js";
import { createDeviceToolApprovalHandler } from "./deviceToolApproval.js";
import { codexInteraction } from "./codexInteraction.js";
import {
  buildAutonomyStatusEvent,
  invalidAutonomyScopes,
  normalizeAutonomyProfile,
  normalizeAutonomyScopes,
  resolveWithAutonomy,
} from "./agentAutonomyPolicy.js";
import { protectOriginrouterCodingEnv } from "./originrouterCodingAuthProxy.js";
import { PendingInteractionRegistry } from "./pendingInteractionRegistry.js";
import { isCollaborationSessionPayload } from "./agentSessionKind.js";
import {
  AGENT_DETAIL_PROFILES,
  resolveAgentDetailProfile,
} from "./agentDetailProfile.js";
import { AiApprovalReviewer } from "./aiApprovalReviewer.js";
import {
  inheritedPermissionConfiguration,
  resolveAgentAutonomyConfiguration,
  resumedPermissionConfiguration,
} from "./agentAutonomyConfiguration.js";
import { resolveDefaultAgentAutonomy } from "./agentDefaults.js";
import {
  aiReviewPolicyFromEnvironment,
} from "./aiReviewPolicy.js";
import {
  readApprovalPolicyReference,
  readWorkspaceApprovalPolicySafe,
} from "./approvalPolicyStore.js";
import {
  CODEX_MODES,
  assertNoCodexBypassFlag,
  assertSupportedCodexApprovalPolicy,
  codexApprovalExpiresAt,
  createSerialAgentEventQueue,
  createCodexServerRequestTracker,
  buildCodexCollaborationMode,
  extractOptions,
  gatewayResponseIdsFromTurnResult,
  prepareCodexFileChangeApproval,
  requestInteractionId,
  textInput,
  withCodexThreadPermission,
  withCodexTurnPermission,
} from "./codexAppServerPrimitives.js";
import {
  effortLevelsForModel,
  normalizeAgentEffort,
} from "./agentEffort.js";
import {
  loadEffortCatalogue,
  readerEffortLevels,
  resolveModelContextWindow,
} from "./modelEffortCatalog.js";
import { resolveActiveConcreteTarget } from "../config/claudeConfig.js";
import {
  AGENT_COMMAND_TYPE,
  AGENT_SIDE_CLOSED_EVENT,
  AGENT_SIDE_EVENT,
  AGENT_SIDE_OPENED_EVENT,
  buildCommandResultEvent,
  buildCommandsEvent,
  CODEX_INIT_PROMPT,
  codexSideBoundaryItem,
  COMMAND_KIND_SIDE_CLOSE,
  COMMAND_KIND_SIDE_MESSAGE,
  commandsForSession,
  contextCompactionEvent,
  CODEX_SIDE_DEVELOPER_INSTRUCTIONS,
  normalizeCommandPayload,
} from "../agent/slashCommands.js";

export {
  buildCodexCollaborationMode,
  codexCommandApprovalDecision,
  codexCommandApprovalPresentation,
  codexQuestionResponse,
  codexQuestions,
  createSerialAgentEventQueue,
  gatewayResponseIdsFromTurnResult,
} from "./codexAppServerPrimitives.js";

export async function runCodexAppServerSession(rawArgs) {
  const sessionStartedAtMs = Date.now();
  // Refuse before anything is spawned. A session that starts with one of these
  // flags has already lost its approval path, and there is no way to restore it
  // afterwards: the thread would be running with a reviewer we cannot reach.
  assertNoCodexBypassFlag(rawArgs);
  assertSupportedCodexApprovalPolicy(rawArgs);
  const stateDir = ensureStateDir();
  const relayAccount = captureRelayAccountContext(stateDir);
  const attachmentStore = new SessionAttachmentStore(relayAccount.stateDir);
  const aiApprovalReviewer = new AiApprovalReviewer({ stateDir });
  const options = extractOptions(rawArgs);
  let initialMessagePending = Boolean(options.initialMessage?.trim());
  let runtimeStarting = true;
  checkNativeAgentResume(relayAccount.stateDir, "codex", options.resume);
  if (options.nativeConfig && (options.provider || options.launchProvider)) throw new Error("--provider cannot be combined with --native-config");
  const resumeInfo = options.resume ? readCodexThreadResumeInfo(options.resume) : null;
  const savedModelProvider = resumeInfo?.modelProvider || null;
  const savedProviderIsOriginrouter = isOriginrouterCodexProviderId(savedModelProvider);
  if (savedModelProvider) {
    if (savedProviderIsOriginrouter && options.nativeConfig === true) {
      // Upstream Codex forbids switching away from the thread's recorded
      // model_provider on resume; restore routed mode automatically.
      options.nativeConfig = false;
    } else if (!savedProviderIsOriginrouter && options.nativeConfig !== true && !options.provider && !options.launchProvider) {
      // Persisted thread used a native/non-OriginRouter provider (e.g. "openai").
      // Automatically inherit native-config mode so thread/resume succeeds.
      options.nativeConfig = true;
    }
  }
  const collaborationWorker = isCollaborationSessionPayload({
    ...options, sessionId: options.session,
  });
  if (!(await isCodexAppServerAvailable())) {
    throw new Error(
      "Codex app-server is unavailable. Upgrade Codex or use `originrouter codex-terminal`.",
    );
  }

  const relayConfig = readLocalApiConfig();
  const configuredRelayUrl =
    options.relay ||
    process.env.ORIGINROUTER_RELAY ||
    relayConfig.relayUrl;
  // relayUrl still resolves here, but only for the remote-coding caller
  // path below: it is the address the e2ee directory is read from. The
  // session itself never opens a relay socket — one machine, one socket,
  // the daemon's — because two live sockets under one device identity can
  // never both stay in sync on the pairwise E2EE counters.
  const { relayUrl } = await resolveRelayEndpoint({ configuredRelayUrl });
  const device = ensureDevice(
    options.device || process.env.ORIGINROUTER_DEVICE || DEFAULT_DEVICE_ID,
  );
  // Random hex, not a timestamp — see `localAgentSession` for the reasoning.
  // The server's `UNIQUE (session_id)` has no `user_id` in it, so this id has
  // to be globally unique, and a millisecond clock only makes it unique within
  // one machine.
  const sessionId = options.session || `codex-${randomUUID().replaceAll("-", "")}`;
  const cwd = process.cwd();
  const workspaceApprovalPolicy = readWorkspaceApprovalPolicySafe(cwd);
  const startedAt = Date.now();
  const effectiveDeviceId = device.deviceId;
  const storedConfig = readConfig();
  const toolGroups = deviceToolGroups();
  const instructions = appendedInstructions("codex");
  const collaborationModeWithInstructions = (mode, currentModel, effort) =>
    buildCodexCollaborationMode(mode, currentModel, effort, instructions);
  const proxySnapshot = readLocalProxySnapshot();
  const launchProvider = options.launchProvider
    ? prepareManagedLaunchProvider(storedConfig, "codex", options.launchProvider, options.model, proxySnapshot)
    : null;
  const config = launchProvider?.config ?? storedConfig;
  if (launchProvider) {
    options.provider = options.launchProvider;
    options.model = launchProvider.model;
  }
  const detail = resolveAgentDetailProfile({
    config,
    launchOverride: options.detailProfile,
  });
  let remoteCodingProxyManager = null;
  let remoteCodingStatus = staticProxyStatusFn(NOOP_REMOTE_CODING_SNAPSHOT);
  if (options.nativeConfig !== true && willRouteRemoteCoding(config, "codex")) {
    remoteCodingProxyManager = new RemoteCodingProxyManager({
      stateDir,
      relayUrl,
      deviceId: effectiveDeviceId,
      targetDeviceId: remoteCodingRouteTarget(config, "codex"),
    });
    const started = await remoteCodingProxyManager.start();
    if (!started.ok)
      throw new Error(
        `Failed to start remote-coding relay proxy: ${started.error}`,
      );
    remoteCodingStatus = staticProxyStatusFn(
      await snapshotRemoteCodingStatus(remoteCodingProxyManager),
    );
  }
  let providerResult = options.nativeConfig === true ? { env: {}, provider: null, source: "native-config" } : await buildAgentProviderEnv("codex", config, {
    provider: options.provider,
    // Same contract as the Claude runtime: the credential names the session so
    // the compatibility gateway can apply this session's model override.
    sessionId,
    proxyStatus: staticProxyStatusFn(proxySnapshot),
    proxyAlias: launchProvider?.proxyAlias,
    proxyRoutesHash: launchProvider?.proxyRoutesHash,
    remoteCodingStatus,
  }).catch(async error => {
    await remoteCodingProxyManager?.stop().catch(() => {});
    throw error;
  });
  // Which levels a model supports. The catalogue is where that is said, and
  // it is asked for before the proxy starts, because the proxy is what tells
  // Codex which levels its models have.
  const effortCatalogue = options.nativeConfig === true ? [] : await loadEffortCatalogue({ stateDir });
  let originrouterCodingProxy = null;
  let localAgentBridge = null;
  async function publishContextMcpStatus(result) {
    if (!Array.isArray(result?.data)) return;
    const servers = result.data.slice(0, 64).map((server) => ({
      name: redactText(server?.name).slice(0, 191),
      authStatus: redactText(server?.authStatus).slice(0, 32),
      tools: Object.fromEntries(Object.entries(server?.tools || {}).slice(0, 128).map(([name, tool]) => [
        redactText(name).slice(0, 191), { name: redactText(tool?.name || name).slice(0, 191),
          description: redactText(tool?.description).slice(0, 400),
          estimatedTokens: estimateTokens(tool?.inputSchema) },
      ])),
    }));
    await localAgentBridge?.sendEvent({ type: "agent.activity", activity: "mcp_status",
      provider: "codex", visibility: "diagnostic", metadata: { servers, runtimeVersion: client.runtimeVersion } });
  }

  let relayViaDaemon = false;
  let emitGatewayResponseIds = null;
  if (options.nativeConfig !== true) ({ providerResult, proxy: originrouterCodingProxy } =
    await protectOriginrouterCodingEnv("codex", providerResult, {
      stateDir,
      runId: options.runId,
      // The proxy belongs to this session, and the session's own model
      // override is what the proxy resolves the alias against.
      sessionId,
      // The levels the models have, so the model list Codex reads is the
      // model list the device publishes.
      effortCatalogue,
      onGatewayResponseIds: (ids) => { void emitGatewayResponseIds?.(ids); },
    }));
  const telemetry = createTelemetryPipeline({
    stateDir,
    uploadOwner: options.telemetryOwner === "1",
  });
  const repoRadar = options.repoRadar || null;
  // A launch-time --model becomes a session override rather than Codex's own
  // model string: Codex must keep asking for the route alias, or the gateway
  // has nothing to translate. Every transport with a gateway in front of the
  // agent gets this; the ones without one keep the old meaning.
  let effectiveOptions = options;
  let launchModel = null;
  if (modelControlForTransport(providerResult.source) === "supported" && options.model) {
    launchModel = applyLaunchSessionModel(config, stateDir, sessionId, {
      agent: "codex",
      model: options.model,
      provider: options.provider,
      launchProvider: options.launchProvider,
      launchAlias: launchProvider?.proxyAlias ?? null,
      allowedProviders: directProvidersForTransport(providerResult),
      directOnly: providerResult.source !== "routes",
    });
    if (!launchModel.applied) {
      if (launchProvider) {
        await remoteCodingProxyManager?.stop().catch(() => {});
        await originrouterCodingProxy?.stop().catch(() => {});
        throw new Error(`Unable to apply launch model: ${launchModel.reason}`);
      }
      process.stderr.write(
        `[originrouter] --model ${options.model} ignored (${launchModel.reason}); `
        + "this session uses the device route.\n",
      );
    }
    effectiveOptions = { ...options, model: undefined };
  }
  let model =
    effectiveOptions.model ||
    providerResult.env.OPENAI_MODEL ||
    providerResult.provider?.model;
  const pricingModel =
    effectiveOptions.model ||
    providerResult.routes?.main?.model ||
    providerResult.provider?.model ||
    model;
  // The title this session starts with: whatever the launcher asked for, or
  // our own placeholder. It is not the end of the story — Codex names the
  // thread itself, and that name is the one a reader wants to see.
  //
  // A title the launcher asked for is only kept when it is not one of our
  // own placeholders: "Codex" in the title slot is the agent's name, not a
  // name for this conversation.
  const requestedTitle = looksLikePlaceholderTitle(options.title, "codex")
    ? ""
    : safeTitleText(options.title);
  let agentTitle = "";
  let titleIsCustom = false;
  const sessionTitle = () => agentTitle || requestedTitle || "Codex session";
  const client = new CodexAppServerClient({
    // The RPC-level backstop for an unanswered approval, derived from the same
    // config value that stamps the interaction's own deadline plus the grace
    // between them. `0` arms no timer — see withApprovalTimeout.
    approvalTimeoutMs: agentInteractionGraceMs(
      agentInteractionTimeoutMsFromConfig(config),
    ),
  });
  const recentEvents = [];
  const turnTracker = new TurnStateTracker();
  const runtimeReporter = createRuntimeEventReporter({
    enabled: !collaborationWorker,
    sessionId,
    agentType: "codex",
    getTurnState: () => turnTracker.snapshot(),
    // The app-server's thread id, once `thread/start` returns it (line ~985).
    nativeSessionId: () => threadId || "",
    // Read lazily: Codex names the thread partway through the run, and every
    // report after that must carry the name it has now — not the one it had
    // when the reporter was built.
    title: () => sessionTitle(),
    deviceName: device.displayName || device.host,
    workspaceDisplayPath: workspaceDisplayPath(cwd),
    ...relayAccount,
    telemetryQueue: telemetry.queue,
    telemetryUploader: telemetry.uploader,
    telemetryContext: () => ({
      providerSource: providerResult.source,
      providerType: providerResult.provider?.type,
      provider: providerResult.provider?.name,
      model,
      deviceId: effectiveDeviceId,
      conversationId: options.conversationId || sessionId,
      runId: options.runId || sessionId,
      sessionKind: options.sessionKind || (String(options.runId || "").startsWith("acr_") ? "collaboration" : "interactive"),
      taskId: options.taskId || "",
      telemetryOwner: options.telemetryOwner === "1",
      bundleOrigin: String(options.runId || "").startsWith("acr_")
        ? "collaboration_run"
        : "direct_wrapper",
      trainingEligible: options.telemetryOwner === "1",
      controlOrigin: options.controlOrigin || "cli",
    }),
  });
  let threadId = null;
  let threadLock = null;
  let lockedNativeSessionId = "";
  const releaseManagedThreadLock = () => {
    if (!threadLock) return;
    releaseThreadLock(threadLock);
    threadLock = null;
    lockedNativeSessionId = "";
  };
  const claimManagedThreadLock = (nativeId, { required = false } = {}) => {
    const id = String(nativeId || "").trim();
    if (!id || lockedNativeSessionId === id) return;
    if (threadLock) releaseManagedThreadLock();
    let lock;
    try {
      lock = acquireThreadLock(id, { dir: threadLocksDir(stateDir) });
    } catch {
      return;
    }
    if (lock.ok) {
      threadLock = lock;
      lockedNativeSessionId = id;
      releaseThreadLockOnExit(lock);
      return;
    }
    if (required && lock.holder) {
      const error = new Error("This Codex conversation is already open in another process on this device.");
      error.code = "CONVERSATION_ALREADY_ACTIVE";
      throw error;
    }
  };
  let transcriptPath = resumeInfo?.rolloutPath || null;
  let codexStderrTail = "";
  let currentTurnId = null;
  const rewindTurns = createRewindTurnTracker({
    initialIndex: countTranscriptTurns("codex", transcriptPath || ""),
  });
  let rewindObserver = options.rewindObserver || null;
  if (!rewindObserver) {
    try {
      const settingsService = new RewindSettingsService({ stateDir });
      const fileHistoryStore = new FileHistoryStore({ stateDir, settingsService });
      rewindObserver = createTurnRewindHookObserver({
        fileHistoryStore,
        sessionId: () => sessionId,
        engine: "codex",
        workspace: () => cwd,
        turnIdProvider: () => rewindTurns.currentTurnId(),
        turnIndexProvider: () => rewindTurns.currentTurnIndex(),
        messageIdProvider: () => rewindTurns.currentMessageId(),
      });
    } catch {
      rewindObserver = null;
    }
  }
  const nativeTurnState = new CodexTurnState();
  const threadStatusTracker = new CodexAuthoritativeThreadTracker();
  let compactRequest = null;
  let currentMode = "default";
  const nativeControl = new NativeModelControl({
    enabled: options.nativeConfig, provider: 'codex', runtime: 'codex-app-server', current: () => model,
    load: async () => (await client.request('model/list', {limit: 100})).data.map(item => ({
      id: item.model || item.id, displayName: item.displayName,
      efforts: (item.supportedReasoningEfforts || []).map(level => typeof level === 'string' ? level : level.reasoningEffort || level.effort),
    })),
    apply: async value => {
      if (!threadId) throw new Error('native_session_not_ready');
      const nextModelEntry = nativeControl.models?.find(item => item.id === value);
      const nextEffort = sessionEffort && nextModelEntry?.efforts?.includes(sessionEffort)
        ? sessionEffort
        : null;
      await client.updateThreadSettings(withCodexTurnPermission({ threadId, model: value,
        collaborationMode: collaborationModeWithInstructions(currentMode, value, nextEffort) }));
      model = value;
    },
  });
  // The side conversation's thread, when one is open. One side per parent,
  // exactly as the TUI holds it; events that arrive with this thread id are
  // routed to the side stream instead of the main transcript.
  let sideThreadId = null;
  let sideTurnId = null;
  const ignoredSideThreadIds = new Set();
  const sessionCommands = commandsForSession({
    agent: "codex",
    runtime: "codex-app-server",
    nativeConfig: options.nativeConfig === true,
  });
  // The session's model is a snapshot pinned at birth, not a pointer at the
  // device route: a session with none yet — a fresh one, or a stored session
  // from before sessions carried their own — gets the device's current
  // default written as its own override here.
  let sessionModel = options.nativeConfig === true ? null : getSessionModel(stateDir, sessionId);
  if (options.nativeConfig !== true) sessionModel ??= seedSessionModelFromDeviceRoute(config, stateDir, sessionId, {
    agent: "codex",
    providerResult,
  });
  // The reasoning effort this session runs on, as the App last named it.
  // Null means nobody has chosen one yet: the thread is on the model's own
  // default, and the device says so as soon as it can tell.
  //
  // A launch-time level is seeded into this variable, before the thread
  // exists: every `turn/start` and every `updateThreadSettings` carries the
  // session's effort through the collaboration mode, so pinning the
  // variable at birth is pinning the first turn — there is no earlier
  // moment to miss.
  let sessionEffort = null;
  const requestedLaunchEffort = options.nativeConfig === true
    ? null : normalizeAgentEffort(options.effort);
  // A mode or level the reader picked before the thread was up. Applied when it is.
  let pendingModePayload = null;
  let pendingEffortPayload = null;
  // The model whose levels this session is judged by.
  //
  // Codex runs under a route alias, and the alias is not a model: the model
  // behind it changes while the session runs. The levels belong to the model
  // that answers, so they are read from that one — the reader's own pick
  // first, then the device's route, then the provider's model.
  const sessionEffortModelId = () =>
    sessionModel?.model ||
    providerResult.routes?.main?.model ||
    providerResult.provider?.model ||
    "";
  // The levels that model takes.
  //
  // The reader's own words come first: a model they brought with them is a
  // model the cloud's catalogue says nothing about, and they wrote down what
  // it takes when they configured the provider. Then the catalogue — the
  // coding list the App reads too — and then the table of what we know
  // ourselves.
  //
  // A model none of them knows has no levels we can offer. That is not the
  // runtime's whole vocabulary: a level the model cannot take is a row that
  // fails when it is tapped, and the App does not offer rows that fail.
  const sessionEffortLevels = () => {
    if (options.nativeConfig === true) return nativeControl.efforts();
    const modelId = sessionEffortModelId();
    const declared = readerEffortLevels(config, modelId,
      sessionModel?.provider || providerResult.provider?.name);
    if (declared?.length) return declared;
    return effortLevelsForModel(modelId, effortCatalogue);
  };
  // The level the launcher asked the run to open on, judged against the same
  // cascade the App drew its rows from. A level the model does not take is
  // dropped rather than pinned: the run matters more than the level, and the
  // session reports what it is really on the moment it is up, so the App
  // never displays a level the run does not hold. Seeding the variable here
  // is what pins the first turn — `sessionModel` is already born, and the
  // thread is not yet.
  if (requestedLaunchEffort) {
    if (sessionEffortLevels().includes(requestedLaunchEffort)) {
      sessionEffort = requestedLaunchEffort;
    } else {
      process.stderr.write(
        `[originrouter] --effort ${requestedLaunchEffort} ignored; `
        + "this model does not take that level.\n",
      );
    }
  }
  const invalidScopes = invalidAutonomyScopes(options.autonomyAllowedScopes);
  if (invalidScopes.length) {
    throw new Error(`Unknown unattended scope(s): ${invalidScopes.join(", ")}`);
  }
  if (
    options.autonomyProfile &&
    !normalizeAutonomyProfile(options.autonomyProfile, "")
  ) {
    throw new Error(`Unknown unattended profile: ${options.autonomyProfile}`);
  }
  if (
    options.autonomyAllowedScopes?.length &&
    options.autonomyProfile &&
    options.autonomyProfile !== "custom"
  ) {
    throw new Error(
      "--originrouter-auto-allow requires --originrouter-autonomy custom or no explicit profile",
    );
  }
  const hasExplicitAutonomy = Boolean(
    options.autonomyProfile
    || (options.autonomyAllowedScopes || []).length
    || options.approvalPolicyReference,
  );
  const inheritedPermission = inheritedPermissionConfiguration(process.env, { stateDir })
    || (!hasExplicitAutonomy && options.resume
      ? resumedPermissionConfiguration("codex", options.resume, { stateDir })
      : null);
  const deviceDefaultPermission = !inheritedPermission && !hasExplicitAutonomy
    ? resolveDefaultAgentAutonomy(config, {
        stateDir,
        deviceId: options.device || config?.deviceId || "",
        cwd,
        workspaceId: options.workspaceId || "",
      })
    : null;
  if (deviceDefaultPermission?.warning) {
    process.stderr.write(`[originrouter] ${deviceDefaultPermission.warning}\n`);
  }
  let autonomyAllowedScopes = deviceDefaultPermission
    ? deviceDefaultPermission.allowedScopes
    : normalizeAutonomyScopes(options.autonomyAllowedScopes);
  let autonomyProfile = deviceDefaultPermission
    ? deviceDefaultPermission.profile
    : normalizeAutonomyProfile(
        options.autonomyProfile ||
          (autonomyAllowedScopes.length ? "custom" : "manual"),
      );
  let approvalPolicy = inheritedPermission
    ? inheritedPermission.approvalPolicy
    : deviceDefaultPermission
      ? deviceDefaultPermission.approvalPolicy
      : autonomyProfile === "custom" && options.approvalPolicyReference
        ? readApprovalPolicyReference(options.approvalPolicyReference, { stateDir })
        : null;
  let aiReviewPolicy = inheritedPermission
    ? inheritedPermission.aiReviewPolicy
    : deviceDefaultPermission
      ? deviceDefaultPermission.aiReviewPolicy
      : autonomyProfile === "ai_review" ? aiReviewPolicyFromEnvironment() : null;
  if (inheritedPermission) {
    autonomyProfile = inheritedPermission.profile;
    autonomyAllowedScopes = inheritedPermission.allowedScopes;
  }

  let stopped = false;
  const activitySnapshot = {
    summary: "",
    firstPromptPreview: "",
    lastMessagePreview: "",
  };
  let stopHeartbeat = () => {};
  const signalHandlers = new Map();
  let activityLastAt = new Date().toISOString();
  const syncCatalog = (status, { preserveActivityAt = false } = {}) => collaborationWorker
    ? Promise.resolve({ ok: true, skipped: true })
    : reportAgentConversationMetadata(
      {
        sessionId,
        conversationId: options.conversationId || sessionId,
        agentType: "codex",
        nativeSessionId: threadId,
        title: sessionTitle(),
        // The agent's title is not a title somebody chose. It may be replaced
        // by a better one, and it must never displace a rename.
        titleIsCustom,
        status,
        workspaceId: options.workspaceId,
        workspaceName: basename(cwd),
        workspacePath: cwd,
        workspaceDisplayPath: workspaceDisplayPath(cwd),
        runtime: "codex-app-server",
        provider: providerResult.provider?.name,
        model,
        permissionProfile: autonomyProfile,
        permissionRevision: permissionState.revision,
        ...(preserveActivityAt ? { lastActivityAt: activityLastAt } : {}),
        ...activitySnapshot,
      },
      relayAccount,
    ).catch(() => ({ ok: false }));

  // Codex names the thread itself, and says so: the app-server sends
  // `thread/name/updated` when the name lands. Until then the placeholder
  // stands — which is the truth, and better than a title nobody chose.
  const setAgentTitle = (value) => {
    const name = safeTitleText(value);
    if (!name || name === agentTitle) return false;
    agentTitle = name;
    return true;
  };
  // The agent's name, once it has one, has to reach the local catalog as
  // well: the desktop's rail reads it from there, not from the cloud.
  const publishAgentTitle = async () => {
    await localAgentBridge?.update({
      title: sessionTitle(),
      ...(titleIsCustom ? { titleIsCustom: true } : {}),
    });
    await syncCatalog("running");
  };

  const send = (type, extra = {}) => {
    // Kept as a stable call site for events that used to go out on this
    // session's own relay socket. Everything the App needs now travels
    // through the local bridge's forwarder, so this sends nothing.
    return Promise.resolve({ accepted: false, localOnly: true });
  };
  const report = (type, extra = {}) => runtimeReporter.report(type, extra);
  const refreshTranscriptPath = async () => {
    if (transcriptPath || !threadId) return transcriptPath;
    transcriptPath = findCodexTranscript({
      cwd,
      startedAt,
      sessionId: threadId,
      originators: null,
    });
    if (transcriptPath) await localAgentBridge?.update({ transcriptPath });
    return transcriptPath;
  };
  const sendAgentEvent = async (event) => {
    await refreshTranscriptPath();
    const transientEvent = turnTracker.stampEvent({
      ...event,
      // "codex" identifies the runtime, not the routed model provider.
      // Preserve the actual route so collaboration telemetry can join cost,
      // model and gateway facts across processes.
      provider: event.provider && event.provider !== "codex"
        ? event.provider
        : (providerResult.provider?.name || event.provider || "codex"),
      providerType: event.providerType || event.provider_type || providerResult.provider?.type || "",
      model: event.model || model || "",
      eventId: event.eventId || `ate_${randomUUID()}`,
      createdAt: event.createdAt || Math.floor(Date.now() / 1000),
    });
    if (isSessionActivityEvent(transientEvent)) {
      activityLastAt = new Date().toISOString();
    }
    updateAgentActivitySnapshot(activitySnapshot, transientEvent);
    recentEvents.push(transientEvent);
    if (recentEvents.length > 100)
      recentEvents.splice(0, recentEvents.length - 100);
    await Promise.all([
      send("agent.stream.event", { event: transientEvent }),
      report("agent.event", { event: transientEvent }),
      localAgentBridge?.sendEvent(transientEvent),
      shouldSyncAgentActivitySnapshot(transientEvent)
        ? syncCatalog("running")
        : Promise.resolve(),
    ]);
  };
  aiApprovalReviewer.onTelemetry = (event) => sendAgentEvent({
    ...event,
    provider: event.provider || "originrouter",
  });
  // Deliver samples in the same order as turn lifecycle events, but only to
  // the local daemon; sampled output must not become transcript or audit data.
  let outputSampleSequence = 0;
  const outputSampler = new RuntimeOutputSampler({onChunk:(turnId, text) => enqueueOutputSample(turnId, text),
    onGap:() => { outputSampleSequence += 1; }});
  let queuedOutputSamples = 0;
  const agentEventQueue = createSerialAgentEventQueue((event) => {
    if (event.type === "_interaction.cleanup") return event.delivery;
    if (event.type === "_supervisor.output") {
      return localAgentBridge?.sendObservation(event.turnId, event.text, event.sequence);
    }
    return sendAgentEvent(event);
  });
  const enqueueOutputSample = (turnId, text) => {
    if (!text) return;
    const sequence = ++outputSampleSequence;
    if (queuedOutputSamples >= 8) return;
    queuedOutputSamples += 1;
    void agentEventQueue.enqueue({ type: "_supervisor.output", turnId, text, sequence })
      .finally(() => { queuedOutputSamples -= 1; });
  };
  emitGatewayResponseIds = async (ids) => {
    const gatewayResponseIds = [...new Set((Array.isArray(ids) ? ids : [])
      .filter((value) => typeof value === "string" && value.trim())
      .map((value) => value.trim().slice(0, 255)))];
    if (!gatewayResponseIds.length) return;
    await agentEventQueue.enqueue({
      type: "agent.activity",
      activity: "gateway_response",
      summary: "Codex gateway response received",
      gatewayResponseIds,
      responseId: gatewayResponseIds[0],
      metadata: { gateway_response_id: gatewayResponseIds[0] },
    });
  };
  const interactions = new PendingInteractionRegistry({
    onRequested: async (request) => {
      const stampedRequest = turnTracker.stampEvent(request);
      await Promise.all([
        send("agent.interaction.requested", stampedRequest),
        report("agent.event", { event: stampedRequest }),
        localAgentBridge?.sendEvent(stampedRequest),
      ]);
    },
    onResult: async (result) => {
      const stampedResult = turnTracker.stampEvent({
        type: "agent.interaction.result",
        ...result,
      });
      await Promise.all([
        send("agent.interaction.result", stampedResult),
        localAgentBridge?.sendEvent(stampedResult),
        report("agent.event", {
          event: {
            type: `agent.interaction.${result.status}`,
            interactionId: result.interactionId,
            reason: result.reason,
            turn_state: stampedResult.turn_state,
            turn_seq: stampedResult.turn_seq,
          },
        }),
      ]);
    },
  });
  // The reasoning effort of this session.
  //
  // The device owns this fact: the app-server takes the level on the thread
  // (`thread/settings/update`) and on every turn (`turn/start`), and it
  // spells them the way the protocol does — `none`, `minimal`, `low`,
  // `medium`, `high`, `xhigh`, `max`, `ultra`.
  //
  // The levels it publishes are the *model's* levels, not the protocol's
  // whole vocabulary. The app-server will take any level it is given and
  // send it to the model, and a model that cannot take one answers with an
  // error instead of a run. So the device publishes the levels the model
  // behind the alias actually has, and refuses the rest.
  const reportSessionEffort = (requestId = null, { accepted = null, reason = null } = {}) => {
    const levels = sessionEffortLevels();
    return sendAgentEvent({
      type: "agent.effort.status",
      provider: "codex",
      runtime: "codex-app-server",
      sessionId,
      effort: sessionEffort,
      // A session whose model has no levels we know has nothing to offer:
      // saying `supported` beside an empty list is a contradiction the App
      // would have to resolve by guessing.
      effortControl: levels.length ? "supported" : "unsupported",
      availableEfforts: levels,
      requestId,
      accepted,
      reason,
    });
  };
  const applyEffort = async (payload) => {
    const requested = normalizeAgentEffort(payload?.effort);
    if (!requested) {
      await reportSessionEffort(payload?.requestId || null, {
        accepted: false,
        reason: "effort_level_unknown",
      });
      return false;
    }
    if (!sessionEffortLevels().includes(requested)) {
      await reportSessionEffort(payload?.requestId || null, {
        accepted: false,
        reason: "effort_level_unsupported",
      });
      return false;
    }
    if (!threadId) {
      // The thread is not up yet. The choice is kept and applied when it
      // is, so a reader who picks a level before the session is ready does
      // not have to pick it again.
      pendingEffortPayload = payload;
      return true;
    }
    try {
      // The level rides inside the collaboration mode. The app-server gives
      // the mode precedence over the request's own `effort`, and it replaces
      // the mode's settings wholesale — so a mode that left the level out
      // would clear the one the reader chose.
      await client.updateThreadSettings(withCodexTurnPermission({
        threadId,
        collaborationMode: collaborationModeWithInstructions(currentMode, model, requested),
      }));
      sessionEffort = requested;
      await reportSessionEffort(payload?.requestId || null, { accepted: true });
      return true;
    } catch (error) {
      await reportSessionEffort(payload?.requestId || null, {
        accepted: false,
        reason: "effort_change_failed",
      });
      return false;
    }
  };
  // The levels move under the session when the model does.
  //
  // A model change replaces the model the levels were read from, and the level
  // the reader chose can belong to a model that is no longer running. The
  // device says so: the levels are published again, and a level the new model
  // does not have is dropped rather than left standing on a row the App would
  // keep offering.
  //
  // The status carries no request id: it is a consequence of the model
  // change, not the answer to a command.
  const reconcileEffortWithModel = async () => {
    const levels = sessionEffortLevels();
    if (!sessionEffort || levels.includes(sessionEffort)) {
      await reportSessionEffort();
      return;
    }
    sessionEffort = null;
    if (threadId) {
      try {
        // The mode is replaced wholesale, so a mode with no level in it is
        // how the thread is put back on the model's own default.
        await client.updateThreadSettings(withCodexTurnPermission({
          threadId,
          collaborationMode: collaborationModeWithInstructions(currentMode, model, null),
        }));
      } catch {
        // The thread refused the reset. The status still tells the truth: the
        // session is on no level of its own, and the next turn carries
        // whatever the model does on its own.
      }
    }
    await reportSessionEffort();
  };

  const reportMode = (requestId = null, { accepted = null, reason = null } = {}) =>
    sendAgentEvent({
      type: "agent.mode.status",
      provider: "codex",
      runtime: "codex-app-server",
      mode: currentMode,
      modeControl: "supported",
      availableModes: CODEX_MODES,
      requestId,
      ...(accepted !== null ? { accepted } : {}),
      ...(reason ? { reason } : {}),
    });
  // Per-session model selection. Codex keeps asking the proxy for the route
  // alias; the compatibility gateway substitutes the concrete model this
  // session pinned, so a change lands on the next turn with no restart.
  const reportSessionModel = (requestId = null, { accepted = null, reason = null } = {}) =>
    options.nativeConfig === true
      ? sendAgentEvent(nativeControl.status({sessionId, requestId, accepted, reason}))
      : sendAgentEvent({
      type: "agent.model.status",
      provider: "codex",
      runtime: "codex-app-server",
      sessionId,
      model: sessionModel?.model ||
        providerResult.routes?.main?.model ||
        providerResult.provider?.model ||
        (modelControlForTransport(providerResult.source) !== "supported" ? model : null) ||
        null,
      modelProvider: sessionModel?.provider || providerResult.routes?.main?.provider ||
        providerResult.provider?.name || null,
      source: sessionModel ? "session" : "device",
      // Three transports have a place to rewrite the request's model — route
      // mode's compatibility gateway, the cloud's per-session auth proxy, the
      // remote device's relay proxy. The others show what the session runs on
      // but must not offer a change they cannot apply.
      modelControl: modelControlForTransport(providerResult.source),
      requestId,
      accepted,
      reason,
    });
  const applySessionModel = async (payload) => {
    if (options.nativeConfig === true) {
      const result = await nativeControl.set(payload);
      await reportSessionModel(payload?.requestId || null, result);
      if (result.accepted) await reconcileEffortWithModel();
      return result.accepted;
    }
    const resetProvider = launchProvider && !String(payload?.model || "").trim();
    const requested = resetProvider ? launchProvider.model : String(payload?.model || "").trim();
    const requestedProvider = resetProvider ? options.launchProvider : String(payload?.provider || "").trim();
    try {
      if (!requested) {
        // Clearing resets the session to the device's current default: the
        // override is dropped and the default pinned again in its place, so
        // the session keeps a model of its own. This is allowed on every
        // transport: clearing is the safe direction, and it is how an override
        // written while the session was on route mode is removed after the
        // device moved on.
        clearSessionModel(stateDir, sessionId);
        sessionModel = seedSessionModelFromDeviceRoute(config, stateDir, sessionId, {
          agent: "codex",
          providerResult,
        });
        await reportSessionModel(payload?.requestId || null, { accepted: true });
        // The session is back on the device route, so its levels are the
        // route's model's levels now.
        await reconcileEffortWithModel();
        return true;
      }
      // Refused here, not merely hidden in the App: on a transport with no
      // model-rewrite point there is nowhere for an override to take effect,
      // and accepting it would leave a session that claims a model it does not
      // run on.
      if (modelControlForTransport(providerResult.source) !== "supported") {
        await reportSessionModel(payload?.requestId || null, {
          accepted: false,
          reason: "model_control_unsupported",
        });
        return false;
      }
      const target = resolveSessionModelTarget(config, providerResult, {
        agent: "codex", provider: requestedProvider, model: requested,
      });
      if (!target.ok) {
        await reportSessionModel(payload?.requestId || null, {
          accepted: false,
          reason: target.reason,
        });
        return false;
      }
      setSessionModel(stateDir, sessionId, {
        agent: "codex",
        provider: target.provider,
        model: target.model,
      });
      sessionModel = { provider: target.provider, model: target.model };
      await reportSessionModel(payload?.requestId || null, { accepted: true });
      // The model changed, so the levels the session can offer changed with
      // it. The App draws the device's list, and a list that still names the
      // old model's levels is a list of rows that fail.
      await reconcileEffortWithModel();
      return true;
    } catch (error) {
      await reportSessionModel(payload?.requestId || null, {
        accepted: false,
        reason: error.message,
      });
      return false;
    }
  };
  const permissionState = createAgentPermissionStateTracker({
    stateDir, sessionId, cwd, deviceId: effectiveDeviceId,
    workspaceId: options.workspaceId, agent: "codex", title: sessionTitle(),
    conversationId: options.conversationId || sessionId,
  });
  const reportAutonomy = (
    requestId = null,
    { accepted = null, reason = null } = {},
  ) =>
    sendAgentEvent(
      buildAutonomyStatusEvent({
        provider: "codex",
        runtime: "codex-app-server",
        profile: autonomyProfile,
        autonomyRevision: permissionState.capture({
          profile: autonomyProfile, allowedScopes: autonomyAllowedScopes,
          approvalPolicy, aiReviewPolicy,
        }),
        allowedScopes: autonomyAllowedScopes,
        approvalPolicy,
        aiReviewPolicy,
        requestId,
        accepted,
        reason,
      }),
    );
  const reportDetail = () =>
    sendAgentEvent({
      type: "agent.detail.status",
      provider: "codex",
      detailProfile: detail.profile,
      detailSource: detail.source,
      detailControl: "read_only",
      availableDetailProfiles: AGENT_DETAIL_PROFILES,
    });

  const requestRemoteInteraction = (request, signal) => {
    const reviewPolicyAtRequest = aiReviewPolicy;
    const profileAtRequest = autonomyProfile;
    return resolveWithAutonomy({
      request,
      profile: autonomyProfile,
      allowedScopes: autonomyAllowedScopes,
      workspaceRoot: cwd,
      aiReviewer: aiApprovalReviewer,
      aiReviewPolicy,
      isCurrent: () => profileAtRequest === autonomyProfile && reviewPolicyAtRequest === aiReviewPolicy,
      runtime: "codex-app-server",
      approvalPolicy,
      workspaceApprovalPolicy,
      stateDir,
      requestInteraction: (item) => interactions.request(item, signal),
      onAutoResolved: ({ request: item, resolved }) =>
        sendAgentEvent({
          type: "agent.interaction.auto_resolved",
          provider: "codex",
          interactionId: item.interactionId,
          kind: item.kind,
          title: item.title,
          autonomyProfile,
          autonomyScope: resolved.scope,
          reason: resolved.reason,
          decisionSource: resolved.decisionSource || "autonomy_policy",
          aiReview: resolved.aiReview || null,
          policyEvaluation: resolved.policyEvaluation || null,
          decision: resolved.action,
        }),
    });
  };

  const markInteractionApplied = (resolved) =>
    resolved.autoResolved
      ? Promise.resolve()
      : interactions.markResult(resolved.interactionId, "applied", {
          responseId: resolved.responseId,
        });

  const deviceToolApproval = createDeviceToolApprovalHandler({
    sessionId, provider:"codex", runtime:"codex-app-server", requestInteraction:requestRemoteInteraction,
    markApplied:markInteractionApplied, revision:() => permissionState.revision,
    sendResult:(event) => localAgentBridge?.sendDeviceToolApprovalResult(event) || Promise.resolve(false),
  });

  const pendingFileChanges = new Map();
  const serverRequests = createCodexServerRequestTracker(interactions);

  const finishServerRequests = (options) => {
    const delivery = serverRequests.finishTurn(options);
    void delivery.catch(() => {});
    void agentEventQueue.enqueue({ type: "_interaction.cleanup", delivery });
  };

  const publishThreadStatus = (observed) => {
    if (!observed.changed) return;
    const clearInteractions = observed.state === "idle" && !currentTurnId;
    if (clearInteractions) finishServerRequests({ all: true, reason: "turn_ended" });
    void agentEventQueue.enqueue({
      type: "agent.turn.state",
      provider: "codex",
      state: observed.state,
      source: "codex_thread_status",
      ...(clearInteractions ? { clearInteractions: true } : {}),
    });
  };

  client.onServerRequest(async ({ id, method, params }) => {
    let effectiveParams = params;
    if (method === "item/fileChange/requestApproval" && !params?.fileChanges && params?.itemId) {
      const cached = pendingFileChanges.get(JSON.stringify([params.threadId || threadId || null, params.itemId]));
      if (cached) effectiveParams = { ...params, fileChanges: cached };
    }
    if (method === "item/fileChange/requestApproval") {
      const decline = await prepareCodexFileChangeApproval(effectiveParams, {
        workspace: cwd,
        repoRadar,
        rewindObserver,
      });
      if (decline) return decline;
    }
    const interaction = codexInteraction(method, effectiveParams, {
      sessionId, runtime: "codex-app-server", interactionId: requestInteractionId(method, effectiveParams, id),
      expiresAt: codexApprovalExpiresAt(),
    });
    if (interaction) {
      const requestThreadId = effectiveParams?.threadId || threadId || null;
      const pending = serverRequests.begin(id, {
        interactionId: interaction.request.interactionId,
        threadId: requestThreadId,
        turnId: effectiveParams?.turnId || (requestThreadId === threadId ? currentTurnId : null),
      });
      try {
        const resolved = await requestRemoteInteraction(interaction.request, pending.signal);
        if (pending.signal.aborted) return CODEX_SERVER_REQUEST_CLOSED;
        await markInteractionApplied(resolved);
        return pending.signal.aborted ? CODEX_SERVER_REQUEST_CLOSED : interaction.reply(resolved);
      } catch (error) {
        if (pending.signal.aborted) return CODEX_SERVER_REQUEST_CLOSED;
        if (method === "item/tool/requestUserInput") return { answers: {} };
        throw error;
      } finally {
        pending.finish();
      }
    }

    // Dynamic tools execute in the app-server client, not in the Codex
    // runtime. Managed OriginRouter sessions do not expose arbitrary client
    // tools, so return a typed failure instead of treating it as a user
    // approval or leaking it into the collaboration reply channel.
    if (method === "item/tool/call") {
      return {
        contentItems: [{
          type: "inputText",
          text: "OriginRouter does not expose client-side dynamic tools in managed sessions.",
        }],
        success: false,
      };
    }

    // This request is opt-in upstream, but responding correctly makes a
    // newer Codex app-server harmless if it is enabled by configuration.
    if (method === "currentTime/read") {
      return { currentTimeAt: Math.floor(Date.now() / 1000) };
    }

    throw new Error(`Unsupported Codex server request: ${method}`);
  });

  client.onEvent((rawEvent) => {
    if (rawEvent.type === "codex.notification" && rawEvent.method === "serverRequest/resolved") {
      serverRequests.resolve(rawEvent.params?.requestId);
      return;
    }
    if (rawEvent.type === "codex.stderr" && rawEvent.data) {
      codexStderrTail = (codexStderrTail + String(rawEvent.data)).slice(-4096);
    }
    if (rawEvent.type === "patch_apply_begin" && rawEvent.call_id) {
      pendingFileChanges.set(
        JSON.stringify([rawEvent.thread_id || threadId || null, rawEvent.call_id]),
        rawEvent.changes,
      );
      if (rewindObserver?.onCodexFileChange && rawEvent.changes) {
        try { rewindObserver.onCodexFileChange(rawEvent.changes, { phase: "before" }); } catch {}
      }
    } else if (rawEvent.type === "patch_apply_end" && rawEvent.call_id) {
      pendingFileChanges.delete(
        JSON.stringify([rawEvent.thread_id || threadId || null, rawEvent.call_id]),
      );
      if (rewindObserver?.onCodexFileChange && rawEvent.changes) {
        try { rewindObserver.onCodexFileChange(rawEvent.changes, { phase: "after" }); } catch {}
      }
    }
    // The app-server transport is initialized before the managed thread and
    // OriginRouter session exist. Emit one ready event only after thread/start.
    if (rawEvent.type === "codex.initialized") return;
    // A side conversation is a forked thread of this session. Everything that
    // arrives tagged with its thread id (or the turn running on it) belongs to
    // the side stream, not the main transcript.
    if (isSideEvent(rawEvent)) {
      handleSideEvent(rawEvent);
      return;
    }
    // Authoritative level-triggered thread status from Codex app-server
    // covers both the root thread and any spawned subagent child threads.
    if (rawEvent.type === "codex.notification" && rawEvent.method === "thread/status/changed") {
      const notifiedThreadId = rawEvent.params?.threadId || rawEvent.params?.thread?.id || null;
      const observed = threadStatusTracker.observeStatus(
        notifiedThreadId,
        rawEvent.params?.status,
        { ignoreThreadIds: [...ignoredSideThreadIds, ...(sideThreadId ? [sideThreadId] : [])] },
      );
      publishThreadStatus(observed);
      if (threadId && notifiedThreadId && notifiedThreadId !== threadId) return;
    }
    if (rawEvent.type === "codex.notification"
        && (rawEvent.method === "thread/closed" || rawEvent.method === "thread/archived")) {
      const notifiedThreadId = rawEvent.params?.threadId || rawEvent.params?.thread?.id || null;
      if (notifiedThreadId && notifiedThreadId !== threadId && notifiedThreadId !== sideThreadId) {
        const observed = threadStatusTracker.clearChild(notifiedThreadId);
        publishThreadStatus(observed);
        return;
      }
    }
    const eventThread = rawEvent.thread_id || rawEvent.params?.threadId;
    const isChildThread = Boolean(threadId && eventThread && eventThread !== threadId);
    if (isChildThread && rawEvent.type !== "token_count") return;
    // Codex names the thread itself, a turn or two in, and announces it.
    // This is the conversation's real title, and it is the one the App shows.
    if (rawEvent.type === "codex.notification" && rawEvent.method === "thread/name/updated") {
      const notifiedThreadId = String(rawEvent.params?.threadId || "");
      if (!threadId || !notifiedThreadId || notifiedThreadId === threadId) {
        if (setAgentTitle(rawEvent.params?.threadName))
          void publishAgentTitle();
      }
      return;
    }
    if (['task_started', 'task_complete', 'turn_aborted'].includes(rawEvent.type)) {
      const observed = nativeTurnState.observe(rawEvent, currentTurnId, threadId);
      if (!observed.accepted) return;
      if (rawEvent.type === 'task_started') currentTurnId = observed.currentTurnId;
    }
    if (rawEvent.type === "task_started") {
      outputSampler.reset(currentTurnId);
      const turnId = currentTurnId || rawEvent.turn_id || null;
      if (rewindTurns.activeTurn()) rewindTurns.updateTurnId(turnId);
      else rewindTurns.beginTurn({ turnId });
    }
    if (rawEvent.type === "task_complete" || rawEvent.type === "turn_aborted") {
      rewindTurns.endTurn();
    }
    if (rawEvent.type === "codex.notification" && rawEvent.method === "item/agentMessage/delta") {
      const delta = codexStreamDelta(rawEvent, currentTurnId, threadId);
      if (delta != null) {
        for (const chunk of outputSampler.add(currentTurnId, delta)) enqueueOutputSample(currentTurnId, chunk);
      }
      return;
    }
    if (rawEvent.type === "task_complete" || rawEvent.type === "turn_aborted") {
      const endingTurn = rawEvent.turn_id || currentTurnId;
      const all = !threadStatusTracker.hasActiveChildren();
      if (all || rawEvent.type === "turn_aborted") {
        finishServerRequests({
          threadId, turnId: endingTurn, all,
          reason: rawEvent.type === "turn_aborted" ? "turn_aborted" : "turn_ended",
        });
      }
      enqueueOutputSample(endingTurn, outputSampler.flush(endingTurn));
      outputSampler.reset();
      currentTurnId = null;
      if (compactRequest?.nativeTurnId && compactRequest.nativeTurnId === rawEvent.turn_id &&
          (rawEvent.type === "turn_aborted" || rawEvent.error || rawEvent.status === "failed")) {
        const phase = rawEvent.type === "turn_aborted" ? "aborted" : "failed";
        void agentEventQueue.enqueue(contextCompactionEvent("codex", phase, {
          commandName: "compact", commandRequestId: compactRequest.id,
          operationId: compactRequest.operationId,
          detail: typeof rawEvent.error?.message === "string" ? rawEvent.error.message.slice(0, 512) : undefined,
        }));
        compactRequest = null;
      }
    }
    for (let event of mapCodexAppServerEvent(rawEvent, { isMainThread: !isChildThread })) {
      if (["agent.task.complete", "agent.task.aborted"].includes(event.type) && threadStatusTracker.hasActiveChildren()) {
        // Main thread paused while spawned subagent child threads are still active.
        event = { ...event, fullyIdle: false, backgroundActive: true };
      }
      if (compactRequest && event.operationId && ['context_compacting', 'context_compacted'].includes(event.activity)) {
        if (Date.now() - compactRequest.at < 300_000 &&
            (!compactRequest.operationId || compactRequest.operationId === event.operationId ||
              (event.compactionFallback && event.nativeTurnId && event.nativeTurnId === compactRequest.nativeTurnId))) {
          compactRequest.operationId = event.operationId;
          compactRequest.nativeTurnId = event.nativeTurnId;
          event = { ...event, commandName: "compact", commandRequestId: compactRequest.id };
          if (event.phase === "completed") compactRequest = null;
        }
      }
      void agentEventQueue.enqueue(applyConfiguredPricing(event, {
        // A session override moves the session onto another provider, so the
        // price table has to follow it — otherwise the session is billed at
        // the device route's rate.
        ...resolvePricingTarget(config, sessionModel, {
          provider: providerResult.provider,
          model: pricingModel,
        }),
        source: providerResult.source,
      }));
    }
  });

  // ---- Side conversation (codex /side, /btw) ----
  //
  // The TUI's `side.rs`, mapped onto one thread of this session: fork the
  // parent thread as ephemeral, pin the side developer instructions on it,
  // inject the boundary prompt so the model knows inherited history is
  // reference-only, and run its turns under the same permission pin. One side
  // per session — opening a second focuses the one that exists, and closing
  // discards it.

  const isSideEvent = (event) => {
    if (!sideThreadId) return false;
    const eventThread = event?.thread_id || event?.params?.threadId;
    if (eventThread === sideThreadId) return true;
    const eventTurn = event?.turn_id || event?.params?.turnId;
    return sideTurnId != null && eventTurn != null && eventTurn === sideTurnId;
  };

  const emitSideEvent = (event) =>
    agentEventQueue.enqueue({
      type: AGENT_SIDE_EVENT,
      provider: "codex",
      sessionId,
      sideThreadId,
      event,
    });

  const handleSideEvent = (rawEvent) => {
    if (rawEvent.type === "task_started") {
      sideTurnId = rawEvent.turn_id || sideTurnId;
    } else if (rawEvent.type === "task_complete" || rawEvent.type === "turn_aborted") {
      if (!rawEvent.turn_id || rawEvent.turn_id === sideTurnId) sideTurnId = null;
    }
    // The text stream of the side thread is streamed like the main one's:
    // deltas ride as text.delta so the panel can paint as it arrives, the
    // completed message closes it out.
    if (rawEvent.type === "codex.notification"
      && rawEvent.method === "item/agentMessage/delta") {
      const delta = codexStreamDelta(rawEvent, sideTurnId, sideThreadId);
      if (delta != null) {
        emitSideEvent({ type: "agent.text.delta", provider: "codex", text: delta });
      }
      return;
    }
    for (const event of mapCodexAppServerEvent(rawEvent)) {
      emitSideEvent(event);
    }
  };

  const startSideTurn = async (text) => {
    const result = await client.startTurn(withCodexTurnPermission({
      threadId: sideThreadId,
      input: textInput(text),
      // Codex replaces the collaboration settings on each turn.
      collaborationMode: buildCodexCollaborationMode(
        currentMode, model, sessionEffort, CODEX_SIDE_DEVELOPER_INSTRUCTIONS,
      ),
    }));
    sideTurnId = result?.turn?.id || sideTurnId;
    emitSideEvent({ type: "user.text", provider: "codex", text });
  };

  const openSide = async () => {
    if (sideThreadId) return { opened: true, already: true };
    if (!threadId) return { opened: false, reason: "thread_not_ready" };
    // The fork is ephemeral and reads the parent's whole history; the
    // response's turn payload is not needed (`excludeTurns` only skips
    // hydrating the reply, never the inherited context).
    const fork = await client.forkThread(threadId, withCodexThreadPermission({
      ephemeral: true,
      excludeTurns: true,
      developerInstructions: CODEX_SIDE_DEVELOPER_INSTRUCTIONS,
    }));
    const forkedId = fork?.thread?.id;
    if (!forkedId) return { opened: false, reason: "fork_failed" };
    sideThreadId = forkedId;
    ignoredSideThreadIds.add(String(forkedId));
    threadStatusTracker.clearChild(forkedId);
    sideTurnId = null;
    try {
      await client.injectItems(sideThreadId, [codexSideBoundaryItem()]);
    } catch (error) {
      await client.unsubscribeThread(sideThreadId).catch(() => {});
      sideThreadId = null;
      throw error;
    }
    await agentEventQueue.enqueue({
      type: AGENT_SIDE_OPENED_EVENT,
      provider: "codex",
      sessionId,
      sideThreadId,
      // Honest capability label — the App prints this on the panel header.
      capability: "read_only_tools",
    });
    return { opened: true };
  };

  const closeSide = async () => {
    if (!sideThreadId) return { closed: false };
    const closing = sideThreadId;
    ignoredSideThreadIds.add(String(closing));
    threadStatusTracker.clearChild(closing);
    if (sideTurnId) {
      await client.interruptTurn(closing, sideTurnId).catch(() => {});
    }
    await client.unsubscribeThread(closing).catch(() => {});
    sideThreadId = null;
    sideTurnId = null;
    await agentEventQueue.enqueue({
      type: AGENT_SIDE_CLOSED_EVENT,
      provider: "codex",
      sessionId,
      sideThreadId: closing,
    });
    return { closed: true };
  };

  // ---- Slash commands (agent.command) ----

  const commandResult = (command, fields) =>
    buildCommandResultEvent({
      sessionId,
      requestId: command.requestId,
      command: command.name || command.kind,
      ...fields,
    });

  const handleAgentCommand = async (payload) => {
    const command = normalizeCommandPayload(payload);
    // The side channel uses the same wire type; it is not a slash command.
    if (command.kind === COMMAND_KIND_SIDE_CLOSE) {
      // Closing is idempotent: a close that finds no side thread still
      // achieved the state the reader asked for, so it is not a refusal.
      const { closed } = await closeSide();
      await agentEventQueue.enqueue(commandResult(command, {
        accepted: true,
        action: closed ? "side_closed" : "side_already_closed",
      }));
      return true;
    }
    if (command.kind === COMMAND_KIND_SIDE_MESSAGE) {
      if (!command.text) {
        await agentEventQueue.enqueue(commandResult(command, {
          accepted: false, reason: "empty_message",
        }));
        return false;
      }
      const opened = await openSide();
      if (!opened.opened) {
        await agentEventQueue.enqueue(commandResult(command, {
          accepted: false, reason: opened.reason || "side_open_failed",
        }));
        return false;
      }
      await startSideTurn(command.text);
      await agentEventQueue.enqueue(commandResult(command, {
        accepted: true, action: "side_message",
      }));
      return true;
    }

    switch (command.name) {
      case "side":
      case "btw": {
        try {
          const opened = await openSide();
          if (!opened.opened) {
            await agentEventQueue.enqueue(commandResult(command, {
              accepted: false, reason: opened.reason || "side_open_failed",
            }));
            return false;
          }
          await agentEventQueue.enqueue(commandResult(command, {
            accepted: true, action: "side_opened",
          }));
          if (command.args) await startSideTurn(command.args);
          return true;
        } catch (error) {
          await agentEventQueue.enqueue(commandResult(command, {
            accepted: false, reason: String(error?.message || "side_open_failed").slice(0, 512),
          }));
          return false;
        }
      }
      case "compact": {
        if (currentTurnId || (compactRequest && Date.now() - compactRequest.at < 300_000)) {
          await agentEventQueue.enqueue(commandResult(command, {
            accepted: false, reason: "turn_in_progress",
          }));
          return false;
        }
        compactRequest = { id: command.requestId, at: Date.now() };
        try {
          await client.compactThread(threadId);
        } catch (error) {
          compactRequest = null;
          await agentEventQueue.enqueue(commandResult(command, {
            accepted: false, reason: error?.message || "compact_failed",
          }));
          return false;
        }
        await agentEventQueue.enqueue(commandResult(command, { accepted: true }));
        return true;
      }
      case "init": {
        const accepted = await sendMessage(CODEX_INIT_PROMPT, command.requestId, "command", command);
        await agentEventQueue.enqueue(commandResult(command, { accepted }));
        return accepted;
      }
      case "review": {
        const target = command.args
          ? { type: "custom", instructions: command.args }
          : { type: "uncommittedChanges" };
        await sendAgentEvent({
          type: "user.text", provider: "codex",
          text: `/review${command.args ? ` ${command.args}` : ""}`,
          commandName: "review", commandRequestId: command.requestId,
        });
        const result = await client.request("review/start", {
          threadId,
          target,
          delivery: "inline",
        });
        await agentEventQueue.enqueue(commandResult(command, {
          accepted: Boolean(result?.turn?.id || result),
        }));
        return true;
      }
      case "status": {
        const thread = threadId
          ? await client.readThread(threadId).catch(() => null)
          : null;
        await agentEventQueue.enqueue(commandResult(command, {
          accepted: true,
          action: "status",
          data: {
            threadId,
            model,
            mode: currentMode,
            effort: sessionEffort,
            turnInProgress: Boolean(currentTurnId),
            thread: thread?.thread || null,
          },
        }));
        return true;
      }
      case "usage": {
        const usage = await client.accountUsage().catch((error) => ({
          error: String(error?.message || "usage_read_failed"),
        }));
        const ok = !usage?.error;
        await agentEventQueue.enqueue(commandResult(command, {
          accepted: ok,
          action: "usage",
          data: usage,
          ...(usage?.error ? { reason: usage.error } : {}),
        }));
        return ok;
      }
      case "diff": {
        const result = await client.gitDiff(cwd);
        await agentEventQueue.enqueue(commandResult(command, {
          accepted: true,
          action: "diff",
          data: { sha: result?.sha || null, diff: String(result?.diff || "") },
        }));
        return true;
      }
      case "mcp": {
        const servers = await client.mcpServerStatus().catch((error) => ({
          error: String(error?.message || "mcp_status_failed"),
        }));
        const ok = !servers?.error;
        if (ok) await publishContextMcpStatus(servers);
        await agentEventQueue.enqueue(commandResult(command, {
          accepted: ok,
          action: "mcp",
          data: servers,
          ...(servers?.error ? { reason: servers.error } : {}),
        }));
        return ok;
      }
      case "goal": {
        // The goal record reduces to its objective text; "no goal" and
        // "just cleared" still answer with a map — a null `data` would be
        // dropped by the result builder and the reader would see nothing.
        const goalText = (record) =>
          typeof record === "string"
            ? record
            : record?.objective ?? record?.text ?? null;
        if (!command.args) {
          const goal = await client.getThreadGoal(threadId).catch(() => null);
          await agentEventQueue.enqueue(commandResult(command, {
            accepted: true,
            action: "goal",
            data: { goal: goalText(goal?.goal) },
          }));
          return true;
        }
        if (command.args === "clear") {
          await client.clearThreadGoal(threadId, { origin: "user" });
          await agentEventQueue.enqueue(commandResult(command, {
            accepted: true,
            action: "goal_cleared",
            data: { goal: null },
          }));
          return true;
        }
        const result = await client.setThreadGoal(threadId, {
          objective: command.args,
          status: "active",
          origin: "user",
        });
        await agentEventQueue.enqueue(commandResult(command, {
          accepted: true,
          action: "goal_set",
          data: { goal: goalText(result?.goal) ?? command.args },
        }));
        return true;
      }
      case "rename": {
        const nextTitle = safeTitleText(command.args);
        if (!nextTitle || !threadId) {
          await agentEventQueue.enqueue(commandResult(command, {
            accepted: false, reason: "missing_name",
          }));
          return false;
        }
        if (!isCurrentNativeRename(relayAccount.stateDir, "codex", threadId, nextTitle, payload)) return false;
        await client.setThreadName(threadId, nextTitle);
        titleIsCustom = true;
        setAgentTitle(nextTitle);
        void publishAgentTitle();
        await agentEventQueue.enqueue(commandResult(command, { accepted: true }));
        return true;
      }
      case "ps": {
        const page = await client.listBackgroundTerminals(threadId).catch(() => null);
        await agentEventQueue.enqueue(commandResult(command, {
          accepted: true,
          action: "terminals",
          data: { terminals: page?.data || [] },
        }));
        return true;
      }
      case "stop": {
        const page = await client.listBackgroundTerminals(threadId).catch(() => null);
        const terminals = page?.data || [];
        let terminated = 0;
        for (const terminal of terminals) {
          const result = await client
            .terminateBackgroundTerminal(threadId, terminal.processId)
            .catch(() => null);
          if (result?.terminated) terminated += 1;
        }
        await agentEventQueue.enqueue(commandResult(command, {
          accepted: true,
          action: "terminals_stopped",
          data: { terminated, total: terminals.length },
        }));
        return true;
      }
      default: {
        await agentEventQueue.enqueue(commandResult(command, {
          accepted: false, reason: "unsupported",
        }));
        return false;
      }
    }
  };

  const sendMessage = async (message, messageId = null, origin = null, command = null, payload = {}) => {
    const text = String(message || "").trim();
    if (!threadId) return false;
    let staged = [];
    if (payload.attachments?.length || payload.content?.length) {
      try {
        staged = await stageMessageAttachments(text, payload, {
          store: attachmentStore, conversationKey: localAgentBridge?.resolvedConversationId || options.conversationId || sessionId,
        });
      } catch { return false; }
    }
    if (!text && !staged.length) return false;
    const input = staged.length ? buildCodexAppServerInputs(text, staged) : textInput(text);
    if (origin !== "supervisor" && origin !== "command") {
      const normalizedMessageId = typeof messageId === "string" && messageId.trim() ? messageId.trim() : null;
      const active = rewindTurns.activeTurn();
      if (!active) {
        rewindTurns.beginTurn({ turnId: currentTurnId || null, messageId: normalizedMessageId });
      } else if (currentTurnId && active.turnId !== currentTurnId) {
        // A new native turn started while the previous bookkeeping was open.
        rewindTurns.endTurn();
        rewindTurns.beginTurn({ turnId: currentTurnId, messageId: normalizedMessageId });
      } else if (normalizedMessageId && !active.messageId) {
        rewindTurns.assignMessageId?.(normalizedMessageId);
      }
    }
    if (!currentTurnId) {
      await sendAgentEvent({
        type: "agent.task.started",
        provider: "codex",
        id: messageId || rewindTurns.currentTurnId() || `turn:${Date.now()}`,
        userTurnStarted: origin !== "supervisor" && origin !== "command",
      });
    }
    await sendAgentEvent({
      type: "user.text",
      provider: "codex",
      text,
      ...stagedClientRefs(staged),
      ...(origin === "supervisor" ? { origin: "supervisor" } : {}),
      ...(command ? {
        commandName: command.name,
        commandLine: `/${command.name}`,
        commandRequestId: command.requestId,
      } : {}),
      eventId: messageId ? `local-message-${messageId}` : undefined,
    });
    if (currentTurnId) {
      try {
        await client.request("turn/steer", {
          threadId,
          expectedTurnId: currentTurnId,
          input,
        });
        return true;
      } catch (error) {
        const messageText = String(error?.message || "");
        // If the previous turn finished just before turn/completed was parsed
        // on stdout, turn/steer rejects with "no active turn to steer" or an
        // expected-turn mismatch; clear the stale id and start a new turn.
        if (!/no active turn to steer|expected.*turn.*id|turn.*not.*active/i.test(messageText)) {
          throw error;
        }
        currentTurnId = null;
      }
    }
    // Re-pin on every turn. `turn/start` documents all three permission fields
    // as applying "for this turn and subsequent turns", so the thread carries
    // forward whatever the last request set — and Codex itself upgrades an
    // omitted `approvalsReviewer` to its Guardian subagent when the model
    // requires auto-review. Sending them here is what keeps the approval path
    // pointed at the App for the whole session, not just its first request.
    const result = await client.startTurn(withCodexTurnPermission({
      threadId,
      input,
      // The level the reader chose rides inside the collaboration mode, which
      // is the only place the app-server reads it from when a mode is set.
      // A turn that starts right after a change must be on the new level
      // rather than on the thread's older one.
      collaborationMode: collaborationModeWithInstructions(currentMode, model, sessionEffort),
    }));
    currentTurnId = nativeTurnState.acknowledgeStart(result?.turn?.id, currentTurnId);
    if (rewindTurns.activeTurn()) rewindTurns.updateTurnId(currentTurnId);
    const gatewayResponseIds = gatewayResponseIdsFromTurnResult(result);
    if (gatewayResponseIds.length) {
      await sendAgentEvent({
        type: "agent.activity",
        provider: "codex",
        activity: "gateway_response",
        summary: "Codex gateway response received",
        gatewayResponseIds,
        responseId: gatewayResponseIds[0],
        metadata: { gateway_response_id: gatewayResponseIds[0] },
      });
    }
    return true;
  };

  const stopSession = async (signal = null, code = 0, { exitProcess = false, reason = null } = {}) => {
    if (stopped) return;
    stopped = true;
    const isIdleTimeout = reason === "idle_timeout";
    outputSampler.reset();
    deviceToolApproval.close();
    stopHeartbeat();
    await agentEventQueue.drain();
    await interactions.cancelAll("session_stopped");
    await localAgentBridge?.sendEvent({
      type: "session.exited",
      provider: "codex",
      runtime: "codex-app-server",
      sessionId,
      code: code ?? null,
      signal: signal ?? null,
      ...(isIdleTimeout ? { reason: "idle_timeout", preserveActivityAt: true } : {}),
    });
    const terminalStatus = (isIdleTimeout || signal)
      ? "stopped"
      : code === 0
        ? "completed"
        : "failed";
    await localAgentBridge?.close(terminalStatus);
    localAgentBridge = null;
    releaseManagedThreadLock();
    turnTracker.terminate();
    // The side thread is ephemeral: its turns are interrupted and the thread
    // is unsubscribed here, so nothing of it is left running after the session.
    if (sideThreadId) {
      const closing = sideThreadId;
      ignoredSideThreadIds.add(String(closing));
      threadStatusTracker.clearChild(closing);
      sideThreadId = null;
      if (sideTurnId)
        await client.interruptTurn(closing, sideTurnId).catch(() => {});
      sideTurnId = null;
      await client.unsubscribeThread(closing).catch(() => {});
    }
    if (currentTurnId && threadId)
      await client.interruptTurn(threadId, currentTurnId).catch(() => {});
    client.disconnect();
    await remoteCodingProxyManager?.stop().catch(() => {});
    await originrouterCodingProxy?.stop().catch(() => {});
    originrouterCodingProxy = null;
    try {
      patchSessionExit({
        sessionId,
        status: "exited",
        code,
        signal,
        exitedAt: new Date().toISOString(),
      });
    } catch {}
    await send("session.exited", { code, signal });
    await report("session.exited", {
      code,
      signal,
      ...(isIdleTimeout ? { reason: "idle_timeout", preserveActivityAt: true } : {}),
    });
    await syncCatalog(terminalStatus, {
      preserveActivityAt: isIdleTimeout,
    });
    await runtimeReporter.flush();
    await telemetry.uploader?.flush().catch(() => {});
    telemetry.queue.close();
    if (exitProcess) {
      setImmediate(() => process.exit(code ? 1 : 0));
    }
  };

  const handleRemoteEvent = async (payload) => {
    if (payload?.type === "agent.device_tool.approval") return deviceToolApproval.start(payload);
    if (payload?.type === "agent.device_tool.cancel") return deviceToolApproval.cancel(payload.requestId);
    if (!payload) return false;
    if (payload.type === "agent.interactions.snapshot.request") {
      const sessionIds = Array.isArray(payload.sessionIds)
        ? payload.sessionIds
        : [];
      if (!sessionIds.includes(sessionId)) return false;
      await send("agent.interactions.snapshot", {
        requestId: payload.requestId,
        interactions: interactions.snapshot(),
        events: recentEvents,
        mode: currentMode,
        commands: sessionCommands,
        // The wire fact is the thread's liveness, not its id — the App
        // answers sideOpen from this and never needs the thread id itself.
        sideOpen: Boolean(sideThreadId),
        sideCapability: "read_only_tools",
        autonomyProfile,
        autonomy: buildAutonomyStatusEvent({
          provider: "codex",
          runtime: "codex-app-server",
          profile: autonomyProfile,
          allowedScopes: autonomyAllowedScopes,
        }),
      });
      return true;
    }
    if (payload.sessionId !== sessionId) return false;
    if (payload.type === AGENT_COMMAND_TYPE) {
      return handleAgentCommand(payload);
    }
    if (payload.type === "agent.history.request") {
      await refreshTranscriptPath();
      const history = readCodexConversationHistory(transcriptPath, {
        beforeCursor: payload.beforeCursor,
        limit: payload.limit,
        historyVersion: payload.historyVersion,
        body: payload.body,
        outline: payload.outline,
        aroundMessageId: payload.aroundMessageId,
        aroundIndex: payload.aroundIndex,
        afterCursor: payload.afterCursor,
      });
      const pendingReason = transcriptPendingReason(payload, history, {
        live: !stopped,
        launching: runtimeStarting,
        turnState: currentTurnId ? "running" : turnTracker.snapshot().turnState,
        events: recentEvents,
        initialMessagePending,
        resumePending: options.resume && !transcriptPath && Date.now() - sessionStartedAtMs < 5000,
      });
      await send("agent.history.page", {
        requestId: payload.requestId,
        ...history,
        ...(pendingReason ? { transcriptPending: true, pendingReason } : {}),
        detailProfile: detail.profile,
        detailSource: detail.source,
      });
      return true;
    }
    if (payload.type === "agent.message" || payload.type === "terminal.input") {
      return sendMessage(
        payload.message || payload.data,
        payload.messageId || payload.commandId || null,
        payload.origin, null, payload,
      );
    }
    if (payload.type === "agent.interaction.resolve") {
      try {
        return interactions.resolve(payload).accepted;
      } catch (error) {
        const failedResult = {
          type: "agent.interaction.result",
          interactionId: payload?.interactionId,
          responseId: payload?.responseId,
          status: "failed",
          reason: error.message,
        };
        await localAgentBridge?.sendEvent(failedResult);
        await send("agent.interaction.result", failedResult);
        return false;
      }
    }
    if (payload.type === "agent.mode.set") {
      const mode = String(payload.mode || "");
      if (!CODEX_MODES.some((item) => item.id === mode)) {
        await reportMode(payload.requestId || null, {
          accepted: false,
          reason: "mode_unsupported",
        });
        return false;
      }
      if (!threadId) {
        pendingModePayload = payload;
        return true;
      }
      // The permission pin rides along: `thread/settings/update` replaces the
      // values it carries, so a settings update that named only the
      // collaboration mode would leave the thread's approvals wherever the last
      // turn put them.
      //
      // The reasoning level rides along too, for the same reason: a mode
      // replaces the previous mode's settings, so a mode that left the level
      // out would clear the one the reader chose.
      try {
        await client.updateThreadSettings(withCodexTurnPermission({
          threadId,
          collaborationMode: collaborationModeWithInstructions(mode, model, sessionEffort),
        }));
        currentMode = mode;
        await reportMode(payload.requestId || null, { accepted: true });
        return true;
      } catch (error) {
        await reportMode(payload.requestId || null, {
          accepted: false,
          reason: String(error?.message || "mode_change_failed").slice(0, 256),
        });
        return false;
      }
    }
    if (payload.type === "agent.model.set") {
      return applySessionModel(payload);
    }
    if (payload.type === "agent.effort.set") {
      return applyEffort(payload);
    }
    if (payload.type === "agent.autonomy.set") {
      try {
        const next = resolveAgentAutonomyConfiguration(payload, { stateDir, currentPolicy: approvalPolicy });
        permissionState.capture(next, { changed: true });
        autonomyProfile = next.profile;
        approvalPolicy = next.approvalPolicy;
        aiReviewPolicy = next.aiReviewPolicy;
        autonomyAllowedScopes = next.allowedScopes;
        // The profile is enforced by our broker, so the local switch above is
        // the one that decides anything. The pin is pushed as well: it is what
        // the profile is supposed to mean at the thread level (see
        // withCodexTurnPermission), and it repairs a thread written by an
        // older client. A failed push does not undo the profile — the state is
        // already local and authoritative — so it is reported, not returned.
        if (threadId) {
          await client.updateThreadSettings(withCodexTurnPermission({
            threadId,
          })).catch((error) => {
            void sendAgentEvent({
              type: "agent.adapter.status",
              provider: "codex",
              state: "permission_pin_failed",
              message: error.message,
            });
          });
        }
        await reportAutonomy(payload.requestId || null, { accepted: true });
        return true;
      } catch (error) {
        await sendAgentEvent(buildAutonomyStatusEvent({
          provider: "codex",
          runtime: "codex-app-server",
          profile: autonomyProfile,
          allowedScopes: autonomyAllowedScopes,
          approvalPolicy,
          requestId: payload.requestId || null,
          aiReviewPolicy,
          accepted: false,
          reason: error.code || error.message,
        }));
        return false;
      }
    }
    if (payload.type === "agent.supervisor.interrupt") {
      if (!threadId || !currentTurnId || payload.turnId !== currentTurnId) return false;
      await client.interruptTurn(threadId, currentTurnId);
      return true;
    }
    if (payload.type === "terminal.interrupt" && currentTurnId) {
      await client.interruptTurn(threadId, currentTurnId);
      return true;
    }
    if (payload.type === "session.stop") {
      await stopSession("SIGTERM", 0, { exitProcess: true, reason: payload.reason || null });
      return true;
    }
    return false;
  };


  for (const signal of ["SIGHUP", "SIGINT", "SIGTERM"]) {
    const handler = () =>
      void stopSession(signal).catch(() => {}).finally(() =>
        process.exit(signal === "SIGINT" ? 130 : 0),
      );
    signalHandlers.set(signal, handler);
    process.on(signal, handler);
  }

  try {
    const routedBaseUrl = providerResult.env.OPENAI_BASE_URL || process.env.OPENAI_BASE_URL;
    if (options.resume && savedProviderIsOriginrouter && !routedBaseUrl) {
      throw new Error(
        "This Codex conversation was created with an OriginRouter route, but no Codex route is currently configured on this device.",
      );
    }
    const activeCodexTarget = options.nativeConfig === true
      ? null
      : resolveActiveConcreteTarget("codex", {
          config,
          providerResult,
          sessionModel,
        });
    const codexContextWindow = activeCodexTarget?.model
      ? resolveModelContextWindow({
          config,
          modelId: activeCodexTarget.model,
          providerName: activeCodexTarget.provider,
          catalogue: effortCatalogue,
        })
      : null;
    await client.connect({
      cwd,
      env: { ...process.env, ...providerResult.env },
      throwOnInitError: true,
      configArgs: [
        ...(String(options.runId || "").startsWith("acr_") ? codexAgentGatewayConfigArgs(sessionId, {stateDir}) : []),
        ...codexAgentGatewayConfigArgs(sessionId, {deviceTools:true,deviceToolGroups:toolGroups,stateDir}),
      ],
      modelProvider: options.nativeConfig !== true && routedBaseUrl
        ? {
            id: "originrouter_proxy",
            ...(savedProviderIsOriginrouter ? { exactId: savedModelProvider, cwd } : {}),
            name: "OriginRouter Route",
            baseUrl: routedBaseUrl,
            ...(modelControlForTransport(providerResult.source) === "supported" ? {
              modelCatalogUrl: `${String(routedBaseUrl).replace(/\/+$/, "")}/codex-models`,
            } : {}),
            ...(codexContextWindow != null ? { contextWindow: codexContextWindow } : {}),
            envKey: "OPENAI_API_KEY",
            wireApi: "responses",
          }
        : null,
    });
    // The thread-level pin. `thread/resume` takes the same fields, and a
    // resumed thread inherits whatever settings it was last written with, so
    // both paths send the full set rather than only the freshly started one.
    const isZeroTurnCodexConversation = () => {
      if (resumeInfo?.rolloutPath && existsSync(resumeInfo.rolloutPath)) return false;
      const lookupId = options.conversationId || "";
      if (!lookupId) return false;
      let catalog = null;
      try {
        catalog = new AgentCatalog({ stateDir: relayAccount.stateDir });
        const conv = catalog.getConversation(lookupId);
        if (!conv) return false;
        if (conv.transcript_locator && existsSync(conv.transcript_locator)) return false;
        return !String(conv.first_prompt_preview || "").trim()
          && !String(conv.last_message_preview || "").trim();
      } catch {
        return false;
      } finally {
        try { catalog?.close(); } catch {}
      }
    };
    const threadOptions = withCodexThreadPermission({
      cwd, model, ...(instructions ? { developerInstructions: instructions } : {}),
    });
    if (options.resume) claimManagedThreadLock(options.resume, { required: true });
    let thread;
    if (options.resume) {
      if (resumeInfo?.archived) {
        await client.request("thread/unarchive", { threadId: options.resume }).catch(() => {});
      }
      try {
        thread = await client.resumeThread(options.resume, threadOptions);
      } catch (resumeError) {
        const msg = String(resumeError?.message || "");
        if (/is archived/i.test(msg)) {
          await client.request("thread/unarchive", { threadId: options.resume });
          thread = await client.resumeThread(options.resume, threadOptions);
        } else if (/no rollout found for thread id/i.test(msg)) {
          if (isZeroTurnCodexConversation()) {
            // Codex defers rollout file creation until the first turn; a
            // zero-turn session closed before any message has no rollout on
            // disk, so reopening it starts a fresh backing thread cleanly.
            thread = await client.startThread({ ...threadOptions, ephemeral: false });
          } else {
            throw new Error(
              "The local Codex rollout file for this conversation is missing on disk and cannot be resumed.",
            );
          }
        } else {
          throw resumeError;
        }
      }
    } else {
      thread = await client.startThread({ ...threadOptions, ephemeral: false });
    }
    threadId = thread?.thread?.id;
    if (!threadId)
      throw new Error("Codex app-server did not return a thread id.");
    const initialThreadStatus = threadStatusTracker.reset(threadId, thread?.thread?.status);
    claimManagedThreadLock(threadId);
    // A resumed thread already carries its name, and a fresh one may too.
    // The App-server answers `thread/start` and `thread/resume` with the
    // thread's own metadata, name included — so the title a conversation
    // had before it was closed is available the moment it is reopened.
    setAgentTitle(thread?.thread?.name);
    // Codex may select its configured default model when thread/start omits
    // one. Collaboration-mode settings require that resolved model to be an
    // explicit string, so retain the value returned by the App Server before
    // issuing thread/settings/update or turn/start.
    model = model || thread?.model || thread?.thread?.model;
    if (!model)
      throw new Error("Codex app-server did not return a resolved model.");
    if (thread?.thread?.path && existsSync(thread.thread.path)) {
      transcriptPath = thread.thread.path;
    }
    await refreshTranscriptPath();

    await send("session.started", {
      command: "codex app-server",
      args: rawArgs,
      cwd,
      agent: "codex",
      runtime: "codex-app-server",
      executor: "app-server",
      startedBy: options.resume ? "app-resume" : "local-app-server",
    });
    await report("session.started", {
      runtime: "codex-app-server",
      supportsSubagentInput: true,
      executor: "app-server",
    });
    localAgentBridge = new LocalAgentBridgeClient({
      stateDir,
      sessionId,
      turnTracker,
      onConnectionChange: (connected) => {
        relayViaDaemon = connected;
      },
      onCommand: async (payload) => {
        if (["agent.subagent.input", "agent.subagent.inspect"].includes(payload?.type)) {
          return handleCodexSubagentInput(client.request.bind(client), () => threadId, payload, localAgentBridge);
        }
        try {
          const applied = await handleRemoteEvent(payload);
          if (payload?.type === "agent.supervisor.interrupt") {
            await localAgentBridge?.sendEvent({
              type: "agent.recovery.interrupt_result", requestId: payload.requestId,
              turnId: payload.turnId, accepted: applied !== false,
            });
          }
          if (payload?.type === "agent.message") {
            await localAgentBridge?.sendEvent({
              type: "agent.message.result",
              messageId: payload.messageId || payload.commandId,
              accepted: applied !== false,
            });
          }
          return applied;
        } catch (error) {
          if (payload?.type === "agent.supervisor.interrupt") {
            await localAgentBridge?.sendEvent({
              type: "agent.recovery.interrupt_result", requestId: payload.requestId,
              turnId: payload.turnId, accepted: false,
            });
            return false;
          }
          const reason = String(error?.code || error?.message || "agent_command_failed")
            .slice(0, 512);
          if (payload?.type === AGENT_COMMAND_TYPE) {
            await agentEventQueue.enqueue(commandResult(normalizeCommandPayload(payload), {
              accepted: false, reason,
            }));
            return false;
          }
          await localAgentBridge?.sendEvent({
            type: "agent.task.failed",
            commandType: String(payload?.type || "unknown").slice(0, 64),
            messageId: payload?.messageId || payload?.commandId,
            error: reason,
          });
          if (payload?.type === "agent.message") {
            await localAgentBridge?.sendEvent({
              type: "agent.message.result",
              messageId: payload.messageId || payload.commandId,
              accepted: false,
              reason,
            });
          }
          return false;
        }
      },
    });
    relayViaDaemon = await localAgentBridge.start({
      nativeConfig: options.nativeConfig === true,
      sessionId,
      sessionKind: collaborationWorker ? "collaboration" : "interactive",
      conversationId: options.conversationId || sessionId,
      runId: options.runId || sessionId,
      agent: "codex",
      title: sessionTitle(),
      titleIsCustom: Boolean(requestedTitle && !agentTitle),
      deviceId: effectiveDeviceId,
      deviceName: device.displayName || device.host,
      cwd,
      workspaceTrusted: true,
      pid: client.child?.pid || process.pid,
      startedAt: new Date().toISOString(),
      nativeSessionId: threadId,
      runtime: "codex-app-server",
      supportsSubagentInput: true,
      supportsRuntimeRecovery: true,
      supportsDeviceTools: toolGroups.length > 0,
      injectionToolGroups: toolGroups,
      customInstructionsTokens: estimateTokens(instructions),
      provider: providerResult.provider?.name,
      model,
      permissionProfile: autonomyProfile,
      startedBy: collaborationWorker ? "collaboration-runtime"
        : process.env.ORIGINROUTER_MANAGED_AGENT === "1"
          ? (options.resume ? "app-resume" : "app-remote")
          : "local-app-server",
      managed: process.env.ORIGINROUTER_MANAGED_AGENT === "1",
      mode: currentMode,
      modeControl: "supported",
      availableModes: CODEX_MODES,
      commandMenu: sessionCommands,
      autonomyProfile,
      autonomyControl: "supported",
      allowedAutonomyScopes: autonomyAllowedScopes,
      detailProfile: detail.profile,
      detailSource: detail.source,
      transcriptPath,
      resumePending: Boolean(options.resume && !transcriptPath),
    });
    void client.mcpServerStatus().then(publishContextMcpStatus).catch(() => {});
    stopHeartbeat = collaborationWorker
      ? () => {}
      : startAgentSessionHeartbeat({
          sessionId,
          ...relayAccount,
          getTurnState: () => turnTracker.snapshot(),
        });
    await syncCatalog("running");
    appendSessionStart({
      sessionId,
      deviceId: effectiveDeviceId,
      agent: "codex",
      command: "codex app-server",
      args: rawArgs,
      cwd,
      pid: client.child?.pid,
      executor: "app-server",
      runtime: "codex-app-server",
      startedBy: collaborationWorker ? "collaboration-runtime" : "local-app-server",
      startedAt: new Date().toISOString(),
      status: "running",
    });
    // The session's command list is its own, built when the session came up.
    // Late joiners get the same list again in the interactions snapshot.
    await sendAgentEvent(buildCommandsEvent({
      sessionId,
      provider: "codex",
      commands: sessionCommands,
    }));
    await reportMode();
    await reportAutonomy();
    await reportDetail();
    // The session states its model as soon as it is ready. A session nobody
    // has touched yet still answers on the device route, and the App needs
    // to hear that — including whether this transport can change it — before
    // it can offer a choice.
    await nativeControl.refresh();
    await reportSessionModel(null, launchModel?.applied === false
      ? { accepted: false, reason: launchModel.reason } : {});
    // And the effort it runs on. A session nobody has put on a level yet is
    // on the model's own default, and saying so is what lets the App offer
    // the choice at all.
    await reportSessionEffort(null, requestedLaunchEffort && sessionEffort !== requestedLaunchEffort
      ? { accepted: false, reason: "effort_level_unsupported" } : {});
    if (pendingModePayload) {
      const payload = pendingModePayload;
      pendingModePayload = null;
      await handleRemoteEvent(payload);
    }
    if (pendingEffortPayload) {
      const payload = pendingEffortPayload;
      pendingEffortPayload = null;
      await applyEffort(payload);
    }
    await sendAgentEvent({ type: "agent.capabilities", provider: "codex", promptCapabilities: ATTACHMENT_CAPABILITIES });
    runtimeStarting = false;
    await sendAgentEvent({ type: "agent.ready", provider: "codex" });
    if (initialThreadStatus.state !== "idle") {
      await sendAgentEvent({
        type: "agent.turn.state",
        provider: "codex",
        state: initialThreadStatus.state,
        source: "codex_thread_status",
      });
    }
    process.stderr.write("[originrouter] Managed Codex session ready.\n");
    if (options.initialMessage) {
      try {
        await sendMessage(options.initialMessage, `launch:${sessionId}`);
      } finally {
        initialMessagePending = false;
      }
    }

    const appServerExit = await new Promise((resolve, reject) => {
      client.child?.once("exit", (code, signal) => resolve({ code, signal }));
      client.child?.once("error", reject);
    });
    if (!stopped) {
      const exitCode = appServerExit?.code ?? (appServerExit?.signal ? 1 : 0);
      await stopSession(appServerExit?.signal ?? null, exitCode);
      if (exitCode != 0) process.exitCode = exitCode;
    }
  } catch (error) {
    if (!stopped) {
      const rawMessage = String(error?.message || error?.code || "codex_app_server_failed");
      const stderrDetail = codexStderrTail.trim();
      const detailedMessage = (stderrDetail && !rawMessage.includes(stderrDetail.slice(0, 80))
        ? `${rawMessage}\n${stderrDetail}`
        : rawMessage).slice(0, 2048);
      if (detailedMessage && error instanceof Error && detailedMessage !== error.message) {
        error.message = detailedMessage;
      }
      deviceToolApproval.close();
      await serverRequests.finishTurn({ all: true, reason: "session_error" });
      await interactions.cancelAll("session_error");
      const stampedError = turnTracker.stampEvent({
        type: "session.error",
        message: detailedMessage,
      });
      await localAgentBridge?.sendEvent({
        type: "agent.task.failed",
        provider: "codex",
        error: detailedMessage,
      });
      await localAgentBridge?.sendEvent({
        type: "session.error",
        provider: "codex",
        runtime: "codex-app-server",
        sessionId,
        message: detailedMessage,
        turn_state: stampedError.turn_state,
        turn_seq: stampedError.turn_seq,
      });
      await send("session.error", {
        message: detailedMessage,
        turn_state: stampedError.turn_state,
        turn_seq: stampedError.turn_seq,
      });
      await report("session.error", {
        message: detailedMessage,
        turn_state: stampedError.turn_state,
        turn_seq: stampedError.turn_seq,
      });
      await stopSession(null, 1).catch(() => {});
    }
    throw error;
  } finally {
    releaseManagedThreadLock();
    await remoteCodingProxyManager?.stop().catch(() => {});
    await originrouterCodingProxy?.stop().catch(() => {});
    if (!stopped) {
      try { telemetry.queue.close(); } catch {}
    }
    for (const [signal, handler] of signalHandlers)
      process.off(signal, handler);
  }
}
