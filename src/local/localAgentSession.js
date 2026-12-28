import { ATTACHMENT_CAPABILITIES, SessionAttachmentStore } from "../attachments/sessionAttachmentStore.js";
import { stagedClientRefs } from "../attachments/attachmentDelivery.js";
import { handleCodexSubagentInput } from "../agent/nativeSubagents.js";
import { renameNativeTitle } from "../agent/nativeTitleProvider.js";
import { createAgentPermissionStateTracker } from "../runtime/agentPermissionStateTracker.js";
import { AgentCatalog, isCurrentNativeRename } from '../persistence/agentCatalog.js';
import { checkNativeAgentResume } from '../agent/agentConversationDeletion.js';
import { agyOption } from '../adapters/agy/nativeLaunch.js';
import { findLiveAgySession } from '../adapters/agy/conversationLog.js';
import { agyTranscriptPath } from '../adapters/agy/history.js';
import process from "node:process";
import { inheritSystemProxyEnv } from "../utils/systemProxy.js";
import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import {
  startAgentSessionHeartbeat,
  captureRelayAccountContext,
  createRuntimeEventReporter,
  reportAgentConversationMetadata,
  shouldSyncAgentActivitySnapshot,
  startApprovalDecisionPolling,
  updateAgentActivitySnapshot,
} from "../agent/bridgeReporter.js";
import { createAdapter } from "../adapters/createAdapter.js";
import { RuntimeOutputSampler } from '../runtime/runtimeOutputSampler.js';
import { createDeviceToolApprovalHandler } from '../runtime/deviceToolApproval.js';
import {
  defaultConversationTitle,
  looksLikePlaceholderTitle,
  readAgentSessionTitle,
  safeTitleText,
} from "../agent/agentTitleSource.js";
import { workspaceDisplayPath } from "../persistence/agentCatalog.js";
import {
  buildAgentProviderEnv,
  buildClaudeSettingsOverride,
  describeClaudeSettingsConflicts,
  remoteCodingRouteTarget,
  resolveActiveConcreteTarget,
  resolveClaudeContextEnv,
  willRouteRemoteCoding,
} from "../config/claudeConfig.js";
import { extractCodexCliModelArg } from "../adapters/codexAdapter.js";
import { resolveModelContextWindow } from "../runtime/modelEffortCatalog.js";
import {
  formatClaudeSettingsConflicts,
  readClaudeForeignSettings,
} from "../adapters/claude/settingsConflicts.js";
import { applyConfiguredPricing } from "../collaboration/configuredPricing.js";
import { DEFAULT_DEVICE_ID, DEFAULT_EXECUTOR } from "../constants.js";
import { createExecutor, normalizeExecutor } from "../executors/createExecutor.js";
import {
  disableOuterTtyOutputPostprocessing,
  restoreOuterTtyOutputPostprocessing,
} from "../executors/ptyExecutor.js";
import {
  appendSessionStart,
  patchSessionExit,
} from "../persistence/sessionLog.js";
import {
  ensureDevice,
  ensureStateDir,
  readConfig,
  readDaemonState,
  readLocalApiConfig,
} from "../persistence/state.js";
import { readApiToken } from "../persistence/authToken.js";
import { httpHost, loopbackDialHost } from "./localApiHttp.js";
import { RemoteCodingProxyManager } from "../proxy/remoteCodingProxyManager.js";
import {
  clearSessionModel,
  findPriorConversationSessionModel,
  getSessionModel,
  modelControlForTransport,
  resolvePricingTarget,
  seedSessionModelFromDeviceRoute,
  setSessionModel,
  resolveSessionModelTarget,
  validatePriorSessionModel,
} from "../proxy/sessionModels.js";
import {
  readLocalProxySnapshot,
  NOOP_REMOTE_CODING_SNAPSHOT,
  snapshotRemoteCodingStatus,
  staticProxyStatusFn,
} from "../proxy/snapshot.js";
import { resolveRelayEndpoint } from "../relay/relayEndpointSelector.js";
import { buildProviderConfigEvent } from "../util/providerConfigEvent.js";
import { createTelemetryPipeline } from "../telemetry/index.js";
import { PendingInteractionRegistry } from "../runtime/pendingInteractionRegistry.js";
import {
  buildAutonomyStatusEvent,
  invalidAutonomyScopes,
  normalizeAutonomyProfile,
  normalizeAutonomyScopes,
  resolveWithAutonomy,
} from "../runtime/agentAutonomyPolicy.js";
import { AiApprovalReviewer } from "../runtime/aiApprovalReviewer.js";
import { inheritedPermissionConfiguration, resolveAgentAutonomyConfiguration, resumedPermissionConfiguration } from "../runtime/agentAutonomyConfiguration.js";
import { agentDefaultsFromConfig, resolveDefaultAgentAutonomy } from "../runtime/agentDefaults.js";
import {
  aiReviewPolicyFromEnvironment,
} from "../runtime/aiReviewPolicy.js";
import {
  readApprovalPolicyReference,
  readWorkspaceApprovalPolicySafe,
} from "../runtime/approvalPolicyStore.js";
import { protectOriginrouterCodingEnv } from "../runtime/originrouterCodingAuthProxy.js";
import { loadEffortCatalogue } from "../runtime/modelEffortCatalog.js";
import { assertSupportedCodexApprovalPolicy } from "../runtime/codexAppServerPrimitives.js";
import { appendedInstructions, deviceToolGroups } from "../context/agentInjections.js";
import { agentGatewayMcpConfig, codexAgentGatewayConfigArgs } from "../mcp/agentGatewayConfig.js";
import {
  AGENT_DETAIL_PROFILES,
  resolveAgentDetailProfile,
} from "../runtime/agentDetailProfile.js";
import { LocalAgentBridgeClient } from "./localAgentBridgeClient.js";
import { TurnStateTracker, isSessionActivityEvent } from "./turnStateTracker.js";
import { createTerminalOutputPump } from "./terminalOutputPump.js";
import {
  conversationAlreadyOpenMessage,
  conversationSwitchBlockedMessage,
} from "./agentConflictMessages.js";
import { findLiveClaudeSession } from "./claudeLiveSessions.js";
import { isOriginrouterCodexProviderId } from "../adapters/codex/appServerClient.js";
import { readCodexThreadResumeInfo } from "../adapters/codex/jsonlScanner.js";
import {
  acquireThreadLock,
  releaseThreadLockOnExit,
  releaseThreadLock,
  liveThreadLockHolder,
  setThreadLockChild,
  threadLocksDir,
} from "./threadLock.js";
import { processStartEpochMs, agyProcessAlive } from '../adapters/agy/processIdentity.js';
import {
  parseResumeArgv,
  isResumeLaunch,
  readHandoffNote,
  resolveHandoverTarget,
  rewriteResumeArgv,
  spawnReplacementWrapper,
} from "./sessionHandover.js";
import {
  CLAUDE_AVAILABLE_MODES,
  CODEX_AVAILABLE_MODES,
  buildModeStatusEvent,
  createClaudePreToolUseDecision,
  extractOriginRouterOptions,
  handleRemoteEvent,
  normalizePtyInteraction,
  publishStructuredAgentEvent,
  registerPtyInteraction,
} from "./agentSessionPrimitives.js";
import {
  COMMAND_KIND_SLASH,
  buildCommandResultEvent,
  buildCommandsEvent,
  commandsForSession,
  contextCompactionEvent,
  normalizeCommandPayload,
} from "../agent/slashCommands.js";

export {
  buildModeStatusEvent,
  extractOriginRouterOptions,
  handleRemoteEvent,
  normalizePtyInteraction,
} from "./agentSessionPrimitives.js";

export function resolveInitialLocalSessionModel({
  agent,
  useNativeConfig = false,
  stateDir,
  accountStateDir = stateDir,
  sessionId,
  requestedResumeId = "",
  localConfig,
  providerResult,
} = {}) {
  if (useNativeConfig) return null;
  let sessionModel = getSessionModel(stateDir, sessionId);
  if (!sessionModel && requestedResumeId) {
    const catalog = new AgentCatalog({ stateDir: accountStateDir });
    try {
      const previous = findPriorConversationSessionModel(stateDir, catalog, {
        agent,
        nativeSessionId: requestedResumeId,
      });
      sessionModel = validatePriorSessionModel(localConfig, previous, providerResult);
      if (sessionModel) {
        setSessionModel(stateDir, sessionId, { agent, ...sessionModel, launchAlias: null });
      }
    } finally {
      catalog.close();
    }
  }
  return sessionModel ?? seedSessionModelFromDeviceRoute(localConfig, stateDir, sessionId, {
    agent,
    providerResult,
  });
}

export async function runLocalAgentSession(agent, rawArgs, { runtime: requestedRuntime = null } = {}) {
  const { options, passthrough } = extractOriginRouterOptions(rawArgs);
  if (agent === "codex") assertSupportedCodexApprovalPolicy(passthrough);
  const stateDir = ensureStateDir();
  const relayAccount = captureRelayAccountContext(stateDir);
  const aiApprovalReviewer = new AiApprovalReviewer({ stateDir });

  // A note left by the run we are replacing. It travels in the environment
  // because the agent's own UI takes over the screen, and anything printed
  // before it starts is scrolled away.
  const handoffNote = readHandoffNote();
  // A conversation that somebody else has open must not be opened again.
  //
  // Claude Code keeps a conversation in a single transcript file and does not
  // lock it, so two processes writing to it at the same time fork and
  // corrupt the history. It refuses to start a second process on a
  // conversation that is open in a terminal — but only in its own agent
  // picker, and only for conversations it knows about, so the check belongs
  // here as well: this is the one place that knows which conversation is
  // being asked for, before anything is started.
  //
  // The registry says which conversation somebody is sitting in; the lock
  // says which one two of our own runs reached for at the same moment.
  const requestedResumeId = agent === 'agy'
    ? agyOption(passthrough, '--conversation')
    : parseResumeArgv(passthrough, { agent });
  const findLiveSession = agent === 'agy'
    ? findLiveAgySession
    : agent === 'codex'
      ? (nativeId) => liveThreadLockHolder(nativeId, { dir: threadLocksDir(stateDir) })
      : findLiveClaudeSession;
  if (requestedResumeId) {
    checkNativeAgentResume(relayAccount.stateDir, agent, requestedResumeId);
    const holder = findLiveSession(requestedResumeId);
    if (holder) {
      process.stderr.write(`${conversationAlreadyOpenMessage({ holder, agent })}\n`);
      process.exitCode = 1;
      return;
    }
  }
  const relayConfig = readLocalApiConfig();
  const configuredRelayUrl =
    options.relay ||
    process.env.ORIGINROUTER_RELAY ||
    relayConfig.relayUrl;
  const { relayUrl } = await resolveRelayEndpoint({ configuredRelayUrl });
  const device = ensureDevice(
    options.device || process.env.ORIGINROUTER_DEVICE || DEFAULT_DEVICE_ID,
  );
  // A random hex id, not a timestamp.
  //
  // This id is the primary key of `app_agent_sessions` and — since the
  // conversation now shares it — of `app_agent_conversations` too. The server
  // enforces `UNIQUE (session_id)` with no `user_id` in the key, so it has to
  // be globally unique across every device and account, not merely unique
  // within one machine. `${agent}-${Date.now()}` only guaranteed the latter:
  // two devices starting a session in the same millisecond collide, and the
  // second insert is rejected outright, leaving that user's conversation with
  // no session row at all.
  //
  // 122 bits of randomness removes the collision rather than narrowing its
  // window. Dashes are stripped to match the house style used elsewhere for
  // generated ids (`collaborationStore`, `collaborationStorePrimitives`), and
  // 8 + 32 = 40 characters stays well inside the server's 64-character limit.
  const sessionId = options.session || `${agent}-${randomUUID().replaceAll("-", "")}`;
  let conversationId = options.conversationId || sessionId;
  const attachmentStore = new SessionAttachmentStore(relayAccount.stateDir);
  const attachmentContext = () => ({ store: attachmentStore, conversationKey: conversationId, cwd });
  const sessionStartedAt = new Date().toISOString();
  const cwd = process.cwd();
  const workspaceApprovalPolicy = readWorkspaceApprovalPolicySafe(cwd);
  // One machine, one relay socket — the daemon's. This session never opens
  // its own: two live sockets under one device identity can never both stay
  // in sync on the pairwise E2EE counters, and the loser's reset answers
  // destroy the healthy peer's sessions. Remote reachability comes from the
  // local bridge below, or not at all. relayUrl is still resolved above for
  // the remote-coding caller path, which reads the target's e2ee directory
  // from it without ever opening a socket.
  const effectiveDeviceId = device.deviceId;
  const codexResumeInfo = agent === "codex" && requestedResumeId
    ? readCodexThreadResumeInfo(requestedResumeId)
    : null;
  const codexSavedProvider = codexResumeInfo?.modelProvider || null;
  const codexSavedIsOriginrouter = isOriginrouterCodexProviderId(codexSavedProvider);
  let useNativeConfig = agent === 'agy' || options.nativeConfig === true;
  if (useNativeConfig && options.provider) {
    throw new Error(
      "--provider cannot be combined with --native-config",
    );
  }
  if (agent === "codex" && codexSavedProvider) {
    if (codexSavedIsOriginrouter && useNativeConfig) {
      useNativeConfig = false;
    } else if (!codexSavedIsOriginrouter && !useNativeConfig && !options.provider) {
      useNativeConfig = true;
    }
  }
  const adapter = createAdapter({
    agent,
    command: agent,
    args: passthrough,
    cwd,
    nativeConfig: useNativeConfig,
    runtime: requestedRuntime,
    sessionId,
  });
  const executor = typeof adapter.createExecutor === 'function' ? adapter.createExecutor() : createExecutor(
    normalizeExecutor(options.executor || DEFAULT_EXECUTOR),
  );
  const localConfig = readConfig();
  const detail = resolveAgentDetailProfile({
    config: localConfig,
    launchOverride: options.detailProfile,
  });
  // Stage 4: direct CLI sessions read the persisted local proxy snapshot.
  // When LiteLLM is running for the selected openai-compatible provider,
  // buildAgentProviderEnv routes Claude Code through it.
  const proxyStatus = staticProxyStatusFn(readLocalProxySnapshot());

  // Stage 9.2: when the resolved route is type=remote, target=proxy, the
  // local wrapper owns the caller-side `RemoteCodingRelayProxy`. We
  // start it lazily so the env builder can read the bound port through
  // a frozen sync snapshot — the same pattern as the LiteLLM proxy.
  let remoteCodingProxyManager = null;
  let remoteCodingStatus = staticProxyStatusFn(NOOP_REMOTE_CODING_SNAPSHOT);
  if (!useNativeConfig && willRouteRemoteCoding(localConfig, agent)) {
    remoteCodingProxyManager = new RemoteCodingProxyManager({
      stateDir,
      relayUrl,
      deviceId: effectiveDeviceId,
      targetDeviceId: remoteCodingRouteTarget(localConfig, agent),
    });
    const startResult = await remoteCodingProxyManager.start();
    if (!startResult.ok) {
      throw new Error(
        `Failed to start remote-coding relay proxy: ${startResult.error}`,
      );
    }
    remoteCodingStatus = staticProxyStatusFn(
      await snapshotRemoteCodingStatus(remoteCodingProxyManager),
    );
  }

  // buildAgentProviderEnv throws PROVIDER_UNSUPPORTED if --provider or
  // currentProvider[agent] points to an openai-compatible profile AND the
  // proxy is not running for it. Stage 4 routes through the proxy when the
  // status reports `state: "running"` for this exact provider.
  let providerResult = useNativeConfig
    ? { env: {}, provider: null, source: "native-config" }
    : await buildAgentProviderEnv(agent, localConfig, {
        provider: options.provider,
        // Names the session on every proxied request, so a per-session model
        // override applies to the terminal runtime too.
        sessionId,
        proxyStatus,
        remoteCodingStatus,
      });
  let originrouterCodingProxy = null;
  const effortCatalogue = (agent === "claude" || agent === "codex")
    && providerResult.source === "originrouter-coding"
    ? await loadEffortCatalogue({ stateDir })
    : [];
  if (!useNativeConfig) {
    ({ providerResult, proxy: originrouterCodingProxy } =
      await protectOriginrouterCodingEnv(agent, providerResult, {
        stateDir,
        runId: options.runId,
        // The proxy belongs to this session, and the session's own model
        // override is what the proxy resolves the alias against.
        sessionId,
        effortCatalogue,
      }));
  }
  const providerEnv = providerResult.env;
  const resolvedProvider = providerResult.provider;
  const providerSource = providerResult.source;
  // The session's model is a snapshot pinned at birth, not a pointer at the
  // device route: restore a resumed conversation's prior model (or seed from
  // the device default) *before* computing Claude/Codex context window limits
  // so `--resume` honors the conversation's own model rather than the current
  // device route.
  let sessionModel = resolveInitialLocalSessionModel({
    agent,
    useNativeConfig,
    stateDir,
    accountStateDir: relayAccount.stateDir,
    sessionId,
    requestedResumeId,
    localConfig,
    providerResult,
  });
  const claudeContextEnv = agent === "claude"
    ? resolveClaudeContextEnv({
        config: localConfig,
        providerResult,
        sessionModel,
        catalogue: effortCatalogue,
      })
    : null;
  const codexContextWindow = agent === "codex" && !useNativeConfig
    ? (() => {
        const explicitCliModel = extractCodexCliModelArg(passthrough);
        if (explicitCliModel) {
          // Explicit CLI --model / -m: resolve for that model only; if unknown,
          // omit -c model_context_window instead of falling back to routes.codex.main.
          return resolveModelContextWindow({
            config: localConfig,
            modelId: explicitCliModel,
            providerName: providerResult?.routes?.main?.provider || resolvedProvider?.name || null,
            catalogue: effortCatalogue,
          });
        }
        const target = resolveActiveConcreteTarget("codex", {
          config: localConfig,
          providerResult,
          sessionModel,
        });
        return target?.model
          ? resolveModelContextWindow({
              config: localConfig,
              modelId: target.model,
              providerName: target.provider,
              catalogue: effortCatalogue,
            })
          : null;
      })()
    : null;
  const telemetry = createTelemetryPipeline({ stateDir, uploadOwner: false });
  if (typeof adapter.setRoutedModel === "function") {
    adapter.setRoutedModel(providerEnv.OPENAI_MODEL);
  }
  if (typeof adapter.setModelProvider === "function") {
    adapter.setModelProvider(providerEnv.OPENAI_BASE_URL ? {
      id: "originrouter_proxy",
      ...(codexSavedIsOriginrouter ? { exactId: codexSavedProvider, cwd } : {}),
      name: "OriginRouter Proxy",
      baseUrl: providerEnv.OPENAI_BASE_URL,
      ...(modelControlForTransport(providerSource) === "supported" ? {
        modelCatalogUrl: `${String(providerEnv.OPENAI_BASE_URL).replace(/\/+$/, "")}/codex-models`,
      } : {}),
      ...(codexContextWindow != null ? { contextWindow: codexContextWindow } : {}),
      envKey: "OPENAI_API_KEY",
      wireApi: "responses",
    } : null);
  }
  if (typeof adapter.setClaudeContextEnv === "function" && claudeContextEnv) {
    adapter.setClaudeContextEnv(claudeContextEnv);
  }
  // Claude Code merges `~/.claude/settings.json` env *above* the subprocess
  // environment, so providerEnv alone loses to a stale settings file. The
  // adapter writes this override into the --settings file it already passes
  // (Claude Code's flagSettings layer), which outranks every filesystem
  // settings layer. buildClaudeSettingsOverride returns null for
  // native-config and inherited routes, leaving native behavior untouched.
  if (typeof adapter.setSettingsOverride === "function") {
    const settingsOverride = buildClaudeSettingsOverride(providerResult, {
      contextEnv: claudeContextEnv,
    });
    adapter.setSettingsOverride(settingsOverride);
    const conflictTarget = settingsOverride
      || (claudeContextEnv ? { env: claudeContextEnv } : null);
    if (conflictTarget) {
      for (const line of formatClaudeSettingsConflicts(
        conflictTarget,
        readClaudeForeignSettings(cwd),
        describeClaudeSettingsConflicts,
      )) {
        process.stderr.write(`${line}\n`);
      }
    }
  }
  const baseEnv = inheritSystemProxyEnv({
    ...process.env,
    ...providerEnv,
    ...(claudeContextEnv || {}),
  });
  let exited = false;
  let finalizing = false;
  let shutdownRequested = false;
  let scanTimer = null;
  let titleTimer = null;
  let signalFallbackTimer = null;
  let stopApprovalPolling = () => {};
  let stopSessionHeartbeat = () => {};
  let localAgentBridge = null;
  let relayViaDaemon = false;
  let nativeCatalog = null;
  // Take the conversation id the daemon resolved for this run, if it has one.
  //
  // The id the runtime minted is this attempt's name, not the conversation's
  // name: a run that resumes a conversation the catalog already holds is
  // filed under the row that already holds it, and the label it was launched
  // with is dropped. Without this the runtime keeps naming the attempt —
  // the catalog moves the run onto the conversation's row, the permission
  // tracker moves it back onto the label, and the App's rail shows one
  // conversation once per attempt.
  const adoptResolvedConversation = () => {
    const resolved = String(localAgentBridge?.resolvedConversationId || "").trim();
    if (!resolved || resolved === conversationId) return false;
    if (agent === 'agy' && nativeSessionId
        && localAgentBridge?.registeredSession?.native_session_id !== nativeSessionId) return false;
    conversationId = resolved;
    return true;
  };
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
  let autonomySupported = false;
  let autonomyAllowedScopes = [];
  let autonomyProfile = "manual";
  let approvalPolicy = null;
  let aiReviewPolicy = null;
  let adoptedPermission = null;
  const initializeAutonomyState = (supported) => {
    autonomySupported = supported;
    const inheritedPermission = supported ? inheritedPermissionConfiguration(process.env, { stateDir }) : null;
    // A local resume carries no ORIGINROUTER_PERMISSION_CONVERSATION_ID — the
    // supervisor sets that only for launches it drives — so without an explicit
    // profile the run would fall back to `manual` and its startup capture would
    // overwrite the permission state the conversation was saved with. The resume
    // id names the conversation the catalog already knows, so its saved state is
    // the run's starting configuration.
    const resumePermission = !inheritedPermission
      && !options.autonomyProfile
      && !(options.autonomyAllowedScopes || []).length
      && autonomySupported && requestedResumeId
      ? resumedPermissionConfiguration(agent, requestedResumeId, { stateDir })
      : null;
    adoptedPermission = inheritedPermission || resumePermission;
    const hasExplicitAutonomy = Boolean(
      options.autonomyProfile
      || (options.autonomyAllowedScopes || []).length
      || options.approvalPolicyReference,
    );
    const deviceDefaultPermission = autonomySupported && !adoptedPermission && !hasExplicitAutonomy
      ? resolveDefaultAgentAutonomy(localConfig, {
          stateDir,
          deviceId: options.device || localConfig?.deviceId || "",
          cwd,
          workspaceId: options.workspaceId || "",
        })
      : null;
    if (deviceDefaultPermission?.warning) {
      process.stderr.write(`[originrouter] ${deviceDefaultPermission.warning}\n`);
    }
    autonomyAllowedScopes = autonomySupported
      ? (deviceDefaultPermission
          ? deviceDefaultPermission.allowedScopes
          : normalizeAutonomyScopes(options.autonomyAllowedScopes))
      : [];
    autonomyProfile = autonomySupported
      ? (deviceDefaultPermission
          ? deviceDefaultPermission.profile
          : normalizeAutonomyProfile(
              options.autonomyProfile ||
                (autonomyAllowedScopes.length ? "custom" : "manual"),
            ))
      : "manual";
    approvalPolicy = adoptedPermission
      ? adoptedPermission.approvalPolicy
      : deviceDefaultPermission
        ? deviceDefaultPermission.approvalPolicy
        : autonomySupported && autonomyProfile === "custom" && options.approvalPolicyReference
          ? readApprovalPolicyReference(options.approvalPolicyReference, { stateDir })
          : null;
    aiReviewPolicy = adoptedPermission
      ? adoptedPermission.aiReviewPolicy
      : deviceDefaultPermission
        ? deviceDefaultPermission.aiReviewPolicy
        : autonomySupported && autonomyProfile === "ai_review" ? aiReviewPolicyFromEnvironment() : null;
    if (adoptedPermission) {
      autonomyProfile = adoptedPermission.profile;
      autonomyAllowedScopes = adoptedPermission.allowedScopes;
    }

    if (
      !autonomySupported &&
      (options.autonomyProfile || (options.autonomyAllowedScopes || []).length)
    ) {
      process.stderr.write(
        "warning: native Codex uses its native approval policy; " +
          "unattended settings are ignored. Use `originrouter codex-terminal`.\n",
      );
    } else if (!autonomySupported && !adoptedPermission) {
      const configuredDefault = agentDefaultsFromConfig(localConfig).permissionProfile;
      if (configuredDefault && configuredDefault !== "manual") {
        process.stderr.write(
          `[originrouter] note: native Codex uses its own approval policy; device default '${configuredDefault}' applies to \`originrouter codex-terminal\` or App launches.\n`,
        );
      }
    }
  };
  adapter.setModelContext?.({
    config: localConfig,
    model: sessionModel?.model || providerResult.routes?.main?.model || resolvedProvider?.model,
    provider: sessionModel?.provider || resolvedProvider?.name,
    effortCatalogue,
  });
  const signalHandlers = new Map();

  const send = (type, extra = {}) => {
    // Kept as a stable call site for events that used to go out on this
    // session's own relay socket. Everything the App needs now travels
    // through the local bridge's forwarder, so this sends nothing.
    return Promise.resolve({ accepted: false, localOnly: true });
  };
  // Declared before `runtimeReporter` because the reporter's `nativeSessionId`
  // getter closes over it; a `let` below the reporter would be a TDZ error on
  // the first report.
  // The provider's id for the conversation this run is in. A reader who
  // named one — `--resume <id>` — has already said what it is, so the run
  // carries it from the first moment rather than from the moment the agent
  // announces it. The run's own id is filled in when the agent reports; if
  // the two disagree, the agent did not resume what was asked for and the
  // agent's word wins.
  let nativeSessionId = requestedResumeId || "";
  // The provider's id for the conversation this run is in, as it was when
  // the run started. A later, different id means the agent changed
  // conversations underneath us — `/resume`, `/branch` or `/clear` — and the
  // run has to be closed and the other conversation opened as a new run
  // rather than renamed.
  let runNativeSessionId = agent === "agy" ? nativeSessionId : "";
  let conversationSwitch = null;
  let handoverStarted = false;
  // The pid of the agent process we started. Claude Code registers itself
  // in `~/.claude/sessions/<pid>.json`, so the live-session registry names
  // our own child; "is this conversation open elsewhere" has to exclude it.
  let agentChildPid = null;
  // The lock we hold on the conversation this run is in. One writer per
  // conversation: Claude Code keeps a conversation in a single transcript
  // file and does not lock it, so two runs of the same conversation at the
  // same time fork its history.
  let threadLock = null;
  // A resume that did not name its conversation — `--continue`, `-c`, or the
  // agent's own picker — learns which one it joined only when the agent first
  // reports it. That conversation may already carry a saved permission state,
  // and the run that started on the default would otherwise overwrite it.
  // Adopting here covers the same ground `resumePermission` covers for a named
  // resume; a profile the launcher asked for still wins.
  let permissionEdited = false;
  const tryAdoptPermissionForConversation = (nativeId) => {
    if (permissionEdited || adoptedPermission || options.autonomyProfile
        || (options.autonomyAllowedScopes || []).length
        || options.approvalPolicyReference || !autonomySupported) return;
    const saved = resumedPermissionConfiguration(agent, nativeId, { stateDir: relayAccount.stateDir });
    if (!saved) return;
    autonomyProfile = saved.profile;
    autonomyAllowedScopes = saved.allowedScopes;
    approvalPolicy = saved.approvalPolicy;
    aiReviewPolicy = saved.aiReviewPolicy;
    // agy publishes the adopted state after the native identity update.
    if (agent !== 'agy') void sendTransientEvent(autonomyStatus());
  };
  const observeNativeSessionId = (nextId, { transcriptPath = null, source = null } = {}) => {
    const id = String(nextId || "").trim().slice(0, 191);
    if (!id) return null;
    if (id !== runNativeSessionId) {
      try {
        checkNativeAgentResume(relayAccount.stateDir, agent, id);
      } catch (error) {
        void refuseConversationOpen({ reason: error.message });
        return null;
      }
    }
    if (!runNativeSessionId) {
      try {
        if (!requestedResumeId) tryAdoptPermissionForConversation(id);
      } catch (error) {
        void refuseConversationOpen({ reason: error.message });
        return null;
      }
      runNativeSessionId = id;
      nativeSessionId = id;
      void verifyConversationOwnership(id);
      return null;
    }
    if (id === runNativeSessionId) return null;
    if (conversationSwitch) return conversationSwitch;
    conversationSwitch = {
      fromNativeSessionId: runNativeSessionId,
      toNativeSessionId: id,
      transcriptPath: transcriptPath || null,
      source: typeof source === "string" && source.trim() ? source.trim() : null,
    };
    return conversationSwitch;
  };
  // The conversation this run holds the lock on. The lock is keyed by the
  // provider's conversation id, because that is the transcript two runs
  // would be writing to.
  let lockedNativeSessionId = "";
  // Take the lock on a conversation, if we do not hold it already.
  const claimConversation = (nativeId) => {
    const id = String(nativeId || "").trim();
    if (!id) return { ok: true };
    if (lockedNativeSessionId === id) return { ok: true };
    const lock = acquireThreadLock(id, agent === 'agy'
      ? { startedAt: processStartEpochMs(process.pid) ?? Date.now(), isAlive: agyProcessAlive } : {});
    if (!lock.ok) {
      return {
        ok: false,
        holder: { originrouter: true, pid: lock.holder?.childPid || lock.holder?.pid || null },
      };
    }
    releaseThreadLockOnExit(lock, agent === 'agy' ? { isAlive: agyProcessAlive } : {});
    threadLock = lock;
    lockedNativeSessionId = id;
    if (agent === 'agy' && agentChildPid) setThreadLockChild(lock, agentChildPid, processStartEpochMs(agentChildPid));
    return { ok: true };
  };
  // Check that the conversation the agent just joined is ours to write to.
  //
  // The registry names whoever is sitting in the conversation right now; our
  // own agent is in it too, so it is excluded. The lock catches two of our
  // own runs reaching for the same conversation at the same moment, which
  // the registry cannot see because both are still starting up.
  const verifyConversationOwnership = async (nativeId) => {
    const claim = claimConversation(nativeId);
    if (!claim.ok) {
      await refuseConversationOpen({ holder: claim.holder });
      return;
    }
    // Codex's live-session lookup reads the same lock we just acquired.
    if (agent === "codex") return;
    const holder = findLiveSession(nativeId, {
      excludePids: agentChildPid ? [agentChildPid] : [],
    });
    if (holder) {
      await refuseConversationOpen({ holder });
    }
  };
  // The title the agent gives the conversation, once it has one, and the
  // title this session was launched with. Neither is final until the agent
  // speaks: Claude Code writes an `ai-title` record into the transcript and
  // Codex writes a thread name into its session index, both a turn or two
  // in. Until then the placeholder stands — which is the truth, and better
  // than a title nobody chose.
  //
  // A title the launcher asked for is only kept when it is not one of our
  // own placeholders: "Claude Code" in the title slot is the agent's name,
  // not a name for this conversation.
  const requestedTitle = looksLikePlaceholderTitle(options.title, agent)
    ? ""
    : safeTitleText(options.title);
  let agentTitle = "";
  let customTitleSet = false;
  const sessionTitle = () => agentTitle || requestedTitle || defaultConversationTitle(agent);
  let lastTitleProbeAt = 0;
  const refreshAgentTitle = ({ force = false } = {}) => {
    const now = Date.now();
    if (!force && now - lastTitleProbeAt < 750) return agentTitle;
    lastTitleProbeAt = now;
    const found = readAgentSessionTitle({
      agentType: agent,
      transcriptPath: typeof adapter.getTranscriptPath === "function"
        ? adapter.getTranscriptPath()
        : "",
      nativeSessionId,
    });
    if (!found || found === agentTitle) return agentTitle;
    agentTitle = found;
    return agentTitle;
  };
  const turnTracker = new TurnStateTracker();
  const runtimeReporter = createRuntimeEventReporter({
    sessionId,
    agentType: agent,
    getTurnState: () => turnTracker.snapshot(),
    // Read lazily: `nativeSessionId` is filled in later (the CLI's own session
    // frame, or an `agent.session.start` from the provider), and every report
    // after that should carry it.
    nativeSessionId: () => nativeSessionId,
    // Read lazily for the same reason: the agent names the conversation
    // partway through the run, and every report after that must carry the
    // name it has now — not the one it had when the reporter was built.
    title: () => sessionTitle(),
    deviceName: device.displayName || device.host,
    workspaceDisplayPath: workspaceDisplayPath(cwd),
    ...relayAccount,
    telemetryQueue: telemetry.queue,
    telemetryUploader: telemetry.uploader,
    telemetryContext: () => ({
      providerSource,
      providerType: resolvedProvider?.type,
      provider: sessionModel?.provider || resolvedProvider?.name,
      model: sessionModel?.model || resolvedProvider?.model,
      sessionModel,
      deviceId: effectiveDeviceId,
      conversationId,
      runId: options.runId || sessionId,
      bundleOrigin: String(options.runId || "").startsWith("acr_")
        ? "collaboration_run"
        : "direct_wrapper",
      trainingEligible: false,
      controlOrigin: options.controlOrigin || "cli",
    }),
  });
  const report = (type, extra = {}) => {
    if (
      type !== "session.started" &&
      type !== "session.exited" &&
      type !== "session.error" &&
      type !== "agent.event"
    ) {
      return Promise.resolve();
    }
    return runtimeReporter.report(type, extra);
  };
  const recentEvents = [];
  let observationSequence = 0;
  let observationTail = Promise.resolve();
  let pendingObservations = 0;
  const observeOutput = (turnId, text) => {
    if (!text) return;
    const sequence = ++observationSequence;
    if (pendingObservations >= 8) return;
    pendingObservations += 1;
    observationTail = observationTail.then(() => localAgentBridge?.sendObservation(turnId, text, sequence)).catch(() => false)
      .finally(() => { pendingObservations -= 1; });
  };
  const acpOutputSampler = requestedRuntime === 'agy-acp' ? new RuntimeOutputSampler({
    onChunk: observeOutput, onGap: () => { observationSequence += 1; },
  }) : null;
  let controlReady = false;
  const activitySnapshot = {
    summary: "",
    firstPromptPreview: "",
    lastMessagePreview: "",
    lastAgentPreview: "",
  };
  let activityLastAt = sessionStartedAt;
  let idleTimeoutStop = false;
  let catalogSyncTail = Promise.resolve({ ok: true, skipped: true });
  let syncCatalog = () => Promise.resolve({ ok: false, skipped: true });
  const startupInteractionEvents = [];
  const sendInteractionToDaemon = (event) => {
    if (controlReady) void localAgentBridge?.sendEvent(event).catch(() => {});
    else startupInteractionEvents.push(event);
  };
  const finishDaemonBridge = async (bridge, event, status) => {
    let timer;
    const deadline = new Promise((resolve) => { timer = setTimeout(resolve, 1200); });
    try {
      await Promise.race([bridge.sendEvent(event).catch(() => {}), deadline]);
      // Closing journals events still in the outbox before its network cleanup.
      await Promise.race([bridge.close(status).catch(() => {}), deadline]);
    } finally {
      clearTimeout(timer);
    }
  };
  const sendTransientEvent = async (event) => {
    event = applyConfiguredPricing(event, {
      source: providerSource,
      ...resolvePricingTarget(localConfig, sessionModel, {
        provider: resolvedProvider,
        model: options.model || providerResult.routes?.main?.model || resolvedProvider?.model,
      }),
    });
    const transientEvent = turnTracker.stampEvent({
      ...event,
      eventId: event.eventId || `ate_${randomUUID()}`,
      createdAt: event.createdAt || Math.floor(Date.now() / 1000),
    });
    if (transientEvent.type === "agent.session_id" && transientEvent.sessionId) {
      // The transcript scanner reports the conversation id it is reading.
      // After a `/resume` that is the new conversation, so it goes through
      // the same observer as the hook: a change of id is a change of
      // conversation, wherever it is noticed first.
      const switched = observeNativeSessionId(transientEvent.sessionId);
      if (switched) {
        if (!finalizing) void performHandover(switched);
        return;
      }
    }
    if (isSessionActivityEvent(transientEvent)) {
      activityLastAt = transientEvent.createdAt || activityLastAt;
    }
    updateAgentActivitySnapshot(activitySnapshot, transientEvent);
    recentEvents.push(transientEvent);
    if (recentEvents.length > 100) {
      recentEvents.splice(0, recentEvents.length - 100);
    }
    const catalogSync = shouldSyncAgentActivitySnapshot(transientEvent)
      || (transientEvent.type === "agent.model.status" && transientEvent.accepted === true)
      ? syncCatalog("running")
      : Promise.resolve();
    void catalogSync.catch(() => {});
    if (!controlReady) {
      if (transientEvent.type === "agent.interaction.auto_resolved") sendInteractionToDaemon(transientEvent);
      return;
    }
    void send("agent.stream.event", { event: transientEvent }).catch(() => {});
    void report("agent.event", { event: transientEvent }).catch(() => {});
    void localAgentBridge?.sendEvent(transientEvent).catch(() => {});
  };
  const interactions = new PendingInteractionRegistry({
    onRequested: async (request) => {
      adapter.onInteractionRegistered?.(request);
      const stampedRequest = turnTracker.stampEvent(request);
      void send("agent.interaction.requested", stampedRequest).catch(() => {});
      void report("agent.event", { event: stampedRequest }).catch(() => {});
      sendInteractionToDaemon(stampedRequest);
    },
    onResult: async (result) => {
      const event = turnTracker.stampEvent({
        type: "agent.interaction.result",
        ...result,
      });
      void send("agent.interaction.result", event).catch(() => {});
      sendInteractionToDaemon(event);
      void report("agent.event", {
        event: {
          type: `agent.interaction.${result.status}`,
          interactionId: result.interactionId,
          reason: result.reason,
          turn_state: event.turn_state,
          turn_seq: event.turn_seq,
        },
      }).catch(() => {});
    },
  });
  const permissionState = createAgentPermissionStateTracker({
    stateDir: relayAccount.stateDir, sessionId, cwd, deviceId: effectiveDeviceId,
    workspaceId: options.workspaceId, agent, title: `${agent} session`, conversationId,
  });
  const autonomyStatus = (requestId = null, { accepted = null, reason = null } = {}) =>
    buildAutonomyStatusEvent({
      provider: agent,
      runtime: requestedRuntime || `${agent}-pty`,
      profile: autonomyProfile,
      autonomyRevision: autonomySupported ? permissionState.capture({
        profile: autonomyProfile, allowedScopes: autonomyAllowedScopes,
        approvalPolicy, aiReviewPolicy,
      }, { conversationId, nativeSessionId: agent === "agy" ? nativeSessionId : undefined }) : null,
      allowedScopes: autonomyAllowedScopes,
      approvalPolicy,
      aiReviewPolicy,
      control: autonomySupported ? "supported" : "unsupported",
      requestId,
      accepted,
      reason: reason || (autonomySupported
        ? null
        : "Native Codex uses its native approval policy. Use originrouter codex-terminal."),
    });
  const detailStatus = () => ({
    type: "agent.detail.status",
    provider: agent,
    detailProfile: detail.profile,
    detailSource: detail.source,
    detailControl: "read_only",
    availableDetailProfiles: AGENT_DETAIL_PROFILES,
  });
  const applyAutonomy = async (payload) => {
    if (!autonomySupported) {
      await sendTransientEvent(autonomyStatus(payload?.requestId || null));
      return false;
    }
    try {
      const next = resolveAgentAutonomyConfiguration(payload, { stateDir, currentPolicy: approvalPolicy });
      permissionState.capture(next, { changed: true, conversationId, nativeSessionId });
      permissionEdited = true;
      autonomyProfile = next.profile;
      approvalPolicy = next.approvalPolicy;
      aiReviewPolicy = next.aiReviewPolicy;
      autonomyAllowedScopes = next.allowedScopes;
      await sendTransientEvent(autonomyStatus(payload?.requestId || null, { accepted: true }));
      return true;
    } catch (error) {
      await sendTransientEvent(autonomyStatus(payload?.requestId || null, {
        accepted: false,
        reason: error.code || error.message,
      }));
      return false;
    }
  };
  // Per-session model selection. The terminal agent keeps asking the proxy
  // for the route alias; the compatibility gateway substitutes the concrete
  // model this session pinned.
  const sessionModelStatus = (requestId = null, { accepted = null, reason = null } = {}) =>
    useNativeConfig && typeof adapter.modelStatusEvent === 'function'
      ? adapter.modelStatusEvent({ requestId, accepted, reason }) : ({
    type: "agent.model.status",
    provider: agent,
    runtime: `${agent}-pty`,
    sessionId,
    model: sessionModel?.model || null,
    modelProvider: sessionModel?.provider || null,
    source: useNativeConfig ? 'native' : sessionModel ? "session" : "device",
    // Three transports have a place to rewrite the request's model — route
    // mode's compatibility gateway, the cloud's per-session auth proxy, the
    // remote device's relay proxy. The others show what the session runs on
    // but must not offer a change they cannot apply.
    modelControl: modelControlForTransport(providerSource),
    requestId,
    accepted,
    reason,
  });
  // The reasoning effort of a terminal session.
  //
  // The runtime owns the vocabulary: the levels it can put on a running
  // turn are the ones it publishes, and a level it cannot take is a row
  // that fails when it is tapped. Claude Code's TUI has a slider over the
  // levels it offers and applies one for the session only, so a PTY
  // session has a control after all; a runtime without one says so and the
  // App offers nothing.
  const sessionEffortStatus = (requestId = null, { accepted = null, reason = null } = {}) => {
    if (typeof adapter.effortStatusEvent === "function") {
      return adapter.effortStatusEvent({ accepted, reason, requestId });
    }
    return {
      type: "agent.effort.status",
      provider: agent,
      runtime: `${agent}-pty`,
      sessionId,
      effort: null,
      effortControl: "unsupported",
      availableEfforts: [],
      requestId,
      accepted,
      reason,
    };
  };
  const applyEffort = async (payload) => {
    if (typeof adapter.setEffort === "function") {
      // The runtime answers with its own status event, and that event is
      // what says the level actually changed.
      return await adapter.setEffort(payload, executor);
    }
    await sendTransientEvent(sessionEffortStatus(payload?.requestId || null, {
      accepted: false,
      reason: "effort_control_unsupported",
    }));
    return false;
  };
  const publishModelApplied = async (requestId) => {
    await sendTransientEvent(sessionModelStatus(requestId, { accepted: true }));
    try {
      await adapter.reconcileEffortWithModel?.({
        model: sessionModel?.model,
        provider: sessionModel?.provider,
        config: localConfig,
        executor,
      });
    } catch {
      await sendTransientEvent(sessionEffortStatus());
    }
    return true;
  };
  const applySessionModel = async (payload) => {
    if (useNativeConfig && typeof adapter.setModel === 'function') return adapter.setModel(payload);
    if (useNativeConfig) {
      await sendTransientEvent(sessionModelStatus(payload?.requestId || null, { accepted: false, reason: 'model_control_unsupported' }));
      return false;
    }
    const requested = String(payload?.model || "").trim();
    const requestedProvider = String(payload?.provider || "").trim();
    try {
      if (!requested) {
        // Clearing resets the session to the device's current default: the
        // override is dropped and the default pinned again in its place, so
        // the session keeps a model of its own. This is allowed on every
        // transport: clearing is the safe direction, and it is how an override
        // written while the session was on route mode is removed after the
        // device moved on.
        clearSessionModel(stateDir, sessionId);
        sessionModel = seedSessionModelFromDeviceRoute(localConfig, stateDir, sessionId, {
          agent,
          providerResult,
        });
        return publishModelApplied(payload?.requestId || null);
      }
      // Refused here, not merely hidden in the App: on a transport with no
      // model-rewrite point there is nowhere for an override to take effect,
      // and accepting it would leave a session that claims a model it does not
      // run on.
      if (modelControlForTransport(providerSource) !== "supported") {
        await sendTransientEvent(
          sessionModelStatus(payload?.requestId || null, {
            accepted: false,
            reason: "model_control_unsupported",
          }),
        );
        return false;
      }
      const target = resolveSessionModelTarget(localConfig, providerResult, {
        agent, provider: requestedProvider, model: requested,
      });
      if (!target.ok) {
        await sendTransientEvent(sessionModelStatus(payload?.requestId || null, {
          accepted: false,
          reason: target.reason,
        }));
        return false;
      }
      setSessionModel(stateDir, sessionId, {
        agent,
        provider: target.provider,
        model: target.model,
      });
      sessionModel = getSessionModel(stateDir, sessionId);
      return publishModelApplied(payload?.requestId || null);
    } catch (error) {
      await sendTransientEvent(sessionModelStatus(payload?.requestId || null, {
        accepted: false,
        reason: error.message,
      }));
      return false;
    }
  };
  const registeredInteractions = new Map();
  let deviceToolApproval = null;
  const resolveWithCurrentAutonomy = (request, signal, requestInteraction) => {
    const profile = autonomyProfile;
    const policy = approvalPolicy;
    const reviewPolicy = aiReviewPolicy;
    return resolveWithAutonomy({
      request, signal, profile, allowedScopes: autonomyAllowedScopes,
      approvalPolicy: policy, workspaceApprovalPolicy, workspaceRoot: cwd, stateDir,
      aiReviewer: aiApprovalReviewer, aiReviewPolicy: reviewPolicy, runtime: requestedRuntime || `${agent}-pty`,
      isCurrent: () => !signal?.aborted && profile === autonomyProfile && policy === approvalPolicy && reviewPolicy === aiReviewPolicy,
      requestInteraction,
    });
  };
  const publishAutoResolved = (request, resolved, applied = true) => sendTransientEvent({
    type: "agent.interaction.auto_resolved",
    provider: agent,
    interactionId: request.interactionId,
    kind: request.kind,
    title: request.title,
    autonomyProfile: resolved.autonomyProfile ?? autonomyProfile,
    autonomyScope: resolved.scope,
    reason: applied ? resolved.reason : "native_interaction_not_pending",
    status: applied ? "applied" : "failed",
    decision: resolved.action,
    decisionSource: resolved.decisionSource || "autonomy_policy",
    aiReview: resolved.aiReview || null,
    policyEvaluation: resolved.policyEvaluation || null,
  });
  const registerInteraction = (event) => {
    const request = normalizePtyInteraction(event, sessionId);
    void registerPtyInteraction(request, {
      adapter,
      interactions,
      registeredInteractions,
      resolveRequest: (requestInteraction) => autonomySupported
        ? resolveWithCurrentAutonomy(request, null, requestInteraction)
        : requestInteraction(request),
      publishAutoResolved: (resolved, applied) => publishAutoResolved(request, resolved, applied !== false),
    }).catch(() => {});
  };
  let structuredScanTail = Promise.resolve();
  let queuedScan = null;
  let compactRequest = null;
  let claudeCompaction = null;
  const drainStructuredEvents = () => {
    if (queuedScan) return queuedScan;
    const pending = structuredScanTail.then(async () => {
      queuedScan = null;
      if (handoverStarted || typeof adapter.scanStructuredEvents !== "function") return;
      for (const event of adapter.scanStructuredEvents()) {
        let displayEvent = event;
        if (event.type === 'agent.process.started' || event.type === 'agent.process.restarted') {
          agentChildPid = event.pid;
          if (agent === 'agy' && threadLock) setThreadLockChild(threadLock, event.pid, processStartEpochMs(event.pid));
          await localAgentBridge?.update({ pid: event.pid });
        }
        if (event.type === "agent.session.start") {
          const nextNativeSessionId = String(event.sessionId || "").slice(0, 191);
          // Resolve the provider ID to its catalog conversation. A different
          // provider ID needs a fresh run, even when the same PTY observed it.
          const switched = observeNativeSessionId(nextNativeSessionId, {
            transcriptPath: event.transcriptPath || null,
            source: event.source || null,
          });
          if (switched) {
            if (!finalizing) void performHandover(switched);
            return;
          }
          if (handoverStarted) return;
          if (nativeCatalog) {
            const owner = nativeCatalog.updateSession(sessionId, { nativeSessionId, transcriptPath: event.transcriptPath });
            conversationId = owner.conversation_id;
            if (!finalizing && adapter.queueStore) adapter.bindQueueOwner(conversationId);
          }
          await localAgentBridge?.update({
            transcriptPath: event.transcriptPath,
            nativeSessionId,
            conversationId,
          });
          adoptResolvedConversation();
          displayEvent = {
            type: "agent.conversation.changed",
            provider: agent,
            conversationId,
            nativeSessionId,
            // The conversation no longer switches mid-run, so this always
            // reports the same conversation becoming ready. `session_ready`
            // (rather than `session_switched`) is what the App uses to attach
            // a live turn to an existing conversation instead of starting one.
            reason: "session_ready",
          };
        }
        if (nativeCatalog && event.type === 'agent.model.status' && event.model) {
          nativeCatalog.updateSession(sessionId, { model: event.model });
        }
        if (event.type === "agent.permission.request.detected") continue;
        if (agent === "claude" && event.activity === "context_compacting" && event.metadata?.hook_event === "PreCompact") {
          const manual = event.metadata.trigger === "manual";
          claudeCompaction = {
            operationId: `claude-compact-${randomUUID()}`,
            ...(manual ? { commandName: "compact", commandRequestId: compactRequest?.id } : {}),
          };
          displayEvent = { ...event, ...claudeCompaction, phase: "started" };
        }
        if (event.activity === "context_compacted" &&
            (event.phase === "completed" || (claudeCompaction && !adapter.getTranscriptPath?.()))) {
          if (claudeCompaction) displayEvent = { ...event, phase: "completed", ...claudeCompaction };
          if (compactRequest && Date.now() - compactRequest.at < 300_000
              && (agent === "codex" || displayEvent.commandName === "compact")) {
            displayEvent = { ...displayEvent, commandName: "compact", commandRequestId: compactRequest.id };
            compactRequest = null;
          }
          claudeCompaction = null;
        } else if (claudeCompaction && ["agent.task.failed", "agent.task.aborted"].includes(event.type)) {
          await sendTransientEvent(contextCompactionEvent("claude", event.type === "agent.task.aborted" ? "aborted" : "failed", {
            ...claudeCompaction, detail: event.error || event.reason,
          }));
          claudeCompaction = null;
          compactRequest = null;
        }
        if (event.type === 'agent.commands' && Array.isArray(adapter.commands)) {
          sessionCommands.splice(0, sessionCommands.length, ...adapter.commands);
        }
        if (event.type === "agent.interaction.requested") {
          registerInteraction(event);
          continue;
        }
        if (acpOutputSampler && ['agent.task.complete', 'agent.task.aborted', 'agent.task.failed'].includes(event.type)) {
          observeOutput(event.supervisorTurnId, acpOutputSampler.flush(event.supervisorTurnId));
          acpOutputSampler.reset();
          await observationTail;
        }
        await publishStructuredAgentEvent(displayEvent, {
          interactions, registeredInteractions, publish: sendTransientEvent,
          cancelInteractionsOnIdle: agent !== "claude",
        });
        if (acpOutputSampler) {
          if (event.type === 'agent.task.started') acpOutputSampler.reset(event.supervisorTurnId);
          if (event.type === 'agent.text.delta') {
            for (const chunk of acpOutputSampler.add(event.supervisorTurnId, event.text)) observeOutput(event.supervisorTurnId, chunk);
          }
        }
        if (event.type === "agent.session.start") {
          await sendTransientEvent(autonomyStatus());
        }
      }
    });
    queuedScan = pending;
    structuredScanTail = pending.catch(() => {});
    return pending;
  };
  let terminalDisconnected = false;
  const writeLocal = (data) => {
    if (!terminalDisconnected) process.stdout.write(data);
  };
  const terminalOutputPump = createTerminalOutputPump({ write: writeLocal });
  let outerTtyRawOutput = false;
  const restoreOuterTtyOutput = () => {
    if (!outerTtyRawOutput) return;
    outerTtyRawOutput = false;
    process.off("exit", restoreOuterTtyOutput);
    // The shell may already own this TTY. Running stty in the old process
    // group can suspend it during shutdown or change the shell's settings.
    if (!terminalDisconnected) restoreOuterTtyOutputPostprocessing();
  };
  const writeLocalErrorLine = (text) => {
    if (terminalDisconnected) return;
    terminalOutputPump.flush();
    if (outerTtyRawOutput) {
      process.stderr.write(`${String(text).replace(/\r?\n/g, "\r\n")}\r\n`);
      return;
    }
    console.error(text);
  };

  const cleanup = () => {
    deviceToolApproval?.close();
    acpOutputSampler?.reset();
    stopSessionHeartbeat();
    stopSessionHeartbeat = () => {};
    stopApprovalPolling();
    stopApprovalPolling = () => {};
    if (scanTimer) {
      clearInterval(scanTimer);
      scanTimer = null;
    }
    if (titleTimer) {
      clearInterval(titleTimer);
      titleTimer = null;
    }
    if (typeof adapter.cleanup === "function") {
      adapter.cleanup();
    }
    terminalOutputPump.stop();
    if (!terminalDisconnected && process.stdin.isTTY) {
      process.stdin.setRawMode(false);
    }
    // Restore outer TTY OPOST after setRawMode(false): libuv restores the
    // termios captured on the first setRawMode(true), which already had
    // -opost when outerTtyRawOutput was enabled before executor.start().
    restoreOuterTtyOutput();
    process.stdin.pause();
    // Stage 9.2: tear down the caller-side relay proxy through the
    // wrapper's existing cleanup path. No new process.once signal
    // handlers — see the plan §C.7 for why this is the right seam.
    if (remoteCodingProxyManager) {
      remoteCodingProxyManager.stop().catch(() => {});
      remoteCodingProxyManager = null;
    }
    if (originrouterCodingProxy) {
      originrouterCodingProxy.stop().catch(() => {});
      originrouterCodingProxy = null;
    }
    for (const [signal, handler] of signalHandlers) {
      process.off(signal, handler);
    }
    signalHandlers.clear();
  };

  const finalizeSession = async ({ code, signal, handover = null }) => {
    if (finalizing) return runtimeReporter.flush();
    finalizing = true;
    exited = true;
    if (signalFallbackTimer) {
      clearTimeout(signalFallbackTimer);
      signalFallbackTimer = null;
    }
    const terminalStatus = (idleTimeoutStop || signal) ? "stopped" : code === 0 ? "completed" : "failed";
    let exitedAt;
    const recordSessionExit = () => {
      if (exitedAt) return;
      exitedAt = new Date().toISOString();
      try {
        patchSessionExit({ sessionId, status: "exited", code, signal, exitedAt });
      } catch (error) {
        writeLocalErrorLine(`[session-log] ${error.message}`);
      }
    };
    // A terminal disconnect must be recorded even if the bridge or the
    // runtime reporter outlives the wrapper's shutdown deadline.
    if (terminalDisconnected) recordSessionExit();
    // Official agy already persisted its transcript. Detach its control
    // channel before cloud reporting can spend the process-exit budget;
    // otherwise the App can retain an attached row for a dead ACP process.
    if (nativeCatalog) {
      nativeCatalog.finishSession(sessionId, { status: terminalStatus,
        exitCode: code, exitSignal: signal });
    }
    if (agent === 'agy') {
      if (!handoverStarted) await drainStructuredEvents().catch(() => {});
      registeredInteractions.clear();
      deviceToolApproval?.close();
      await interactions.cancelAll("session_stopped");
    }
    nativeCatalog?.close();
    nativeCatalog = null;
    if (agent === 'agy' && localAgentBridge) {
      const bridge = localAgentBridge;
      await finishDaemonBridge(bridge, { type: 'session.exited', provider: agent,
        runtime: requestedRuntime || 'agy-pty', sessionId, code: code ?? null, signal: signal ?? null,
        ...(idleTimeoutStop ? { reason: 'idle_timeout', preserveActivityAt: true } : {}),
        ...(handover ? { handover } : {}) }, terminalStatus);
      localAgentBridge = null;
    }
    // Publish the terminal conversation status FIRST, before the cleanup
    // chain below.
    //
    // `onExit` races this whole function against a 1.5 s timer and calls
    // `process.exit()` when it fires (see the `onExit` handler). The
    // catalog sync used to sit at the very end, chained behind
    // `drainStructuredEvents`, `interactions.cancelAll`, the bridge close and
    // a telemetry flush — so a Ctrl+C that outran any of those killed the
    // process before the sync ran, and `app_agent_conversations.status`
    // stayed on its last "running" value forever. The history list filters on
    // exactly that column (`status NOT IN (active_statuses)`), so the
    // conversation was refused by history while `expire_stale_agent_sessions`
    // had already stopped its session row — the session appeared in neither
    // list, or flickered between them.
    //
    // It is a single small HTTP POST, so it fits the exit budget far more
    // reliably than the chain it used to follow — but only if it is bounded.
    // `reportAgentConversationMetadata` retries up to 3 times at a 10 s
    // timeout each, so an unreachable relay would let the terminal sync
    // outlive the 1.5 s exit race and get killed anyway. Cap it well inside
    // that budget: a late "running" row is worse than no retry.
    // Start the bounded catalog sync right away without blocking local bridge
    // delivery or the runtime `session.exited` report: previously `syncCatalog`
    // ran sequentially for up to 1.2s before `report("session.exited")` inside
    // a 1.5s exit timer, starving the exit report so clean `/exit` / Ctrl+C
    // runs fell back to `Session disconnected` in the cloud.
    const catalogSyncPromise = Promise.race([
      syncCatalog(terminalStatus),
      new Promise((resolve) => setTimeout(resolve, 1200)),
    ]).catch(() => ({ ok: false }));

    if (agent !== 'agy') {
      await drainStructuredEvents().catch(() => {});
      registeredInteractions.clear();
      await interactions.cancelAll("session_stopped");
    }
    cleanup();
    turnTracker.terminate();
    void report("session.exited", {
      code,
      signal,
      ...(idleTimeoutStop ? { reason: "idle_timeout", preserveActivityAt: true } : {}),
    }).catch(() => {});
    const reportExitPromise = Promise.race([
      runtimeReporter.flush(),
      new Promise((resolve) => setTimeout(resolve, 1200)),
    ]).catch(() => ({ ok: false }));
    // The process's own end, told to the device's event tail.
    //
    // The App's transcript reads the tail, and the tail used to stop at the
    // last thing the run said. When the process died — a crash, a kill, a
    // closed terminal — the App's last word was still `agent.task.started`,
    // so it kept a turn latched as open and showed the **stop** button for a
    // session that had nothing left to stop. The session row knew the process
    // was gone; the transcript did not, and the transcript is what draws the
    // button.
    //
    // It has to go out before the bridge closes: `close()` flushes what is
    // pending and unregisters the session, and a closed bridge delivers
    // nothing.
    if (localAgentBridge) await finishDaemonBridge(localAgentBridge, {
      type: "session.exited",
      provider: agent,
      runtime: metadata?.runtime ?? null,
      sessionId,
      code: code ?? null,
      signal: signal ?? null,
      ...(idleTimeoutStop ? { reason: "idle_timeout", preserveActivityAt: true } : {}),
      ...(handover ? { handover } : {}),
    }, terminalStatus);
    localAgentBridge = null;
    recordSessionExit();
    send("session.exited", { code, signal });
    await Promise.allSettled([catalogSyncPromise, reportExitPromise]);
    await telemetry.uploader?.flush().catch(() => {});
    telemetry.queue.close();
    if (!idleTimeoutStop) {
      activityLastAt = exitedAt;
    }
  };

  // Refuse to open a conversation that is already running.
  //
  // The agent is stopped first: it is writing to a transcript somebody else
  // is writing to, and every second it keeps going makes the history harder
  // to unpick.
  const refuseConversationOpen = async ({ holder, reason }) => {
    if (handoverStarted) return;
    handoverStarted = true;
    try {
      await executor.stop();
    } catch {
      // The agent may already be gone. The refusal stands either way.
    }
    await finalizeSession({ code: 1, signal: null });
    process.stderr.write(`${reason || conversationAlreadyOpenMessage({ holder, agent })}\n`);
    process.exitCode = 1;
  };

  // Hand the terminal over to another conversation.
  //
  // The reader switched conversation inside the agent's own UI: `/resume`,
  // `/branch` or `/clear`. The agent has already moved to the new
  // conversation, so this run is over. It must not go on claiming to be the
  // conversation it left, and it must not go on writing to a transcript that
  // another run may be holding.
  //
  // Closing this run and opening the other one as a new run is the honest
  // shape of what happened, and re-executing the wrapper is the cheap way to
  // do it: a fresh wrapper mints its own session id and resolves its own
  // conversation, and neither of those can be done from inside a running
  // wrapper — its session id is captured by value in a dozen places.
  //
  // The reader does not have to do anything: the terminal comes back with
  // the other conversation already open.
  const performHandover = async (switchInfo) => {
    if (handoverStarted || terminalDisconnected) return;
    handoverStarted = true;
    const { fromNativeSessionId, toNativeSessionId } = switchInfo;

    // The agent is writing to the new conversation right now. Stop it before
    // it writes any more.
    try {
      await executor.stop();
    } catch {
      // The agent may already be gone; the handover goes on either way.
    }

    // The conversation the reader asked for may be open somewhere else. We
    // cannot open it too, so we go back to the one they came from. Resolve the
    // target before finalizing so the old session's exit event can announce
    // the exact successor run when the switch actually moved to a new session.
    const holder = (agent === 'agy' && liveThreadLockHolder(toNativeSessionId, { isAlive: agyProcessAlive })) || findLiveSession(toNativeSessionId, {
      excludePids: agentChildPid ? [agentChildPid] : [],
    });
    const target = resolveHandoverTarget({
      ...(agent === 'agy' ? { transcriptPathFor: agyTranscriptPath, resumeWithoutTranscript: true } : {}),
      ...(adapter.nativeBridge ? { transcriptPathFor: id => adapter.transcriptForThread(id) } : {}),
      fromNativeSessionId,
      toNativeSessionId,
      transcriptPath: switchInfo.transcriptPath,
      source: switchInfo.source || null,
      cwd,
      holder,
    });
    const nextSessionId = target.reason === "target-open"
      ? null
      : `${agent}-${randomUUID().replaceAll("-", "")}`;
    const handoverInfo = nextSessionId
      ? {
          nextSessionId,
          reason: target.reason === "switch" && target.mode === "fresh" ? "clear" : target.reason,
          mode: target.mode,
        }
      : null;
    if (nextSessionId && target.reason === "branch" && sessionModel) {
      setSessionModel(stateDir, nextSessionId, { agent, ...sessionModel });
    }

    // Close this run, so the App sees it end rather than keep a live dot on
    // a run whose process has gone.
    await finalizeSession({ code: 0, signal: "SIGTERM", handover: handoverInfo });
    if (terminalDisconnected) return;

    const note = target.reason === "target-open"
      ? conversationSwitchBlockedMessage({ holder: target.holder, agent })
      : "";

    // The replacement stays in this process group. A detached child would get
    // its own group, and the terminal's foreground group — the one holding
    // the keyboard — would be gone.
    //
    // The terminal is handed over already restored: `finalizeSession` has
    // run `cleanup()`, which puts the line discipline back. Node saves the
    // mode it finds on the first `setRawMode(true)`, so a replacement that
    // inherited raw mode would restore raw mode when it exited and leave the
    // reader's shell unusable.
    const handoverEnv = { ...process.env };
    delete handoverEnv.ORIGINROUTER_PERMISSION_CONVERSATION_ID;
    delete handoverEnv.ORIGINROUTER_AI_REVIEW_POLICY_B64;
    if (threadLock) {
      releaseThreadLock(
        threadLock,
        agent === 'agy' ? { isAlive: agyProcessAlive } : undefined,
      );
      threadLock = null;
    }
    const child = spawnReplacementWrapper({
      argv: rewriteResumeArgv(
        process.argv.slice(2),
        target.resumeNativeSessionId,
        {
          managed: process.env.ORIGINROUTER_MANAGED_AGENT === '1',
          ...(nextSessionId ? { nextSessionId } : {}),
        },
      ),
      env: handoverEnv,
      note,
    });
    child.on("error", (error) => {
      process.stderr.write(`[originrouter] ${error.message}\n`);
      process.exit(1);
    });
    child.on("exit", (code) => {
      process.exit(code ?? 0);
    });
  };

  const reportStartupFailure = async (error) => {
    if (agent === 'agy') {
      const startupBridge = new LocalAgentBridgeClient({ stateDir, sessionId, onCommand: async () => false });
      try {
        await startupBridge.start({ sessionId, conversationId, runId: options.runId || sessionId,
          agent, runtime: requestedRuntime || `${agent}-pty`, cwd, nativeConfig: true, title: sessionTitle(), deviceId: effectiveDeviceId, workspaceTrusted: true });
        const authenticationRequired = /auth|login|sign.?in|no available model/i.test(error.message);
        await startupBridge.sendEvent({ type: 'agent.adapter.status', provider: 'agy',
          state: authenticationRequired ? 'authentication_required' : 'startup_failed', message: error.message });
        await startupBridge.sendEvent({ type: 'session.error', provider: 'agy', message: error.message });
      } finally { await startupBridge.close('failed'); cleanup(); }
    }
  };
  if (agent === 'agy' && requestedResumeId) {
    const claim = claimConversation(requestedResumeId);
    if (!claim.ok) throw new Error(conversationAlreadyOpenMessage({ holder: claim.holder, agent }));
    const catalog = new AgentCatalog({ stateDir: relayAccount.stateDir });
    try {
      conversationId = catalog.conversationIdForNativeSession(agent, requestedResumeId) || conversationId;
    } finally { catalog.close(); }
  }
  const toolGroups = deviceToolGroups();
  if (agent === "claude" || agent === "codex") {
    const instructions = appendedInstructions(agent);
    const gateway = { deviceTools: true, deviceToolGroups: toolGroups, stateDir };
    adapter.setInjections({
      instructions,
      ...(agent === "claude"
        ? { deviceMcpConfig: agentGatewayMcpConfig(sessionId, gateway) }
        : {
            extraServerConfigArgs: codexAgentGatewayConfigArgs(sessionId, gateway)
              .flatMap(([key, value]) => ["-c", `${key}=${value}`]),
          }),
    });
  }
  if (typeof adapter.beforeStart === "function") {
    try {
      const onPreToolUse = agent === "claude" ? createClaudePreToolUseDecision({
        getProfile: () => autonomyProfile,
        workspaceApprovalPolicy,
        onAutoResolved: (tool) => publishAutoResolved({
          interactionId: `claude-pretool-${randomUUID()}`, kind: "permission", title: tool.slice(0, 191),
        }, {
          action: "allow", autonomyProfile: "unrestricted", reason: "unrestricted_profile",
        }),
      }) : undefined;
      let cwdTrustedInCatalog = false;
      if (agent === "agy") {
        let trustCatalog = null;
        try {
          trustCatalog = new AgentCatalog({ stateDir: relayAccount.stateDir });
          cwdTrustedInCatalog = Boolean(
            trustCatalog.getWorkspace(cwd, { deviceId: ensureDevice().deviceId })?.trusted
            || trustCatalog.getTrustedWorkspaceForPath?.(cwd, { deviceId: ensureDevice().deviceId })?.trusted,
          );
        } catch {
          cwdTrustedInCatalog = false;
        } finally {
          try { trustCatalog?.close(); } catch {}
        }
      }
      const onTrustWorkspace = async (workspacePath) => {
        try {
          const state = readDaemonState();
          const token = readApiToken(stateDir);
          if (!state?.localApiPort || !token) return;
          const host = httpHost(loopbackDialHost(state.localApiBindAddress || "0.0.0.0"));
          await fetch(`http://${host}:${state.localApiPort}/agent/catalog/workspaces/trust`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${token}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ path: workspacePath }),
            signal: AbortSignal.timeout(5000),
          });
        } catch {}
      };
      await adapter.beforeStart({ cwd, env: baseEnv, sessionId, conversationId, stateDir, historyStateDir: relayAccount.stateDir, attachmentContext, relayClient: null, send,
        cwdTrustedInCatalog,
        onTrustWorkspace,
        onEventsReady: () => {
          if (controlReady && !finalizing) void drainStructuredEvents().catch(() => {});
        },
        onInteractionRequest: registerInteraction,
        onPreToolUse,
        interactions, resolveInteraction: payload => interactions.resolve(payload),
        resolveCodexInteraction: (request, { signal, onManualFallback }) =>
          resolveWithCurrentAutonomy(request, signal, onManualFallback),
        onCodexAutoResolved: (request, resolved) => publishAutoResolved(request, resolved),
        sendControlStatus: (event) => {
          if (!controlReady || finalizing) return false;
          void sendTransientEvent(event).catch(() => {});
          return true;
        },
        // Adapter notices share the terminal with the pumped PTY stream. Flush
        // first so a notice lands after the frames already emitted, never
        // inside a buffered frame that is still waiting its turn.
        writeLocal: (data) => { terminalOutputPump.flush(); writeLocal(data); },
        localTerminalAttached: process.stdin.isTTY === true });
    } catch (error) {
      try {
        await reportStartupFailure(error);
      } finally {
        cleanup();
      }
      throw error;
    }
  }

  try {
    initializeAutonomyState(agent === "claude" || agent === "agy" || Boolean(adapter.nativeBridge));
  } catch (error) {
    cleanup();
    throw error;
  }

  stopApprovalPolling = startApprovalDecisionPolling({
    sessionId,
    ...relayAccount,
    onDecision: async (payload) => {
      let applied = false;
      const interactionId = payload?.interactionId || payload?.callId;
      if (interactionId && interactions.has?.(interactionId)) {
        try {
          applied = interactions.resolve(payload).accepted;
        } catch {
          applied = false;
        }
      } else {
        applied = handleRemoteEvent(payload, {
          sessionId,
          adapter,
          executor,
          sessionCommands,
        });
      }
      if (applied !== false) {
        await report("agent.event", {
          event: {
            type: "agent.permission.resolved",
            callId: payload.interactionId,
            decision: payload.decision,
          },
        });
      }
      return applied;
    },
  });

  const launch = adapter.buildLaunch();
  const metadata = adapter.describe();
  // Stage 8.4: lift the runtime tag to a top-level local so the
  // session.started event AND the session log entry both see it. The
  // adapter's describe() returns `runtime: "codex-app-server"` when
  // the structured app-server path is active, `null` otherwise.
  const runtime = metadata.runtime ?? null;
  const supportsDeviceTools = Boolean(adapter.supportsDeviceTools)
    || Boolean(adapter.nativeBridge && toolGroups.length);
  if (supportsDeviceTools) {
    deviceToolApproval = createDeviceToolApprovalHandler({
      sessionId, provider: agent, runtime: runtime || `${agent}-pty`,
      revision: () => permissionState.revision,
      sendResult: (event) => localAgentBridge?.sendDeviceToolApprovalResult(event) || Promise.resolve(false),
      markApplied: (resolved) => interactions.markResult(resolved.interactionId, "applied", { responseId: resolved.responseId }),
      requestInteraction: (request, signal) => resolveWithCurrentAutonomy(request, signal, (item) => {
        signal.throwIfAborted();
        if (agent !== "agy" && process.stdin.isTTY === true) {
          void sendTransientEvent({
            type: "agent.activity", activity: "notification", provider: agent, visibility: "status",
            summary: "Device tool is waiting for approval in OriginRouter App.",
          });
          terminalOutputPump.flush();
          process.stderr.write("\x1b]9;OriginRouter: Device tool awaiting approval in App\x07");
        }
        return interactions.request(item, signal);
      }),
    });
  }
  // A terminal session's command list is the injectable subset for its agent;
  // anything beyond it is refused by the command handler rather than typed
  // into a TUI that cannot answer with a structured result.
  const sessionCommands = commandsForSession({
    agent,
    runtime: runtime || `${agent}-pty`,
    nativeConfig: useNativeConfig,
  });
  const fallbackModeList =
    agent === "codex" ? CODEX_AVAILABLE_MODES : CLAUDE_AVAILABLE_MODES;
  let initialModeStatus =
    typeof adapter.modeStatusEvent === "function"
      ? adapter.modeStatusEvent()
      : buildModeStatusEvent({
          sessionId,
          provider: agent === "codex" ? "codex" : "claude",
          runtime,
          availableModes: fallbackModeList,
        });
  let modeList = initialModeStatus.availableModes;
  syncCatalog = (status) => {
    // The agent may have named the conversation since the last sync. Reading
    // it here means every sync carries the newest name, however often it
    // happens.
    refreshAgentTitle();
    // A later report may have told the daemon which conversation this run
    // holds. Take it before the snapshot is built, so the report names the
    // conversation.
    adoptResolvedConversation();
    const snapshot = {
      sessionId, conversationId,
      agentType: agent,
      nativeSessionId,
      title: sessionTitle(),
      // The agent's title is not a title somebody chose. It may be replaced
      // by a better one, and it must never displace a rename.
      titleIsCustom: customTitleSet,
      status,
      workspaceId: options.workspaceId,
      workspaceName: basename(cwd),
      workspacePath: cwd,
      workspaceDisplayPath: workspaceDisplayPath(cwd),
      runtime: runtime || "native-pty",
      provider: sessionModel?.provider || resolvedProvider?.name,
      model: agent === "agy" ? adapter.modelStatusEvent().model : sessionModel?.model || resolvedProvider?.model,
      permissionProfile: autonomyProfile,
      permissionRevision: permissionState.revision,
      createdAt: sessionStartedAt,
      lastActivityAt: activityLastAt,
      ...activitySnapshot,
    };
    const pending = catalogSyncTail.then(
      () => reportAgentConversationMetadata(snapshot, relayAccount),
      () => reportAgentConversationMetadata(snapshot, relayAccount),
    );
    catalogSyncTail = pending.catch(() => ({ ok: false }));
    return pending;
  };
  // The agent's name, once it has one, has to reach the local catalog as
  // well: the desktop's rail reads it from there, not from the cloud.
  let publishedTitle = agentTitle;
  const publishAgentTitle = async () => {
    refreshAgentTitle();
    if (!agentTitle || agentTitle === publishedTitle) return;
    const title = sessionTitle();
    if (nativeCatalog) nativeCatalog.updateSession(sessionId, { title, titleIsCustom: false });
    if (await localAgentBridge?.update({ title }) || nativeCatalog) publishedTitle = title;
    await syncCatalog("running");
  };
  const applyIncomingRename = async (payload, commandCtx) => {
    const command = normalizeCommandPayload(payload);
    if (command.kind !== COMMAND_KIND_SLASH || command.name !== "rename") return null;
    const nextTitle = safeTitleText(command.args);
    if (!nextTitle) {
      commandCtx.commandRefusal = "missing_name";
      return false;
    }
    const current = () => isCurrentNativeRename(relayAccount.stateDir, agent, nativeSessionId, nextTitle, payload);
    if (!nativeSessionId) return false;
    if (agent === "agy") return adapter.renameWhenIdle?.(nativeSessionId, nextTitle, current) ?? false;
    if (!current()) return false;
    if (!await renameNativeTitle({ agent_type: agent, native_session_id: nativeSessionId }, nextTitle)) return false;
    customTitleSet = true;
    agentTitle = nextTitle;
    await localAgentBridge?.update({ title: nextTitle, titleIsCustom: true });
    void syncCatalog("running");
    return true;
  };

  if (handoffNote) {
    process.stderr.write(`${handoffNote}\n`);
  }

  // Pass PTY bytes straight through the outer TTY without kernel ONLCR
  // rewriting bare \n into \r\n (raw-output TUIs like agy rely on bare \n
  // moving straight down while preserving column). The inner PTY keeps
  // default OPOST so cooked children still emit CRLF once, never CRCRLF.
  if (process.stdin.isTTY === true && process.stdout.isTTY === true) {
    outerTtyRawOutput = disableOuterTtyOutputPostprocessing();
    if (outerTtyRawOutput) process.once("exit", restoreOuterTtyOutput);
  }

  let startupComplete = false;
  let earlyExit = null;
  let exitPending = false;
  const finalizeAndExit = ({ code, signal }) => {
    if (exitPending) return;
    exitPending = true;
    if (terminalDisconnected && !signal) signal = "SIGHUP";
    process.exitCode = terminalDisconnected ? 1 : code ?? (signal ? 1 : 0);
    void Promise.race([
      finalizeSession({ code, signal }),
      new Promise(resolve => setTimeout(resolve, agent === 'agy' ? 4500 : 1500)),
    ]).catch(error => writeLocalErrorLine(error.message)).finally(() => process.exit(process.exitCode || 0));
  };
  const finishChildExit = (result) => {
    if (handoverStarted && !terminalDisconnected) return;
    terminalOutputPump.flush();
    finalizeAndExit(result);
  };
  const watchTerminal = runtime === "agy-pty" && process.stdin.isTTY;
  const disconnectTerminal = () => {
    if (terminalDisconnected) return;
    terminalDisconnected = true;
    process.stdin.pause();
    if (startupComplete) requestSignalShutdown("SIGHUP");
  };
  if (watchTerminal) {
    process.stdin.on("end", disconnectTerminal);
    for (const stream of [process.stdin, process.stdout, process.stderr]) {
      stream.on("error", disconnectTerminal);
      stream.on("close", disconnectTerminal);
    }
  }
  const started = await executor.start({
    command: launch.command,
    args: launch.args,
    cwd,
    env: { ...baseEnv, ...launch.env },
    cols: process.stdout.columns || 100,
    rows: process.stdout.rows || 30,
    relayToParentTty: process.stdout.isTTY === true,
    outerTtyRawOutput,
    onOutput: (data) => {
      terminalOutputPump.push(data);
      for (const event of adapter.handleOutput(data)) {
        void sendTransientEvent(event);
      }
    },
    onExit: result => {
      if (agent === 'agy' && !startupComplete) earlyExit = result;
      else finishChildExit(result);
    },
    onError: (error) => {
      const stampedError = turnTracker.stampEvent({
        type: "session.error",
        provider: agent,
        runtime: metadata?.runtime ?? null,
        sessionId,
        message: error.message,
      });
      send("session.error", {
        message: error.message,
        turn_state: stampedError.turn_state,
        turn_seq: stampedError.turn_seq,
      });
      report("session.error", {
        message: error.message,
        turn_state: stampedError.turn_state,
        turn_seq: stampedError.turn_seq,
      });
      // The same fact, into the tail the App reads. The relay frame and the
      // server's report both go to the cloud; the App's transcript reads the
      // device's own tail, and without this the runtime's death was a thing
      // the cloud knew and the transcript did not.
      void localAgentBridge?.sendEvent(stampedError);
      // Same ordering rule as the adapter notices: the pump may still hold a
      // TUI frame, so flush before a raw stderr line reaches the same screen.
      writeLocalErrorLine(error.message);
    },
  }).catch(async (error) => {
    restoreOuterTtyOutput();
    try {
      await reportStartupFailure(error);
    } finally {
      cleanup();
    }
    throw error;
  });
  agentChildPid = started.pid ?? null;
  adapter.setChildPid?.(agentChildPid);
  if (runtime === 'agy-acp') {
    initialModeStatus = adapter.modeStatusEvent();
    modeList = initialModeStatus.availableModes;
  }

  send("session.started", {
    command: launch.command,
    args: launch.args,
    cwd,
    agent,
    metadata,
    // Stage 8.4: top-level runtime field mirrors metadata.runtime so
    // relay/UI consumers that only read top-level fields see it.
    runtime,
    providerConfig:
      agent === "claude" && !useNativeConfig
        ? buildProviderConfigEvent(resolvedProvider, providerSource)
        : undefined,
    nativeConfig: useNativeConfig,
    executor: started.executor,
    pid: started.pid,
    startedBy: process.env.ORIGINROUTER_MANAGED_AGENT === "1" ? "app-remote" : "local-wrapper",
    managed: process.env.ORIGINROUTER_MANAGED_AGENT === "1",
  });
  // A resumed session already carries a name — the agent wrote it into its
  // transcript the last time it ran — so the row that announces the session
  // names it the way the reader knows it, instead of starting from the
  // placeholder.
  refreshAgentTitle({ force: true });
  await report("session.started", {
    ...(useNativeConfig && typeof adapter.modelStatusEvent === "function" ? adapter.modelStatusEvent() : {}),
    runtime,
    supportsSubagentInput: Boolean(agent === "codex" && adapter.nativeBridge?.request),
    executor: started.executor,
  });
  const messageRefusal = (payload, applied, ctx) => {
    if (applied !== false) return {};
    const rejectedMessage = String(payload.message || '');
    if (ctx?.messageRefusal) return { reason: ctx.messageRefusal, rejectedMessage };
    if (agent !== 'agy') return {};
    const reason = adapter.messageRefusalReason?.(payload.messageId || payload.commandId)
      || 'Antigravity is not ready for this input.';
    return { reason, rejectedMessage };
  };

  localAgentBridge = new LocalAgentBridgeClient({
    stateDir,
    sessionId,
    turnTracker,
    onConnectionChange: (connected) => {
      relayViaDaemon = connected;
    },
    onCommand: async (payload) => {
      if (["agent.subagent.input", "agent.subagent.inspect"].includes(payload?.type)) {
        return handleCodexSubagentInput(adapter.nativeBridge?.request, () => adapter.nativeThread?.id, payload, localAgentBridge);
      }
      if (payload?.type === 'agent.device_tool.approval') return deviceToolApproval?.start(payload) ?? false;
      if (payload?.type === 'agent.device_tool.cancel') return deviceToolApproval?.cancel(payload.requestId) ?? false;
      if (payload?.type === 'session.stop' && payload?.reason === 'idle_timeout') {
        idleTimeoutStop = true;
      }
      if (['terminal.interrupt', 'session.stop'].includes(payload?.type)) deviceToolApproval?.close();
      let applied;
      let agentCommandCtx = null;
      if (payload?.type === "agent.interaction.resolve") {
        try {
          applied = interactions.resolve(payload).accepted;
        } catch {
          applied = false;
        }
      } else {
        const commandCtx = {
          sessionId,
          adapter,
          executor,
          applyAutonomy,
          applySessionModel,
          applyEffort,
          rejectUnsupportedMode: async ({ requestId }) => {
            await sendTransientEvent({
              ...buildModeStatusEvent({ sessionId, provider: agent, runtime, availableModes: [] }),
              modeControl: "unsupported", accepted: false, reason: "mode_control_unsupported", requestId,
            });
            return false;
          },
          sessionCommands,
          attachmentContext: attachmentContext(),
        };
        const compactCommand = payload?.type === "agent.command" &&
          (agent === "claude" || (agent === "codex" && !adapter.nativeBridge))
          && normalizeCommandPayload(payload).name === "compact";
        const request = compactCommand ? { id: payload.requestId, at: Date.now() } : null;
        if (request && claudeCompaction) {
          commandCtx.commandRefusal = "turn_in_progress";
          applied = false;
        } else {
          if (request) compactRequest = request;
          try {
            const renameApplied = payload?.type === "agent.command"
              ? await applyIncomingRename(payload, commandCtx)
              : null;
            applied = renameApplied !== null
              ? renameApplied
              : await handleRemoteEvent(payload, commandCtx);
          } catch (error) {
            if (payload?.type !== "agent.command") throw error;
            commandCtx.commandRefusal ||= String(error?.code || "agent_command_failed");
            applied = false;
          }
          if (applied === false && compactRequest === request) compactRequest = null;
        }
        if (payload?.type === "agent.command" || payload?.type === "agent.message") {
          // Fold the primitives' own refusal word into the result emitted
          // below — a busy terminal says turn_in_progress, not unsupported.
          agentCommandCtx = commandCtx;
        }
      }
      if (payload?.type === "agent.message") {
        const message = String(payload.message || "").replace(/[\r\n]+$/g, "");
        if (agent !== 'agy' && applied !== false && (message || agentCommandCtx?.stagedAttachments?.length)) {
          await sendTransientEvent({
            type: "user.text",
            provider: agent,
            text: message,
            userTurnStarted: payload.origin !== "supervisor",
            ...stagedClientRefs(agentCommandCtx?.stagedAttachments || []),
            ...(payload.origin === "supervisor" ? { origin: "supervisor" } : {}),
            eventId:
              payload.messageId || payload.commandId
                ? `local-message-${payload.messageId || payload.commandId}`
                : undefined,
          });
        }
        await localAgentBridge?.sendEvent({
          type: "agent.message.result",
          messageId: payload.messageId || payload.commandId,
          accepted: applied !== false,
          ...(adapter.describe().runtime === 'agy-pty' && applied !== false ? { deliveryState: 'queued' } : {}),
          ...messageRefusal(payload, applied, agentCommandCtx),
        });
      }
      if (payload?.type === 'agent.supervisor.interrupt') {
        await localAgentBridge?.sendEvent({ type: 'agent.recovery.interrupt_result', requestId: payload.requestId,
          turnId: payload.turnId, accepted: applied === true });
      }
      if (payload?.type === "agent.command") {
        const command = normalizeCommandPayload(payload);
        await localAgentBridge?.sendEvent(buildCommandResultEvent({
          sessionId,
          requestId: command.requestId,
          command: command.name || command.kind,
          accepted: applied !== false,
          ...(applied !== false && runtime !== "agy-acp" && command.kind === COMMAND_KIND_SLASH && command.name !== "rename"
            ? { action: "submitted_to_terminal" } : {}),
          ...(applied === false
            ? { reason: agentCommandCtx?.commandRefusal || "unsupported" }
            : {}),
        }));
      }
      return applied;
    },
  });
  const nativeModel = useNativeConfig && typeof adapter.modelStatusEvent === "function"
    ? adapter.modelStatusEvent()
    : null;
  const transcriptPath = typeof adapter.getTranscriptPath === "function"
    ? adapter.getTranscriptPath() : null;
  const registration = {
    nativeConfig: useNativeConfig,
    sessionId,
    conversationId,
    runId: options.runId || sessionId,
    agent,
    // The conversation the reader asked for, when they named one. It is the
    // provider's own id for that conversation, and it is known before the
    // agent has started — so the run can be filed under the conversation it
    // is about to resume instead of under a row of its own.
    //
    // Without it, every resume minted a second row for the same
    // conversation, and the App's rail showed that conversation once per
    // attempt.
    nativeSessionId: requestedResumeId || "",
    title: sessionTitle(),
    titleIsCustom: Boolean(requestedTitle && !agentTitle),
    deviceId: effectiveDeviceId,
    deviceName: device.displayName || device.host,
    cwd,
    workspaceTrusted: true,
    pid: started.pid,
    startedAt: sessionStartedAt,
    runtime,
    supportsSubagentInput: Boolean(agent === "codex" && adapter.nativeBridge?.request),
    supportsDeviceTools,
    ...(supportsDeviceTools ? { injectionToolGroups: adapter.injectionToolGroups || toolGroups } : {}),
    ...(runtime === 'agy-acp' ? { supportsRuntimeRecovery: true } : {}),
    provider: sessionModel?.provider || resolvedProvider?.name,
    model: nativeModel?.model || sessionModel?.model || resolvedProvider?.model,
    ...(nativeModel ? {
      sessionModel: nativeModel.model,
      modelControl: nativeModel.modelControl,
      availableModels: nativeModel.availableModels,
    } : {}),
    permissionProfile: autonomyProfile,
    permissionRevision: permissionState.revision,
    startedBy: process.env.ORIGINROUTER_MANAGED_AGENT === "1" ? "app-remote" : "local-wrapper",
    managed: process.env.ORIGINROUTER_MANAGED_AGENT === "1",
    mode: initialModeStatus.mode,
    modeControl: initialModeStatus.modeControl,
    availableModes: modeList,
    commandMenu: sessionCommands,
    // The reasoning effort the runtime can put on this session, and the
    // levels it can take. The runtime says both; a runtime without the
    // feature says nothing and the App offers no control.
    effort:
      typeof adapter.effortStatusEvent === "function"
        ? adapter.effortStatusEvent().effort ?? null
        : null,
    effortControl:
      typeof adapter.effortStatusEvent === "function"
        ? adapter.effortStatusEvent().effortControl
        : "unsupported",
    availableEfforts:
      typeof adapter.effortStatusEvent === "function"
        ? adapter.effortStatusEvent().availableEfforts
        : [],
    autonomyProfile,
    autonomyControl: autonomySupported ? "supported" : "unsupported",
    allowedAutonomyScopes: autonomyAllowedScopes,
    approvalPolicy: approvalPolicy
      ? {
          id: approvalPolicy.policy.id,
          name: approvalPolicy.policy.name || approvalPolicy.policy.id,
          revision: approvalPolicy.revision,
        }
      : null,
    detailProfile: detail.profile,
    detailSource: detail.source,
    transcriptPath,
    resumePending: !transcriptPath && isResumeLaunch(passthrough, agent),
  };
  if (agent === 'agy' && !finalizing) {
    nativeCatalog = new AgentCatalog({ stateDir: relayAccount.stateDir });
    const owner = nativeCatalog.upsertSession(registration);
    registration.conversationId = conversationId = owner.conversation_id;
  }
  relayViaDaemon = await localAgentBridge.start(registration);
  // The daemon's catalog knows which conversation this run belongs to. Take
  // its word for it before anything is reported, so the first report already
  // names the conversation and not the attempt.
  adoptResolvedConversation();
  controlReady = true;
  for (const event of startupInteractionEvents.splice(0)) sendInteractionToDaemon(event);
  await adapter.onRegistered?.();
  void syncCatalog("running");
  stopSessionHeartbeat = startAgentSessionHeartbeat({
    sessionId,
    ...relayAccount,
    getTurnState: () => turnTracker.snapshot(),
  });

  const requestSignalShutdown = (signal) => {
    if (finalizing || shutdownRequested) return;
    shutdownRequested = true;
    process.exitCode = 1;
    const finish = () => {
      if (watchTerminal) finalizeAndExit({ code: null, signal });
      else void finalizeSession({ code: null, signal }).finally(() => process.exit(1));
    };
    signalFallbackTimer = setTimeout(finish, 1000);
    try {
      if (signal === "SIGINT") executor.interrupt();
      else executor.stop();
    } catch {
      finish();
    }
  };
  for (const signal of ["SIGHUP", "SIGTERM", "SIGINT"]) {
    const handler = () => requestSignalShutdown(signal);
    signalHandlers.set(signal, handler);
    process.on(signal, handler);
  }

  // Publish the same capability snapshot through direct Relay, the durable
  // activity reporter, and the local daemon registry.
  send("agent.event", {
    event: initialModeStatus,
  });
  report("agent.event", {
    event: initialModeStatus,
  });
  void localAgentBridge?.sendEvent(initialModeStatus);
  void sendTransientEvent(autonomyStatus());
  void sendTransientEvent(detailStatus());
  if (agent !== "agy") void sendTransientEvent({ type: "agent.capabilities", provider: agent, promptCapabilities: ATTACHMENT_CAPABILITIES });
  // The session states its model as soon as it starts. A session nobody has
  // touched yet still answers on the device route, and the App needs to hear
  // that — including whether this transport can change it — before it can
  // offer a choice.
  void sendTransientEvent(sessionModelStatus());
  void sendTransientEvent(sessionEffortStatus());
  // The session's command list is its own — the App builds the `/` menu from
  // what the session advertises, never from a cross-agent guess.
  void sendTransientEvent(buildCommandsEvent({
    sessionId,
    provider: agent,
    commands: sessionCommands,
  }));

  try {
    appendSessionStart({
      sessionId,
      deviceId: effectiveDeviceId,
      agent,
      command: launch.command,
      args: launch.args,
      cwd,
      pid: started.pid,
      executor: started.executor,
      // Stage 8.4: was a hardcoded `undefined`. Now reads the
      // derived runtime tag — "codex-app-server" for Codex app-server
      // sessions, null otherwise. Existing schema field.
      runtime,
      startedBy: process.env.ORIGINROUTER_MANAGED_AGENT === "1" ? "app-remote" : "local-wrapper",
      managed: process.env.ORIGINROUTER_MANAGED_AGENT === "1",
      startedAt: sessionStartedAt,
      status: "running",
    });
  } catch (error) {
    writeLocalErrorLine(`[session-log] ${error.message}`);
  }

  startupComplete = true;
  if (earlyExit) {
    finishChildExit(earlyExit);
    return;
  }
  if (terminalDisconnected) {
    requestSignalShutdown("SIGHUP");
    return;
  }
  if (typeof adapter.scanStructuredEvents === "function") {
    void drainStructuredEvents().catch(() => {});
    scanTimer = setInterval(() => {
      void drainStructuredEvents();
    }, 1000);
  }

  // The agent names the conversation on disk, and nothing announces it: the
  // title is polled on its own beat, and picked up the moment it lands.
  titleTimer = setInterval(() => {
    void publishAgentTitle();
  }, 1000);

  if (process.stdin.isTTY) {
    try {
      process.stdin.setRawMode(true);
    } catch (error) {
      if (!watchTerminal) throw error;
      disconnectTerminal();
      return;
    }
  }
  process.stdin.resume();
  process.stdin.on("data", (data) => {
    if (adapter.handleTerminalInput?.(data.toString('utf8'), executor) === true) return;
    adapter.onTerminalInput?.(data.toString('utf8'));
    executor.write(data.toString("utf8"));
  });

  process.stdout.on("resize", () => {
    if (terminalDisconnected) return;
    executor.resize(process.stdout.columns || 100, process.stdout.rows || 30);
    if (agent === "claude") adapter.resizeScreen?.(process.stdout.columns || 100, process.stdout.rows || 30);
    send("terminal.resize.local", {
      cols: process.stdout.columns || 100,
      rows: process.stdout.rows || 30,
    });
  });


  while (!exited) {
    // Commands arrive through the local bridge's command channel. The loop
    // stays only to keep the process alive until the executor exits.
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}
