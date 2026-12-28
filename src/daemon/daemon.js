import { WorkspacePortService } from "../runtime/workspacePortService.js";
import { AgentCliVersionService } from "../runtime/agentCliVersionService.js";
import { KeepAwakeService } from "../runtime/keepAwakeService.js";
import { createDeviceMaintenance } from "../runtime/deviceMaintenance.js";
import { completeManagedUpdateOnDaemonStart } from "../update/coordinator.js";
import { DaemonUpdateScheduler } from "../update/daemonUpdater.js";
import { detectInstallContext } from "../update/installContext.js";
import { confirmActiveManagedVersionVerified } from "../update/managedSlots.js";
import { join } from "node:path";
import { initializeDefaultCloudRoutes } from "../commands/agentRouteSetup.js";
import { rotateLogFileIfNeeded } from "../utils/logRotation.js";
import { installDaemonProxyTransport } from "../utils/proxyTransport.js";
import { createAttachmentGrantClient, createDriveApiClient, captureRelayAccountContext } from "../agent/bridgeReporter.js";
import { pruneExpiredAttachments, SessionAttachmentStore } from "../attachments/sessionAttachmentStore.js";
import { AttachmentRelayTransfers } from "../attachments/ossAttachmentTransfer.js";
import { CloudDriveClient } from "../drive/cloudDriveClient.js";
import { createNativeTitleSync } from "../agent/nativeTitleSync.js";
import { homedir, platform } from "node:os";
import process from "node:process";
import {
  buildRuntimeEventEnvelope,
  reportLocalControlRuntime,
  reportRuntimeEvent,
  reportDailyUsage,
  reportSupervisorEscalation,
} from "../agent/bridgeReporter.js";
import { syncAgentActivityCatalog } from "../agent/agentActivityCatalogSync.js";
import { syncAgentHistoryBodies } from "../agent/agentHistorySync.js";
import { UsageIndexer } from "../usage/usageIndexer.js";
import { UsageDailySync } from "../usage/usageDailySync.js";
import { UsageLedger } from "../usage/usageLedger.js";
import { AgentBudgetStore } from "../agent/agentBudgetStore.js";
import {
  DEFAULT_DEVICE_ID,
  DEFAULT_EXECUTOR,
  DEFAULT_LOCAL_API_PORT,
  DEFAULT_REMOTE_SHARE_PROXY_PORT,
  VERSION,
} from "../constants.js";
import { startLocalApi } from "../local/localApi.js";
import { DeviceE2eeLocalGateway } from "../local/deviceE2eeLocalGateway.js";
import { LocalPairingManager } from "../local/localPairing.js";
import { normalizeExecutor } from "../executors/createExecutor.js";
import { ProxyManager } from "../proxy/manager.js";
import {
  apiTokenPath,
  ensureApiToken,
  readApiToken,
} from "../persistence/authToken.js";
import {
  defaultDeviceDisplayName,
  ensureDevice,
  ensureStateDir,
  readConfig,
  readLocalApiConfig,
  writeLocalApiConfig,
  writeDaemonState,
} from "../persistence/state.js";
import {
  buildAgentRelayPlan,
  normalizeAgentRelayMode,
  relayModeDescription,
} from "../relay/agentRelayPolicy.js";
import { RelayClient } from "../relay/relayClient.js";
import { freshRelayAccessToken } from "../relay/relayAuthBootstrap.js";
import { resolveRelayEndpoint } from "../relay/relayEndpointSelector.js";
import { parseOptions } from "../utils/options.js";
import { SessionManager } from "./sessionManager.js";
import { createRelayDispatch } from "./relayDispatch.js";
import { createSupersedeBackoff } from "./supersedeBackoff.js";
import { agentDetailDefaultFromConfig } from "../runtime/agentDetailProfile.js";
import { agentDefaultsSnapshotFromConfig } from "../runtime/agentDefaults.js";
import { agentSessionLifecycleSnapshotFromConfig } from "../runtime/agentSessionLifecycle.js";
import { claudeRuntimeSnapshotFromConfig } from "../runtime/agentClaudeRuntime.js";
import { SessionLifecycleSweeper } from "./sessionLifecycleSweeper.js";
import { remoteShareModelEntries } from "../config/providerModels.js";
import { normalizeProviderForRead } from "../config/providers.js";
import { LocalAuditStore } from "../persistence/localAuditStore.js";
import { createTelemetryPipeline } from "../telemetry/index.js";
import { AiOperationReviewer } from "../runtime/aiOperationReviewer.js";
import { AgentCatalog } from "../persistence/agentCatalog.js";
import { checkRemoteAgentResume, resumeLocalAgentDeletions, syncAgentConversationDeletions } from "../agent/agentConversationDeletion.js";
import { readSessions } from "../persistence/sessionLog.js";
import { ExternalAgentRegistry } from "../local/externalAgentRegistry.js";
import { RuntimeTaskStore } from "../runtime/runtimeTaskStore.js";
import { ScheduledTaskStore } from "../runtime/scheduledTaskStore.js";
import { ScheduledTaskScheduler } from "../runtime/scheduledTaskScheduler.js";
import { closeScheduledTaskApi } from "./scheduledTaskShutdown.js";
import { syncDeviceName } from "./deviceNameSync.js";
import { RemoteEnvironmentService } from "../remoteEnvironment/remoteEnvironmentService.js";
import { DeviceToolApprovalBroker } from "../mcp/deviceToolApprovalBroker.js";
import { agentInteractionTimeoutMsFromConfig } from "../config/agentInteractionTimeout.js";
import { DeviceToolService } from "../mcp/deviceToolService.js";
import { RuntimeSupervisor } from "../runtime/runtimeSupervisor.js";
import { SupervisorJudgeClient } from "../runtime/supervisorJudgeClient.js";
import { ManagedAgentSupervisor } from "./managedAgentSupervisor.js";
import { CollaborationStore } from "../collaboration/collaborationStore.js";
import { PlanImplementVerifyCoordinator } from "../collaboration/planImplementVerifyCoordinator.js";
import { CollaborationRuntime } from "../collaboration/collaborationRuntime.js";
import { CollaborationApprovalSupervisor } from "../collaboration/collaborationApprovalSupervisor.js";
import { buildCollaborationCapabilities } from "../collaboration/collaborationCapabilities.js";
import { AiApprovalReviewer } from "../runtime/aiApprovalReviewer.js";
import { ExtensionService } from "../extensions/extensionService.js";
import { ProviderRelayService } from "../local/providerRelayService.js";
import { AgentInjectionService } from "../context/agentInjections.js";
import { RewindSettingsService } from "../rewind/rewindSettings.js";
import { FileHistoryStore } from "../rewind/fileHistoryStore.js";
import { RepoRadarCoordinator } from "../team/repoRadar.js";
import { EphemeralGrantBroker } from "../team/ephemeralGrantBroker.js";
import { TeamRuntimeService } from "../team/teamRuntimeService.js";
import { ExternalAgentRelayRouter } from "./externalAgentRelayRouter.js";
import { ensureRemoteCodingIdentity } from "../crypto/remoteCodingE2ee.js";
import { RemoteCodingBridge } from "./remoteCodingBridge.js";
import {
  ensureDeviceE2eeIdentity,
  readDeviceE2eeIdentity,
} from "../crypto/deviceE2eeIdentity.js";
import { readCodingAuth } from "../persistence/codingAuth.js";
import {
  getCliDeviceE2eeDirectory,
  registerCliDeviceE2eeIdentity,
} from "../security/deviceE2eeClient.js";
import {
  cachedDeviceStatus,
  deviceE2eeDirectoryNamespace,
  ensureDeviceE2eeDirectoryCacheMigrated,
  readDeviceE2eeDirectoryCache,
  storeDeviceE2eeDirectoryCache,
} from "../security/deviceE2eeDirectoryCache.js";
import {
  createDpopProofProvider,
  createDpopRecovery,
  ensureDpopRegistered,
  installDpopFetch,
} from "../security/dpopRegistration.js";
import { accessTokenFor, OAUTH_RESOURCES } from "../runtime/authContract.js";
import { DeviceE2eeRelayTransport } from "../security/deviceE2eeRelayTransport.js";
import { ensureFreshAccessToken } from "../runtime/oauthTokenRefresher.js";
import { refreshCompatibilityPack } from "../compatibility/updater.js";
import { loadCliDeviceDirectory } from "../commands/routeSources.js";
import {
  resolveBindAddress,
  resolveAllowLan,
  bindAddressConflict,
  LOOPBACK_ADDRESSES,
} from "../local/localApi.js";
import { loopbackDialHost } from "../local/localApiHttp.js";
import {
  buildProxyBaseUrl,
  DAEMON_RESTART_EXIT_CODE,
  httpHost,
  localControlProviderSnapshot,
  localControlRouteSnapshot,
  resolveLocalPortCandidates,
  tryBuildRelayClientOptions,
} from "./daemonPrimitives.js";

// The daemon's log lines used to carry no clock at all, which made a
// cross-process failure — a relay flap here, an App deadline there —
// impossible to line up after the fact. Every line the process writes gets
// the wall time it was written at, once, here, rather than in each message.
let consoleTimestampsInstalled = false;
function installConsoleTimestamps() {
  if (consoleTimestampsInstalled) return;
  consoleTimestampsInstalled = true;
  for (const method of ["error", "warn", "info", "log"]) {
    const original = console[method].bind(console);
    console[method] = (...args) => {
      original(`[${new Date().toISOString()}]`, ...args);
    };
  }
}

export function ensureSafeDaemonWorkingDirectory({
  currentPlatform = platform(),
  cwd = () => process.cwd(),
  chdir = (dir) => process.chdir(dir),
  home = homedir(),
  env = process.env,
} = {}) {
  if (currentPlatform !== "win32" || !home) return { changed: false };
  const normalize = (value) => String(value || "").replaceAll("/", "\\").replace(/\\+$/, "").toLowerCase();
  const systemRoot = normalize(env.SystemRoot || env.WINDIR || "C:\\Windows");
  const cwdBefore = cwd();
  const current = normalize(cwdBefore);
  if (current !== systemRoot && !current.startsWith(systemRoot + "\\")) return { changed: false };
  try {
    chdir(home);
    return { changed: true, from: cwdBefore, to: home };
  } catch (error) {
    console.warn("[daemon] Could not switch from the Windows system directory to " + home + " (" + (error.code || error.name) + ").");
    return { changed: false };
  }
}

function rotateDaemonLogs(stateDir) {
  if (platform() === "win32") return;
  for (const [name, fd] of [["daemon.out.log", 1], ["daemon.err.log", 2]]) {
    rotateLogFileIfNeeded(join(stateDir, "logs", name), { openFd: fd });
  }
}

export async function startDaemon(args) {
  installConsoleTimestamps();
  ensureSafeDaemonWorkingDirectory();

  const { options } = parseOptions(args);
  const stateDir = ensureStateDir();
  rotateDaemonLogs(stateDir);
  const proxyTransport = installDaemonProxyTransport();
  // Every control-plane and relay request this process makes goes out
  // through this `fetch`, so putting the proof wrapper here covers the
  // call sites that do not know DPoP exists. It changes a request only
  // when this device has registered a key for the deployment it is going
  // to; everything else goes out exactly as it was written.
  //
  // A refusal that says the key is wrong is answered by putting a key
  // back in place — the server holds a key this device cannot prove, and
  // without that answer every request this process makes would be refused
  // for as long as the mismatch lasts. The refused request is not waited
  // for: the next one carries the new proof.
  const restoreDpopKey = createDpopRecovery({
    stateDir,
    controlBaseUrl: () => relayUrl,
    accessToken: async () => {
      const credential = await ensureFreshAccessToken({ stateDir });
      return accessTokenFor(credential, OAUTH_RESOURCES.CONTROL)?.token || null;
    },
    deviceId: () => effectiveDeviceId,
  });
  installDpopFetch({
    stateDir,
    onRefusal: async ({ code }) => {
      console.warn(`[daemon] refused for ${code}; putting the key back in place`);
      const restored = await restoreDpopKey();
      if (restored && restored.status !== "active") {
        console.warn(
          `[daemon] the key was not put back: ${restored.status}${restored.code ? ` (${restored.code})` : ""}`,
        );
      }
    },
  });
  void initializeDefaultCloudRoutes({ stateDir }).catch(() => {});
  const localApiConfig = readLocalApiConfig();

  // Stage 6: ensure the bearer token file exists before binding the API.
  // If the file is missing, the local API would 503 every write — better
  // to mint a token up front so the daemon starts in a usable state.
  const apiToken = ensureApiToken(stateDir);
  const apiTokenFile =
    process.env.ORIGINROUTER_API_TOKEN_PATH || apiTokenPath(stateDir);

  const configuredRelayUrl =
    options.relay ||
    process.env.ORIGINROUTER_RELAY ||
    localApiConfig.relayUrl;
  const { relayUrl, source: relayEndpointSource } = await resolveRelayEndpoint({
    configuredRelayUrl,
  });
  const relayMode = normalizeAgentRelayMode(
    options.relayMode || localApiConfig.relayMode,
    relayUrl,
  );
  const device = ensureDevice(
    options.device || process.env.ORIGINROUTER_DEVICE || DEFAULT_DEVICE_ID,
  );
  const executor = normalizeExecutor(options.executor || DEFAULT_EXECUTOR);

  // Which bind address applies, and whether anyone asked for it.
  //
  // The daemon writes the resolved bind back into `local-api.json` on every
  // start (below), which is what keeps a chosen port across restarts — and is
  // exactly why the value has to carry a marker saying whether a human chose
  // it. Without one, the first daemon to run persists its own default as if it
  // were an instruction, and the default becomes unchangeable by any later
  // upgrade.
  //
  // The marker is `portSource`'s sibling, so the rule is the same one already
  // used for the port: an operator's choice is `"operator"`, a record of what
  // we happened to bind is `"default"`. A config written before this marker
  // existed has no field at all, and absent is read as "not an operator
  // choice" — which is what lets an existing install pick up the new default
  // without the user having to know this file exists. See
  // `resolveBindAddress`.
  const resolvedBind = resolveBindAddress({
    flag: options.bind,
    env: process.env.ORIGINROUTER_LOCAL_BIND,
    config: localApiConfig,
  });
  const bindAddress = resolvedBind.bindAddress;
  const allowLanControl = resolveAllowLan({
    bindAddress,
    flag: options.allowLan,
    env: process.env.ORIGINROUTER_ALLOW_LAN,
    config: localApiConfig,
  });
  // Say the disagreement here, where the operator is looking at the daemon
  // they just started, instead of letting `startLocalApi` raise it as an
  // unexpected throw from three layers down.
  const bindConflict = bindAddressConflict(bindAddress, allowLanControl);
  if (bindConflict) {
    throw new Error(bindConflict);
  }
  // Whether this run's answer is worth recording. A flag or an env var speaks
  // for one run only; persisting it would both freeze a one-shot and overwrite
  // whatever the operator had actually configured. See `resolveBindAddress`.
  const bindAddressIsOperatorSet = resolvedBind.source === "config";

  // The daemon is a local-first service. It must be able to boot and expose
  // the Local API before the user logs in. Relay auth is acquired in the
  // background loop below; when `originrouter login` writes fresh credentials,
  // the next loop iteration picks them up and connects the remote bridge.
  let effectiveDeviceId = device.deviceId;
  const initialCredential = readCodingAuth(stateDir);
  // Normalize to null so the "no account yet" case matches the
  // `credential?.accountScope || null` comparisons in the relay loop below;
  // undefined !== null otherwise trips a spurious ACCOUNT_CHANGED shutdown
  // on every start of a logged-out daemon.
  let accountScope = initialCredential?.accountScope || null;
  let sessionId = initialCredential?.sessionId || null;
  let relayAuthState = "pending";
  let relayAuthError = null;
  // Whether this relay is one that carries the account's token. It is read
  // from the plan that opened the connection, so a custom relay running
  // without auth is never handed the token — the provider below asks for
  // one only when the plan said the relay takes one.
  let relayCarriesAuthToken = false;
  const relayClient = new RelayClient({
    wsAgent: proxyTransport.wsAgent,
    relayUrl,
    deviceId: effectiveDeviceId,
    authToken: null,
    proofProvider: createDpopProofProvider({ stateDir }),
  });
  // The relay's bearer is asked for when a request is sent, not captured
  // when the connection was opened. The token lives about ten minutes, and
  // the one captured at connect time was the only one the client had: every
  // request made after it expired was refused as unauthorized until the
  // next reconnect. Asking for it at the moment it is used removes the
  // window in which the client holds a token that no longer works.
  relayClient.setAuthTokenProvider(async () => {
    if (!relayCarriesAuthToken) return null;
    try {
      return await freshRelayAccessToken({ stateDir });
    } catch (error) {
      // A refresh that cannot be made is not a reason to send no request at
      // all: the client falls back to the token it holds, and the request
      // says what the server makes of it. Returning null asks for exactly
      // that fallback.
      console.error(`[relay-auth] token refresh: ${error?.code || error?.message || error}`);
      return null;
    }
  });
  const storedDeviceE2eeIdentity = readDeviceE2eeIdentity(stateDir, { accountScope });
  let deviceE2eeIdentity;
  if (!storedDeviceE2eeIdentity) {
    deviceE2eeIdentity = ensureDeviceE2eeIdentity(stateDir, {
      deviceId: effectiveDeviceId,
      accountScope,
    });
  } else if (
    storedDeviceE2eeIdentity.public_identity.device_id !== effectiveDeviceId
  ) {
    // A daemon/device-id change is an explicit installation identity change;
    // account policy epochs are deliberately ignored here.
    deviceE2eeIdentity = ensureDeviceE2eeIdentity(stateDir, {
      deviceId: effectiveDeviceId,
      accountScope,
    });
  } else {
    deviceE2eeIdentity = storedDeviceE2eeIdentity;
  }
  const deviceE2eeRelay = new DeviceE2eeRelayTransport({
    relayClient,
    localIdentity: deviceE2eeIdentity,
    localIdentityProvider: () => readDeviceE2eeIdentity(stateDir, { accountScope }),
    stateDir,
    controlBaseUrl: relayUrl,
    credentialProvider: () => ensureFreshAccessToken({ stateDir }),
  });
  const deviceE2eeLocalGateway = new DeviceE2eeLocalGateway({
    stateDir,
    localIdentity: deviceE2eeIdentity,
    localIdentityProvider: () => readDeviceE2eeIdentity(stateDir, { accountScope }),
    apiTokenPath: apiTokenFile,
  });
  const localPairingManager = new LocalPairingManager({
    identityProvider: () => readDeviceE2eeIdentity(stateDir, { accountScope }),
    accessTokenProvider: () => readApiToken(stateDir),
    deviceNameProvider: () => device.displayName,
  });
  const operationReviewer = new AiOperationReviewer({ stateDir });
  const auditStore = new LocalAuditStore({
    stateDir,
    operationReviewer,
  });
  const telemetry = createTelemetryPipeline({ stateDir });
  const agentBudgetStore = new AgentBudgetStore({ stateDir });
  const collaborationStore = new CollaborationStore({
    stateDir,
    // Only this device's participants spend this device's Agent budget;
    // a remote participant is governed by its own device.
    isLocalAgentBudgetBlocked: (run) => {
      const local = Object.values(run?.agents || {}).filter((agent) => (
        agent?.device_id === effectiveDeviceId || agent?.device_id === "local"
      ));
      if (local.length === 0) return false;
      if (agentBudgetStore.status("device")?.blocked) return true;
      return [...new Set(local.map((agent) => agent.runtime).filter(Boolean))]
        .some((runtime) => agentBudgetStore.status("agent", runtime)?.blocked);
    },
    telemetryQueue: telemetry.queue,
    telemetryUploader: telemetry.uploader,
    telemetryContextProvider: (run, event, input) => {
      const participantId = String(event?.participant_id || input?.participant_id || input?.participantId || "");
      const agent = Object.values(run?.agents || {}).find((item) => (
        String(item?.agent_id || "") === participantId || String(item?.role || "") === participantId
      )) || Object.values(run?.agents || {})[0];
      const providerName = String(input?.provider || event?.payload?.provider || agent?.provider || "");
      const providerType = normalizeProviderForRead(readConfig().providers?.[providerName])?.type || "";
      return {
        providerType,
        trainingEligible: String(run?.run_id || "").startsWith("acr_"),
        controlOrigin: run?.coordinator_device_id && run.coordinator_device_id !== effectiveDeviceId
          ? "app_remote"
          : "cli",
      };
    },
  });
  const collaborationCoordinator = new PlanImplementVerifyCoordinator({
    store: collaborationStore,
  });
  const agentCatalog = new AgentCatalog({ stateDir });
  agentCatalog.migrateLegacySessions(readSessions());
  try {
    resumeLocalAgentDeletions(agentCatalog);
  } catch (error) {
    console.error(`[agent-history] local cleanup deferred: ${error.code || error.name}`);
  }
  // History recorded before `device_name` existed has no device to show beside
  // the workspace path. This device is the only one whose name we can resolve.
  agentCatalog.backfillDeviceName({
    deviceId: effectiveDeviceId,
    deviceName: device.displayName || device.host,
  });
  let agentActivitySyncInFlight = null;
  let agentHistorySyncInFlight = null;
  let agentDeletionSyncInFlight = null;
  const syncDeletions = async ({ outgoingOnly = false } = {}) => {
    if (agentDeletionSyncInFlight) {
      const current = agentDeletionSyncInFlight;
      if (outgoingOnly || !current.outgoingOnly) return current.promise;
      await current.promise;
      return syncDeletions();
    }
    const promise = syncAgentConversationDeletions(agentCatalog, stateDir, undefined, { outgoingOnly })
      .finally(() => { agentDeletionSyncInFlight = null; });
    agentDeletionSyncInFlight = { outgoingOnly, promise };
    return promise;
  };
  let lastAgentActivitySyncError = null;
  let lastAgentHistorySyncError = null;
  const syncAgentActivityHistory = () => {
    if (agentActivitySyncInFlight) return agentActivitySyncInFlight;
    agentActivitySyncInFlight = syncDeletions()
      .then((ready) => ready ? syncAgentActivityCatalog({ catalog: agentCatalog, stateDir })
        : { ok: false, error: "agent_deletion_sync_deferred" })
      .then((result) => {
        if (result.ok) {
          if (result.synced > 0) {
            console.log(
              `[agent-activity] synced ${result.synced} display-safe conversation summaries`,
            );
          }
          lastAgentActivitySyncError = null;
        } else if (result.error !== lastAgentActivitySyncError) {
          lastAgentActivitySyncError = result.error;
          console.error(`[agent-activity] sync deferred: ${result.error}`);
        }
        return result;
      })
      .catch((error) => {
        const code = error?.code || error?.message || "unknown";
        if (code !== lastAgentActivitySyncError) {
          lastAgentActivitySyncError = code;
          console.error(`[agent-activity] sync deferred: ${code}`);
        }
        return { ok: false, error: code };
      })
      .finally(() => {
        agentActivitySyncInFlight = null;
      });
    return agentActivitySyncInFlight;
  };
  const syncAgentHistoryContent = () => {
    if (agentHistorySyncInFlight) return agentHistorySyncInFlight;
    agentHistorySyncInFlight = syncAgentHistoryBodies({ catalog: agentCatalog, stateDir })
      .then((result) => {
        if (result.ok && result.synced > 0) {
          console.log(`[agent-history] synced ${result.synced} display-safe transcripts`);
        }
        if (result.ok) {
          lastAgentHistorySyncError = null;
        } else if (result.error !== lastAgentHistorySyncError) {
          lastAgentHistorySyncError = result.error;
          console.error(`[agent-history] sync deferred: ${result.error || "unknown"}`);
        }
        return result;
      })
      .catch((error) => ({ ok: false, error: error?.code || error?.message || "unknown" }))
      .finally(() => { agentHistorySyncInFlight = null; });
    return agentHistorySyncInFlight;
  };
  const attachmentStore = new SessionAttachmentStore(agentCatalog.stateDir);
  const attachmentGrantClient = createAttachmentGrantClient(captureRelayAccountContext(stateDir));
  const attachmentTransfers = new AttachmentRelayTransfers(attachmentStore, attachmentGrantClient);
  const externalAgentRegistry = new ExternalAgentRegistry({
    catalog: agentCatalog, attachmentStore,
  });
  const usageLedger = new UsageLedger({ stateDir });
  const usageAccount = captureRelayAccountContext(stateDir);
  const usageIndexer = new UsageIndexer({
    ledger: usageLedger, registry: externalAgentRegistry, catalog: agentCatalog, deviceId: () => effectiveDeviceId,
    onScan: () => usageDailySync.didIndex(),
    onSessionRefresh: () => usageDailySync.schedule(),
  });
  const usageDailySync = new UsageDailySync({
    ledger: usageLedger, timeZone: usageIndexer.timeZone,
    enabled: () => relayMode !== "local" && relayConnected,
    report: (payload) => reportDailyUsage(payload, { account: usageAccount }),
  });
  externalAgentRegistry.subscribe((notification) => usageIndexer.refreshOnEvent(notification));
  const pruneAttachments = () => {
    const activeConversationKeys = externalAgentRegistry.lifecycleCandidates().map(item => item.conversationId);
    try { pruneExpiredAttachments(agentCatalog.stateDir, { activeConversationKeys }); }
    catch { console.error("[attachments] Could not prune the session cache."); }
  };
  pruneAttachments();
  const attachmentPruneTimer = setInterval(pruneAttachments, 24 * 60 * 60 * 1000);
  attachmentPruneTimer.unref();
  // AI judgement and the escalation push are account services; a daemon run
  // without the account relay keeps the built-in rules only.
  const runtimeTasksOnAccount = relayMode !== "local";
  const runtimeTaskStore = new RuntimeTaskStore({ stateDir, aiJudgeAvailable: runtimeTasksOnAccount });
  externalAgentRegistry.runtimeTaskStore = runtimeTaskStore;
  const supervisorJudge = runtimeTasksOnAccount ? new SupervisorJudgeClient({ stateDir }) : null;
  const runtimeSupervisor = new RuntimeSupervisor({
    registry: externalAgentRegistry,
    store: runtimeTaskStore,
    judge: supervisorJudge ? (request) => supervisorJudge.judge(request) : null,
    onEscalated: runtimeTasksOnAccount
      // The result was swallowed before: a push the server refused left no
      // trace anywhere. Say so in the daemon log.
      ? (escalation) => reportSupervisorEscalation(escalation, { stateDir }).then((result) => {
        if (!result?.ok) {
          console.error(`[runtime-supervisor] escalation push not accepted: ${result?.status || result?.error || "unknown"}`);
        }
        return result;
      })
      : null,
  }).start();
  const externalAgentRelayRouter = new ExternalAgentRelayRouter({
    stateDir,
    registry: externalAgentRegistry,
    catalog: agentCatalog,
    deviceId: effectiveDeviceId,
    usageIndexer,
    relayClient: deviceE2eeRelay,
    attachmentTransfers,
    isCollaborationSession: (sessionId) =>
      externalAgentRegistry.isCollaborationSession(sessionId),
    targetDeviceForSession: (sessionId) =>
      collaborationStore.findRemoteAssignmentBySession(sessionId)?.source_device_id || "",
  });
  const managedAgentSupervisor = new ManagedAgentSupervisor({
    catalog: agentCatalog,
    attachmentTransfers,
    deviceId: effectiveDeviceId,
    deviceName: defaultDeviceDisplayName(),
    relayUrl,
    registry: externalAgentRegistry,
    reportLaunchingFn: relayMode !== "local"
      ? ({ sessionId, agentType, nativeSessionId, title, deviceName, workspaceDisplayPath }) => {
        const envelope = buildRuntimeEventEnvelope({
          sessionId,
          agentType,
          nativeSessionId,
          title,
          deviceName: deviceName || defaultDeviceDisplayName(),
          workspaceDisplayPath,
          eventType: "session.starting",
          sequence: 0,
          clientEventId: `launch_starting:${sessionId}`,
        });
        if (!envelope) return null;
        return reportRuntimeEvent(envelope, { stateDir });
      }
      : null,
    agentBudgetStore,
  });
  const cloudDriveClient = new CloudDriveClient({ stateDir, apiClient: createDriveApiClient(captureRelayAccountContext(stateDir)) });
  const scheduledTaskStore = new ScheduledTaskStore({ stateDir });
  const scheduledTaskScheduler = new ScheduledTaskScheduler({
    store: scheduledTaskStore, supervisor: managedAgentSupervisor,
    registry: externalAgentRegistry, runtimeSupervisor, catalog: agentCatalog,
    drive: cloudDriveClient,
  }).start();
  const remoteEnvironmentService = new RemoteEnvironmentService({stateDir});
  const deviceToolApprovalBroker = new DeviceToolApprovalBroker({
    registry: externalAgentRegistry,
    accountProvider: () => remoteEnvironmentService.store.dir(),
    timeoutMsProvider: () => agentInteractionTimeoutMsFromConfig(readConfig()),
  });
  const injectionService = new AgentInjectionService({ stateDir, remote: remoteEnvironmentService, scheduled: scheduledTaskScheduler });
  externalAgentRelayRouter.injectionService = injectionService;
  const rewindSettingsService = new RewindSettingsService({ stateDir });
  const fileHistoryStore = new FileHistoryStore({ stateDir, settingsService: rewindSettingsService });
  const repoRadarCoordinator = new RepoRadarCoordinator({ localDeviceId: effectiveDeviceId });
  const ephemeralGrantBroker = new EphemeralGrantBroker({
    onRotateGroupKey: ({ sessionId }) => {
      try {
        deviceE2eeRelay?.rotateSessionGroupKey?.(sessionId);
      } catch {}
    },
  });
  deviceE2eeRelay.ephemeralGrantBroker = ephemeralGrantBroker;
  externalAgentRelayRouter.rewindSettingsService = rewindSettingsService;
  externalAgentRelayRouter.fileHistoryStore = fileHistoryStore;
  externalAgentRelayRouter.repoRadarCoordinator = repoRadarCoordinator;
  externalAgentRelayRouter.ephemeralGrantBroker = ephemeralGrantBroker;
  const teamRuntimeService = new TeamRuntimeService({
    stateDir,
    deviceId: () => effectiveDeviceId,
    apiClient: createDriveApiClient(captureRelayAccountContext(stateDir)),
    externalAgentRegistry,
    agentCatalog,
    grantBroker: ephemeralGrantBroker,
    radarCoordinator: repoRadarCoordinator,
    rewindStore: fileHistoryStore,
    rotateGroupKey: (sessionId) => { try { deviceE2eeRelay?.rotateSessionGroupKey?.(sessionId); } catch {} },
  });
  externalAgentRelayRouter.teamRuntimeService = teamRuntimeService;
  const verifyTrustedPeer = (sourceDeviceId) => {
    if (!sourceDeviceId) return false;
    try {
      const cache = readDeviceE2eeDirectoryCache(stateDir, {
        namespace: deviceE2eeDirectoryNamespace(deviceE2eeRelay.credential),
      });
      if (!cache || cache.policy?.new_device_approval_required !== true) {
        return false;
      }
      return cachedDeviceStatus(cache, sourceDeviceId) === "trusted";
    } catch {
      return false;
    }
  };
  const extensionService = new ExtensionService({
    stateDir,
    catalog: agentCatalog,
    deviceId: effectiveDeviceId,
    verifyTrustedPeer,
  });
  externalAgentRelayRouter.extensionService = extensionService;
  const deviceToolService = new DeviceToolService({broker:deviceToolApprovalBroker, registry:externalAgentRegistry,
    scheduled:scheduledTaskScheduler, remote:remoteEnvironmentService, drive:cloudDriveClient, accountProvider:() => remoteEnvironmentService.store.dir()});
  const collaborationRuntime = new CollaborationRuntime({
    store: collaborationStore,
    coordinator: collaborationCoordinator,
    supervisor: managedAgentSupervisor,
    registry: externalAgentRegistry,
    catalog: agentCatalog,
    approvalSupervisor: new CollaborationApprovalSupervisor({
      stateDir,
      aiReviewer: new AiApprovalReviewer({ stateDir }),
    }),
    // Collaboration device messages carry prompts, results, usage details,
    // and cancellation state. Route them through the same E2EE transport as
    // Agent control; non-device control projections are passed through by the
    // wrapper without encryption.
    relayClient: deviceE2eeRelay,
    deviceId: effectiveDeviceId,
    capabilityProvider: () => buildCollaborationCapabilities({
      config: readConfig(),
      agentCatalog,
      agentBudgetStore,
      deviceId: effectiveDeviceId,
      version: VERSION,
      source: "account_e2ee",
    }),
    configurationDeviceDirectory: () => loadCliDeviceDirectory({ stateDir }),
  });

  // Stage 4: ProxyManager owns the LiteLLM proxy lifecycle. The session
  // manager passes proxy status into buildAgentProviderEnv; the local API
  // exposes start/stop/restart endpoints that call the manager directly.
  const proxyManager = new ProxyManager({
    stateDir,
  });
  const remoteShareProxyManager = new ProxyManager({
    stateDir,
    stateKey: "remote-share-proxy",
  });
  const remoteCodingIdentity = ensureRemoteCodingIdentity(stateDir);
  const cliInstallContext = detectInstallContext();
  function requestDaemonRestartForUpdate() {
    const timer = setTimeout(() => {
      void shutdown("CLI_UPDATE_RESTART", { exitCode: DAEMON_RESTART_EXIT_CODE });
    }, 300);
    timer.unref?.();
  }
  const sessionManager = new SessionManager({
    requestDaemonRestartForUpdate,
    relayClient: deviceE2eeRelay,
    deviceId: effectiveDeviceId,
    defaultExecutor: executor,
    proxyManager,
    remoteShareProxyManager,
    remoteCodingIdentity,
    auditStore,
    agentCatalog,
    checkRemoteAgentResume: (payload) => checkRemoteAgentResume(payload, stateDir),
    managedAgentSupervisor,
    agentBudgetStore,
    runtimeTaskStore,
    runtimeSupervisor,
    scheduledTaskScheduler,
    remoteEnvironmentService,
    stateDir,
    telemetry,
    compatibilityAutomaticUpdates:
      relayMode !== "local" && process.env.ORIGINROUTER_COMPATIBILITY_UPDATES !== "off",
  });
  // The order of these three is the relay contract: the first handler that
  // claims a frame ends the chain. Two handlers answering one type makes the
  // later one dead code and the earlier one silently swallow everything it was
  // not meant to see, which is how remote workspace browsing used to time out
  // on the phone with no error anywhere.
  const remoteCodingBridge = new RemoteCodingBridge({
    sendFrame: (type, payload) => relayClient.send(type, payload),
  });
  const dispatchRoutedRelayEvent = createRelayDispatch({
    collaborationRuntime,
    externalAgentRelayRouter,
    sessionManager,
    remoteCodingBridge,
  });
  operationReviewer.onTelemetry = (fact, context) => sessionManager.enqueueAiTelemetryFact(fact, context);

  // Stage 3 + Stage 4 + Stage 6: start the local 127.0.0.1-only HTTP API.
  // Stage 6: pass `apiTokenPath` so dispatch can validate the bearer header
  // on every write.
  const startedAt = new Date().toISOString();
  let relayConnected = false;
  externalAgentRegistry.subscribe((notification) => {
    if (notification.type !== "event" || notification.payload?.type !== "agent.usage") {
      return;
    }
    const session = externalAgentRegistry
      .list()
      .find((item) => item.session_id === notification.sessionId);
    if (!session) return;
    try {
      const event = notification.payload;
      const result = agentBudgetStore.recordUsage({
        eventId: `agent-budget-${notification.sessionId}-${event.eventId || event.localSequence}`,
        agent: session.agent_type,
        sampledTokens: event.sampledTokens,
        amountMicros: event.amountMicros,
        currency: event.currency,
        costSource: event.costSource,
        createdAt: event.createdAt,
      });
      if (result.duplicate || result.ignored) return;
      externalAgentRegistry.appendEvent(notification.sessionId, {
        type: "agent.budget.status",
        eventId: `agent-budget-status-${notification.sessionId}-${event.eventId || event.localSequence}`,
        blocked: result.blocked,
        warning: result.warning,
        device: result.snapshot.device,
        agent: result.snapshot.agents[session.agent_type],
      });
      if (result.blocked) {
        const handledByCollab = collaborationRuntime?.handleLocalAgentBudgetExhausted?.(
          notification.sessionId,
          result,
        );
        if (!handledByCollab) {
          externalAgentRegistry.enqueueCommand(notification.sessionId, {
            type: "terminal.interrupt",
            sessionId: notification.sessionId,
            reason: "agent_budget_exhausted",
          });
        }
      }
    } catch (error) {
      console.error(`[agent-budget] ${error.message}`);
    }
  });
  externalAgentRegistry.subscribe((notification) => {
    if (!relayConnected) return;
    void externalAgentRelayRouter
      .forwardRegistryNotification(notification)
      .catch((error) => {
        console.error(`[external-agent-relay] ${error.message}`);
      });
  });
  // On every relay (re)connect, publish the attachment state of all sessions
  // the catalog still believes might be live. Anything the CLI no longer has
  // attached is explicitly detached, so a session that stopped during an
  // outage cannot linger as "active" in the cloud.
  const reconcileAgentPresence = async () => {
    if (!relayConnected) return;
    const activeStatuses = new Set([
      "running",
      "starting",
      "waiting_approval",
      "waiting_input",
      "waiting_device",
    ]);
    const liveAttached = externalAgentRegistry
      .list({ includeCollaboration: false })
      // The registry retains a run after its process is gone so its
      // durable facts stay answerable. Membership is knowledge, not
      // presence: only a row still attached counts as live.
      .filter((item) => item.attached !== false);
    const attached = new Set(liveAttached.map((item) => item.session_id));
    // Re-publish attachment for still-live processes so a session expired by
    // the cloud during sleep or a brief network outage (>120s) self-heals on
    // reconnect instead of staying stuck on `Session disconnected`.
    for (const item of liveAttached) {
      if (!activeStatuses.has(String(item.status || ""))) continue;
      await externalAgentRelayRouter
        .forwardAttachment(
          { sessionId: item.session_id, payload: { session: item } },
          {
            attached: true,
            status: item.status,
            currentStep: item.current_step || null,
          },
        )
        .catch(() => {});
    }
    try {
      const conversations = agentCatalog
        .listConversations({ limit: 50, includeArchived: false, includeProvisional: true });
      for (const conversation of conversations) {
        const sessionId = String(
          conversation.session_id
          || conversation.conversation_id
          || "",
        ).slice(0, 64);
        if (!sessionId || attached.has(sessionId)) continue;
        const status = String(conversation.status || "");
        if (!activeStatuses.has(status)) {
          continue;
        }
        await externalAgentRelayRouter
          .forwardAttachment(
            { sessionId },
            { attached: false, detachedAt: conversation.exited_at || null },
          )
          .catch(() => {});
      }
    } catch (error) {
      console.error(`[agent-presence] ${error.message}`);
    }
  };
  const agentCliVersions = new AgentCliVersionService({
    activeSessions: (agent) => externalAgentRegistry.list().filter((session) =>
      session.agent_type === agent && session.attached).length
      + collaborationStore.countRunningWork({ runtime: agent, deviceId: effectiveDeviceId }),
  });
  const keepAwake = new KeepAwakeService({
    subscribe: (listener) => externalAgentRegistry.subscribe((event) => {
      if (event.type !== "event" || event.payload?.turn_state) listener();
    }),
    hasActivity: () => collaborationStore.countRunningWork() > 0
      || externalAgentRegistry.list().some((session) =>
        session.attached && ["starting", "running", "waiting_approval", "waiting_input"].includes(session.turn_state)),
  });
  collaborationRuntime.botsAttachmentStore = attachmentStore;
  const ports = new WorkspacePortService({
    workspaces: () => agentCatalog.listWorkspaces({ deviceId: effectiveDeviceId, limit: 500 }),
    sessions: () => externalAgentRegistry.list(),
    remote: remoteEnvironmentService,
  });
  const deviceMaintenance = createDeviceMaintenance({ agentCli: agentCliVersions, keepAwake, ports, stateDir });
  externalAgentRelayRouter.deviceMaintenance = deviceMaintenance;
  const localApiCtx = {
    deviceMaintenance,
    stateDir, attachmentStore,
    usageIndexer,
    sessionManager,
    remoteCodingBridge,
    auditStore,
    agentBudgetStore,
    runtimeTaskStore,
    runtimeSupervisor,
    scheduledTaskScheduler,
    remoteEnvironmentService,
    deviceToolService,
    collaborationStore,
    collaborationCoordinator,
    collaborationRuntime,
    agentCatalog,
    syncAgentDeletions: () => syncDeletions({ outgoingOnly: true }),
    managedAgentSupervisor,
    externalAgentRegistry,
    deviceE2eeLocalGateway,
    localPairingManager,
    injectionService,
    extensionService,
    rewindSettingsService,
    fileHistoryStore,
    repoRadarCoordinator,
    ephemeralGrantBroker,
    teamRuntimeService,
    configProvider: () => readConfig(),
    startedAt,
    pid: process.pid,
    version: VERSION,
    relayUrl,
    deviceId: () => effectiveDeviceId,
    // The name the account sees everywhere else, live from the device state
    // so a server-side rename reaches /local/status without a restart. The
    // account-scope check mirrors syncDeviceName's proposal rule: a name
    // that was synchronized under another account is not this account's
    // name, so the same local default is shown until this account's sync
    // writes its own.
    deviceName: () =>
      (device.displayNameAccountScope && device.displayNameAccountScope !== accountScope
        ? defaultDeviceDisplayName()
        : device.displayName) || device.host || effectiveDeviceId,
    relayConnected: () => relayConnected,
    relayAuthState: () => relayAuthState,
    relayAuthError: () => relayAuthError,
    bindAddress,
    allowLanControl,
    getProxyStatus: () => proxyManager.status(),
    startProxy: ({ provider, providerName, mode, port }) =>
      proxyManager.start({
        providerName: providerName || provider,
        mode,
        port,
      }),
    stopProxy: () => proxyManager.stop(),
    restartProxy: ({ provider, providerName, mode, port }) =>
      proxyManager.restart({
        providerName: providerName || provider,
        mode,
        port,
      }),
    getRemoteShareProxyStatus: () => remoteShareProxyManager.status(),
    startRemoteShareProxy: ({ providerNames, port }) =>
      remoteShareProxyManager.start({
        providerNames,
        mode: "share",
        port,
      }),
    stopRemoteShareProxy: () => remoteShareProxyManager.stop(),
    restartRemoteShareProxy: ({ providerNames, port }) =>
      remoteShareProxyManager.restart({
        providerNames,
        mode: "share",
        port,
      }),
  };
  externalAgentRelayRouter.providerRelayService = new ProviderRelayService({
    stateDir,
    localApiCtx,
    verifyTrustedPeer,
  });
  // Port selection is fallback-only. Precedence, highest first:
  //
  //   1. an explicit `--local-port` / `ORIGINROUTER_LOCAL_PORT`, which is a
  //      direct instruction and never silently moves;
  //   2. `local-api.json`, but only while its recorded port is still free;
  //   3. DEFAULT_LOCAL_API_PORT, likewise only while free;
  //   4. the first free port above the requested one.
  //
  // `local-api.json` records the port the daemon *last bound*, not a port the
  // operator asked to keep. Treating it as authoritative made a busy port
  // permanent: an unmanaged second daemon drifted to 7438, wrote 7438 back, and
  // the real daemon then preferred 7438 for good — repeating until the port
  // ratcheted away from the default that the App and the CLI's own commands
  // expect. Falling back here hands the port back as soon as it is free again.
  const { requested: requestedLocalPort, candidates } = resolveLocalPortCandidates({
    cliPort: options.localPort,
    envPort: process.env.ORIGINROUTER_LOCAL_PORT,
    recordedPort: localApiConfig.port,
    // A port the operator set through `local api set-port` is an instruction that
    // has to survive restarts, not a note of where the daemon last landed.
    portIsOperatorSet: localApiConfig.portSource === "operator",
    defaultPort: DEFAULT_LOCAL_API_PORT,
  });
  const localApiStartArgs = {
    apiTokenPath: apiTokenFile,
    allowLan: allowLanControl,
  };
  // `startLocalApi` binds a fixed port; defer to the kernel only when nothing
  // is pinned, so an unconfigured first run still lands on a free port.
  const leadingPort = requestedLocalPort ?? candidates.find((port) => port != null) ?? 0;
  let localApi;
  let lastError;
  for (const port of (candidates.length > 0 ? candidates : [0])) {
    try {
      localApi = await startLocalApi(localApiCtx, { ...localApiStartArgs, port });
      if (port !== leadingPort) {
        // A port that moved is the one thing the operator must not miss: the
        // Local API is what the App pairs against, so anything holding the old
        // port — a direct address, a paired App on another device — is now
        // pointing at nothing. On a service install this line is the only trace
        // there is, so name the port to pin and the command that pins it.
        console.warn([
          `[daemon] local API port ${leadingPort} is in use; using ${port} instead.`,
          `[daemon] The Local API address has changed, so anything configured for`,
          `[daemon] port ${leadingPort} — a paired App, a saved direct address — will`,
          `[daemon] not reach this daemon until it is updated.`,
          `[daemon] To pin the port, stop the daemon and run:`,
          `[daemon]   originrouter local api set-port ${leadingPort}`,
        ].join("\n"));
      }
      break;
    } catch (err) {
      lastError = err;
      if (err?.code !== "EADDRINUSE") throw err;
    }
  }
  if (!localApi) {
    // Every candidate was taken. Say which port was asked for, and how to
    // resolve it, rather than surfacing a bare EADDRINUSE for the last try.
    const detail = requestedLocalPort != null
      ? `requested local API port ${requestedLocalPort} is busy and no fallback was free`
      : "no local API port available";
    throw new Error(`${detail} (${lastError?.message ?? "no candidates"})`);
  }
  const verifyCliHealthTimer = setTimeout(() => {
    const root = cliInstallContext.managed_root;
    if (!root) return;
    try {
      if (confirmActiveManagedVersionVerified(root, VERSION)) {
        void Promise.resolve(sessionManager.onLocalControlChanged?.()).catch(() => {});
      }
    } catch (error) {
      console.warn(`[update] startup health confirmation failed: ${error.message}`);
    }
  }, 20_000);
  verifyCliHealthTimer.unref?.();
  // Patch the bound port onto the live ctx so /local/status reports it.
  localApiCtx.localApiPort = localApi.port;
  // Persist the actual bound endpoint so App pairing finds the daemon.
  //
  // The operator marker is carried over when the requested port is the one that
  // got bound — otherwise a deliberate choice would survive exactly one restart
  // before reverting to a mere record and drifting back to the default. Only
  // when the daemon had to move for a busy port does the record lose the marker,
  // so the next start is free to return once that port frees up.
  const heldRequestedPort =
    requestedLocalPort != null && requestedLocalPort === localApi.port;
  writeLocalApiConfig({
    port: localApi.port,
    portSource: heldRequestedPort ? "operator" : "bound",
    // The bind is only recorded when this run's answer is the one that should
    // outlive it. A `--bind` run leaves the file's bind fields untouched
    // rather than overwriting an operator's choice with a one-shot flag —
    // `writeLocalApiConfig` merges, so omitting the keys preserves them.
    ...(resolvedBind.source === "flag" || resolvedBind.source === "env"
      ? {}
      : {
          bindAddress,
          // An operator's choice survives restarts; everything else is a
          // record of where we landed, which the next start is free to change.
          // See `resolveBindAddress`.
          bindAddressSource: bindAddressIsOperatorSet ? "operator" : "default",
        }),
    allowLan: allowLanControl,
  });
  void collaborationRuntime.recover().catch((error) => {
    console.error(`[daemon] collaboration recovery: ${error.message}`);
  });
  // We don't actually need the token here — startLocalApi reads the file —
  // but capturing it for the URL print below is convenient.
  void apiToken;

  // Stage 6: graceful shutdown on SIGTERM/SIGINT. Stops the proxy, closes
  // the local API, then exits. The proxy process is spawned `detached`, so
  // it survives daemon exit unless we explicitly stop it. We do — leaving
  // a running proxy after `kill originrouter-daemon` is surprising.
  let shuttingDown = false;
  let heartbeatTimer = null;
  let accountBudgetTimer = null;
  const syncTitles = createNativeTitleSync({ catalog: agentCatalog, registry: externalAgentRegistry });
  let titleTimer = null;
  let agentActivitySyncTimer = null;
  let agentDeletionSyncTimer = null;
  let deviceE2eeRefreshTimer = null;
  let remoteCodingSweepTimer = null;
  let authContextTimer = null;
  let compatibilityUpdateTimer = null;
  const daemonUpdateScheduler = new DaemonUpdateScheduler({
    stateDir,
    requestDaemonRestartForUpdate,
    onStatusChanged: () => sessionManager.onLocalControlChanged?.(),
  });
  sessionManager.daemonUpdateScheduler = daemonUpdateScheduler;
  let deviceNameTimer = null;
  const sessionLifecycleSweeper = new SessionLifecycleSweeper({
    registry: externalAgentRegistry,
    catalog: agentCatalog,
    runtimeTaskStore,
    onConversationsDeleted: () => {
      if (!relayConnected) return null;
      return syncDeletions({ outgoingOnly: true }).catch((error) => {
        console.error(`[agent-history] lifecycle deletion sync deferred: ${error.code || error.name}`);
      });
    },
    onSessionForceStopped: (candidate) => {
      if (!relayConnected) return null;
      const envelope = buildRuntimeEventEnvelope({
        sessionId: candidate.sessionId,
        agentType: candidate.agent,
        eventType: "session.exited",
        event: {
          code: 0,
          signal: "SIGTERM",
          reason: "idle_timeout",
          preserveActivityAt: true,
        },
      });
      if (!envelope) return null;
      return reportRuntimeEvent(envelope, { stateDir }).catch(() => {});
    },
  });
  const shutdown = async (signal, { exitCode = 0 } = {}) => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(agentDeletionSyncTimer);
    clearInterval(attachmentPruneTimer);
    sessionLifecycleSweeper.stop();
    console.log(`[daemon] received ${signal}, shutting down…`);
    runtimeSupervisor.stop();
    scheduledTaskScheduler.stop();
    deviceToolService.close();
    deviceToolApprovalBroker.close();
    remoteEnvironmentService.close();
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    if (accountBudgetTimer) clearInterval(accountBudgetTimer);
    if (titleTimer) clearInterval(titleTimer);
    if (agentActivitySyncTimer) clearInterval(agentActivitySyncTimer);
    if (deviceE2eeRefreshTimer) clearInterval(deviceE2eeRefreshTimer);
    if (remoteCodingSweepTimer) clearInterval(remoteCodingSweepTimer);
    if (authContextTimer) clearInterval(authContextTimer);
    if (compatibilityUpdateTimer) clearInterval(compatibilityUpdateTimer);
    daemonUpdateScheduler.stop();
    clearTimeout(verifyCliHealthTimer);
    if (deviceNameTimer) clearInterval(deviceNameTimer);
    try {
      await sessionManager.shutdown(signal);
    } catch (e) {
      console.error(`[daemon] session stop: ${e.message}`);
    }
    try {
      await proxyManager.stop();
    } catch (e) {
      console.error(`[daemon] proxy stop: ${e.message}`);
    }
    try {
      await remoteShareProxyManager.stop();
    } catch (e) {
      console.error(`[daemon] remote share proxy stop: ${e.message}`);
    }
    try {
      // Stop accepting HTTP work immediately. An in-flight run request may
      // still be waiting for a launch receipt, so don't let server.close()
      // block the bounded scheduler drain indefinitely.
      if (!await closeScheduledTaskApi(localApi, scheduledTaskScheduler)) {
        console.error('[scheduled-tasks] launch did not settle before shutdown; its outcome remains uncertain');
      }
    } catch (e) {
      console.error(`[daemon] local api close: ${e.message}`);
    }
    try {
      keepAwake.close();
      collaborationRuntime.close();
    } catch (e) {
      console.error(`[daemon] collaboration runtime close: ${e.message}`);
    }
    try {
      collaborationStore.close();
    } catch (e) {
      console.error(`[daemon] collaboration store close: ${e.message}`);
    }
    try {
      telemetry.queue.close();
    } catch (e) {
      console.error(`[daemon] telemetry queue close: ${e.message}`);
    }
    try {
      usageDailySync.close();
      await usageIndexer.close();
      usageLedger.close();
      agentBudgetStore.close();
    } catch (e) {
      console.error(`[daemon] agent budget store close: ${e.message}`);
    }
    try {
      scheduledTaskStore.close();
    } catch (e) {
      console.error(`[scheduled-tasks] shutdown: ${e.message}`);
    }
    try {
      agentCatalog.close();
    } catch (e) {
      console.error(`[daemon] agent catalog close: ${e.message}`);
    }
    try {
      await proxyTransport.close();
    } catch (error) {
      console.error("[daemon] network proxy shutdown failed (" + (error.code || error.name) + ")");
    }
    process.exit(exitCode);
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGHUP", () => shutdown("SIGHUP"));

  // Re-login for the same account keeps accountScope unchanged, but replaces
  // the OAuth session and the session-scoped E2EE cache. Exit with the
  // dedicated restart code so launchd, systemd, and the Windows service
  // wrapper relaunch a fresh daemon cleanly without keeping stale stores or
  // credentials bound to the previous session.
  authContextTimer = setInterval(() => {
    if (shuttingDown) return;
    const credential = readCodingAuth(stateDir);
    // Normalize with || null to match the variables initialized from
    // `initialCredential?.X || null` above; otherwise undefined vs null
    // reads as a context change on logged-out installs.
    const nextAccountScope = credential?.accountScope || null;
    const nextSessionId = credential?.sessionId || null;
    if (
      nextAccountScope !== accountScope ||
      nextSessionId !== sessionId
    ) {
      void shutdown("AUTH_CONTEXT_CHANGED", { exitCode: DAEMON_RESTART_EXIT_CODE });
    }
  }, 5_000);
  authContextTimer.unref?.();

  const localApiState = () => ({
    relayMode,
    localApiPort: localApi.port,
    localApiBindAddress: localApi.bindAddress,
    // What the CLI and the App dial on this machine, which is loopback when
    // the daemon is on the wildcard. The bind address itself is kept above,
    // unchanged — this is the address to *use*, not the address being listened
    // on, and conflating the two is what put `http://0.0.0.0:<port>` into
    // every consumer of this file.
    localApiBaseUrl: `http://${httpHost(loopbackDialHost(localApi.bindAddress))}:${localApi.port}`,
    localApiTokenPath: apiTokenFile,
    localApiAuthMode: "bearer",
    localApiLanEnabled: !LOOPBACK_ADDRESSES.has(
      String(localApi.bindAddress || "").toLowerCase(),
    ),
    localApiDefaultPort: DEFAULT_LOCAL_API_PORT,
  });

  const reportLocalControlHeartbeat = async () => {
    const proxyStatus = await proxyManager.status().catch(() => null);
    const remoteShareStatus = await remoteShareProxyManager
      .status()
      .catch(() => null);
    const config = readConfig();
    const remoteShareProviderNames = remoteShareStatus?.currentProviders?.length
      ? remoteShareStatus.currentProviders
      : config.remoteShare?.providers || [];
    const remoteShareCatalog = remoteShareProviderNames
      .map((name) => config.providers?.[name])
      .filter(
        (provider) =>
          provider?.type === "proxy" && provider?.engine === "litellm",
      )
      .flatMap((provider) => remoteShareModelEntries(provider, {
        legacyRemoteEnabled: true,
      }));
    return reportLocalControlRuntime(
      {
        cliRunning: true,
        cliVersion: VERSION,
        cliUptimeSeconds: Math.floor(
          (Date.now() - Date.parse(startedAt)) / 1000,
        ),
        proxyRunning: Boolean(proxyStatus && proxyStatus.state === "running"),
        proxyBaseUrl: buildProxyBaseUrl(proxyStatus),
        remoteShareRunning: Boolean(
          remoteShareStatus && remoteShareStatus.state === "running",
        ),
        remoteShareBaseUrl: buildProxyBaseUrl(remoteShareStatus),
        remoteShareCatalog,
        remoteShareE2eePolicy: "required",
        remoteShareE2eePublicKey: remoteCodingIdentity.publicKey,
        agentDetailProfile: agentDetailDefaultFromConfig(config),
        providers: localControlProviderSnapshot(config),
        routes: localControlRouteSnapshot(config),
        agentBudgets: agentBudgetStore.snapshot(),
        agentDefaults: agentDefaultsSnapshotFromConfig(config),
        sessionLifecycle: agentSessionLifecycleSnapshotFromConfig(config),
        claudeRuntime: claudeRuntimeSnapshotFromConfig(config),
        compatibility: sessionManager.compatibilityStatus(),
        updates: sessionManager.updatesStatus(),
      },
      { stateDir },
    ).catch(() => ({ ok: false, error: "request_failed" }));
  };
  let registeredDeviceE2eeKeyId = null;
  const activateDeviceE2eeIdentity = (identity, reason = "state changed") => {
    const previous = deviceE2eeIdentity?.public_identity;
    deviceE2eeIdentity = identity;
    const relayChanged = deviceE2eeRelay.setLocalIdentity(identity);
    const localChanged = deviceE2eeLocalGateway.setLocalIdentity(identity);
    if (relayChanged || localChanged) {
      registeredDeviceE2eeKeyId = null;
      console.log(
        `[device-e2ee] activated ${identity.public_identity.device_id} `
        + `${identity.public_identity.key_id} (${reason}; previous `
        + `${previous?.device_id || "none"} ${previous?.key_id || "none"})`,
      );
    }
    return identity;
  };
  const currentDeviceE2eeIdentity = ({ deviceId } = {}) => {
    const stored = readDeviceE2eeIdentity(stateDir, { accountScope });
    if (!stored) {
      return activateDeviceE2eeIdentity(ensureDeviceE2eeIdentity(stateDir, {
        deviceId: deviceId || effectiveDeviceId,
        accountScope,
      }), "identity initialized");
    }
    if (deviceId && stored.public_identity.device_id !== deviceId) {
      // The daemon's stable install device id should not drift. Do not reset
      // the E2EE key merely because an account/session reports another id;
      // authentication code handles device-id migration explicitly.
      throw new Error("authenticated device id does not match local installation");
    }
    return activateDeviceE2eeIdentity(stored, "identity file changed");
  };
  /**
   * Keep this device's DPoP registration in step with the server.
   *
   * The DPoP key is anchored to the long-term identity registered just
   * above, so it can only be registered once that has happened. A device
   * that cannot register one — a server that has never heard of it, a
   * server whose migration has not run, a device with no identity — stays
   * on bearer tokens, which is where it started. Nothing here is allowed
   * to stop the daemon from working.
   */
  const syncDpopRegistration = async ({ accessToken, deviceId }) => {
    try {
      return await ensureDpopRegistered({
        stateDir,
        controlBaseUrl: relayUrl,
        accessToken,
        deviceId,
      });
    } catch (error) {
      console.warn(
        `[daemon] DPoP registration: ${error?.code || error?.message || "failed"}`,
      );
      return null;
    }
  };
  const syncDeviceE2eeIdentity = async ({ deviceId = effectiveDeviceId } = {}) => {
    const credential = await ensureFreshAccessToken({ stateDir });
    const nextAccountScope = credential?.accountScope || null;
    if (nextAccountScope !== accountScope) {
      const previousAccountScope = accountScope;
      accountScope = nextAccountScope;
      registeredDeviceE2eeKeyId = null;
      // The daemon owns account-scoped SQLite stores and session managers that
      // are opened at startup. Continuing in-process after login/logout would
      // keep those handles pointed at the previous account. Exit cleanly so
      // launchd/systemd (or the user) starts a fresh daemon for the new scope.
      console.warn(
        `[daemon] account context changed (${previousAccountScope || "none"} -> ${nextAccountScope || "none"}); restarting local state`,
      );
      void shutdown("ACCOUNT_CHANGED", { exitCode: DAEMON_RESTART_EXIT_CODE });
      return;
    }
    const accessToken = credential?.accessTokens?.control?.token;
    if (!accessToken) return;
    const authenticatedDeviceId = credential.deviceId || deviceId;
    const identity = currentDeviceE2eeIdentity({deviceId: authenticatedDeviceId});
    const keyId = identity.public_identity.key_id;
    const dpop = await syncDpopRegistration({ accessToken, deviceId: authenticatedDeviceId });
    if (dpop?.status !== "active") {
      throw Object.assign(new Error("Device authentication is not ready"), {
        code: "dpop_registration_unavailable",
      });
    }
    if (registeredDeviceE2eeKeyId !== keyId) {
      const registered = await registerCliDeviceE2eeIdentity({
        controlBaseUrl: relayUrl,
        accessToken,
        identity: identity.public_identity,
      });
      registeredDeviceE2eeKeyId = registered.key_id;
      if (registered.trust_status === "pending") {
        console.warn("[daemon] device E2EE identity is waiting for approval in the App");
      }
    }
    const directory = await getCliDeviceE2eeDirectory({
      controlBaseUrl: relayUrl,
      accessToken,
    });
    storeDeviceE2eeDirectoryCache(stateDir, directory, {
      // Migrate first so the fresh directory is stored alongside any pinned
      // history carried over from a session-scoped cache.
      namespace: ensureDeviceE2eeDirectoryCacheMigrated(stateDir, credential),
    });
  };
  sessionManager.onAgentBudgetsChanged = () => collaborationRuntime.syncLocalBudgetRuns();
  sessionManager.onLocalControlChanged = async () => {
    if (!relayConnected) return;
    await reportLocalControlHeartbeat();
  };
  heartbeatTimer = setInterval(() => {
    if (!relayConnected) return;
    reportLocalControlHeartbeat().catch(() => {});
    usageDailySync.schedule();
  }, 60_000);
  heartbeatTimer.unref?.();
  // The account's budget is read on a clock of its own, not on the
  // heartbeat's. The Server pushes the moment the budget is exhausted or
  // restored, so this read is a reconciliation sweep rather than the way
  // the daemon learns about it: it covers a push that was missed while the
  // device was away, and a limit that resets at a UTC boundary with no
  // usage to announce it. Five minutes is the clock the App reads its own
  // account facts on, and it is often enough that a run which meets the
  // limit stops within minutes rather than at the next hour.
  accountBudgetTimer = setInterval(() => {
    if (!relayConnected) return;
    collaborationRuntime.refreshAccountBudgetStatus().catch((error) => {
      console.error(`[collaboration-budget] ${error.message}`);
    });
  }, 5 * 60_000);
  accountBudgetTimer.unref?.();
  const pollTitles = () => {
    void syncTitles(relayConnected).catch(error => console.error(`[agent-titles] sync deferred: ${error.message}`));
  };
  titleTimer = setInterval(pollTitles, 10_000);
  titleTimer.unref?.();
  agentActivitySyncTimer = setInterval(() => {
    if (!relayConnected) return;
    void syncAgentActivityHistory().then((result) => {
      if (result?.ok) return syncAgentHistoryContent();
      return null;
    });
  }, 5 * 60_000);
  agentActivitySyncTimer.unref?.();
  agentDeletionSyncTimer = setInterval(() => {
    if (relayConnected) {
      void syncDeletions({ outgoingOnly: true }).catch((error) => console.error(`[agent-history] cleanup deferred: ${error.code || error.name}`));
    } else {
      try { resumeLocalAgentDeletions(agentCatalog); } catch {}
    }
  }, 15_000);
  agentDeletionSyncTimer.unref?.();
  sessionLifecycleSweeper.start();
  deviceE2eeRefreshTimer = setInterval(() => {
    if (!relayConnected) return;
    syncDeviceE2eeIdentity().catch((error) => {
      console.error(`[device-e2ee] directory refresh: ${error.code || error.message}`);
    });
  }, 15 * 60_000);
  deviceE2eeRefreshTimer.unref?.();
  remoteCodingSweepTimer = setInterval(() => {
    remoteCodingBridge.sweepExpired();
  }, 60_000);
  remoteCodingSweepTimer.unref?.();
  const updateCompatibilityPatches = async () => {
    if (relayMode === "local" || process.env.ORIGINROUTER_COMPATIBILITY_UPDATES === "off") return;
    try {
      const result = await refreshCompatibilityPack({ stateDir });
      if (result.installed) {
        console.log(
          `[compatibility] activated patch bundle ${result.pack.bundle_id || result.pack.pack_id} revision ${result.pack.revision}`,
        );
      }
    } catch (error) {
      console.warn(`[compatibility] patch update failed: ${error.message}`);
    }
  };
  void updateCompatibilityPatches();
  compatibilityUpdateTimer = setInterval(() => {
    void updateCompatibilityPatches();
  }, 6 * 60 * 60_000);
  compatibilityUpdateTimer.unref?.();
  daemonUpdateScheduler.start();

  const ALIVE_STATE_WRITE_MIN_INTERVAL_MS = 10_000;
  let lastAliveStateWriteAt = 0;

  writeDaemonState({
    pid: process.pid,
    relayUrl,
    deviceId: effectiveDeviceId,
    executor,
    ...localApiState(),
    version: VERSION,
    status: "starting",
  }, stateDir);

  if (cliInstallContext.method === "managed") {
    void completeManagedUpdateOnDaemonStart({ stateDir })
      .then((changed) => changed && sessionManager.onLocalControlChanged?.())
      .catch((error) => console.warn(`[update] daemon restart recovery failed: ${error.message}`));
  }

  console.log("[daemon] starting");
  console.log(`[daemon] relay: ${relayUrl} (${relayEndpointSource})`);
  console.log(`[daemon] relay mode: ${relayMode}`);
  console.log(`[daemon] device: ${effectiveDeviceId}`);
  usageIndexer.start();
  console.log(`[daemon] executor: ${executor}`);
  console.log(
    `[daemon] local API: http://${httpHost(localApi.bindAddress)}:${localApi.port}`,
  );
  console.log(`[daemon] local API auth: bearer token (${apiTokenFile})`);
  if (localApiState().localApiLanEnabled) {
    console.warn(
      "[daemon] LAN control is enabled. Keep the bearer token private and avoid exposing this port to the public internet.",
    );
  }
  console.log(
    `[daemon] proxy manager: ${await proxyManager.status().then((s) => `${s.state}${s.port ? ` (port ${s.port})` : ""}`)}`,
  );
  console.log(
    `[daemon] remote share proxy: ${await remoteShareProxyManager.status().then((s) => `${s.state}${s.port ? ` (port ${s.port})` : ""}`)}`,
  );

  let deviceNameSyncInFlight = false;
  let deviceNameSyncReread = false;
  const refreshDeviceName = async () => {
    if (deviceNameSyncInFlight) { deviceNameSyncReread = true; return; }
    if (shuttingDown || !accountScope) return;
    deviceNameSyncInFlight = true;
    try { await syncDeviceName({stateDir, baseUrl:relayUrl, device, accountScope}); }
    catch (error) { console.warn(`[daemon] device name sync: ${error.message}`); }
    finally {
      deviceNameSyncInFlight = false;
      if (deviceNameSyncReread && !shuttingDown) {
        deviceNameSyncReread = false;
        void refreshDeviceName();
      }
    }
  };
  void refreshDeviceName();
  deviceNameTimer = setInterval(() => void refreshDeviceName(), 30_000);
  deviceNameTimer.unref?.();

  const configuredRemoteShare = readConfig().remoteShare;
  if (
    configuredRemoteShare?.enabled &&
    configuredRemoteShare.providers?.length
  ) {
    remoteShareProxyManager
      .start({
        mode: "share",
        providerNames: configuredRemoteShare.providers,
        port: configuredRemoteShare.port || DEFAULT_REMOTE_SHARE_PROXY_PORT,
      })
      .then((result) => {
        if (!result.ok)
          console.error(
            `[daemon] remote share restore failed: ${result.error}`,
          );
      })
      .catch((error) => {
        console.error(`[daemon] remote share restore failed: ${error.message}`);
      });
  }

  if (relayMode === "local") {
    relayAuthState = "disabled";
    relayAuthError = null;
    writeDaemonState({
      pid: process.pid,
      relayUrl,
      deviceId: effectiveDeviceId,
      executor,
      ...localApiState(),
      version: VERSION,
      status: "local-only",
      relayMode,
    }, stateDir);
    console.log(
      "[daemon] Relay disabled; local and LAN control remain available.",
    );
    while (!shuttingDown) {
      await new Promise((resolve) => setTimeout(resolve, 60_000));
    }
    return;
  }

  // The supersede dampening — see supersedeBackoff.js for why the series
  // never resets.
  const supersedeBackoff = createSupersedeBackoff();

  for (;;) {
    try {
      const liveAccountScope = readCodingAuth(stateDir)?.accountScope || null;
      if (liveAccountScope !== accountScope) {
        console.warn(
          `[daemon] account context changed (${accountScope || "none"} -> ${liveAccountScope || "none"}); restarting local state`,
        );
        await shutdown("ACCOUNT_CHANGED", { exitCode: DAEMON_RESTART_EXIT_CODE });
        return;
      }
      // Enrollment must precede the first Relay handshake: the Relay no
      // longer accepts an unregistered device's bearer token.
      if (accountScope) await syncDeviceE2eeIdentity();
      if (shuttingDown) return;
      const relayOptionsResult = await tryBuildRelayClientOptions({
        stateDir,
        relayUrl,
        fallbackDeviceId: device.deviceId,
        mode: relayMode,
      });
      if (!relayOptionsResult.ok) {
        relayConnected = false;
        relayAuthState = "unavailable";
        relayAuthError = relayOptionsResult.code;
        writeDaemonState({
          pid: process.pid,
          relayUrl,
          deviceId: effectiveDeviceId,
          executor,
          ...localApiState(),
          version: VERSION,
          status: "local-only",
          relayAuthError,
        }, stateDir);
        console.error(
          `[daemon] Relay unavailable (${relayModeDescription(relayOptionsResult.plan)}): code=${relayAuthError}`,
        );
        await new Promise((resolve) => setTimeout(resolve, 3000));
        continue;
      }

      const relayOptions = relayOptionsResult.options;
      relayAuthState = relayOptions.authState || "on";
      relayAuthError = null;
      relayCarriesAuthToken = relayOptions.authState === "on";
      relayClient.deviceId = relayOptions.deviceId;
      relayClient.setAuthToken(relayOptions.authToken);
      effectiveDeviceId = relayOptions.deviceId;
      currentDeviceE2eeIdentity({ deviceId: effectiveDeviceId });
      localApiCtx.deviceId = effectiveDeviceId;
      sessionManager.deviceId = effectiveDeviceId;
      managedAgentSupervisor.deviceId = effectiveDeviceId;
      collaborationRuntime.deviceId = effectiveDeviceId;

      await relayClient.connectEvents(
        (payload) => {
          void (async () => {
            let routed = payload;
            if (payload?.protocol === "e2ee-v2") {
              routed = await deviceE2eeRelay.handleInbound(payload);
              if (!routed) return;
            } else if (deviceE2eeRelay.rejectsPlaintext(payload)) {
              console.error(`[device-e2ee] rejected plaintext ${payload?.type || "message"}`);
              return;
            }
            if (
              routed.type === "device.connected" ||
              routed.type === "device.presence.changed" ||
              routed.type === "agent_event" ||
              routed.type === "agent_session_presence"
            ) {
              return;
            }
            if (routed.type === "device.name.changed") {
              if (routed.device_id === effectiveDeviceId && routed.source === "originrouter_cli") void refreshDeviceName();
              return;
            }
            if ([
              "device.key.changed",
              "device.revoked",
              "device.approved",
              "device.policy.changed",
              "account.epoch.changed",
            ].includes(routed.type)) {
              // Refresh the authenticated CLI directory for every trust/key
              // event, not just epoch changes. Local E2EE authorization reads
              // this same cache; leaving it stale after an App rotation makes
              // the daemon reject the current App key even when the server
              // already marks it trusted.
              await syncDeviceE2eeIdentity();
              await deviceE2eeRelay.refreshDirectory({ clearSessions: true });
              deviceE2eeLocalGateway.clearTrustSessions();
              // The sender still holds the session this event arrived on, and
              // its next envelope will be read as a first one and refused.
              // Tell it to drop its side, or the conversation stays wedged
              // until `shouldRekey` expires the App's session half an hour
              // later.
              await deviceE2eeRelay.announceSessionReset(
                routed.__originrouterSourceDeviceId,
                routed.type,
              );
              return;
            }
            await dispatchRoutedRelayEvent(routed);
          })().catch((error) => {
            console.error(`[device-relay] ${error.code || error.message}`);
          });
        },
        {
          onOpen: () => {
            relayConnected = true;
            usageDailySync.schedule();
            lastAliveStateWriteAt = Date.now();
            writeDaemonState({
              pid: process.pid,
              relayUrl,
              deviceId: effectiveDeviceId,
              executor,
              ...localApiState(),
              version: VERSION,
              status: "connected",
            }, stateDir);
            reportLocalControlHeartbeat().catch(() => {});
            syncDeviceE2eeIdentity()
              .then(() => collaborationRuntime.flushOutbox())
              // Reconcile every current Run on connection. Each projection is
              // revision-guarded by the Server, while the per-connection key
              // repairs a missing account-directory row after an outage.
              .then(() => collaborationRuntime.syncRunDirectory())
              .then(() => collaborationRuntime.flushOutbox())
              .catch((error) => {
                console.error(`[daemon] device E2EE registration: ${error.code || error.message}`);
              });
            // Reconcile presence before history: the cloud may still believe a
            // session that stopped during the outage is attached, and an App
            // opened right now would show it as active until a heartbeat
            // arrives. Publishing the current attach/detach set settles it.
            void reconcileAgentPresence();
            pollTitles();
            void syncAgentActivityHistory().then((result) => {
              if (result?.ok) return syncAgentHistoryContent();
              return null;
            });
            void collaborationRuntime
              .refreshAccountBudgetStatus()
              .catch((error) => {
                console.error(`[collaboration-budget] ${error.message}`);
              });
          },
          onClose: (code, reason) => {
            if (relayConnected && !shuttingDown) {
              const detail = reason === "device_session_superseded" ? ` ${reason}` : "";
              console.error(`[daemon] Relay WebSocket closed: ${code}${detail}`);
            }
            if (reason === "device_connection_superseded") {
              supersedeBackoff.record();
              console.error(
                `[daemon] another client claimed this device's relay socket; next reconnect in ~${Math.round(supersedeBackoff.waitMs() / 1000)}s`,
              );
            }
            relayConnected = false;
            deviceE2eeRelay.clearSessions();
          },
          onAlive: () => {
            if (!relayConnected) return;
            // `markActivity` fires on every incoming WebSocket message and pong.
            // Throttling avoids rewriting `daemon.state.json` (sync temp-file
            // write + rename) on every streamed frame, which stalls the event
            // loop and causes NTFS rename contention on Windows.
            const nowMs = Date.now();
            if (nowMs - lastAliveStateWriteAt < ALIVE_STATE_WRITE_MIN_INTERVAL_MS) return;
            lastAliveStateWriteAt = nowMs;
            writeDaemonState({
              pid: process.pid,
              relayUrl,
              deviceId: effectiveDeviceId,
              executor,
              ...localApiState(),
              version: VERSION,
              status: "connected",
            }, stateDir);
          },
        },
      );
      writeDaemonState({
        pid: process.pid,
        relayUrl,
        deviceId: effectiveDeviceId,
        executor,
        ...localApiState(),
        version: VERSION,
        status: "reconnecting",
      }, stateDir);
      const supersededWait = supersedeBackoff.waitMs();
      if (supersededWait > 0) {
        await new Promise((resolve) => setTimeout(resolve, supersededWait));
      }
    } catch (error) {
      relayConnected = false;
      console.error(`[daemon] ${error.message}`);
      // Stage 9.5 — re-acquire a fresh token before reconnecting. BOTH
      // relayClient.deviceId and relayClient.authToken must be updated;
      // updating only the token would leave a stale deviceId and the
      // relay would return 403 device_mismatch.
      try {
        const relayOptions = await buildAgentRelayPlan({
          stateDir,
          relayUrl,
          fallbackDeviceId: device.deviceId,
          mode: relayMode,
        });
        if (!relayOptions.enabled) {
          const error = new Error(relayOptions.reason || "relay_auth_unavailable");
          error.code = relayOptions.reason || "relay_auth_unavailable";
          throw error;
        }
        relayClient.deviceId = relayOptions.deviceId;
        relayClient.setAuthToken(relayOptions.authToken);
        effectiveDeviceId = relayOptions.deviceId;
        currentDeviceE2eeIdentity({ deviceId: effectiveDeviceId });
        localApiCtx.deviceId = effectiveDeviceId;
        sessionManager.deviceId = effectiveDeviceId;
        collaborationRuntime.deviceId = effectiveDeviceId;
        relayAuthState = relayOptions.authState || "on";
        relayCarriesAuthToken = relayOptions.authState === "on";
        relayAuthError = null;
      } catch (reErr) {
        relayAuthState = "unavailable";
        relayAuthError = reErr?.code || "unknown";
        console.error(
          `[daemon] relay auth re-acquire failed: code=${reErr?.code || "unknown"}`,
        );
      }
      writeDaemonState({
        pid: process.pid,
        relayUrl,
        deviceId: effectiveDeviceId,
        executor,
        ...localApiState(),
        version: VERSION,
        status: "reconnecting",
        error: error.message,
      }, stateDir);
      await new Promise((resolve) => setTimeout(resolve, Math.max(1500, supersedeBackoff.waitMs())));
    }
  }
}
