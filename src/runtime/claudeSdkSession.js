import { estimateTokens } from "../context/tokenEstimator.js";
import { sanitizeContextUsage, waitForContextUsage } from "../context/claudeContextUsage.js";
import { appendedInstructions, deviceToolGroups } from "../context/agentInjections.js";
import { ATTACHMENT_CAPABILITIES, resolveControlledWorkspacePath, SessionAttachmentStore } from "../attachments/sessionAttachmentStore.js";
import { buildClaudeSdkUserContent, stageMessageAttachments, stagedClientRefs } from "../attachments/attachmentDelivery.js";
import { renameNativeTitle } from "../agent/nativeTitleProvider.js";
import { NativeModelControl } from './nativeModelControl.js';
import { RuntimeOutputSampler, claudeStreamPart } from "./runtimeOutputSampler.js";
import { createAgentPermissionStateTracker } from "./agentPermissionStateTracker.js";
import process from "node:process";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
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
  buildClaudeSettingsOverride,
  remoteCodingRouteTarget,
  resolveClaudeContextEnv,
  willRouteRemoteCoding,
} from "../config/claudeConfig.js";
import { createTelemetryPipeline } from "../telemetry/index.js";
import { applyConfiguredPricing } from "../collaboration/configuredPricing.js";
import { workspaceDisplayPath, isCurrentNativeRename } from "../persistence/agentCatalog.js";
import { checkNativeAgentResume } from "../agent/agentConversationDeletion.js";
import { DEFAULT_DEVICE_ID } from "../constants.js";
import { RemoteCodingProxyManager } from "../proxy/remoteCodingProxyManager.js";
import {
  NOOP_REMOTE_CODING_SNAPSHOT,
  readLocalProxySnapshot,
  snapshotRemoteCodingStatus,
  staticProxyStatusFn,
} from "../proxy/snapshot.js";
import { resolveRelayEndpoint } from "../relay/relayEndpointSelector.js";
import {
  ensureDevice,
  ensureStateDir,
  readConfig,
  readLocalApiConfig,
} from "../persistence/state.js";
import { buildProviderConfigEvent } from "../util/providerConfigEvent.js";
import { LocalAgentBridgeClient } from "../local/localAgentBridgeClient.js";
import {
  acquireThreadLock,
  releaseThreadLock,
  releaseThreadLockOnExit,
  threadLocksDir,
} from "../local/threadLock.js";
import { TurnStateTracker, isSessionActivityEvent } from "../local/turnStateTracker.js";
import { transcriptPendingReason } from "../local/externalAgentRegistry.js";
import { agentGatewayMcpConfig } from "../mcp/agentGatewayConfig.js";
import { createDeviceToolApprovalHandler } from "./deviceToolApproval.js";
import {
  defaultConversationTitle,
  findClaudeTranscriptPath,
  looksLikePlaceholderTitle,
  readClaudeTranscriptTitle,
} from "../agent/agentTitleSource.js";
import {
  buildInteractionRequest,
  INTERACTION_KINDS,
  INTERACTION_SOURCES,
} from "./agentInteractionContract.js";
import {
  buildAutonomyStatusEvent,
  invalidAutonomyScopes,
  normalizeAutonomyProfile,
  normalizeAutonomyScopes,
  resolveWithAutonomy,
} from "./agentAutonomyPolicy.js";
import { AsyncMessageQueue } from "./asyncMessageQueue.js";
import { detectWindowsGitBash, resolveClaudeSdkExecutable } from "../utils/installIntegrity.js";
import { inheritSystemProxyEnv } from "../utils/systemProxy.js";
import {
  claudeEffortSettings,
  CLAUDE_EFFORT_LEVELS,
  effortLevelsForModel,
  normalizeAgentEffort,
} from "./agentEffort.js";
import {
  loadEffortCatalogue,
  readerEffortLevels,
} from "./modelEffortCatalog.js";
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
  claudeTranscriptPathForSession,
  readClaudeConversationHistory,
} from "./claudeConversationHistory.js";
import { mapClaudeSdkMessage } from "./claudeSdkEvents.js";
import {
  withClaudePermissionSafety,
  withClaudeRuntimeSettings,
} from "../adapters/claude/hookSettings.js";
import { RewindSettingsService } from "../rewind/rewindSettings.js";
import { FileHistoryStore } from "../rewind/fileHistoryStore.js";
import { createTurnRewindHookObserver } from "../rewind/turnRewindHooks.js";
import { createRewindTurnTracker, countTranscriptTurns } from "../rewind/turnTracker.js";
import { isDeviceToolInteractionId, PendingInteractionRegistry } from "./pendingInteractionRegistry.js";
import { isCollaborationSessionPayload } from "./agentSessionKind.js";
import { protectOriginrouterCodingEnv } from "./originrouterCodingAuthProxy.js";
import { prepareManagedLaunchProvider } from "../config/managedAgentProvider.js";
import {
  displaySafeToolInput,
  toolInputContainsSecret,
} from "./displaySafeToolInput.js";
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
  AGENT_COMMAND_TYPE,
  AGENT_SIDE_CLOSED_EVENT,
  AGENT_SIDE_EVENT,
  AGENT_SIDE_OPENED_EVENT,
  buildCommandResultEvent,
  buildCommandsEvent,
  claudeSideQuestionPrompt,
  COMMAND_KIND_SIDE_CLOSE,
  COMMAND_KIND_SIDE_MESSAGE,
  commandsForSession,
  contextCompactionEvent,
  normalizeCommandPayload,
} from "../agent/slashCommands.js";

const execFileAsync = promisify(execFile);

// Claude Code's own permission modes, kept whole so a status event coming back
// from the runtime can still be translated into a word. This is a vocabulary,
// not an offer: what the App is allowed to select is CLAUDE_REMOTE_MODE_IDS.
const CLAUDE_MODES = Object.freeze([
  { id: "default", label: "Default" },
  { id: "acceptEdits", label: "Accept edits" },
  { id: "plan", label: "Plan" },
  { id: "auto", label: "Auto" },
  { id: "dontAsk", label: "Don't ask" },
  { id: "bypassPermissions", label: "Bypass permissions" },
]);

// What `agent.mode.set` will accept, and what `availableModes` publishes.
//
// Two modes are missing on purpose, for two different reasons that both end in
// "the request never reaches the broker":
//
//   auto     — every session pins `disableAutoMode: "disable"` in its settings
//              (see adapters/claude/hookSettings.js), which is what removes the
//              classifier and its gateway billing notice. Claude Code refuses to
//              enter auto under that pin, so the mode is unreachable and
//              advertising it offers the App a button that cannot work.
//   dontAsk  — not a lower level of asking but the absence of it: it denies
//              anything not already pre-approved, so the model retries into a
//              wall and the App is shown nothing to approve.
//
// `bypassPermissions` stays. It is a deliberate, user-typed choice ("Implement
// without further prompts" on a plan card), not a mode a session can drift into,
// and removing it would take away the only way to accept a plan that asks for
// exactly that.
// Exported so the vocabulary is a tested thing rather than a comment: the
// modes this runtime accepts (`agent.mode.set`) and publishes
// (`availableModes`) are the same list, and "auto"/"dontAsk" are not in it.
export const CLAUDE_REMOTE_MODE_IDS = Object.freeze(["default", "acceptEdits", "plan", "bypassPermissions"]);
export const CLAUDE_AVAILABLE_MODES = Object.freeze(
  CLAUDE_MODES.filter((item) => CLAUDE_REMOTE_MODE_IDS.includes(item.id)),
);

// The mode a session actually starts in. `--permission-mode auto` cannot stick
// because of the same settings pin, so the startup value is floored to
// "default" rather than reported as a mode the runtime will immediately leave.
function floorUnavailablePermissionMode(mode) {
  const value = String(mode || "");
  return value === "auto" || value === "dontAsk" ? "default" : value;
}

const PLAN_APPROVAL_OPTIONS = Object.freeze([
  { id: "default", label: "Implement with normal approvals" },
  { id: "acceptEdits", label: "Implement and accept file edits" },
  { id: "bypassPermissions", label: "Implement without further prompts" },
]);

export function resolveClaudeSdkModelSelection(options = {}, providerResult = {}) {
  const environment = providerResult.env || {};
  const routes = providerResult.routes || {};
  const provider = providerResult.provider || {};
  const model =
    options.model ||
    environment.ANTHROPIC_MODEL ||
    routes.main?.model ||
    provider.model;
  // ANTHROPIC_SMALL_FAST_MODEL is an auxiliary low-latency model used by
  // Claude Code. It is not the Agent SDK's outage fallback model.
  const fallbackModel = options.fallbackModel;
  return {
    model,
    // Claude Agent SDK rejects identical main and fallback model values.
    fallbackModel: fallbackModel && fallbackModel !== model
      ? fallbackModel
      : undefined,
  };
}

// Claude filesystem settings are merged after the subprocess environment and
// can otherwise replace an explicit OriginRouter route with a stale user-level
// ANTHROPIC_BASE_URL. Use the SDK's highest-priority flag-settings layer to
// pin the transport fields. The local capability token never appears in argv:
// it lives in a mode-0600 temporary file for the session lifetime.
//
// The payload comes from buildClaudeSettingsOverride so this path and the PTY
// path pin exactly the same set. It previously named only five env keys, which
// left CLAUDE_CODE_SUBAGENT_MODEL and the whole ANTHROPIC_DEFAULT_*_MODEL
// family — the keys a stale settings.json is most likely to hold — unpinned.
//
// The permission safety keys are applied even when there is no transport to
// pin. This used to return null for the `inherited` and `native-config`
// sources, and that was a hole rather than an optimization: those are exactly
// the sessions that have no --settings file of their own, so nothing was
// carrying `disableAutoMode` and a user's `permissions.defaultMode: "auto"`
// could put the session in auto mode — with the classifier and its 24-hour
// billing notice — where our broker's requests would never be generated.
export function createClaudeRuntimeSettingsOverride(
  providerResult = {},
  { temporaryRoot = tmpdir(), effort = null, contextEnv = null } = {},
) {
  // A launch-time level is pinned through the same settings layer the
  // runtime's own flag overrides live in, because the first query is exactly
  // the one a post-hoc `applyFlagSettings` arrives too late for. The keys
  // are the same ones applyEffort writes; the file merely speaks first.
  const baseOverride = buildClaudeSettingsOverride(providerResult);
  let currentSettings = {
    ...withClaudePermissionSafety(withClaudeRuntimeSettings(baseOverride, contextEnv)),
    ...(effort ? claudeEffortSettings(effort) : {}),
  };
  const directory = mkdtempSync(join(temporaryRoot, "originrouter-claude-settings-"));
  const path = join(directory, "settings.json");
  const writeAtomically = (settingsObj) => {
    const tmpPath = join(directory, `.settings-${randomUUID()}.tmp`);
    writeFileSync(tmpPath, `${JSON.stringify(settingsObj)}\n`, { mode: 0o600 });
    try { chmodSync(tmpPath, 0o600); } catch {}
    renameSync(tmpPath, path);
    try { chmodSync(path, 0o600); } catch {}
  };
  try {
    chmodSync(directory, 0o700);
    writeFileSync(path, `${JSON.stringify(currentSettings)}\n`, { mode: 0o600 });
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
  let cleaned = false;
  return {
    path,
    currentEnv() {
      return currentSettings?.env ? { ...currentSettings.env } : {};
    },
    updateContextEnv(nextContextEnv) {
      if (cleaned) return null;
      const mergedEnv = { ...(baseOverride?.env || {}) };
      if (nextContextEnv && typeof nextContextEnv === "object") {
        for (const [key, value] of Object.entries(nextContextEnv)) {
          if (value != null && String(value).trim() !== "") {
            mergedEnv[key] = String(value).trim();
          }
        }
      }
      currentSettings = {
        ...currentSettings,
        ...(Object.keys(mergedEnv).length > 0 ? { env: mergedEnv } : {}),
      };
      writeAtomically(currentSettings);
      return mergedEnv;
    },
    cleanup() {
      if (cleaned) return;
      cleaned = true;
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

function extractOriginRouterOptions(args) {
  const options = {};
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const take = (key) => {
      options[key] = args[index + 1];
      index += 1;
    };
    if (arg === '--native-config') options.nativeConfig = true;
    else if (arg === "--originrouter-relay") take("relay");
    else if (arg === "--originrouter-relay-mode") take("relayMode");
    else if (arg === "--originrouter-device") take("device");
    else if (arg === "--originrouter-session") take("session");
    else if (arg === "--originrouter-conversation") take("conversationId");
    else if (arg === "--originrouter-run") take("runId");
    else if (arg === "--originrouter-session-kind") take("sessionKind");
    else if (arg === "--originrouter-task") take("taskId");
    else if (arg === "--originrouter-telemetry-owner") take("telemetryOwner");
    else if (arg === "--originrouter-workspace") take("workspaceId");
    else if (arg === "--originrouter-title") take("title");
    else if (arg === "--provider") take("provider");
    else if (arg === "--originrouter-launch-provider") take("launchProvider");
    else if (arg === "--model") take("model");
    else if (arg === "--effort") take("effort");
    else if (arg === "--fallback-model") take("fallbackModel");
    else if (arg === "--permission-mode") take("permissionMode");
    else if (arg === "--prompt") take("initialMessage");
    else if (arg === "--originrouter-autonomy") take("autonomyProfile");
    else if (arg === "--originrouter-policy") take("approvalPolicyReference");
    else if (arg === "--originrouter-detail") take("detailProfile");
    else if (arg === "--originrouter-auto-approve")
      options.autonomyProfile = "guarded";
    else if (arg === "--originrouter-auto-allow") {
      options.autonomyAllowedScopes = [
        ...(options.autonomyAllowedScopes || []),
        ...String(args[index + 1] || "").split(","),
      ];
      index += 1;
    } else if (arg.startsWith("--originrouter-autonomy=")) {
      options.autonomyProfile = arg.slice("--originrouter-autonomy=".length);
    } else if (arg.startsWith("--originrouter-detail=")) {
      options.detailProfile = arg.slice("--originrouter-detail=".length);
    } else if (arg.startsWith("--originrouter-auto-allow=")) {
      options.autonomyAllowedScopes = [
        ...(options.autonomyAllowedScopes || []),
        ...arg.slice("--originrouter-auto-allow=".length).split(","),
      ];
    } else if (arg === "--resume") {
      const value = args[index + 1];
      if (value && !value.startsWith("--")) {
        options.resume = value;
        index += 1;
      } else {
        options.resume = true;
      }
    } else if (arg.startsWith("--resume=")) {
      options.resume = arg.slice("--resume=".length);
    }
  }
  return options;
}

function toUserMessage(text) {
  return {
    type: "user",
    parent_tool_use_id: null,
    message: { role: "user", content: text },
  };
}

function safeLaunchMessage(value) {
  return String(value || "")
    .trim()
    .slice(0, 8192);
}

function normalizeRemoteText(data) {
  return String(data || "")
    .replace(/[\r\n]+$/g, "")
    .trim();
}

function permissionResult({ action, input, response, suggestions, reason }) {
  if (action === "allow") {
    return {
      behavior: "allow",
      updatedInput: input && typeof input === "object" ? input : {},
      ...(response?.remember_for_session && Array.isArray(suggestions)
        ? { updatedPermissions: suggestions }
        : {}),
    };
  }
  return {
    behavior: "deny",
    message: reason || "The user denied this action remotely.",
    interrupt: action === "cancel",
  };
}

function questionPayload(input) {
  const questions = Array.isArray(input?.questions)
    ? input.questions.slice(0, 4)
    : [];
  return {
    questions: questions.map((question, index) => ({
      id: `q${index + 1}`,
      header: String(question?.header || `Question ${index + 1}`).slice(0, 64),
      question: String(question?.question || "").slice(0, 2048),
      multiple: Boolean(question?.multiSelect),
      allow_other: true,
      options: (Array.isArray(question?.options) ? question.options : [])
        .slice(0, 8)
        .map((option, optionIndex) => ({
          id: `o${optionIndex + 1}`,
          label: String(option?.label || "").slice(0, 128),
          description: String(option?.description || "").slice(0, 512),
          preview: String(option?.preview || "").slice(0, 4096),
        })),
    })),
  };
}

function claudeQuestionAnswers(input, response) {
  const answers =
    response?.answers && typeof response.answers === "object"
      ? response.answers
      : {};
  const result = {};
  (Array.isArray(input?.questions) ? input.questions : [])
    .slice(0, 4)
    .forEach((question, index) => {
      const raw = answers[`q${index + 1}`];
      const values = Array.isArray(raw) ? raw : raw == null ? [] : [raw];
      result[String(question?.question || `Question ${index + 1}`)] = values
        .map(String)
        .join(", ");
    });
  return result;
}

async function loadClaudeAgentSdk() {
  try {
    return await import("@anthropic-ai/claude-agent-sdk");
  } catch {
    throw new Error(
      "Claude Agent SDK is not installed. Run `npm install @anthropic-ai/claude-agent-sdk`.",
    );
  }
}

export async function runClaudeSdkSession(rawArgs) {
  const sessionStartedAtMs = Date.now();
  const stateDir = ensureStateDir();
  const relayAccount = captureRelayAccountContext(stateDir);
  const aiApprovalReviewer = new AiApprovalReviewer({ stateDir });
  const options = extractOriginRouterOptions(rawArgs);
  if (typeof options.resume === "string" && options.resume) {
    checkNativeAgentResume(relayAccount.stateDir, "claude", options.resume);
  }
  if (options.nativeConfig && (options.provider || options.launchProvider)) throw new Error("--provider cannot be combined with --native-config");
  const collaborationWorker = isCollaborationSessionPayload({
    ...options, sessionId: options.session,
  });
  const device = ensureDevice(
    options.device || process.env.ORIGINROUTER_DEVICE || DEFAULT_DEVICE_ID,
  );
  // One machine, one relay socket — the daemon's. This session never opens
  // its own: two live sockets under one device identity can never both stay
  // in sync on the pairwise E2EE counters, and the loser's reset answers
  // destroy the healthy peer's sessions. Remote reachability comes from the
  // local bridge below, or not at all.
  const effectiveDeviceId = device.deviceId;
  // Random hex, not a timestamp — see `localAgentSession` for the reasoning.
  // The server's `UNIQUE (session_id)` has no `user_id` in it, so this id has
  // to be globally unique, and a millisecond clock only makes it unique within
  // one machine.
  const sessionId = options.session || `claude-${randomUUID().replaceAll("-", "")}`;
  const cwd = process.cwd();
  const workspaceApprovalPolicy = readWorkspaceApprovalPolicySafe(cwd);
  const storedConfig = readConfig();
  const toolGroups = deviceToolGroups();
  const instructions = appendedInstructions("claude");
  const proxySnapshot = readLocalProxySnapshot();
  const launchProvider = options.launchProvider
    ? prepareManagedLaunchProvider(storedConfig, "claude", options.launchProvider, options.model, proxySnapshot)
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
  if (options.nativeConfig !== true && willRouteRemoteCoding(config, "claude")) {
    const relayConfig = readLocalApiConfig();
    const configuredRelayUrl =
      options.relay ||
      process.env.ORIGINROUTER_RELAY ||
      relayConfig.relayUrl;
    const { relayUrl } = await resolveRelayEndpoint({ configuredRelayUrl });
    remoteCodingProxyManager = new RemoteCodingProxyManager({
      stateDir,
      relayUrl,
      deviceId: effectiveDeviceId,
      targetDeviceId: remoteCodingRouteTarget(config, "claude"),
    });
    const started = await remoteCodingProxyManager.start();
    if (!started.ok) {
      throw new Error(`Failed to start remote-coding relay proxy: ${started.error}`);
    }
    remoteCodingStatus = staticProxyStatusFn(
      await snapshotRemoteCodingStatus(remoteCodingProxyManager),
    );
  }
  let providerResult = options.nativeConfig === true ? { env: {}, provider: null, source: "native-config" } : await buildAgentProviderEnv("claude", config, {
    provider: options.provider,
    // The session id rides along as the route credential so the compatibility
    // gateway can resolve this session's model override without the agent
    // ever learning which upstream model it is talking to.
    sessionId,
    proxyStatus: staticProxyStatusFn(proxySnapshot),
    proxyAlias: launchProvider?.proxyAlias,
    proxyRoutesHash: launchProvider?.proxyRoutesHash,
    remoteCodingStatus,
  }).catch(async (error) => {
    await remoteCodingProxyManager?.stop().catch(() => {});
    throw error;
  });
  let originrouterCodingProxy = null;
  let localAgentBridge = null;
  let supervisorTurnId = "";
  let streamTurnId = "";
  let outputSampleSequence = 0;
  const outputSampler = new RuntimeOutputSampler({onChunk:(turnId, text) => enqueueOutputSample(turnId, text),
    onGap:() => { outputSampleSequence += 1; }});
  let outputSampleTail = Promise.resolve();
  let queuedOutputSamples = 0;
  const enqueueOutputSample = (turnId, text) => {
    if (!text) return;
    const sequence = ++outputSampleSequence;
    if (queuedOutputSamples >= 8) return;
    queuedOutputSamples += 1;
    outputSampleTail = outputSampleTail
      .then(() => localAgentBridge?.sendObservation(turnId, text, sequence))
      .catch(() => false)
      .finally(() => { queuedOutputSamples -= 1; });
  };
  let runtimeSettingsOverride = null;
  let relayViaDaemon = false;
  // A launch-time --model becomes a session override rather than the agent's
  // own model string: the agent must keep asking for the route alias, or the
  // gateway has nothing to translate. A target that does not validate is
  // reported and the device route stays in force.
  //
  // Every transport with a gateway in front of the agent gets this — route
  // mode's compatibility gateway, the cloud's per-session auth proxy, the
  // remote device's relay proxy. The transports without one (inherited) talk
  // to their endpoint directly, so --model keeps its old meaning there.
  let effectiveOptions = options;
  let launchModelRefusal = null;
  if (modelControlForTransport(providerResult.source) === "supported" && options.model) {
    const launchModel = applyLaunchSessionModel(config, stateDir, sessionId, {
      agent: "claude",
      model: options.model,
      provider: options.provider,
      launchProvider: options.launchProvider,
      launchAlias: launchProvider?.proxyAlias ?? null,
      allowedProviders: directProvidersForTransport(providerResult),
      directOnly: providerResult.source !== "routes",
    });
    if (launchModel.applied) {
      effectiveOptions = { ...options, model: undefined };
    } else {
      if (launchProvider) throw new Error(`Unable to apply launch model: ${launchModel.reason}`);
      launchModelRefusal = launchModel.reason;
      process.stderr.write(
        `[originrouter] --model ${options.model} ignored (${launchModel.reason}); `
        + "this session uses the device route.\n",
      );
      effectiveOptions = { ...options, model: undefined };
    }
  }
  if (options.nativeConfig !== true) ({ providerResult, proxy: originrouterCodingProxy } =
    await protectOriginrouterCodingEnv("claude", providerResult, {
      stateDir,
      runId: options.runId,
      // The proxy belongs to this session, and the session's own model
      // override is what the proxy resolves the alias against.
      sessionId,
    }));
  const telemetry = createTelemetryPipeline({
    stateDir,
    uploadOwner: options.telemetryOwner === "1",
  });
  const modelSelection = resolveClaudeSdkModelSelection(effectiveOptions, providerResult);
  let model = modelSelection.model;
  const messageQueue = new AsyncMessageQueue();
  // The title this session starts with: whatever the launcher asked for, or
  // our own placeholder. It is not the end of the story — Claude Code names
  // the session itself once it has heard the first turn, and that name is the
  // one a reader wants to see.
  //
  // A name the launcher offers counts only if somebody chose it. Ours — the
  // App used to send "Claude Code" — is a placeholder, and a placeholder must
  // never outrank the name the agent gives the session.
  const requestedTitle = looksLikePlaceholderTitle(options.title, "claude")
    ? ""
    : String(options.title || "").trim().slice(0, 191);
  let agentTitle = "";
  let titleIsCustom = false;
  const sessionTitle = () =>
    agentTitle || requestedTitle || defaultConversationTitle("claude");
  const initialMessage = safeLaunchMessage(options.initialMessage);
  let initialMessagePending = Boolean(initialMessage);
  let runtimeStarting = true;
  const recentEvents = [];
  const abortController = new AbortController();
  const turnTracker = new TurnStateTracker();
  const runtimeReporter = createRuntimeEventReporter({
    enabled: !collaborationWorker,
    sessionId,
    agentType: "claude",
    getTurnState: () => turnTracker.snapshot(),
    // Assigned on the first `agent.session.start` (line ~1143) — before that
    // the SDK has not named the conversation yet.
    nativeSessionId: () => claudeSessionId,
    // Read lazily: the agent names the session partway through the run, and
    // every report after that must carry the name it has now — not the one
    // it had when the reporter was built.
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
  let queryRef = null;
  const nativeControl = new NativeModelControl({
    enabled: options.nativeConfig, provider: 'claude', runtime: 'claude-sdk', current: () => model,
    load: async () => (await queryRef.supportedModels()).map(item => ({ id: item.value, displayName: item.displayName,
      resolvedModel: item.resolvedModel, efforts: (item.supportedEffortLevels || []).filter(level => CLAUDE_EFFORT_LEVELS.includes(level)) })),
    apply: async value => { await queryRef.setModel(value); model = value; },
  });
  let claudeSessionId =
    typeof options.resume === "string" ? options.resume : null;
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
      const error = new Error("This Claude conversation is already open in another process on this device.");
      error.code = "CONVERSATION_ALREADY_ACTIVE";
      throw error;
    }
  };
  if (claudeSessionId) claimManagedThreadLock(claudeSessionId, { required: true });
  const resolveClaudeTranscript = (nativeId) =>
    findClaudeTranscriptPath(nativeId, cwd) || claudeTranscriptPathForSession(cwd, nativeId);
  let transcriptPath = resolveClaudeTranscript(claudeSessionId);
  const rewindTurns = createRewindTurnTracker({
    initialIndex: countTranscriptTurns("claude", transcriptPath || ""),
  });
  let rewindObserver = options.rewindObserver || null;
  if (!rewindObserver) {
    try {
      const settingsService = new RewindSettingsService({ stateDir });
      const fileHistoryStore = new FileHistoryStore({ stateDir, settingsService });
      rewindObserver = createTurnRewindHookObserver({
        fileHistoryStore,
        sessionId: () => sessionId,
        engine: "claude",
        workspace: () => cwd,
        turnIdProvider: () => rewindTurns.currentTurnId(),
        turnIndexProvider: () => rewindTurns.currentTurnIndex(),
        messageIdProvider: () => rewindTurns.currentMessageId(),
      });
    } catch {
      rewindObserver = null;
    }
  }
  const beginRewindTurn = ({ turnId = null, messageId = null } = {}) => {
    const active = rewindTurns.activeTurn();
    if (active) {
      if (turnId) rewindTurns.updateTurnId(turnId);
      if (messageId) rewindTurns.assignMessageId(messageId);
      return active;
    }
    return rewindTurns.beginTurn({ turnId, messageId });
  };
  const endRewindTurn = () => rewindTurns.endTurn();
  // Claude Code names the session itself, and it does so *after* the first
  // turn: the name lands in the transcript as an `ai-title` record. Until
  // then there is no title, and the placeholder stands — which is the truth,
  // and better than a title nobody chose.
  //
  // The name is read from the transcript rather than invented here, so the
  // App shows the same words the terminal does.
  let lastTitleProbeAt = 0;
  const refreshAgentTitle = ({ force = false } = {}) => {
    if (!transcriptPath) return agentTitle;
    const now = Date.now();
    // A turn fires several events; the transcript is read once per turn, not
    // once per event.
    if (!force && now - lastTitleProbeAt < 750) return agentTitle;
    lastTitleProbeAt = now;
    const found = readClaudeTranscriptTitle(transcriptPath);
    if (!found || found === agentTitle) return agentTitle;
    agentTitle = found;
    return agentTitle;
  };
  let stopped = false;
  // The startup mode is floored, not trusted: `--permission-mode auto` cannot
  // stick under the session's `disableAutoMode` pin, so reporting "auto" would
  // show the App a mode the runtime is about to leave on its own.
  let currentMode = floorUnavailablePermissionMode(options.permissionMode || "default") || "default";
  // The session's model is a snapshot pinned at birth, not a pointer at the
  // device route: a session with none yet — a fresh one, or a stored session
  // from before sessions carried their own — gets the device's current
  // default written as its own override here.
  let sessionModel = options.nativeConfig === true ? null : getSessionModel(stateDir, sessionId);
  if (options.nativeConfig !== true) sessionModel ??= seedSessionModelFromDeviceRoute(config, stateDir, sessionId, {
    agent: "claude",
    providerResult,
  });
  // The reasoning effort this session runs on, as the App last named it.
  // Null means nobody has chosen one yet: the run is on whatever the model
  // does by itself, and the device says so as soon as it can tell.
  let sessionEffort = null;
  const requestedLaunchEffort = options.nativeConfig === true
    ? null : normalizeAgentEffort(options.effort);
  // The side conversation's daemon-held state. Claude's side question is a
  // one-shot forked query, so what a "side conversation" means here is the
  // open panel plus the question/answer history the next question carries —
  // the same shape the CLI keeps in `btwHistory`.
  let sideOpen = false;
  let sideHistory = [];
  let sideTurnActive = false;
  let sideSerial = Promise.resolve();
  const sessionCommands = commandsForSession({
    agent: "claude",
    runtime: "claude-sdk",
    nativeConfig: options.nativeConfig === true,
  });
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
    || (!hasExplicitAutonomy && claudeSessionId
      ? resumedPermissionConfiguration("claude", claudeSessionId, { stateDir })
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

  let pendingModePayload = null;
  // A level the reader picked before the runtime was up. Applied when it is.
  let pendingEffortPayload = null;
  const activitySnapshot = {
    summary: "",
    firstPromptPreview: "",
    lastMessagePreview: "",
  };
  let activityLastAt = new Date().toISOString();
  let stopHeartbeat = () => {};
  const signalHandlers = new Map();
  let conversationId = options.conversationId || sessionId;
  const attachmentStore = new SessionAttachmentStore(relayAccount.stateDir);
  const syncCatalog = (status, { preserveActivityAt = false } = {}) => {
    // The agent may have named the conversation since the last sync. Reading
    // it here means every sync carries the newest name, however often it
    // happens.
    refreshAgentTitle();
    return collaborationWorker
    ? Promise.resolve({ ok: true, skipped: true })
    : reportAgentConversationMetadata(
      {
        sessionId,
        conversationId,
        agentType: "claude",
        nativeSessionId: claudeSessionId,
        title: sessionTitle(),
        // The agent's title is not a title somebody chose. It may be replaced
        // by a better one, and it must never displace a rename.
        titleIsCustom,
        status,
        workspaceId: options.workspaceId,
        workspaceName: basename(cwd),
        workspacePath: cwd,
        workspaceDisplayPath: workspaceDisplayPath(cwd),
        runtime: "claude-sdk",
        provider: providerResult.provider?.name,
        model,
        permissionProfile: autonomyProfile,
        permissionRevision: permissionState.revision,
        ...(preserveActivityAt ? { lastActivityAt: activityLastAt } : {}),
        ...activitySnapshot,
      },
      relayAccount,
    ).catch(() => ({ ok: false }));
  };

  // The agent's name, once it has one, has to reach the local catalog as
  // well: the desktop's rail reads it from there, not from the cloud.
  const publishAgentTitle = async ({ force = false } = {}) => {
    const before = agentTitle;
    if (!force) refreshAgentTitle();
    if (!agentTitle || (!force && agentTitle === before)) return;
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
  let mainTurnActive = false;
  const sendAgentEvent = async (event) => {
    if (event.type === "agent.task.started") {
      mainTurnActive = true;
      supervisorTurnId = String(event.id || `supervisor-turn-${randomUUID()}`);
      outputSampler.reset(supervisorTurnId);
      event = { ...event, supervisorTurnId };
      // `agent.task.started` fires for every user prompt AND for slash
      // commands / side questions; only a user-initiated prompt opens a
      // rewind turn so transcript turn indices stay aligned with user turns.
      if (event.userTurnStarted === true) beginRewindTurn({ turnId: supervisorTurnId });
    }
    if (event.type === "user.text" && typeof event.eventId === "string"
        && event.eventId.startsWith("local-message-")
        && event.origin !== "supervisor" && !event.commandName) {
      const messageId = event.eventId.slice("local-message-".length);
      if (messageId) {
        if (!rewindTurns.activeTurn()) beginRewindTurn({ turnId: supervisorTurnId || messageId });
        rewindTurns.assignMessageId(messageId);
      }
    }
    if (["agent.task.completed", "agent.task.complete", "agent.task.failed", "agent.task.aborted"].includes(event.type)
        && !(event.fullyIdle === false || event.backgroundActive === true)) {
      endRewindTurn();
    }
    if (event.type === "agent.turn.state") {
      const nextState = String(event.state || "").trim().toLowerCase();
      if (nextState === "idle") mainTurnActive = false;
      else if (["running", "waiting_approval", "waiting_input", "waiting_device"].includes(nextState)) {
        mainTurnActive = true;
      }
    }
    if (["agent.task.completed", "agent.task.complete", "agent.task.failed", "agent.task.aborted"].includes(event.type)
        && !(event.fullyIdle === false || event.backgroundActive === true)) {
      mainTurnActive = false;
    }
    const transientEvent = turnTracker.stampEvent({
      ...event,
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
  const reportMode = (requestId = null, { accepted = null, reason = null } = {}) =>
    sendAgentEvent({
      type: "agent.mode.status",
      provider: "claude",
      runtime: "claude-sdk",
      mode: currentMode,
      modeControl: "supported",
      availableModes: CLAUDE_AVAILABLE_MODES,
      requestId,
      ...(accepted !== null ? { accepted } : {}),
      ...(reason ? { reason } : {}),
    });
  const permissionState = createAgentPermissionStateTracker({
    stateDir, sessionId, cwd, deviceId: effectiveDeviceId,
    workspaceId: options.workspaceId, agent: "claude", title: sessionTitle(),
    conversationId: options.conversationId || sessionId,
  });
  const reportAutonomy = (requestId = null, { accepted = null, reason = null } = {}) =>
    sendAgentEvent(
      buildAutonomyStatusEvent({
        provider: "claude",
        runtime: "claude-sdk",
        profile: autonomyProfile,
        autonomyRevision: permissionState.capture({
          profile: autonomyProfile, allowedScopes: autonomyAllowedScopes,
          approvalPolicy, aiReviewPolicy,
        }),
        allowedScopes: autonomyAllowedScopes,
        requestId,
        approvalPolicy,
        aiReviewPolicy,
        accepted,
        reason,
      }),
    );
  const reportDetail = () =>
    sendAgentEvent({
      type: "agent.detail.status",
      provider: "claude",
      detailProfile: detail.profile,
      detailSource: detail.source,
      detailControl: "read_only",
      availableDetailProfiles: AGENT_DETAIL_PROFILES,
    });
  const applyAutonomy = async (payload) => {
    try {
      const next = resolveAgentAutonomyConfiguration(payload, { stateDir, currentPolicy: approvalPolicy });
      permissionState.capture(next, { changed: true });
      autonomyProfile = next.profile;
      approvalPolicy = next.approvalPolicy;
      aiReviewPolicy = next.aiReviewPolicy;
      autonomyAllowedScopes = next.allowedScopes;
      await reportAutonomy(payload?.requestId || null, { accepted: true });
      return true;
    } catch (error) {
      await reportAutonomy(payload?.requestId || null, {
        accepted: false,
        reason: error.code || error.message,
      });
      return false;
    }
  };
  const applyMode = async (payload) => {
    const mode = String(payload?.mode || "");
    // Only the offered modes. `auto` and `dontAsk` are refused here rather than
    // forwarded: `auto` is blocked by the session's own settings pin and would
    // come back as a mode the runtime silently left, and `dontAsk` would answer
    // every future request by denying it without asking us.
    if (!CLAUDE_REMOTE_MODE_IDS.includes(mode)) {
      await reportMode(payload?.requestId || null, {
        accepted: false,
        reason: "mode_unsupported",
      });
      return false;
    }
    if (!queryRef) {
      pendingModePayload = payload;
      return true;
    }
    try {
      await queryRef.setPermissionMode(mode);
      currentMode = mode;
      await reportMode(payload?.requestId || null, { accepted: true });
      return true;
    } catch (error) {
      await reportMode(payload?.requestId || null, {
        accepted: false,
        reason: String(error?.message || "mode_change_failed").slice(0, 256),
      });
      return false;
    }
  };

  // The reasoning effort of this session.
  //
  // The device owns this fact: it is the runtime that has to apply the
  // level, and only the runtime knows which levels a *running* session can
  // take. Claude's settings layer holds `low|medium|high|xhigh` and turns
  // thinking off with a flag of its own, so `max` is not among them — it
  // exists only as the launch flag, and a session that is already running
  // has no way to take it.
  //
  // The list is the model's, not the runtime's: the catalogue says what the
  // model behind the route takes, and the runtime's own vocabulary only
  // narrows it further. A model nobody knows anything about has no levels
  // we can offer, and the device says so rather than publishing the
  // runtime's vocabulary as if every model could take all of it.
  const effortCataloguePromise = (() => {
    let promise = null;
    return () => {
      if (!promise) {
        // Asked for once per session, the first time a level is needed: it
        // is a network call, and a session that never publishes a level
        // should not pay for it.
        promise = loadEffortCatalogue({ stateDir }).catch(() => []);
      }
      return promise;
    };
  })();
  // The model whose levels this session is judged by.
  //
  // Claude runs under a route alias, and the alias is not a model: the model
  // behind it is named by the route, and the reader's own pick replaces it
  // while the session runs. The levels belong to the model that answers, so
  // they are read from that one.
  const sessionEffortModelId = () =>
    sessionModel?.model ||
    providerResult.routes?.main?.model ||
    providerResult.provider?.model ||
    "";
  const sessionEffortLevels = async () => {
    if (options.nativeConfig === true) return nativeControl.efforts();
    const modelId = sessionEffortModelId();
    // The reader's own words come first: a model they brought with them is
    // a model the cloud's catalogue says nothing about, and they wrote down
    // what it takes when they configured the provider. Then the catalogue —
    // the same coding list the App reads.
    const declared = readerEffortLevels(config, modelId,
      sessionModel?.provider || providerResult.provider?.name);
    const catalogue = await effortCataloguePromise();
    const known = declared?.length
      ? declared
      : effortLevelsForModel(modelId, catalogue);
    // A model neither source knows has no levels we can offer. That is not
    // the runtime's whole vocabulary: a level the model cannot take is a row
    // that fails when it is tapped, and the App does not offer rows that
    // fail.
    if (!known?.length) return [];
    // Only the levels this runtime can take survive, and `none` is always
    // among them: it is the absence of thinking rather than a level of it,
    // and the catalogue never lists it because a model that reasons still
    // has a way to be told not to.
    return CLAUDE_EFFORT_LEVELS.filter(
      (level) => level === "none" || known.includes(level),
    );
  };
  const reportSessionEffort = async (requestId = null, { accepted = null, reason = null } = {}) => {
    const levels = await sessionEffortLevels();
    await sendAgentEvent({
      type: "agent.effort.status",
      provider: "claude",
      runtime: "claude-sdk",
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
    const levels = await sessionEffortLevels();
    if (!levels.includes(requested)) {
      // Refused here rather than hidden in the App: `max` is a launch flag,
      // and a level the model does not take is a row that fails when it is
      // tapped — accepting it would leave a session claiming an effort it
      // does not run on.
      await reportSessionEffort(payload?.requestId || null, {
        accepted: false,
        reason: "effort_level_unsupported",
      });
      return false;
    }
    if (!queryRef) {
      // The runtime is not up yet. The choice is kept and applied when it
      // is, so a reader who picks a level before the session is ready does
      // not have to pick it again.
      pendingEffortPayload = payload;
      return true;
    }
    try {
      await queryRef.applyFlagSettings(claudeEffortSettings(requested));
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
  // A model change replaces the model the levels were read from, and the
  // level the reader chose can belong to a model that is no longer running.
  // The device says so: the levels are published again, and a level the new
  // model does not take is dropped rather than left standing on a row the
  // App would keep offering.
  const reconcileEffortWithModel = async () => {
    const levels = await sessionEffortLevels();
    if (!sessionEffort || levels.includes(sessionEffort)) {
      await reportSessionEffort();
      return;
    }
    sessionEffort = null;
    if (queryRef) {
      try {
        // The level is cleared from the flag layer rather than replaced:
        // the model that is running now is the one that decides how much
        // thinking to do.
        await queryRef.applyFlagSettings({
          effortLevel: null,
          alwaysThinkingEnabled: true,
        });
      } catch {
        // The runtime refused the reset. The status still tells the truth:
        // the session is on no level of its own, and the next turn carries
        // whatever the model does on its own.
      }
    }
    await reportSessionEffort();
  };

  let appliedContextEnv = null;
  const computeClaudeContextEnv = async () => {
    const latestConfig = (() => {
      try {
        const stored = readConfig();
        if (!stored || typeof stored !== "object") return config;
        return {
          ...config,
          ...(stored.agent ? { agent: stored.agent } : {}),
          ...(!launchProvider && stored.providers ? { providers: stored.providers } : {}),
        };
      } catch {
        return config;
      }
    })();
    const catalogue = providerResult.source === "originrouter-coding"
      ? await effortCataloguePromise()
      : [];
    return resolveClaudeContextEnv({
      config: latestConfig,
      providerResult,
      sessionModel,
      catalogue,
    });
  };
  const reconcileContextWindowWithModel = async () => {
    if (options.nativeConfig === true) return;
    const rawNext = await computeClaudeContextEnv();
    const next = { ...rawNext };
    // If a previous model explicitly raised CLAUDE_CODE_MAX_CONTEXT_TOKENS
    // (e.g. 1M) and the new model's context window is unknown, fall back to
    // 200K rather than leaving the old larger window active.
    if (
      appliedContextEnv?.CLAUDE_CODE_MAX_CONTEXT_TOKENS
      && !next.CLAUDE_CODE_MAX_CONTEXT_TOKENS
    ) {
      next.CLAUDE_CODE_MAX_CONTEXT_TOKENS = "200000";
      const compactNum = Number(next.CLAUDE_CODE_AUTO_COMPACT_WINDOW || 0);
      if (compactNum > 200_000) {
        next.CLAUDE_CODE_AUTO_COMPACT_WINDOW = "200000";
      }
    }
    const unchanged =
      (appliedContextEnv?.CLAUDE_CODE_MAX_CONTEXT_TOKENS || "")
        === (next.CLAUDE_CODE_MAX_CONTEXT_TOKENS || "")
      && (appliedContextEnv?.CLAUDE_CODE_AUTO_COMPACT_WINDOW || "")
        === (next.CLAUDE_CODE_AUTO_COMPACT_WINDOW || "");
    if (unchanged) return;
    appliedContextEnv = next;
    let mergedEnv = null;
    try {
      mergedEnv = runtimeSettingsOverride?.updateContextEnv?.(next) || null;
    } catch {}
    if (!queryRef || typeof queryRef.applyFlagSettings !== "function") return;
    try {
      const envToApply = mergedEnv || {
        ...(buildClaudeSettingsOverride(providerResult)?.env || {}),
        ...next,
      };
      await queryRef.applyFlagSettings({ env: envToApply });
    } catch {}
  };

  // Per-session model selection. The agent's own model string never changes:
  // it keeps asking the proxy for the route alias, and the compatibility
  // gateway substitutes the concrete model this session pinned. That is why
  // this takes effect on the next turn instead of restarting anything.
  const reportSessionModel = (requestId = null, { accepted = null, reason = null } = {}) =>
    options.nativeConfig === true
      ? sendAgentEvent(nativeControl.status({sessionId, requestId, accepted, reason}))
      : sendAgentEvent({
      type: "agent.model.status",
      provider: "claude",
      runtime: "claude-sdk",
      sessionId,
      model: sessionModel?.model ||
        providerResult.routes?.main?.model ||
        providerResult.provider?.model ||
        (modelControlForTransport(providerResult.source) !== "supported" ? model : null) ||
        null,
      modelProvider: sessionModel?.provider || providerResult.routes?.main?.provider ||
        providerResult.provider?.name || null,
      // "device" means the session follows the device route.
      source: sessionModel ? "session" : "device",
      // Changing a session's model needs a place to rewrite the request's
      // model on the way out. Three transports have one — route mode's
      // compatibility gateway, the cloud's per-session auth proxy, the remote
      // device's relay proxy. On the others (inherited) the session can still
      // *show* what it runs on, but the App must not offer a picker that would
      // be accepted and change nothing.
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
        // An empty model resets the session to the device's current default:
        // the override is dropped and the default pinned again in its place,
        // so the session keeps a model of its own rather than becoming a
        // pointer at the route. This is allowed on every transport: clearing
        // is the safe direction, and it is how an override written while the
        // session was on route mode is removed after the device moved on.
        clearSessionModel(stateDir, sessionId);
        sessionModel = seedSessionModelFromDeviceRoute(config, stateDir, sessionId, {
          agent: "claude",
          providerResult,
        });
        await reportSessionModel(payload?.requestId || null, { accepted: true });
        // The model the levels were read from is gone, so the levels are
        // read again: the route's model may take a different set.
        await reconcileEffortWithModel();
        await reconcileContextWindowWithModel();
        return true;
      }
      // Refused here, not merely hidden in the App: on a transport with no
      // model-rewrite point there is nowhere for an override to take effect,
      // and accepting it would leave a session claiming a model it does not
      // run on.
      if (modelControlForTransport(providerResult.source) !== "supported") {
        await reportSessionModel(payload?.requestId || null, {
          accepted: false,
          reason: "model_control_unsupported",
        });
        return false;
      }
      const target = resolveSessionModelTarget(config, providerResult, {
        agent: "claude", provider: requestedProvider, model: requested,
      });
      if (!target.ok) {
        await reportSessionModel(payload?.requestId || null, {
          accepted: false,
          reason: target.reason,
        });
        return false;
      }
      setSessionModel(stateDir, sessionId, {
        agent: "claude",
        provider: target.provider,
        model: target.model,
      });
      sessionModel = { provider: target.provider, model: target.model };
      await reportSessionModel(payload?.requestId || null, { accepted: true });
      // The levels belong to the model that answers, and the model just
      // changed: the levels are read again, and a level the new model does
      // not take is dropped rather than left standing.
      await reconcileEffortWithModel();
      await reconcileContextWindowWithModel();
      return true;
    } catch (error) {
      await reportSessionModel(payload?.requestId || null, {
        accepted: false,
        reason: error.message,
      });
      return false;
    }
  };

  const markInteractionApplied = (resolved) =>
    interactions.markResult(resolved.interactionId, "applied", {
      responseId: resolved.responseId,
    });
  const requestInteraction = (request, signal) => {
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
      runtime: "claude-sdk",
      approvalPolicy,
      workspaceApprovalPolicy,
      stateDir,
      requestInteraction: (item) => interactions.request(item, signal),
      onAutoResolved: ({ request: item, resolved }) =>
        sendAgentEvent({
          type: "agent.interaction.auto_resolved",
          provider: "claude",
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

  const deviceToolApproval = createDeviceToolApprovalHandler({
    sessionId, provider:"claude", runtime:"claude-sdk", requestInteraction,
    markApplied:markInteractionApplied, revision:() => permissionState.revision,
    sendResult:(event) => localAgentBridge?.sendDeviceToolApprovalResult(event) || Promise.resolve(false),
  });

  const stopSession = async (signal = null, { exitProcess = false, handover = null, reason = null } = {}) => {
    if (stopped) return;
    stopped = true;
    const isIdleTimeout = reason === "idle_timeout";
    outputSampler.reset();
    // The side history dies with the session; a queued question must not fork
    // a session that is going away.
    sideOpen = false;
    sideAbortController?.abort();
    sideAbortController = null;
    sideHistory = [];
    deviceToolApproval.close();
    stopHeartbeat();
    abortController.abort();
    messageQueue.close();
    if (typeof queryRef?.return === "function") {
      await Promise.race([
        queryRef.return().catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, 500)),
      ]);
    }
    runtimeSettingsOverride?.cleanup();
    runtimeSettingsOverride = null;
    await interactions.cancelAll("session_stopped");
    await localAgentBridge?.sendEvent({
      type: "session.exited",
      provider: "claude",
      runtime: "claude-sdk",
      sessionId,
      code: 0,
      signal: signal ?? null,
      ...(isIdleTimeout ? { reason: "idle_timeout", preserveActivityAt: true } : {}),
      ...(handover ? { handover } : {}),
    });
    const terminalStatus = (isIdleTimeout || signal) ? "stopped" : "completed";
    await localAgentBridge?.close(terminalStatus);
    localAgentBridge = null;
    releaseManagedThreadLock();
    turnTracker.terminate();
    await remoteCodingProxyManager?.stop().catch(() => {});
    remoteCodingProxyManager = null;
    await originrouterCodingProxy?.stop().catch(() => {});
    originrouterCodingProxy = null;
    await send("session.exited", { code: 0, signal });
    await report("session.exited", {
      code: 0,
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
      // claude-sdk owns background handles that can survive an aborted async
      // iterator. This command runs one managed session per process, so a
      // remotely stopped session must also terminate its wrapper process.
      setImmediate(() => process.exit(0));
    }
  };

  // ---- Side conversation (claude /btw) ----
  //
  // The CLI's own semantics, not a thread: a side question is a one-shot SDK
  // query forked fresh off this session's transcript — `resume` +
  // `forkSession` — denied every tool, wrapped in the same <system-reminder>
  // the terminal puts around it. Each follow-up question forks from the *main*
  // session again; the questions between them live here as `sideHistory`, the
  // same place the CLI keeps `btwHistory`.

  const emitSideEvent = (event) =>
    sendAgentEvent({
      type: AGENT_SIDE_EVENT,
      provider: "claude",
      sessionId,
      event,
    });

  const openSide = async () => {
    if (!claudeSessionId) return { opened: false, reason: "session_not_ready" };
    if (sideOpen) return { opened: true, already: true };
    sideOpen = true;
    await sendAgentEvent({
      type: AGENT_SIDE_OPENED_EVENT,
      provider: "claude",
      sessionId,
      // Honest capability label — Claude's side question is designed
      // tool-less, and the panel header says so rather than pretending it is
      // Codex's read-only-tools fork.
      capability: "no_tools",
    });
    return { opened: true };
  };

  let sideAbortController = null;

  const closeSide = async () => {
    if (!sideOpen) return { closed: false };
    sideOpen = false;
    sideAbortController?.abort();
    sideAbortController = null;
    sideHistory = [];
    await sendAgentEvent({
      type: AGENT_SIDE_CLOSED_EVENT,
      provider: "claude",
      sessionId,
    });
    return { closed: true };
  };

  const runSideQuestion = async (question) => {
    if (!sideOpen || stopped) return;
    const queue = new AsyncMessageQueue();
    queue.push(toUserMessage(claudeSideQuestionPrompt({
      question,
      history: sideHistory,
    })));
    queue.close();
    const denyAllTools = async () => ({
      behavior: "deny",
      message: "Side questions cannot use tools.",
    });
    const controller = new AbortController();
    sideAbortController = controller;
    sideTurnActive = true;
    let failed = false;
    // The App's side composer spins on this mark; the SDK's result message
    // answers agent.task.completed at the other end.
    await emitSideEvent({ type: "agent.task.started", provider: "claude" });
    let response = "";
    const sideEnv = inheritSystemProxyEnv({
      ...process.env,
      ...providerResult.env,
      ...(appliedContextEnv || {}),
    });
    if (process.platform === "win32" && !sideEnv.CLAUDE_CODE_GIT_BASH_PATH) {
      const gitBash = detectWindowsGitBash({ env: sideEnv });
      if (gitBash.available && gitBash.path) sideEnv.CLAUDE_CODE_GIT_BASH_PATH = gitBash.path;
    }
    const sideSdkBinary = resolveClaudeSdkExecutable({ env: sideEnv });
    try {
      const sideQuery = query({
        prompt: queue,
        options: {
          cwd,
          env: sideEnv,
          abortController: controller,
          ...(sideSdkBinary.source === "fallback" && sideSdkBinary.path
            ? { pathToClaudeCodeExecutable: sideSdkBinary.path }
            : {}),
          ...(options.nativeConfig === true ? { settingSources: ['user', 'project', 'local'] } : {}),
          canUseTool: denyAllTools,
          model,
          ...(runtimeSettingsOverride?.path
            ? { settings: runtimeSettingsOverride.path }
            : {}),
          resume: claudeSessionId,
          forkSession: true,
        },
      });
      try {
        for await (const message of sideQuery) {
          if (controller.signal.aborted || !sideOpen) break;
          for (const mapped of mapClaudeSdkMessage(message, { includeChildContent: false })) {
            // The fork's own session id is an implementation detail: the App
            // knows this stream as the side of the session that spawned it.
            if (mapped.type === "agent.session_id") continue;
            if (mapped.type === "agent.text" && mapped.text) {
              response += mapped.text;
            }
            if (["agent.task.completed", "agent.task.complete", "agent.task.failed", "agent.task.aborted"].includes(mapped.type)) {
              sideTurnActive = false;
            }
            if (sideOpen) await emitSideEvent(mapped);
          }
        }
      } finally {
        await sideQuery.return().catch(() => {});
      }
      if (!controller.signal.aborted && sideOpen) {
        sideHistory.push({
          question: question.slice(0, 8192),
          response: response.slice(0, 16384),
        });
        if (sideHistory.length > 8) sideHistory.splice(0, sideHistory.length - 8);
      }
    } catch (error) {
      failed = true;
      sideTurnActive = false;
      if (!controller.signal.aborted && sideOpen) {
        await emitSideEvent({
          type: "agent.task.failed",
          provider: "claude",
          error: String(error?.message || "side_question_failed").slice(0, 1024),
        });
      }
    } finally {
      if (sideAbortController === controller) sideAbortController = null;
      // A query that ends without a result message — a thrown iterator the
      // catch above already reported aside — still owes the App a terminal
      // mark, or its streaming entry never closes.
      if (sideTurnActive && !failed && !controller.signal.aborted && sideOpen) {
        await emitSideEvent({ type: "agent.task.completed", provider: "claude" });
      }
      sideTurnActive = false;
    }
  };

  // Side questions run one at a time, in the order they arrived — a second
  // question queued behind the first, exactly like the CLI's single side
  // panel.
  const enqueueSideQuestion = (question) => {
    sideSerial = sideSerial.then(() => runSideQuestion(question)).catch(() => {});
    return sideSerial;
  };

  // ---- Slash commands (agent.command) ----

  const commandResult = (command, fields) =>
    buildCommandResultEvent({
      sessionId,
      requestId: command.requestId,
      command: command.name || command.kind,
      ...fields,
    });

  // Commands the CLI resolves itself when they arrive as text: post-text
  // slash commands. They ride the same queue as any message, and their
  // outcome comes back through the ordinary event stream
  // (`local_command_output`, compact boundaries, and so on).
  // `/clear` is deliberately NOT in this set: clearing starts a brand-new
  // conversation with its own session id and transcript rather than swapping
  // `nativeSessionId` underneath an existing run.
  const CLAUDE_POST_TEXT_COMMANDS = new Set([
    "compact", "init", "review", "security-review", "pr-comments",
    "recap", "goal", "mcp", "add-dir", "autocompact", "reload-skills",
    "skill-doctor", "pause-memory",
  ]);
  let compactRequest = null;
  let clearingSession = false;
  let contextRequest = 0;
  const readContextUsage = async () => {
    const query = queryRef;
    if (!query || typeof query.getContextUsage !== "function" || stopped || clearingSession) return null;
    const request = ++contextRequest;
    const nativeId = claudeSessionId;
    const raw = await query.getContextUsage();
    const snapshot = sanitizeContextUsage(raw, { cwd });
    if (snapshot && query === queryRef && nativeId === claudeSessionId && !stopped && !clearingSession &&
        request === contextRequest) {
      await sendAgentEvent({
        type: "agent.activity", provider: "claude", activity: "context_usage",
        visibility: "diagnostic", summary: "", detail: "", metadata: snapshot,
      });
    }
    return snapshot;
  };

  const injectCommandText = async (line, command) => {
    await sendAgentEvent({
      type: "agent.task.started",
      provider: "claude",
      id: command.requestId || `command:${Date.now()}`,
    });
    messageQueue.push(toUserMessage(line));
    if (command.name !== "compact") await sendAgentEvent({
      type: "user.text", provider: "claude", text: line, commandName: command.name,
      commandRequestId: command.requestId,
      ...(command.requestId ? { eventId: `local-message-${command.requestId}` } : {}),
    });
  };

  const claudeGitDiff = async () => {
    const run = (args) =>
      execFileAsync("git", args, { cwd, maxBuffer: 4 * 1024 * 1024 })
        .then(({ stdout }) => stdout)
        .catch(() => "");
    const diff = await run(["diff", "HEAD", "--no-color"]);
    const status = await run(["status", "--porcelain"]);
    return { diff, status };
  };

  const handleAgentCommand = async (payload) => {
    const command = normalizeCommandPayload(payload);
    if (command.kind === COMMAND_KIND_SIDE_CLOSE) {
      // Closing is idempotent: a close that finds no side thread still
      // achieved the state the reader asked for, so it is not a refusal.
      const { closed } = await closeSide();
      await sendAgentEvent(commandResult(command, {
        accepted: true,
        action: closed ? "side_closed" : "side_already_closed",
      }));
      return true;
    }
    if (command.kind === COMMAND_KIND_SIDE_MESSAGE) {
      if (!command.text) {
        await sendAgentEvent(commandResult(command, {
          accepted: false, reason: "empty_message",
        }));
        return false;
      }
      const opened = await openSide();
      if (!opened.opened) {
        await sendAgentEvent(commandResult(command, {
          accepted: false, reason: opened.reason || "side_open_failed",
        }));
        return false;
      }
      await emitSideEvent({ type: "user.text", provider: "claude", text: command.text });
      void enqueueSideQuestion(command.text);
      await sendAgentEvent(commandResult(command, {
        accepted: true, action: "side_message",
      }));
      return true;
    }

    switch (command.name) {
      case "btw":
      case "side": {
        const opened = await openSide();
        if (!opened.opened) {
          await sendAgentEvent(commandResult(command, {
            accepted: false, reason: opened.reason || "side_open_failed",
          }));
          return false;
        }
        await sendAgentEvent(commandResult(command, {
          accepted: true, action: "side_opened",
        }));
        if (command.args) {
          await emitSideEvent({ type: "user.text", provider: "claude", text: command.args });
          void enqueueSideQuestion(command.args);
        }
        return true;
      }
      case "model": {
        if (options.nativeConfig !== true) {
          await sendAgentEvent(commandResult(command, {
            accepted: false, reason: "model_is_gateway_routed",
          }));
          return false;
        }
        if (!command.args) {
          await sendAgentEvent(commandResult(command, {
            accepted: true, action: "model", data: { model: model || null },
          }));
          return true;
        }
        const accepted = await applySessionModel({ model: command.args, requestId: command.requestId });
        await sendAgentEvent(commandResult(command, { accepted, ...(accepted ? {} : { reason: 'native_model_change_failed' }) }));
        return accepted;
      }
      case "effort": {
        if (!command.args) {
          await reportSessionEffort(command.requestId);
          await sendAgentEvent(commandResult(command, { accepted: true }));
          return true;
        }
        const applied = await applyEffort({
          effort: command.args,
          requestId: command.requestId,
        });
        await sendAgentEvent(commandResult(command, { accepted: applied }));
        return applied;
      }
      case "status": {
        await sendAgentEvent(commandResult(command, {
          accepted: true,
          action: "status",
          data: {
            nativeSessionId: claudeSessionId,
            model: model || null,
            sessionModel: sessionModel || null,
            mode: currentMode,
            effort: sessionEffort,
            transcriptPath,
          },
        }));
        return true;
      }
      case "usage": {
        const usage = await readContextUsage().catch(() => null);
        const ok = usage !== null;
        await sendAgentEvent(commandResult(command, {
          accepted: ok,
          action: "usage",
          data: usage || {},
          ...(!ok ? { reason: "usage_read_failed" } : {}),
        }));
        return ok;
      }
      case "diff": {
        const result = await claudeGitDiff();
        await sendAgentEvent(commandResult(command, {
          accepted: true, action: "diff", data: result,
        }));
        return true;
      }
      case "clear": {
        if (collaborationWorker) {
          await sendAgentEvent(commandResult(command, {
            accepted: false, reason: "unsupported",
          }));
          return false;
        }
        if (mainTurnActive || clearingSession || stopped) {
          await sendAgentEvent(commandResult(command, {
            accepted: false, reason: "turn_in_progress",
          }));
          return false;
        }
        if (!localAgentBridge) {
          await sendAgentEvent(commandResult(command, {
            accepted: false, reason: "bridge_unavailable",
          }));
          return false;
        }
        clearingSession = true;
        const nextSessionId = `claude-${randomUUID().replaceAll("-", "")}`;
        const launchId = `clear-${sessionId}-${command.requestId || randomUUID()}`.slice(0, 96);
        const launchPayload = {
          launchId,
          sessionId: nextSessionId,
          conversationId: nextSessionId,
          runId: nextSessionId,
          agentType: "claude",
          workspaceId: options.workspaceId || "",
          cwd,
          title: "",
          initialMessage: "",
          startedBy: "app-clear",
          permissionProfile: autonomyProfile,
          nativeConfig: options.nativeConfig === true,
          ...(autonomyProfile === "custom"
            ? (approvalPolicy
                ? {
                    policyId: approvalPolicy.policy.id,
                    policyRevision: approvalPolicy.revision,
                  }
                : { allowedScopes: autonomyAllowedScopes })
            : {}),
          ...(autonomyProfile === "ai_review" && aiReviewPolicy
            ? { aiReviewPolicy }
            : {}),
          ...(options.telemetryOwner === "1" || options.telemetryOwner === "0"
            ? { telemetryOwner: options.telemetryOwner === "1" }
            : {}),
        };
        if (options.nativeConfig !== true) {
          if (sessionModel?.launchProvider) {
            const effectiveProvider = sessionModel.provider || sessionModel.launchProvider;
            launchPayload.launchProvider = effectiveProvider;
            launchPayload.provider = effectiveProvider;
            if (sessionModel.model) launchPayload.model = sessionModel.model;
          } else if (sessionModel?.provider) {
            launchPayload.provider = sessionModel.provider;
            if (sessionModel.model) launchPayload.model = sessionModel.model;
            if (options.launchProvider && options.launchProvider === sessionModel.provider) {
              launchPayload.launchProvider = options.launchProvider;
            }
          } else {
            if (options.launchProvider) launchPayload.launchProvider = options.launchProvider;
            if (options.provider) launchPayload.provider = options.provider;
            if (options.model) launchPayload.model = options.model;
          }
          if (sessionEffort) launchPayload.effort = sessionEffort;
        }
        let launch;
        try {
          launch = await localAgentBridge.launchManagedSession(launchPayload);
        } catch (error) {
          clearingSession = false;
          await sendAgentEvent(commandResult(command, {
            accepted: false,
            reason: String(error?.code || error?.message || "clear_failed").slice(0, 512),
          }));
          return false;
        }
        const launchedSessionId = String(launch?.sessionId || nextSessionId).trim();
        const handover = {
          nextSessionId: launchedSessionId,
          reason: "clear",
          mode: "fresh",
        };
        await sendAgentEvent(commandResult(command, {
          accepted: true,
          action: "session_cleared",
          data: { nextSessionId: launchedSessionId },
        }));
        await stopSession(null, { exitProcess: true, handover });
        return true;
      }
      case "rename": {
        const nextTitle = String(command.args || "").trim().slice(0, 191);
        if (!nextTitle) {
          await sendAgentEvent(commandResult(command, {
            accepted: false, reason: "missing_name",
          }));
          return false;
        }
        if (claudeSessionId && !isCurrentNativeRename(relayAccount.stateDir, "claude", claudeSessionId, nextTitle, payload)) {
          return false;
        }
        if (!await renameNativeTitle({ agent_type: "claude", native_session_id: claudeSessionId }, nextTitle)) {
          await sendAgentEvent(commandResult(command, { accepted: false, reason: "native_rename_failed" }));
          return false;
        }
        titleIsCustom = true;
        agentTitle = nextTitle;
        await publishAgentTitle({ force: true });
        await sendAgentEvent(commandResult(command, { accepted: true }));
        return true;
      }
      default: {
        if (CLAUDE_POST_TEXT_COMMANDS.has(command.name)) {
          if (command.name === "compact") {
            if (mainTurnActive || (compactRequest && Date.now() - compactRequest.at < 300_000)) {
              await sendAgentEvent(commandResult(command, { accepted: false, reason: "turn_in_progress" }));
              return false;
            }
            compactRequest = { id: command.requestId, at: Date.now() };
          }
          const line = `/${command.name}${command.args ? ` ${command.args}` : ""}`;
          await injectCommandText(line, command);
          await sendAgentEvent(commandResult(command, { accepted: true }));
          return true;
        }
        await sendAgentEvent(commandResult(command, {
          accepted: false, reason: "unsupported",
        }));
        return false;
      }
    }
  };

  const handleRemoteEvent = async (payload) => {
    if (!payload) return false;
    if (payload.type === "agent.device_tool.approval") return deviceToolApproval.start(payload);
    if (payload.type === "agent.device_tool.cancel") return deviceToolApproval.cancel(payload.requestId);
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
        sideOpen,
        // The badge's word even before the thread exists — the App prints
        // it on the surface header the moment the reader opens one.
        sideCapability: "no_tools",
        autonomyProfile,
        autonomy: buildAutonomyStatusEvent({
          provider: "claude",
          runtime: "claude-sdk",
          profile: autonomyProfile,
          allowedScopes: autonomyAllowedScopes,
          approvalPolicy,
        }),
      });
      return true;
    }
    if (payload.sessionId !== sessionId) return false;
    if (payload.type === AGENT_COMMAND_TYPE) {
      return handleAgentCommand(payload);
    }
    if (payload.type === "agent.history.request") {
      let history = { messages: [], nextCursor: null, hasMore: false };
      try {
        history = readClaudeConversationHistory(transcriptPath, {
          beforeCursor: payload.beforeCursor,
          limit: payload.limit,
          historyVersion: payload.historyVersion,
          body: payload.body,
          outline: payload.outline,
          aroundMessageId: payload.aroundMessageId,
          aroundIndex: payload.aroundIndex,
          afterCursor: payload.afterCursor,
        });
      } catch (error) {
        await sendAgentEvent({
          type: "agent.adapter.status",
          provider: "claude",
          state: "history_read_failed",
          message: error.message,
        });
      }
      const pendingReason = transcriptPendingReason(payload, history, {
        live: !stopped,
        launching: runtimeStarting,
        turnState: mainTurnActive ? "running" : turnTracker.snapshot().turnState,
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
      const text = normalizeRemoteText(payload.message || payload.data);
      let staged = [];
      if (payload.attachments?.length || payload.content?.length) {
        try {
          staged = await stageMessageAttachments(text, payload, { store: attachmentStore, conversationKey: conversationId });
        } catch { return false; }
      }
      if (!text && !staged.length) return false;
      await sendAgentEvent({
        type: "agent.task.started",
        provider: "claude",
        id: payload.messageId || payload.commandId,
        userTurnStarted: payload.origin !== "supervisor",
      });
      if (payload.origin !== "supervisor") {
        const mid = payload.messageId || payload.commandId || null;
        const active = rewindTurns.activeTurn();
        if (active) rewindTurns.updateTurnId(payload.messageId || payload.commandId || active.turnId);
        if (mid) rewindTurns.assignMessageId(mid);
      }
      messageQueue.push(toUserMessage(staged.length ? buildClaudeSdkUserContent(text, staged) : text));
      await sendAgentEvent({
        type: "user.text",
        provider: "claude",
        text,
        ...stagedClientRefs(staged),
        ...(payload.origin === "supervisor" ? { origin: "supervisor" } : {}),
        eventId:
          payload.messageId || payload.commandId
            ? `local-message-${payload.messageId || payload.commandId}`
            : undefined,
      });
      return true;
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
      return applyMode(payload);
    }
    if (payload.type === "agent.model.set") {
      return applySessionModel(payload);
    }
    if (payload.type === "agent.effort.set") {
      return applyEffort(payload);
    }
    if (payload.type === "agent.autonomy.set") {
      return applyAutonomy(payload);
    }
    if (payload.type === "agent.supervisor.interrupt") {
      if (!queryRef || !supervisorTurnId || payload.turnId !== supervisorTurnId) return false;
      await queryRef.interrupt();
      return true;
    }
    if (payload.type === "terminal.interrupt") {
      await queryRef?.interrupt().catch(() => {});
      return true;
    }
    if (payload.type === "session.stop") {
      await stopSession("SIGTERM", { exitProcess: true, reason: payload.reason || null });
      return true;
    }
    return false;
  };

  const canUseTool = async (toolName, input, toolOptions = {}) => {
    if (toolName === "Read" && resolveControlledWorkspacePath(input?.file_path, {
      sessionDir: attachmentStore.sessionDir(conversationId),
    })) return { behavior: "allow", updatedInput: input };
    const interactionId = toolOptions.toolUseID || `${toolName}-${Date.now()}`;
    if (toolName === "AskUserQuestion") {
      const resolved = await requestInteraction(
        buildInteractionRequest({
          provider: "claude",
          runtime: "claude-sdk",
          sessionId,
          interactionId,
          source: INTERACTION_SOURCES.HOOK,
          kind: INTERACTION_KINDS.QUESTIONS,
          title: toolOptions.title || "Claude has questions",
          prompt:
            toolOptions.description || "Answer the questions to continue.",
          payload: questionPayload(input),
        }),
        toolOptions.signal,
      ).catch(() => ({ action: "cancel", response: {} }));
      if (resolved.interactionId && !resolved.autoResolved)
        await markInteractionApplied(resolved);
      if (resolved.action !== "submit" && resolved.action !== "allow") {
        return permissionResult({
          action: resolved.action,
          input,
          reason: "The user canceled the questions.",
        });
      }
      return {
        behavior: "allow",
        updatedInput: {
          ...input,
          answers: claudeQuestionAnswers(input, resolved.response),
        },
      };
    }

    const isPlanConfirmation =
      toolName === "ExitPlanMode" || toolName === "exit_plan_mode";
    const safeInput = displaySafeToolInput(input);
    const resolved = await requestInteraction(
      buildInteractionRequest({
        provider: "claude",
        runtime: "claude-sdk",
        sessionId,
        interactionId,
        source: INTERACTION_SOURCES.HOOK,
        kind: isPlanConfirmation
          ? INTERACTION_KINDS.CONFIRM
          : INTERACTION_KINDS.PERMISSION,
        title:
          toolOptions.title ||
          (isPlanConfirmation
            ? "Implement this plan?"
            : `${toolName} needs permission`),
        prompt:
          toolOptions.description ||
          toolOptions.decisionReason ||
          "Review this action before continuing.",
        payload: {
          tool: toolName,
          display_name: toolOptions.displayName || toolName,
          blocked_path: toolOptions.blockedPath || "",
          tool_input: safeInput,
          command:
            typeof input?.command === "string"
              ? input.command.slice(0, 8192)
              : "",
          cwd: typeof input?.cwd === "string" ? input.cwd.slice(0, 1024) : cwd,
          ...(isPlanConfirmation
            ? {
                plan:
                  typeof input?.plan === "string"
                    ? input.plan.slice(0, 65_536)
                    : "",
                approval_options: PLAN_APPROVAL_OPTIONS,
                default_approval_option: "default",
              }
            : {}),
          remember_allowed:
            Array.isArray(toolOptions.suggestions) &&
            toolOptions.suggestions.length > 0,
        },
        containsSecret: toolInputContainsSecret(input),
      }),
      toolOptions.signal,
    ).catch(() => ({ action: "cancel", response: {} }));
    if (resolved.interactionId && !resolved.autoResolved)
      await markInteractionApplied(resolved);
    if (
      isPlanConfirmation &&
      (resolved.action === "allow" || resolved.action === "submit")
    ) {
      const requestedMode = String(
        resolved.response?.permission_mode || "default",
      );
      const nextMode = PLAN_APPROVAL_OPTIONS.some(
        (item) => item.id === requestedMode,
      )
        ? requestedMode
        : "default";
      await queryRef?.setPermissionMode(nextMode);
      currentMode = nextMode;
      await reportMode();
    }
    return permissionResult({
      action: resolved.action,
      input,
      response: resolved.response,
      suggestions: toolOptions.suggestions,
    });
  };

  const onElicitation = async (request, { signal }) => {
    const interactionId = request.elicitationId || `claude-mcp-${Date.now()}`;
    const isUrl = request.mode === "url";
    const resolved = await requestInteraction(
      buildInteractionRequest({
        provider: "claude",
        runtime: "claude-sdk",
        sessionId,
        interactionId,
        source: INTERACTION_SOURCES.APP_SERVER,
        kind: isUrl ? INTERACTION_KINDS.URL : INTERACTION_KINDS.FORM,
        title:
          request.title ||
          request.displayName ||
          request.serverName ||
          "MCP request",
        prompt:
          request.description ||
          request.message ||
          "The MCP server needs input.",
        payload: isUrl
          ? { url: request.url || "", server_name: request.serverName || "" }
          : {
              schema: request.requestedSchema || {},
              server_name: request.serverName || "",
            },
        containsSecret: Boolean(
          request.requestedSchema?.properties &&
          Object.values(request.requestedSchema.properties).some(
            (field) => field?.writeOnly || field?.format === "password",
          ),
        ),
      }),
      signal,
    ).catch(() => ({ action: "cancel", response: {} }));
    if (resolved.interactionId && !resolved.autoResolved)
      await markInteractionApplied(resolved);
    if (resolved.action === "submit" || resolved.action === "allow") {
      return {
        action: "accept",
        content: resolved.response?.values || resolved.response || {},
      };
    }
    return { action: resolved.action === "cancel" ? "cancel" : "decline" };
  };

  const { query } = await loadClaudeAgentSdk();
  await send("session.started", {
    command: "claude",
    args: rawArgs,
    cwd,
    agent: "claude",
    runtime: "claude-sdk",
    executor: "sdk",
    startedBy: "local-sdk",
    providerConfig: buildProviderConfigEvent(
      providerResult.provider,
      providerResult.source,
    ),
    metadata: {
      adapter: "claude-sdk",
      structuredSources: ["claude-agent-sdk"],
    },
  });
  // A resumed session already has a name — Claude Code wrote it into the
  // transcript the last time it ran — so the row that announces the session
  // carries the name the reader knows it by, not the placeholder we would
  // otherwise start from. The first turn's name would arrive a moment later;
  // this one is already there.
  refreshAgentTitle({ force: true });
  await report("session.started", { runtime: "claude-sdk", executor: "sdk" });
  stopHeartbeat = collaborationWorker
    ? () => {}
    : startAgentSessionHeartbeat({
        sessionId,
        ...relayAccount,
        getTurnState: () => turnTracker.snapshot(),
      });

  for (const signal of ["SIGHUP", "SIGINT", "SIGTERM"]) {
    const handler = () =>
      void stopSession(signal).finally(() =>
        process.exit(signal === "SIGINT" ? 130 : 0),
      );
    signalHandlers.set(signal, handler);
    process.on(signal, handler);
  }

  let sdkStderrTail = "";
  try {
    // The level the launcher asked the run to open on, judged against the
    // same cascade the App drew its rows from: the reader's own declaration
    // first, then the catalogue, narrowed by what this runtime can apply.
    // A level the model does not take is dropped rather than pinned — the
    // run matters more than the level, and the session reports what it is
    // really on the moment it is up, so the App never displays a level the
    // run does not hold.
    if (requestedLaunchEffort) {
      const levels = await sessionEffortLevels();
      if (levels.includes(requestedLaunchEffort)) {
        sessionEffort = requestedLaunchEffort;
      } else {
        process.stderr.write(
          `[originrouter] --effort ${requestedLaunchEffort} ignored; `
          + "this model does not take that level.\n",
        );
      }
    }
    const initialContextEnv = await computeClaudeContextEnv();
    appliedContextEnv = initialContextEnv;
    runtimeSettingsOverride = createClaudeRuntimeSettingsOverride(providerResult, {
      effort: sessionEffort,
      contextEnv: initialContextEnv,
    });
    const originrouterMcp = String(options.runId || "").startsWith("acr_")
      ? agentGatewayMcpConfig(sessionId, {stateDir})
      : null;
    const deviceMcp = agentGatewayMcpConfig(sessionId, {deviceTools:true,deviceToolGroups:toolGroups,stateDir});
    const sdkEnv = inheritSystemProxyEnv({
      ...process.env,
      ...providerResult.env,
      ...initialContextEnv,
    });
    if (process.platform === "win32" && !sdkEnv.CLAUDE_CODE_GIT_BASH_PATH) {
      const gitBash = detectWindowsGitBash({ env: sdkEnv });
      if (gitBash.available && gitBash.path) sdkEnv.CLAUDE_CODE_GIT_BASH_PATH = gitBash.path;
    }
    const sdkBinary = resolveClaudeSdkExecutable({ env: sdkEnv });
    if (!sdkBinary.ok) {
      const missingSpec = sdkBinary.expectedPackageSpec || "@anthropic-ai/claude-agent-sdk";
      const missingError = new Error(
        `Claude Code runtime binary (${missingSpec}) is missing. Run \`originrouter update --repair\` or \`originrouter setup\` to restore it.`,
      );
      missingError.code = "CLAUDE_SDK_BINARY_MISSING";
      throw missingError;
    }
    if (sdkBinary.source === "fallback" && sdkBinary.path) {
      process.stderr.write(
        `[originrouter] Bundled ${sdkBinary.expectedPackage} missing; using fallback Claude executable: ${sdkBinary.path}\n`,
      );
    }
    const appendSdkStderr = (chunk) => {
      const text = String(chunk || "");
      if (!text) return;
      sdkStderrTail = (sdkStderrTail + text).slice(-2048);
    };
    queryRef = query({
      prompt: messageQueue,
      options: {
        cwd,
        env: sdkEnv,
        ...(sdkBinary.source === "fallback" && sdkBinary.path
          ? { pathToClaudeCodeExecutable: sdkBinary.path }
          : {}),
        stderr: appendSdkStderr,
        ...(options.nativeConfig === true ? { settingSources: ['user', 'project', 'local'] } : {}),
        abortController,
        canUseTool,
        onElicitation,
        permissionMode: currentMode,
        allowDangerouslySkipPermissions: true,
        model,
        fallbackModel: modelSelection.fallbackModel,
        settings: runtimeSettingsOverride?.path,
        ...(instructions ? { systemPrompt: { type: "preset", preset: "claude_code", append: instructions } } : {}),
        mcpServers: {
          ...(originrouterMcp ? { originrouter: originrouterMcp } : {}),
          ...(deviceMcp ? { originrouter_device: deviceMcp } : {}),
        },
        ...(rewindObserver ? {
          hooks: {
            PreToolUse: [{
              matcher: "*",
              hooks: [async (input) => {
                try { rewindObserver.onPreToolUse(input); } catch {}
                return { continue: true };
              }],
            }],
            PostToolUse: [{
              matcher: "*",
              hooks: [async (input) => {
                try { rewindObserver.onPostToolUse(input); } catch {}
                return { continue: true };
              }],
            }],
          },
        } : {}),
        includeHookEvents: true,
        includePartialMessages: true,
        forwardSubagentText: true,
        ...(typeof options.resume === "string"
          ? { resume: options.resume }
          : {}),
      },
    });
    localAgentBridge = new LocalAgentBridgeClient({
      stateDir,
      sessionId,
      turnTracker,
      onConnectionChange: (connected) => {
        relayViaDaemon = connected;
      },
      onCommand: async (payload) => {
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
            await sendAgentEvent(commandResult(normalizeCommandPayload(payload), {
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
      agent: "claude",
      title: sessionTitle(),
      titleIsCustom: Boolean(requestedTitle && !agentTitle),
      deviceId: effectiveDeviceId,
      deviceName: device.displayName || device.host,
      cwd,
      workspaceTrusted: true,
      pid: process.pid,
      startedAt: new Date().toISOString(),
      nativeSessionId: claudeSessionId,
      runtime: "claude-sdk",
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
          : "local-sdk",
      managed: process.env.ORIGINROUTER_MANAGED_AGENT === "1",
      mode: currentMode,
      modeControl: "supported",
      availableModes: CLAUDE_AVAILABLE_MODES,
      commandMenu: sessionCommands,
      autonomyProfile,
      autonomyControl: "supported",
      allowedAutonomyScopes: autonomyAllowedScopes,
      detailProfile: detail.profile,
      detailSource: detail.source,
      transcriptPath,
      resumePending: Boolean(options.resume && !transcriptPath),
    });
    if (pendingModePayload) {
      const payload = pendingModePayload;
      pendingModePayload = null;
      await applyMode(payload);
    }
    if (pendingEffortPayload) {
      const payload = pendingEffortPayload;
      pendingEffortPayload = null;
      await applyEffort(payload);
    }
    await syncCatalog("running");
    await sendAgentEvent(buildCommandsEvent({
      sessionId,
      provider: "claude",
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
    await reportSessionModel(null, launchModelRefusal
      ? { accepted: false, reason: launchModelRefusal } : {});
    // And the effort it runs on. A session nobody has put on a level yet is
    // on the model's own default, and saying so is what lets the App offer
    // the choice at all.
    await reportSessionEffort(null, requestedLaunchEffort && sessionEffort !== requestedLaunchEffort
      ? { accepted: false, reason: "effort_level_unsupported" } : {});
    await sendAgentEvent({ type: "agent.capabilities", provider: "claude", promptCapabilities: ATTACHMENT_CAPABILITIES });
    runtimeStarting = false;
    await sendAgentEvent({ type: "agent.ready", provider: "claude" });
    process.stderr.write("[originrouter] Managed Claude session ready.\n");
    if (initialMessage) {
      // Dispatch the launch prompt only after the local bridge and session
      // metadata are live, emitting both `agent.task.started` and the
      // deduplicatable `user.text` receipt before the SDK begins streaming.
      const launchId = `launch:${sessionId}`;
      try {
        await sendAgentEvent({
          type: "agent.task.started",
          provider: "claude",
          id: launchId,
          userTurnStarted: true,
        });
        if (!rewindTurns.activeTurn()) beginRewindTurn({ turnId: launchId });
        rewindTurns.assignMessageId(launchId);
        messageQueue.push(toUserMessage(initialMessage));
        await sendAgentEvent({
          type: "user.text",
          provider: "claude",
          text: initialMessage,
          eventId: `local-message-${launchId}`,
        });
      } finally {
        initialMessagePending = false;
      }
    }
    const activeBackgroundTasks = new Set();
    const TERMINAL_BG_TASK_STATUSES = new Set(["completed", "failed", "stopped", "killed", "canceled", "cancelled"]);
    const NON_BLOCKING_BG_TASK_TYPES = new Set(["local_bash", "shell", "bash", "monitor"]);
    for await (const message of queryRef) {
      if (message.type === "system" && message.subtype === "task_started" && message.task_id) {
        const taskType = String(message.task_type || "").trim().toLowerCase();
        if (message.skip_transcript !== true && !NON_BLOCKING_BG_TASK_TYPES.has(taskType)) {
          activeBackgroundTasks.add(String(message.task_id));
        }
      } else if (message.type === "system" && message.subtype === "task_updated" && message.task_id) {
        const nextTaskStatus = String(message.patch?.status || message.status || "").trim().toLowerCase();
        if (TERMINAL_BG_TASK_STATUSES.has(nextTaskStatus)) {
          activeBackgroundTasks.delete(String(message.task_id));
        }
      } else if (message.type === "system" && message.subtype === "task_notification" && message.task_id) {
        const nextTaskStatus = String(message.status || "").trim().toLowerCase();
        if (!nextTaskStatus || TERMINAL_BG_TASK_STATUSES.has(nextTaskStatus)) {
          activeBackgroundTasks.delete(String(message.task_id));
        }
      } else if (message.type === "system" && message.subtype === "session_state_changed") {
        // Claude Agent SDK emits its authoritative engine-level session state
        // (`running`, `requires_action`, `idle`) across user turns AND background
        // task wakeups. Forward it directly into TurnStateTracker so background
        // wakeups immediately show as running and settle cleanly when truly idle.
        const sdkState = String(message.state || "").trim().toLowerCase();
        if (sdkState === "running") {
          await sendAgentEvent({
            type: "agent.turn.state",
            provider: "claude",
            state: "running",
            source: "claude_sdk_session_state",
          });
        } else if (sdkState === "requires_action") {
          await sendAgentEvent({
            type: "agent.turn.state",
            provider: "claude",
            state: "waiting_input",
            source: "claude_sdk_session_state",
          });
        } else if (sdkState === "idle") {
          activeBackgroundTasks.clear();
          await sendAgentEvent({
            type: "agent.turn.state",
            provider: "claude",
            state: "idle",
            source: "claude_sdk_session_state",
          });
        }
      }
      if (message.type === "system" && message.subtype === "status" &&
          message.status === "compacting" && compactRequest && !compactRequest.started) {
        compactRequest.started = true;
        await sendAgentEvent(contextCompactionEvent("claude", "started", {
          commandName: "compact", commandRequestId: compactRequest.id,
        }));
      }
      const streamPart = claudeStreamPart(message);
      if (streamPart?.kind === "start") {
        streamTurnId = supervisorTurnId;
        if (outputSampler.turnId !== streamTurnId) outputSampler.reset(streamTurnId);
      } else if (streamPart?.kind === "delta") {
        for (const chunk of outputSampler.add(streamTurnId, streamPart.text)) {
          enqueueOutputSample(streamTurnId, chunk);
        }
      } else if (streamPart?.kind === "end") {
        const chunk = outputSampler.flush(streamTurnId);
        if (chunk) enqueueOutputSample(streamTurnId, chunk);
      }
      for (const mapped of mapClaudeSdkMessage(message, {
        includeChildContent: collaborationWorker,
        primaryModel: sessionModel?.model || model,
      })) {
        // The SDK result has its own message UUID, not the turn token used by
        // the supervisor. Carry the token captured at stream start so an old
        // or unidentifiable abort cannot authorize a continuation.
        let event = streamTurnId && ["agent.task.completed", "agent.task.complete", "agent.task.failed", "agent.task.aborted"].includes(mapped.type)
          ? {...mapped, supervisorTurnId:streamTurnId} : mapped;
        if (message.type === "result" &&
            ["agent.task.completed", "agent.task.complete", "agent.task.failed", "agent.task.aborted"].includes(event.type)) {
          if (activeBackgroundTasks.size > 0 && !String(message.terminal_reason || "").startsWith("aborted_")) {
            event = { ...event, fullyIdle: false, backgroundActive: true };
          }
          if (event.fullyIdle !== false && event.backgroundActive !== true) {
            await interactions.cancelMatching(
              (_entry, id) => !isDeviceToolInteractionId(id),
              event.type === "agent.task.aborted" ? "turn_aborted" : "turn_ended",
            );
          }
        }
        if (mapped.activity === "context_compacted" && mapped.commandName === "compact" && compactRequest) {
          if (Date.now() - compactRequest.at < 300_000) event = { ...event, commandRequestId: compactRequest.id };
          compactRequest = null;
        }
        if (message.type === "result" && compactRequest &&
            ["agent.task.completed", "agent.task.failed", "agent.task.aborted"].includes(event.type)) {
          const aborted = event.type === "agent.task.aborted" || String(message.terminal_reason || "").startsWith("aborted_");
          await sendAgentEvent(contextCompactionEvent("claude", aborted ? "aborted" :
            message.is_error ? "failed" : "unconfirmed", {
            commandName: "compact", commandRequestId: compactRequest.id,
            detail: event.error,
          }));
          compactRequest = null;
        }
        if (event.type === "agent.session_id" && event.sessionId) {
          const previousNativeId = claudeSessionId;
          claudeSessionId = event.sessionId;
          claimManagedThreadLock(claudeSessionId);
          model = model || event.model;
          if (options.nativeConfig === true) {
            await reportSessionModel();
            await reportSessionEffort();
          }
          transcriptPath = resolveClaudeTranscript(claudeSessionId);
          await localAgentBridge?.update({
            nativeSessionId: claudeSessionId,
            transcriptPath,
            model,
          });
          const resolved = String(localAgentBridge?.resolvedConversationId || "").trim();
          if (resolved) conversationId = resolved;
          if (previousNativeId && previousNativeId !== claudeSessionId) {
            recentEvents.length = 0;
            await sendAgentEvent({
              type: "agent.conversation.changed",
              provider: "claude",
              conversationId,
              nativeSessionId: claudeSessionId,
              reason: "session_switched",
            });
          }
          await syncCatalog("running");
        }
        if (message.type === "result" &&
            ["agent.task.completed", "agent.task.failed", "agent.task.aborted"].includes(event.type)) {
          await waitForContextUsage(readContextUsage);
        }
        await sendAgentEvent(applyConfiguredPricing(event, {
          // A session override moves the session onto another provider, so the
          // price table has to follow it — otherwise the session is billed at
          // the device route's rate.
          ...resolvePricingTarget(config, sessionModel, {
            provider: providerResult.provider,
            model: model || providerResult.routes?.main?.model,
          }),
          source: providerResult.source,
        }));
      }
      // Claude Code names the conversation a turn or two in. When the name
      // arrives, it has to reach both the App and the local catalog — until
      // then the placeholder stands.
      await publishAgentTitle();
    }
    if (!stopped) await stopSession(null);
  } catch (error) {
    if (stopped) return;
    stopped = true;
    stopHeartbeat();
    deviceToolApproval.close();
    abortController.abort();
    messageQueue.close();
    await interactions.cancelAll("session_error");
    const rawMessage = String(error?.message || error?.code || "claude_sdk_failed");
    const stderrDetail = typeof sdkStderrTail === "string" ? sdkStderrTail.trim() : "";
    let detailedMessage = stderrDetail && !rawMessage.includes(stderrDetail.slice(0, 80))
      ? `${rawMessage}\n${stderrDetail}`
      : rawMessage;
    if (process.platform === "win32" && /git-bash/i.test(detailedMessage)) {
      detailedMessage += "\nInstall Git for Windows (winget install --id Git.Git -e or https://git-scm.com/downloads/win) or set CLAUDE_CODE_GIT_BASH_PATH.";
    }
    detailedMessage = detailedMessage.slice(0, 2048);
    if (detailedMessage && error instanceof Error && detailedMessage !== error.message) {
      error.message = detailedMessage;
    }
    await localAgentBridge?.sendEvent({
      type: "agent.task.failed",
      provider: "claude",
      error: detailedMessage,
    });
    const stampedError = turnTracker.stampEvent({
      type: "session.error",
      message: detailedMessage,
    });
    await localAgentBridge?.sendEvent({
      type: "session.error",
      provider: "claude",
      runtime: "claude-sdk",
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
    if (typeof queryRef?.return === "function") {
      await Promise.race([
        queryRef.return().catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, 500)),
      ]);
    }
    await localAgentBridge?.sendEvent({
      type: "session.exited",
      provider: "claude",
      runtime: "claude-sdk",
      sessionId,
      code: 1,
      signal: null,
    });
    await localAgentBridge?.close("failed");
    localAgentBridge = null;
    releaseManagedThreadLock();
    turnTracker.terminate();
    runtimeSettingsOverride?.cleanup();
    runtimeSettingsOverride = null;
    await remoteCodingProxyManager?.stop().catch(() => {});
    remoteCodingProxyManager = null;
    await originrouterCodingProxy?.stop().catch(() => {});
    originrouterCodingProxy = null;
    await send("session.exited", { code: 1, signal: null });
    await report("session.exited", { code: 1, signal: null });
    await syncCatalog("failed");
    await runtimeReporter.flush();
    await telemetry.uploader?.flush().catch(() => {});
    telemetry.queue.close();
    throw error;
  } finally {
    runtimeSettingsOverride?.cleanup();
    runtimeSettingsOverride = null;
    await remoteCodingProxyManager?.stop().catch(() => {});
    await originrouterCodingProxy?.stop().catch(() => {});
    for (const [signal, handler] of signalHandlers)
      process.off(signal, handler);
  }
}
