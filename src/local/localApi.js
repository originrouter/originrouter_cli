import { deviceMaintenanceOperations } from "../runtime/deviceMaintenance.js";
import { existsSync, statSync } from "node:fs";
import { handleLocalAttachmentRoute, isLocalAttachmentPath, LocalAttachmentGrants } from "./localAttachmentRoutes.js";
import { SessionAttachmentStore } from "../attachments/sessionAttachmentStore.js";
import { validateIncomingAttachmentRefs } from "../attachments/ossAttachmentTransfer.js";
import { nativeSubagentOperation } from "../agent/nativeSubagents.js";
import { renameNativeTitle } from "../agent/nativeTitleProvider.js";
import { deleteLocalAgentConversation } from "../agent/agentConversationDeletion.js";
import { computeRepoFingerprint } from "../team/repoFingerprint.js";
import { resolveSessionConversationFile, sessionEngineFor } from "../rewind/conversationFileResolver.js";
// Stage 3: Daemon local HTTP API.
//
// Bound to 0.0.0.0 by default — see [DEFAULT_BIND_ADDRESS]. The browser-facing
// control surface for OriginRouter local sessions. Read paths delegate to
// existing modules; write paths call sessionManager.handleEvent() directly —
// the same entry point the daemon already uses when handling events from the
// relay.
//
// Wire summary:
//
//   browser  →  local API  →  sessionManager.handleEvent()
//                                     ↓
//                              executor.write / executor.interrupt /
//                              adapter.resolvePermission
//
// We do NOT route control writes through the relay (i.e. relayClient.send):
// relayClient.send broadcasts to SSE clients, which would loop back through
// connectEvents and cost a round trip for nothing. The local API runs in the
// same process as the session manager.

import http from "node:http";
import { createHash } from "node:crypto";
import { networkInterfaces } from "node:os";
import { resolve as resolvePath } from "node:path";
import {
  ROUTE_AGENTS,
} from "../config/routes.js";
import { LITELLM_PROVIDERS } from "../proxy/litellmCatalog.js";
import { assessRegisteredWorkspaceForUnattended } from "../runtime/unattendedWorkspaceReadiness.js";
import { discoverProviderModels } from "../proxy/modelDiscovery.js";
import { probeProviderModel } from "../proxy/modelProbe.js";
import { getStateDir, readConfig, writeConfig } from "../persistence/state.js";
import { DEFAULT_RELAY_URL } from "../constants.js";
import { cachedUpdateStatus } from "../update/checker.js";
import { detectInstallContext } from "../update/installContext.js";
import {
  AGENT_AUTONOMY_SCOPES,
  normalizeAutonomyScopes,
} from "../runtime/agentAutonomyPolicy.js";
import {
  deployApprovalPolicyBundle,
  listApprovalPolicyRevisions,
  readApprovalPolicy,
  rollbackApprovalPolicy,
} from "../runtime/approvalPolicyStore.js";
import {
  approvalPolicyCapabilities,
  evaluateApprovalRequest,
  validateApprovalPolicy,
} from "../runtime/approvalPolicy.js";
import { aiReviewPolicyFromPayload } from "../runtime/aiReviewPolicy.js";
import {
  AGENT_DETAIL_PROFILES,
  agentDetailDefaultFromConfig,
  setAgentDetailDefault,
} from "../runtime/agentDetailProfile.js";
import {
  agentDefaultsSnapshotFromConfig,
  setAgentDefaults,
} from "../runtime/agentDefaults.js";
import {
  agentSessionLifecycleSnapshotFromConfig,
  setAgentSessionLifecycle,
} from "../runtime/agentSessionLifecycle.js";
import {
  claudeRuntimeSnapshotFromConfig,
  setClaudeRuntime,
} from "../runtime/agentClaudeRuntime.js";
import { ExternalAgentRegistry } from "./externalAgentRegistry.js";
import { agyPromptContent } from '../adapters/agy/acpContent.js';
import { LocalAuditStore } from "../persistence/localAuditStore.js";
import { ProxyRequestStore } from "../persistence/proxyRequestStore.js";
import { buildAuditEvidenceBundle } from "../inquiry/auditEvidenceAdapter.js";
import { AiAuditQueryPlanner } from "../runtime/aiAuditQueryPlanner.js";
import { AgentBudgetStore } from "../agent/agentBudgetStore.js";
import { CollaborationStore } from "../collaboration/collaborationStore.js";
import { extensionHttpAction } from "../extensions/extensionService.js";
import { buildSessionContextManifest } from "../context/sessionContextManifest.js";
import { readContextFile, sessionContextErrorReason } from "../context/staticScanner.js";
import { saveProxySnapshot } from "../context/proxyPayloadTap.js";
import { PlanImplementVerifyCoordinator } from "../collaboration/planImplementVerifyCoordinator.js";
import { browseAgentWorkspaces } from "../daemon/workspaceBrowser.js";
import { buildCollaborationCapabilities } from "../collaboration/collaborationCapabilities.js";
import { normalizeCollaborationCreateRequest } from "../collaboration/createRunRequest.js";
import {
  httpHost,
  LOOPBACK_ADDRESSES,
  WILDCARD_ADDRESSES,
  readJsonBody,
  requireAuth,
  sendError,
  sendOk,
  sendJson,
} from "./localApiHttp.js";
import {
  flattenCollaborationSnapshot,
  placeholderProxyStatus,
  projectSession,
} from "./localApiProjections.js";
import {
  handleRouteClear,
  handleRoutesList,
  handleRoutesShow,
  handleRoutesUpdate,
  handleRouteSlot,
} from "./localApiRoutes.js";
import {
  handleProviderAdd,
  handleProviderModelDiscovery,
  handleProviderModelProbe,
  handleProviderRemove,
  handleProviderShow,
  handleProviderUpdate,
  handleProvidersList,
  handleProvidersUse,
  handleSessionsList,
} from "./localApiProviders.js";
import {
  handleRemoteShareControl,
  handleRemoteShareStatus,
} from "./localApiRemoteShare.js";
import { handleSessionControl } from "./localApiSessionControl.js";
import { handleProxyControl } from "./localApiProxyControl.js";
import {
  handleLocalStatus,
  handleProxyLogs,
  handleProxyRequests,
} from "./localApiReadHandlers.js";

export { projectSession } from "./localApiProjections.js";

// The address vocabulary lives in `localApiHttp.js` beside `httpHost`, which
// is the other place that has to know what a bind address means. Re-exported
// here because the CLI subcommands reach for it through this module, and
// keeping two exported names for one set is the kind of thing that drifts.
export { LOOPBACK_ADDRESSES, WILDCARD_ADDRESSES };

// What the daemon listens on unless an operator says otherwise.
//
// The wildcard, not loopback. Three of this API's routes skip the bearer token
// on purpose — `/local/e2ee/session`, `/local/e2ee/messages` and
// `/local/pair/redeem` — because the device they exist for is a phone that
// cannot read `~/.originrouter/local-api.token`, which is 0600 and never
// leaves this machine. A loopback bind puts those three routes where no phone
// can reach them, which leaves them reachable only from the host itself: the
// E2EE gateway and pairing stop working for every device that is not this one.
//
// The token is still the wall. Everything else on this socket answers 401
// without it, so the LAN sees a port it can try a ticket against and nothing
// else — a ticket is single-use and expires in five minutes.
//
// This constant is the only default. The daemon, `startLocalApi`, and the
// `local api` / `local config` subcommands all read it, because a second copy
// of "127.0.0.1" anywhere in this path is how the advertised address and the
// listening address drifted apart in the first place.
export const DEFAULT_BIND_ADDRESS = "0.0.0.0";

// Paired with [DEFAULT_BIND_ADDRESS]: a LAN bind is the default posture, so
// the consent flag that guards it defaults on. It still has to default on —
// `startLocalApi` refuses a non-loopback bind without it, and a default that
// cannot boot its own server is not a default.
export const DEFAULT_ALLOW_LAN = true;

// The address to suggest to a phone pairing with this machine.
//
// The bind address answers this exactly, and it is the only thing that can:
// an address nobody is listening on is not a suggestion, it is a dead end
// dressed as a convenience. So each bind is read for what it actually admits.
//
//   wildcard (0.0.0.0)  → every interface answers, so scan for the one a
//                         phone on the same network would use
//   concrete (10.0.0.5) → an operator picked this interface; keep it
//   loopback (127.0.0.1)→ only this machine can reach it, which is a definite
//                         answer, not a missing one. Say loopback.
//
// The loopback case used to fall through to the scan, on the reasoning that a
// loopback bind says nothing about how a different device should connect. It
// says the opposite: it says no different device can. That sent every pairing
// line to a LAN address with no listener behind it, so pairing worked only
// from the host itself and failed from every phone.
//
// A loopback answer is still worth having: it tells the user the truth about
// what this daemon is reachable at, and the App takes it as an editable
// default, so a user with a domain or a tunnel still has somewhere to type it.
export function suggestLanHost(bindAddress, interfaces = networkInterfaces()) {
  const bind = String(bindAddress || "");
  if (LOOPBACK_ADDRESSES.has(bind.toLowerCase())) {
    return bind;
  }
  if (bind && !WILDCARD_ADDRESSES.has(bind)) {
    return bind;
  }
  const candidates = [];
  for (const [name, addresses] of Object.entries(interfaces)) {
    for (const address of addresses || []) {
      if (address.internal) continue;
      if (address.family !== "IPv4" && address.family !== 4) continue;
      if (/^(docker|br-|veth|utun|vmnet|vboxnet|tailscale|tun|tap)/i.test(name)) continue;
      candidates.push(address.address);
    }
  }
  const privateFirst = candidates.find((value) => (
    /^10\./.test(value)
    || /^192\.168\./.test(value)
    || /^172\.(1[6-9]|2\d|3[01])\./.test(value)
  ));
  return privateFirst || candidates[0] || "127.0.0.1";
}

// Which bind address this daemon should use, and whether anyone chose it.
//
// Precedence, highest first:
//
//   1. an explicit `--bind` / `ORIGINROUTER_LOCAL_BIND`, which is a direct
//      instruction for this run and nothing more;
//   2. `local-api.json`, but only when it is marked as an operator's choice;
//   3. [DEFAULT_BIND_ADDRESS].
//
// The marker is what makes this migrate. The daemon records the address it
// bound into the same file on every start, so an unmarked record is just a
// note of where we happened to land — treating it as authoritative made the
// first daemon's default permanent, and no later upgrade could move it. A
// config written before the marker existed has no field at all, and absent
// reads as "nobody chose this", so an existing install picks up the shipped
// default on its own instead of needing to be told.
//
// `--bind` and the env var deliberately do not mark the config. A flag passed
// to one run stays a fact about that run; writing it back would turn a
// one-shot into a permanent change nobody asked for.
export function resolveBindAddress({ flag, env, config } = {}) {
  // `source` says who decided, which is also who is allowed to write the
  // answer back. A flag applies to one run and must not be persisted: writing
  // it back would turn a one-shot into a permanent change, and would overwrite
  // an operator's earlier choice to boot with it.
  if (String(flag || "").trim()) {
    return { bindAddress: String(flag).trim(), isOperatorSet: true, source: "flag" };
  }
  if (String(env || "").trim()) {
    return { bindAddress: String(env).trim(), isOperatorSet: true, source: "env" };
  }
  const recorded = String(config?.bindAddress || "").trim();
  if (recorded && config?.bindAddressSource === "operator") {
    return { bindAddress: recorded, isOperatorSet: true, source: "config" };
  }
  return { bindAddress: DEFAULT_BIND_ADDRESS, isOperatorSet: false, source: "default" };
}

// Whether this daemon may be reachable from off this machine.
//
// Consent is not independent of the address: a loopback bind exposes nothing,
// so the question does not arise and the answer is no. Reading the two
// independently is what let them contradict — a non-loopback address with
// consent off, which is not a policy but a server that refuses to start.
//
// Where the question does arise the shipped answer is [DEFAULT_ALLOW_LAN], and
// an explicit `--allow-lan`, `ORIGINROUTER_ALLOW_LAN` or `local-api.json`
// value overrides it in either direction.
export function resolveAllowLan({ bindAddress, flag, env, config } = {}) {
  if (LOOPBACK_ADDRESSES.has(String(bindAddress || "").toLowerCase())) {
    return false;
  }
  if (flag === true) return true;
  if (flag === false) return false;
  const envValue = String(env ?? "").trim();
  if (envValue === "1" || envValue.toLowerCase() === "true") return true;
  if (envValue === "0" || envValue.toLowerCase() === "false") return false;
  // Only a setting a human made counts, for the same reason the bind address
  // needs a marker: the daemon writes this field on every start, so a bare
  // `false` in the file is a note of the default that was in force when it was
  // written. Every install that has ever run the old default has one — reading
  // it as an instruction would bring the new default up against a stored "no"
  // and refuse to start.
  if (config?.allowLanSource === "operator" && typeof config?.allowLan === "boolean") {
    return config.allowLan;
  }
  return DEFAULT_ALLOW_LAN;
}

// Raised when the address and the consent disagree.
//
// Both are real settings, and a combination that cannot be honoured should say
// so where a person can read it rather than at the next daemon start, where it
// presents as a service that will not come up.
export function bindAddressConflict(bindAddress, allowLan) {
  if (LOOPBACK_ADDRESSES.has(String(bindAddress || "").toLowerCase())) return null;
  if (allowLan) return null;
  return `bindAddress ${bindAddress} is reachable from other machines but LAN access is off.`
    + " Either bind 127.0.0.1, or allow LAN.";
}

// Bearer-token regex: case-insensitive 64 hex chars.
const BEARER_RE = /^Bearer\s+([a-f0-9]{64})$/i;
// Hard cap on the log-tail response body so a runaway proxy log doesn't OOM
// the local API process.
// Hard-coded placeholder for proxy status. Stage 4 will swap this for a real
// LiteLLM process probe. Keeping it as an injected function (not a module-level
// constant) so tests can override.
// ---------- Lifecycle ----------

export async function startLocalApi(ctx, { port = 0, apiTokenPath: apiTokenPathOpt, allowLan } = {}) {
  // The bind address and the consent to expose it are one decision, so they
  // are taken together.
  //
  // A caller that names an address has made that decision and must also say
  // it consents to the exposure — which is what keeps this gate worth having
  // now that the shipped default is a LAN bind. A caller that names nothing
  // gets the shipped pair, [DEFAULT_BIND_ADDRESS] with [DEFAULT_ALLOW_LAN],
  // because those two are consistent with each other by construction and an
  // absent choice is not a choice to be overruled.
  //
  // Reading them independently is what made the old default unshippable: the
  // address defaulted to loopback and the consent defaulted off, so any change
  // to either could leave the pair contradicting itself and the server unable
  // to start on its own defaults.
  const bindAddress = ctx.bindAddress || DEFAULT_BIND_ADDRESS;
  const inheritedConsent = ctx.bindAddress ? undefined : DEFAULT_ALLOW_LAN;
  const lanAllowed = Boolean(ctx.allowLanControl ?? allowLan ?? inheritedConsent);
  const isLoopback = LOOPBACK_ADDRESSES.has(bindAddress.toLowerCase());
  if (!isLoopback && !lanAllowed) {
    throw new Error(`non-loopback bindAddress requires --allow-lan (got "${bindAddress}")`);
  }

  // Wrap the caller-supplied ctx so that live fields (`localApiPort`,
  // `relayConnected`) are read fresh on every request rather than snapshotted
  // at start time. The daemon patches `localApiPort` onto the returned
  // handle immediately after binding, so the handler sees the bound port on
  // its first request.
  const fallbackStoreOpts = ctx.stateDir ? { stateDir: ctx.stateDir } : undefined;
  const auditStore = ctx.auditStore || new LocalAuditStore(fallbackStoreOpts);
  const ownsAgentBudgetStore = !ctx.agentBudgetStore;
  const agentBudgetStore = ctx.agentBudgetStore || new AgentBudgetStore(fallbackStoreOpts);
  const ownsProxyRequestStore = !ctx.proxyRequestStore;
  const proxyRequestStore = ctx.proxyRequestStore || new ProxyRequestStore(fallbackStoreOpts);
  const collaborationStore = ctx.collaborationStore || new CollaborationStore(fallbackStoreOpts);
  const collaborationCoordinator = ctx.collaborationCoordinator
    || new PlanImplementVerifyCoordinator({ store: collaborationStore });
  const liveCtx = {
    bindAddress,
    isLoopback,
    allowLanControl: lanAllowed,
    configProvider: ctx.configProvider || (() => readConfig()),
    getProxyStatus: ctx.getProxyStatus || placeholderProxyStatus,
    startProxy: ctx.startProxy,
    stopProxy: ctx.stopProxy,
    restartProxy: ctx.restartProxy,
    getRemoteShareProxyStatus: ctx.getRemoteShareProxyStatus || placeholderProxyStatus,
    startRemoteShareProxy: ctx.startRemoteShareProxy,
    stopRemoteShareProxy: ctx.stopRemoteShareProxy,
    restartRemoteShareProxy: ctx.restartRemoteShareProxy,
    discoverProviderModels: ctx.discoverProviderModels || discoverProviderModels,
    probeProviderModel: ctx.probeProviderModel || probeProviderModel,
    sessionManager: ctx.sessionManager,
    auditStore,
    agentBudgetStore,
    usageIndexer: ctx.usageIndexer || null,
    injectionService: ctx.injectionService || null,
    extensionService: ctx.extensionService || null,
    rewindSettingsService: ctx.rewindSettingsService || null,
    deviceMaintenance: ctx.deviceMaintenance || null,
    fileHistoryStore: ctx.fileHistoryStore || null,
    repoRadarCoordinator: ctx.repoRadarCoordinator || null,
    ephemeralGrantBroker: ctx.ephemeralGrantBroker || null,
    teamRuntimeService: ctx.teamRuntimeService || null,
    runtimeTaskStore: ctx.runtimeTaskStore || null,
    runtimeSupervisor: ctx.runtimeSupervisor || null,
    scheduledTaskScheduler: ctx.scheduledTaskScheduler || null,
    remoteEnvironmentService: ctx.remoteEnvironmentService || null,
    deviceToolService: ctx.deviceToolService || null,
    proxyRequestStore,
    collaborationStore,
    collaborationCoordinator,
    collaborationRuntime: ctx.collaborationRuntime || null,
    agentCatalog: ctx.agentCatalog || null,
    attachmentGrants: new LocalAttachmentGrants(),
    attachmentStore: ctx.attachmentStore || new SessionAttachmentStore(ctx.agentCatalog?.stateDir || ctx.stateDir || getStateDir()),
    syncAgentDeletions: ctx.syncAgentDeletions,
    managedAgentSupervisor: ctx.managedAgentSupervisor || null,
    deviceE2eeLocalGateway: ctx.deviceE2eeLocalGateway || null,
    localPairingManager: ctx.localPairingManager || null,
    // The remote-coding bridge is the caller-side pipe into the daemon's
    // relay connection. It must be copied explicitly: the daemon attaches it
    // after construction, and dropping it here silently 503s both endpoints
    // in production while every unit test that injects a full ctx passes.
    remoteCodingBridge: ctx.remoteCodingBridge || null,
    externalAgentRegistry:
      ctx.externalAgentRegistry ||
      new ExternalAgentRegistry({ catalog: ctx.agentCatalog || null, attachmentStore: ctx.attachmentStore || new SessionAttachmentStore(ctx.agentCatalog?.stateDir || ctx.stateDir || getStateDir()) }),
    startedAt: ctx.startedAt || new Date().toISOString(),
    pid: ctx.pid || process.pid,
    version: ctx.version || "0.1.0",
    relayUrl: ctx.relayUrl || DEFAULT_RELAY_URL,
    stateDir: ctx.stateDir || getStateDir(),
    relayConnected: ctx.relayConnected || (() => false),
    get deviceId() {
      return typeof ctx.deviceId === "function"
        ? ctx.deviceId()
        : (ctx.deviceId || "local-dev");
    },
    get deviceName() {
      return typeof ctx.deviceName === "function"
        ? ctx.deviceName()
        : (ctx.deviceName || "");
    },
    // Stage 6: token file path. The dispatch reads the file on every request
    // (not snapshotted) so a `token rotate` takes effect without a restart.
    // Priority: ctx.apiTokenPath > startLocalApi({ apiTokenPath }) > env
    // ORIGINROUTER_API_TOKEN_PATH > default <stateDir>/local-api.token.
    apiTokenPath: ctx.apiTokenPath
      || apiTokenPathOpt
      || (process.env.ORIGINROUTER_API_TOKEN_PATH
            ? resolvePath(process.env.ORIGINROUTER_API_TOKEN_PATH)
            : resolvePath(getStateDir(), "local-api.token")),
    // Defaults to undefined; the daemon sets this on the returned handle.
    get localApiPort() { return ctx.localApiPort; },
  };

  const server = http.createServer((req, res) => dispatch(liveCtx, req, res));
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, bindAddress, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const actualPort = server.address().port;

  return {
    port: actualPort,
    bindAddress,
    server,
    close: () => new Promise((resolve) => server.close(() => {
      if (ownsProxyRequestStore) proxyRequestStore.close();
      if (ownsAgentBudgetStore) agentBudgetStore.close();
      resolve();
    })),
  };
}

// ---------- Dispatch ----------

async function dispatch(ctx, req, res) {
  // CORS preflight short-circuit.
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": isLocalAttachmentPath((req.url || "").split("?")[0])
        ? "Content-Type, Authorization, X-Attachment-Name, X-Attachment-Mime, X-Attachment-Id, X-Attachment-Sha256"
        : "Content-Type, Authorization",
      "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
      "Access-Control-Max-Age": "600",
    });
    res.end();
    return;
  }

  // Stage 6 auth gate. Runs AFTER the OPTIONS preflight (browsers don't send
  // Authorization on preflight) and BEFORE the URL parse. Discovery,
  // the pairing redeem endpoint and encrypted bootstrap are public.
  // /local/status requires a bearer token.
  const auth = ctx.attachmentGrants.take(req) ? { ok: true } : requireAuth(req, ctx);
  if (!auth.ok) {
    return sendError(res, auth.status, auth.error, { reason: auth.reason, wwwAuth: true });
  }

  const url = new URL(req.url, "http://localhost");
  const pathname = url.pathname;

  try {
    if (await handleLocalAttachmentRoute(ctx, req, res, url)) return;
    // Static routes first.
    if (req.method === "GET" && pathname === "/local/status") {
      return sendOk(res, await handleLocalStatus(ctx));
    }
    if (req.method === "GET" && pathname === "/updates/status") {
      return sendOk(res, await ctx.sessionManager?.updatesStatusWithActivity?.() ?? cachedUpdateStatus({
        stateDir: ctx.stateDir, config: readConfig(), installContext: detectInstallContext(),
      }));
    }
    const updateAction = pathname.match(/^\/updates\/(config|check|install|rollback)$/)?.[1];
    if (updateAction && req.method === (updateAction === "config" ? "PUT" : "POST")) {
      if (!ctx.sessionManager) return sendError(res, 503, "update control unavailable");
      const body = await readJsonBody(req).catch(() => null);
      if (!body || typeof body !== "object" || Array.isArray(body)) return sendError(res, 400, "Invalid update request.");
      const { http_status, ...result } = updateAction === "config"
        ? await ctx.sessionManager.setUpdatesConfig(body)
        : await ctx.sessionManager.runUpdatesAction(updateAction, body);
      return sendJson(res, http_status, result);
    }
    if (req.method === "GET" && pathname === "/compatibility") {
      return sendOk(res, { compatibility: ctx.sessionManager.compatibilityStatus() });
    }
    const compatibilityAction = pathname.match(/^\/compatibility\/(check|update|rollback)$/);
    if (req.method === "POST" && compatibilityAction) {
      const body = await readJsonBody(req).catch(() => ({}));
      const result = await ctx.sessionManager.runCompatibilityAction(
        compatibilityAction[1],
        String(body.operation_id || `compat-${Date.now()}`),
      );
      if (!result.ok) return sendError(res, 409, result.error, { compatibility: result.compatibility });
      return sendOk(res, result);
    }
    const compatibilityPatch = pathname.match(/^\/compatibility\/patches\/([^/]+)$/);
    if (req.method === "PATCH" && compatibilityPatch) {
      const body = await readJsonBody(req);
      if (typeof body.enabled !== "boolean") {
        return sendError(res, 400, "enabled must be a boolean");
      }
      const result = await ctx.sessionManager.setCompatibilityPatchEnabled(
        decodeURIComponent(compatibilityPatch[1]),
        body.enabled,
        String(body.operation_id || `compat-${Date.now()}`),
      );
      if (!result.ok) {
        return sendError(res, 409, result.error, {
          compatibility: result.compatibility,
        });
      }
      return sendOk(res, result);
    }
    if (req.method === "GET" && pathname === "/local/auth/challenge") {
      return sendOk(res, {
        authRequired: true,
        tokenFile: ctx.apiTokenPath,
      });
    }
    if (req.method === "POST" && pathname === "/local/pair/tickets") {
      if (!ctx.localPairingManager) {
        return sendError(res, 503, "local pairing is unavailable", {
          reason: "pairing_unavailable",
        });
      }
      // Suggested only. The App treats it as an editable default, so a user on
      // the same machine, on the LAN, or behind a domain can all override it.
      const host = suggestLanHost(ctx.bindAddress);
      try {
        return sendOk(res, {
          ...ctx.localPairingManager.issue({
            endpoint: `http://${httpHost(host)}:${req.socket.localPort}`,
          }),
          // The address the line carries, restated. The CLI cannot know how
          // the phone reaches this machine, so it does not pretend to: this is
          // what it *would* tell the App, and the App shows it for the user to
          // check.
          suggested_host: host,
          port: req.socket.localPort,
        });
      } catch (error) {
        return sendError(res, Number(error.status || 400), error.message, {
          reason: error.code || "pair_issue_failed",
        });
      }
    }
    if (req.method === "POST" && pathname === "/local/pair/redeem") {
      if (!ctx.localPairingManager) {
        return sendError(res, 503, "local pairing is unavailable", {
          reason: "pairing_unavailable",
        });
      }
      // Native clients do not send Origin. Refusing browser-originated calls
      // keeps arbitrary pages from probing the short-lived pairing surface.
      if (req.headers.origin) {
        return sendError(res, 403, "browser pairing requests are not allowed", {
          reason: "pair_browser_origin_rejected",
        });
      }
      const body = await readJsonBody(req, 16 * 1024)
        .catch((error) => ({ __error: error.message }));
      if (body.__error) {
        return sendError(res, 400, body.__error, {
          reason: "pair_request_invalid",
        });
      }
      try {
        return sendOk(res, ctx.localPairingManager.redeem({
          ticket: body.ticket,
          appEphemeralPublicKey: body.app_ephemeral_public_key,
          requestNonce: body.request_nonce,
          sourceAddress: req.socket.remoteAddress,
        }));
      } catch (error) {
        return sendError(res, Number(error.status || 400), error.message, {
          reason: error.code || "pair_redeem_failed",
        });
      }
    }
    if (req.method === "GET" && pathname === "/local/e2ee/challenge") {
      if (!ctx.deviceE2eeLocalGateway) {
        return sendError(res, 503, "local E2EE gateway unavailable");
      }
      try {
        return sendOk(res, ctx.deviceE2eeLocalGateway.createChallenge({
          appDeviceId: url.searchParams.get("app_device_id"),
          appKeyId: url.searchParams.get("app_key_id"),
        }));
      } catch (error) {
        return sendError(res, 400, error.message, {
          reason: error.code || "local_e2ee_challenge_failed",
        });
      }
    }
    if (req.method === "POST" && pathname === "/local/e2ee/session") {
      if (!ctx.deviceE2eeLocalGateway) {
        return sendError(res, 503, "local E2EE gateway unavailable");
      }
      const body = await readJsonBody(req).catch((err) => ({ __error: err.message }));
      if (body.__error) return sendError(res, 400, body.__error);
      try {
        return sendOk(res, ctx.deviceE2eeLocalGateway.authorize({
          challengeId: body.challenge_id,
          appIdentity: body.app_identity,
          authMethod: body.auth_method,
          hmacProof: body.proof,
          deviceProof: body.device_proof,
        }));
      } catch (error) {
        return sendError(res, 403, error.message, {
          reason: error.code || "local_e2ee_authorization_failed",
        });
      }
    }
    if (req.method === "POST" && pathname === "/local/e2ee/messages") {
      if (!ctx.deviceE2eeLocalGateway) {
        return sendError(res, 503, "local E2EE gateway unavailable");
      }
      const body = await readJsonBody(req).catch((err) => ({ __error: err.message }));
      if (body.__error) return sendError(res, 400, body.__error);
      try {
        const envelope = await ctx.deviceE2eeLocalGateway.handleEnvelope(
          body.envelope,
          {
            localPort: req.socket.localPort,
            localAddress: WILDCARD_ADDRESSES.has(ctx.bindAddress)
              ? (ctx.bindAddress === "::" ? "::1" : "127.0.0.1")
              : req.socket.localAddress,
          },
        );
        return sendOk(res, { envelope });
      } catch (error) {
        return sendError(res, 400, error.message, {
          reason: error.code || "local_e2ee_message_failed",
        });
      }
    }
    // Caller-side remote coding pipe. The daemon owns the device's one relay
    // socket, so a wrapper on a remote-coding route opens its stream here
    // instead of connecting to the relay itself. The body is the encrypted
    // request envelope exactly as it will be published; the response is an
    // NDJSON stream of the response frames, still encrypted — decryption is
    // the caller's, because the per-request keys never leave its process.
    if (req.method === "POST" && pathname === "/local/remote-coding/requests") {
      if (!ctx.remoteCodingBridge) {
        return sendError(res, 503, "remote coding bridge unavailable", {
          reason: "bridge_unavailable",
        });
      }
      const body = await readJsonBody(req).catch((err) => ({ __error: err.message }));
      if (body.__error) return sendError(res, 400, body.__error);
      const requestId = String(body.requestId || "");
      const envelope = body.envelope;
      if (
        !requestId
        || !envelope
        || typeof envelope !== "object"
        || envelope.type !== "remote.coding.request"
        || String(envelope.requestId || "") !== requestId
      ) {
        return sendError(res, 400, "requestId and matching remote.coding.request envelope are required");
      }
      let handle;
      try {
        handle = await ctx.remoteCodingBridge.open({
          requestId,
          envelope,
          onFrame: (frame) => {
            if (res.writableEnded) return;
            try {
              res.write(`${JSON.stringify(frame)}\n`);
              if (
                frame.type === "remote.coding.response.end"
                || frame.type === "remote.coding.response.error"
              ) {
                res.end();
              }
            } catch {}
          },
        });
      } catch (error) {
        return sendError(
          res,
          error.code === "duplicate_request" ? 409 : 502,
          error.message,
          { reason: error.code || "bridge_open_failed" },
        );
      }
      res.writeHead(200, {
        "Content-Type": "application/x-ndjson",
        "Cache-Control": "no-store",
        "X-Accel-Buffering": "no",
      });
      // The stream is open before any frame arrives, so the consumer's
      // fetch resolves immediately rather than blocking on the worker's
      // first byte.
      res.write("");
      // The client going away is the only reason to drop the waiter. Modern
      // Node fires `req` 'close' as soon as the request body completes — not
      // on disconnect — so the request side cannot be watched at all here.
      // The response side is reliable: 'close' with the stream still open
      // means the caller is gone. A 'close' after the terminal res.end() is
      // harmless because the bridge already removed the waiter.
      const drop = () => handle.close();
      res.on("close", drop);
      res.on("error", drop);
      return undefined;
    }
    if (req.method === "POST" && pathname === "/local/remote-coding/cancel") {
      if (!ctx.remoteCodingBridge) {
        return sendError(res, 503, "remote coding bridge unavailable", {
          reason: "bridge_unavailable",
        });
      }
      const body = await readJsonBody(req).catch((err) => ({ __error: err.message }));
      if (body.__error) return sendError(res, 400, body.__error);
      const requestId = String(body.requestId || "");
      if (!requestId) return sendError(res, 400, "requestId is required");
      const deviceId = typeof ctx.deviceId === "function" ? ctx.deviceId() : ctx.deviceId;
      await ctx.remoteCodingBridge.cancel({ requestId, deviceId });
      return sendOk(res, { cancelled: true });
    }
    if (req.method === "GET" && pathname === "/proxy/logs") {
      return handleProxyLogs(ctx, res, url);
    }
    if (req.method === "GET" && pathname === "/proxy/requests") {
      return handleProxyRequests(ctx, res, url);
    }
    if (req.method === "GET" && pathname === "/providers") {
      return sendOk(res, { providers: handleProvidersList(ctx) });
    }
    if (req.method === "GET" && pathname === "/collaboration/local/capabilities") {
      return sendOk(res, {
        capabilities: buildCollaborationCapabilities({
          config: ctx.configProvider(),
          agentCatalog: ctx.agentCatalog,
          agentBudgetStore: ctx.agentBudgetStore,
          deviceId: ctx.deviceId,
          version: ctx.version,
        }),
      });
    }
    const remoteCapabilitiesMatch = pathname.match(
      /^\/collaboration\/devices\/([^/]+)\/capabilities$/,
    );
    if (req.method === "GET" && remoteCapabilitiesMatch) {
      if (!ctx.collaborationRuntime) return sendError(res, 503, "collaboration runtime unavailable");
      try {
        const deviceId = decodeURIComponent(remoteCapabilitiesMatch[1]);
        return sendOk(res, {
          capabilities: await ctx.collaborationRuntime.capabilitiesForDevice(deviceId),
        });
      } catch (error) {
        return sendError(res, 503, error.message || "remote capabilities unavailable", {
          reason: error.code || "collaboration_capabilities_unavailable",
        });
      }
    }
    const collaborationWorkspaceTrustMatch = pathname.match(
      /^\/collaboration\/devices\/([^/]+)\/workspaces\/trust$/,
    );
    const collaborationWorkspaceBrowseMatch = pathname.match(
      /^\/collaboration\/devices\/([^/]+)\/workspaces\/browse$/,
    );
    if (req.method === "GET" && collaborationWorkspaceBrowseMatch) {
      if (!ctx.collaborationRuntime) return sendError(res, 503, "collaboration runtime unavailable");
      try {
        const deviceId = decodeURIComponent(collaborationWorkspaceBrowseMatch[1]);
        return sendOk(res, await ctx.collaborationRuntime.browseWorkspacesOnDevice(deviceId, {
          path: url.searchParams.get("path") || "",
          query: url.searchParams.get("query") || "",
          limit: url.searchParams.get("limit") || 8,
        }));
      } catch (error) {
        return sendError(res, 400, error.message || "workspace browse failed", {
          reason: error.code || "collaboration_workspace_browse_failed",
        });
      }
    }
    if (req.method === "POST" && collaborationWorkspaceTrustMatch) {
      if (!ctx.collaborationRuntime) return sendError(res, 503, "collaboration runtime unavailable");
      const body = await readJsonBody(req).catch((err) => ({ __error: err.message }));
      if (body.__error) return sendError(res, 400, body.__error);
      try {
        const deviceId = decodeURIComponent(collaborationWorkspaceTrustMatch[1]);
        return sendOk(res, {
          workspace: await ctx.collaborationRuntime.trustWorkspaceOnDevice(deviceId, body.path),
        });
      } catch (error) {
        return sendError(res, 400, error.message || "workspace could not be trusted", {
          reason: error.code || "collaboration_workspace_trust_failed",
        });
      }
    }
    if (req.method === "GET" && pathname === "/approval-policies/capabilities") {
      return sendOk(res, { capabilities: approvalPolicyCapabilities() });
    }
    if (req.method === "POST" && pathname === "/approval-policies/validate") {
      const body = await readJsonBody(req).catch((err) => ({ __error: err.message }));
      if (body.__error) return sendError(res, 400, body.__error);
      const policy = body.policy || body.content || body;
      const validation = validateApprovalPolicy(policy);
      return sendOk(res, validation);
    }
    if (req.method === "POST" && pathname === "/approval-policies/simulate") {
      const body = await readJsonBody(req).catch((err) => ({ __error: err.message }));
      if (body.__error) return sendError(res, 400, body.__error);
      try {
        const policy = body.policy || body.content;
        const request = body.request;
        if (!policy || !request) return sendError(res, 400, "policy and request are required");
        const result = evaluateApprovalRequest(request, policy, {
          workspace: body.workspace || process.cwd(),
          stateDir: getStateDir(),
        });
        return sendOk(res, {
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
        });
      } catch (error) {
        return sendError(res, 400, error.message, {
          reason: error.code || "approval_policy_simulation_failed",
        });
      }
    }
    const policyRevisionsMatch = pathname.match(/^\/approval-policies\/([a-z0-9._-]+)\/revisions$/);
    if (policyRevisionsMatch && req.method === "GET") {
      try {
        return sendOk(res, {
          revisions: listApprovalPolicyRevisions(policyRevisionsMatch[1], {
            stateDir: getStateDir(),
          }),
        });
      } catch (error) {
        return sendError(res, 400, error.message, {
          reason: error.code || "approval_policy_revision_list_failed",
        });
      }
    }
    const policyRollbackMatch = pathname.match(/^\/approval-policies\/([a-z0-9._-]+)\/rollback$/);
    if (policyRollbackMatch && req.method === "POST") {
      const body = await readJsonBody(req).catch((err) => ({ __error: err.message }));
      if (body.__error) return sendError(res, 400, body.__error);
      try {
        const restored = rollbackApprovalPolicy(
          policyRollbackMatch[1],
          body.revision,
          {
            stateDir: getStateDir(),
            expectedRevision: body.expected_revision || body.expectedRevision || null,
          },
        );
        return sendOk(res, { policy: restored.summary });
      } catch (error) {
        return sendError(res, error.code === "APPROVAL_POLICY_REVISION_CONFLICT" ? 409 : 400, error.message, {
          reason: error.code || "approval_policy_rollback_failed",
        });
      }
    }
    // Stage 7: catalog endpoint is intentionally public (no auth required).
    // Static data, no secrets, browser cold-start dependency. Documented in
    // agent-protocol.md §9.
    if (req.method === "GET" && pathname === "/catalog/litellm-providers") {
      return sendOk(res, { providers: LITELLM_PROVIDERS });
    }
    if (req.method === "POST" && pathname === "/catalog/litellm-models") {
      const body = await readJsonBody(req).catch((err) => ({ __error: err.message }));
      if (body.__error) return sendError(res, 400, body.__error);
      return handleProviderModelDiscovery(ctx, res, body);
    }
    if (req.method === "POST" && pathname === "/catalog/litellm-model-test") {
      const body = await readJsonBody(req).catch((err) => ({ __error: err.message }));
      if (body.__error) return sendError(res, 400, body.__error);
      return handleProviderModelProbe(ctx, res, body);
    }
    // Stage 7.5: routes endpoints. ALL require bearer token (Stage 6
    // deny-by-default; routes are user state, not a static catalog).
    if (req.method === "GET" && pathname === "/routes") {
      return handleRoutesList(ctx, res);
    }
    if (pathname === "/remote-environments") {
      if (req.method !== "POST") return sendError(res, 405, "method not allowed");
      // These requests can carry SSH passwords and private keys. Direct LAN
      // control is HTTP, so only permit loopback here; other devices must use
      // the authenticated end-to-end encrypted relay.
      if (!LOOPBACK_ADDRESSES.has(String(req.socket.remoteAddress || "").toLowerCase())) {
        return sendError(res, 403, "remote environments require loopback or an encrypted device connection", {reason:"remote_env_e2ee_required"});
      }
      if (!ctx.remoteEnvironmentService) return sendError(res, 503, "remote environments are unavailable");
      const body = await readJsonBody(req).catch((err) => ({ __error: err.message }));
      if (body.__error) return sendError(res, 400, body.__error);
      try { return sendOk(res, await ctx.remoteEnvironmentService.handle(String(body.action || ""), body.body || {})); }
      catch (error) {
        return sendError(res, error.code === "REMOTE_ENV_CONFLICT" ? 409 : 400, error.message || "remote environment request failed", {
          reason:String(error.code || "remote_env_request_failed").toLowerCase(),
        });
      }
    }
    if (pathname === "/scheduled-tasks") {
      if (req.method !== "POST") return sendError(res, 405, "method not allowed");
      if (!ctx.scheduledTaskScheduler) return sendError(res, 503, "scheduled tasks are unavailable");
      const body = await readJsonBody(req).catch((err) => ({ __error: err.message }));
      if (body.__error) return sendError(res, 400, body.__error);
      try {
        return sendOk(res, await ctx.scheduledTaskScheduler.handle(String(body.action || ""), body.body || {}));
      } catch (error) {
        return sendError(res, error.code === "SCHEDULED_TASK_CONFLICT" ? 409 : 400, error.message || "scheduled task request failed", {
          reason: String(error.code || "scheduled_task_request_failed").toLowerCase(),
        });
      }
    }
    const runtimeTaskMatch = pathname.match(/^\/runtime-tasks(?:\/(log))?$/);
    if (runtimeTaskMatch) {
      if (!ctx.runtimeTaskStore) return sendError(res, 503, "runtime tasks are unavailable");
      const isLog = runtimeTaskMatch[1] === "log";
      if (!(isLog ? ["GET"] : ["GET", "PUT"]).includes(req.method)) {
        return sendError(res, 405, `method ${req.method} not allowed on ${pathname}`);
      }
      let body = {};
      if (req.method === "PUT") {
        body = await readJsonBody(req).catch((err) => ({ __error: err.message }));
        if (body.__error) return sendError(res, 400, body.__error);
      } else if (isLog) {
        body = { limit: url.searchParams.get("limit") };
      }
      try {
        const action = isLog ? "log" : req.method === "PUT" ? "set" : "get";
        return sendOk(res, ctx.runtimeTaskStore.handle(action, body, {
          onChanged: (snapshot) => ctx.runtimeSupervisor?.onConfigUpdated(snapshot),
        }));
      } catch (error) {
        const status = error.code === "RUNTIME_TASKS_CONFLICT" ? 409 : 400;
        return sendError(res, status, error.message || "invalid runtime task", {
          reason: String(error.code || "invalid_runtime_task").toLowerCase(),
        });
      }
    }
    if (pathname === "/agent/defaults") {
      if (req.method === "GET") {
        return sendOk(res, { defaults: agentDefaultsSnapshotFromConfig(readConfig()) });
      }
      if (req.method === "PUT") {
        const body = await readJsonBody(req).catch((err) => ({ __error: err.message }));
        if (body.__error) return sendError(res, 400, body.__error);
        try {
          const next = setAgentDefaults(readConfig(), body, {
            stateDir: ctx.stateDir,
            deviceId: ctx.deviceId,
          });
          writeConfig(next);
          await ctx.sessionManager?.onLocalControlChanged?.();
          return sendOk(res, { defaults: agentDefaultsSnapshotFromConfig(next) });
        } catch (error) {
          return sendError(res, 400, error.message || "invalid agent defaults", {
            reason: String(error.code || "invalid_agent_defaults").toLowerCase(),
          });
        }
      }
      return sendError(res, 405, `method ${req.method} not allowed on /agent/defaults`);
    }
    if (pathname === "/agent/lifecycle") {
      if (req.method === "GET") {
        return sendOk(res, {
          lifecycle: agentSessionLifecycleSnapshotFromConfig(readConfig()),
        });
      }
      if (req.method === "PUT") {
        const body = await readJsonBody(req).catch((err) => ({ __error: err.message }));
        if (body.__error) return sendError(res, 400, body.__error);
        try {
          const next = setAgentSessionLifecycle(readConfig(), body);
          writeConfig(next);
          await ctx.sessionManager?.onLocalControlChanged?.();
          return sendOk(res, {
            lifecycle: agentSessionLifecycleSnapshotFromConfig(next),
          });
        } catch (error) {
          return sendError(res, 400, error.message || "invalid session lifecycle", {
            reason: String(error.code || "invalid_session_lifecycle").toLowerCase(),
          });
        }
      }
      return sendError(res, 405, `method ${req.method} not allowed on /agent/lifecycle`);
    }
    if (pathname === "/agent/claude-runtime") {
      if (req.method === "GET") {
        return sendOk(res, {
          claudeRuntime: claudeRuntimeSnapshotFromConfig(readConfig()),
        });
      }
      if (req.method === "PUT") {
        const body = await readJsonBody(req).catch((err) => ({ __error: err.message }));
        if (body.__error) return sendError(res, 400, body.__error);
        try {
          const next = setClaudeRuntime(readConfig(), body);
          writeConfig(next);
          await ctx.sessionManager?.onLocalControlChanged?.();
          return sendOk(res, {
            claudeRuntime: claudeRuntimeSnapshotFromConfig(next),
          });
        } catch (error) {
          return sendError(res, 400, error.message || "invalid claude runtime settings", {
            reason: String(error.code || "invalid_claude_runtime").toLowerCase(),
          });
        }
      }
      return sendError(res, 405, `method ${req.method} not allowed on /agent/claude-runtime`);
    }
    if (pathname === "/agent-budgets") {
      if (req.method === "GET") {
        return sendOk(res, { budgets: ctx.agentBudgetStore.snapshot() });
      }
      if (req.method === "PUT") {
        const body = await readJsonBody(req).catch((err) => ({ __error: err.message }));
        if (body.__error) return sendError(res, 400, body.__error);
        try {
          const budgets = ctx.agentBudgetStore.setPolicies(body);
          ctx.collaborationRuntime?.syncLocalBudgetRuns?.();
          return sendOk(res, { budgets });
        } catch (error) {
          return sendError(res, 400, error.message || "invalid Agent budget policy");
        }
      }
      return sendError(res, 405, `method ${req.method} not allowed on /agent-budgets`);
    }
    const routesAgentMatch = pathname.match(/^\/routes\/([a-z]+)$/);
    if (routesAgentMatch) {
      const agent = decodeURIComponent(routesAgentMatch[1]);
      if (!ROUTE_AGENTS.includes(agent)) {
        return sendError(res, 400, `unknown route agent '${agent}'`);
      }
      if (req.method === "GET") return handleRoutesShow(ctx, res, agent);
      if (req.method === "PUT") {
        const body = await readJsonBody(req).catch((err) => ({ __error: err.message }));
        if (body.__error) return sendError(res, 400, body.__error);
        return handleRoutesUpdate(ctx, res, agent, body);
      }
      return sendError(res, 405, `method ${req.method} not allowed on /routes/${agent}`);
    }
    // Slot names are validated against ROUTE_DEFS by setRoute/clearRoute, so
    // this pattern stays generic and the dispatch table remains the only
    // source of truth for which slots exist.
    const routeSlotMatch = pathname.match(/^\/routes\/([a-z]+)\/([a-z]+)$/);
    if (routeSlotMatch) {
      const agent = decodeURIComponent(routeSlotMatch[1]);
      const slot  = routeSlotMatch[2];
      if (!ROUTE_AGENTS.includes(agent)) {
        return sendError(res, 400, `unknown route agent '${agent}'`);
      }
      if (req.method === "POST") {
        const body = await readJsonBody(req).catch((err) => ({ __error: err.message }));
        if (body.__error) return sendError(res, 400, body.__error);
        return handleRouteSlot(ctx, res, agent, slot, body);
      }
      if (req.method === "DELETE") {
        return handleRouteClear(ctx, res, agent, slot);
      }
      return sendError(res, 405, `method ${req.method} not allowed on /routes/${agent}/${slot}`);
    }
    if (req.method === "POST" && pathname === "/providers/use") {
      const body = await readJsonBody(req).catch((err) => ({ __error: err.message }));
      if (body.__error) return sendError(res, 400, body.__error);
      return handleProvidersUse(ctx, res, body);
    }
    if (req.method === "POST" && pathname === "/providers") {
      const body = await readJsonBody(req).catch((err) => ({ __error: err.message }));
      if (body.__error) return sendError(res, 400, body.__error);
      return handleProviderAdd(ctx, res, body);
    }
    if (req.method === "GET" && pathname === "/proxy/status") {
      return sendOk(res, await ctx.getProxyStatus());
    }
    if (req.method === "POST" && (pathname === "/proxy/start" || pathname === "/proxy/stop" || pathname === "/proxy/restart")) {
      const action = pathname.slice("/proxy/".length); // start | stop | restart
      const body = await readJsonBody(req).catch((err) => ({ __error: err.message }));
      if (body.__error) return sendError(res, 400, body.__error);
      return handleProxyControl(ctx, res, action, body);
    }
    if (req.method === "GET" && pathname === "/remote-share/status") {
      return handleRemoteShareStatus(ctx, res);
    }
    if (req.method === "POST" && (
      pathname === "/remote-share/start"
      || pathname === "/remote-share/stop"
      || pathname === "/remote-share/restart"
    )) {
      const action = pathname.slice("/remote-share/".length);
      const body = await readJsonBody(req).catch((err) => ({ __error: err.message }));
      if (body.__error) return sendError(res, 400, body.__error);
      return handleRemoteShareControl(ctx, res, action, body);
    }
    if (req.method === "GET" && pathname === "/sessions") {
      return sendOk(res, { sessions: handleSessionsList(ctx) });
    }
    if (req.method === "GET" && pathname === "/agent/local/sessions") {
      await ctx.agentCatalog?.refreshMissingNativeTitles?.();
      // Collaboration workers are rendered and controlled by the
      // collaboration surface only. They must never leak into the ordinary
      // Agent list, even while their local process is still running.
      return sendOk(res, {
        sessions: ctx.externalAgentRegistry.list({ includeCollaboration: false }),
      });
    }
    if (req.method === "POST" && pathname === "/agent/catalog/deletions/lookup") {
      if (!ctx.agentCatalog) return sendError(res, 503, "agent catalog unavailable");
      const body = await readJsonBody(req).catch(() => null);
      if (!Array.isArray(body?.session_ids) || body.session_ids.length > 200
          || body.session_ids.some((id) => typeof id !== "string" || id.length > 64)) {
        return sendError(res, 400, "Invalid Agent session identifiers");
      }
      return sendOk(res, { session_ids: body.session_ids.filter((sessionId) =>
        ctx.agentCatalog.isDeletedIdentity({ sessionId })) });
    }
    if (req.method === "POST" && pathname === "/agent/local/mcp-gateway") {
      const body = await readJsonBody(req).catch((err) => ({ __error: err.message }));
      if (body.__error) return sendError(res, 400, body.__error);
      const sessionId = String(body.session_id || "").trim().slice(0, 64);
      if (String(body.action || "").startsWith("device.")) {
        if (!LOOPBACK_ADDRESSES.has(String(req.socket.remoteAddress || "").toLowerCase())) return sendError(res, 403, "Agent device tools require loopback", {reason:"device_tool_loopback_required"});
        if (!ctx.deviceToolService) return sendError(res, 503, "Agent device tools are unavailable", {reason:"device_tool_unavailable"});
        const controller = new AbortController();
        const disconnected = () => { if (!res.writableEnded) controller.abort(); };
        res.once("close", disconnected);
        try {
          const result = await ctx.deviceToolService.handle(sessionId, String(body.action).slice(7), body.payload || {}, {signal:controller.signal});
          if (!controller.signal.aborted) return sendOk(res, result);
        } catch (error) {
          if (!controller.signal.aborted) return sendError(res, 409, error.message || "Agent device tool failed", {reason:error.code || "device_tool_failed"});
        } finally { res.removeListener("close", disconnected); }
        return;
      }
      if (!LOOPBACK_ADDRESSES.has(String(req.socket.remoteAddress || "").toLowerCase())) {
        return sendError(res, 403, "Agent MCP gateway requires loopback", {reason:"collaboration_mcp_loopback_required"});
      }
      if (!ctx.collaborationRuntime) {
        return sendError(res, 503, "Agent MCP gateway unavailable", {reason:"collaboration_mcp_unavailable"});
      }
      try {
        const result = await ctx.collaborationRuntime.handleMcpGatewayRequest({
          sessionId,
          action: body.action,
          payload: body.payload || {},
        });
        if (body.action === "delegate" && result?.task_id) {
          ctx.auditStore?.append(sessionId, {
            category: "collaboration",
            correlationId: result.task_id,
            phase: "delegated",
            actionKind: "agent_mcp_delegate",
            title: "Agent delegated work through OriginRouter MCP",
            summary: `Delegated to ${String(result.participant_id || "participant").slice(0, 32)}`,
            risk: "normal",
            outcome: result.state || "pending",
            decisionSource: "agent_mcp_gateway",
            tool: "originrouter.delegate_task",
            commandPreview: "",
            cwd: "",
            target: String(result.participant_id || "").slice(0, 32),
            detail: { task_id: result.task_id, state: result.state },
            createdAt: new Date().toISOString(),
          });
        }
        return sendOk(res, result);
      } catch (error) {
        return sendError(res, 409, error.message || "Agent MCP gateway request failed", {
          reason: error.code || "collaboration_mcp_failed",
        });
      }
    }
    const botControl = pathname.match(/^\/collaboration\/local\/runs\/([^/]+)\/(?:agents\/([^/]+)\/(history|file|steer)|(interactions))$/);
    if (botControl && ctx.collaborationRuntime) {
      const [, run, role, action, interactions] = botControl;
      const operation = interactions ? "list_interactions" : action === "history" ? "participant_history" : action === "file" ? "participant_file" : "steer_agent";
      const method = action === "steer" ? "POST" : "GET";
      if (req.method !== method) return sendError(res, 405, "Method not allowed");
      if (!LOOPBACK_ADDRESSES.has(String(req.socket.remoteAddress || "").toLowerCase())) {
        return sendError(res, 403, "Bots control requires loopback or E2EE");
      }
      try {
        const input = method === "POST" ? await readJsonBody(req) : Object.fromEntries(url.searchParams);
        return sendOk(res, await ctx.collaborationRuntime.handleControlOperation(operation, {
          ...input, run_id: decodeURIComponent(run), participant_id: decodeURIComponent(role || ""),
        }));
      } catch (error) {
        return sendError(res, 400, error.message, { reason: error.code || "bots_control_unavailable" });
      }
    }
    if (pathname === "/collaboration/local/runs") {
      if (req.method === "GET") {
        if (url.searchParams.has("category") || url.searchParams.has("page")) {
          const page = ctx.collaborationStore.listRunPage({
            category: url.searchParams.get("category") || "all",
            page: url.searchParams.get("page"),
            pageSize: url.searchParams.get("page_size"),
            includeArchived: url.searchParams.get("archived") === "true",
          });
          return sendOk(res, {
            ...page,
            runs: page.runs.map((run) =>
              flattenCollaborationSnapshot(ctx.collaborationStore.getSnapshot(run.run_id)),
            ),
          });
        }
        const runs = ctx.collaborationStore.listRuns({ limit: url.searchParams.get("limit"), sort: url.searchParams.get("sort") })
          .map((run) => flattenCollaborationSnapshot(
            ctx.collaborationStore.getSnapshot(run.run_id),
          ));
        return sendOk(res, { runs });
      }
      if (req.method === "POST") {
        const body = await readJsonBody(req).catch((err) => ({ __error: err.message }));
        if (body.__error) return sendError(res, 400, body.__error);
        try {
          return sendOk(res, {
            run: ctx.collaborationRuntime
              ? (await ctx.collaborationRuntime.handleControlOperation("create", { request: body })).run
              : ctx.collaborationCoordinator.create(normalizeCollaborationCreateRequest(body, {
                coordinatorDeviceId: body.coordinator_device_id || "local",
              })),
          });
        } catch (error) {
          return sendError(res, 400, error.message || "invalid collaboration run", {
            reason: error.code || "invalid_collaboration_run",
          });
        }
      }
      return sendError(res, 405, `method ${req.method} not allowed`);
    }
    const configurationMatch = pathname.match(
      /^\/collaboration\/local\/configurations(?:\/([^/]+)(?:\/(answer|accept|cancel))?)?$/,
    );
    if (configurationMatch) {
      if (!ctx.collaborationRuntime) return sendError(res, 503, "collaboration runtime unavailable");
      const configurationId = configurationMatch[1] ? decodeURIComponent(configurationMatch[1]) : "";
      const action = configurationMatch[2] || "";
      if (!configurationId && req.method === "POST") {
        const body = await readJsonBody(req).catch((err) => ({ __error: err.message }));
        if (body.__error) return sendError(res, 400, body.__error);
        try {
          const result = await ctx.collaborationRuntime.handleControlOperation("configuration_create", { request: body });
          return sendOk(res, result);
        } catch (error) {
          return sendError(res, 400, error.message || "collaboration configuration failed", { reason: error.code || "configuration_failed" });
        }
      }
      if (configurationId && !action && req.method === "GET") {
        try {
          return sendOk(res, await ctx.collaborationRuntime.handleControlOperation("configuration_get", { configuration_id: configurationId }));
        } catch (error) {
          return sendError(res, 404, error.message || "configuration not found", { reason: error.code || "configuration_not_found" });
        }
      }
      if (configurationId && action && req.method === "POST") {
        const body = await readJsonBody(req).catch((err) => ({ __error: err.message }));
        if (body.__error) return sendError(res, 400, body.__error);
        const operation = `configuration_${action}`;
        try {
          return sendOk(res, await ctx.collaborationRuntime.handleControlOperation(operation, {
            configuration_id: configurationId,
            answers: body.answers || {},
            expected_proposal_token: body.expected_proposal_token,
          }));
        } catch (error) {
          return sendError(res, 409, error.message || "configuration action failed", { reason: error.code || "configuration_action_failed" });
        }
      }
      return sendError(res, 405, `method ${req.method} not allowed`);
    }
    const collaborationSessionMatch = pathname.match(
      /^\/collaboration\/local\/sessions\/([^/]+)$/,
    );
    if (collaborationSessionMatch && req.method === "GET") {
      const sessionId = decodeURIComponent(collaborationSessionMatch[1]);
      if (!/^aws_[a-z0-9]+$/i.test(sessionId)) {
        return sendError(res, 400, "a Workspace Session ID is required", {
          reason: "collaboration_workspace_session_id_required",
        });
      }
      const session = ctx.collaborationStore.getWorkspaceSession(sessionId);
      if (!session || session.workspace_session_id !== sessionId) {
        return sendError(res, 404, "Workspace Session not found", {
          reason: "collaboration_workspace_session_not_found",
        });
      }
      const latestSnapshot = session.latest_run_id
        ? ctx.collaborationStore.getSnapshot(session.latest_run_id)
        : null;
      return sendOk(res, {
        session,
        latest_snapshot: latestSnapshot,
      });
    }
    const collaborationEventsMatch = pathname.match(
      /^\/collaboration\/local\/runs\/([^/]+)\/events$/,
    );
    if (collaborationEventsMatch && req.method === "GET") {
      const runId = decodeURIComponent(collaborationEventsMatch[1]);
      const run = ctx.collaborationStore.getRun(runId, { includeMessages: false });
      if (!run) return sendError(res, 404, "collaboration run not found");
      const afterSequence = Math.max(0, Number(url.searchParams.get("after_sequence")) || 0);
      return sendOk(res, ctx.collaborationStore.listExecutionEventPage(runId, {
        participantId: url.searchParams.get("participant_id") || "",
        taskId: url.searchParams.get("task_id") || "",
        afterSequence,
        visibility: url.searchParams.get("visibility") || "",
        limit: url.searchParams.get("limit"),
      }));
    }
    const collaborationSnapshotMatch = pathname.match(
      /^\/collaboration\/local\/runs\/([^/]+)\/snapshot$/,
    );
    if (collaborationSnapshotMatch && req.method === "GET") {
      const runId = decodeURIComponent(collaborationSnapshotMatch[1]);
      const snapshot = ctx.collaborationStore.getSnapshot(runId);
      return snapshot
        ? sendOk(res, { snapshot })
        : sendError(res, 404, "collaboration run not found");
    }
    const collaborationDiagnosticsMatch = pathname.match(
      /^\/collaboration\/local\/runs\/([^/]+)\/diagnostics$/,
    );
    if (collaborationDiagnosticsMatch && req.method === "GET") {
      const runId = decodeURIComponent(collaborationDiagnosticsMatch[1]);
      const diagnostics = ctx.collaborationStore.getDiagnostics(runId);
      return diagnostics
        ? sendOk(res, { diagnostics })
        : sendError(res, 404, "collaboration run not found");
    }
    const collaborationAttentionMatch = pathname.match(
      /^\/collaboration\/local\/runs\/([^/]+)\/attention\/([^/]+)\/resolve$/,
    );
    if (collaborationAttentionMatch && req.method === "POST") {
      const runId = decodeURIComponent(collaborationAttentionMatch[1]);
      const attentionId = decodeURIComponent(collaborationAttentionMatch[2]);
      const body = await readJsonBody(req).catch((err) => ({ __error: err.message }));
      if (body.__error) return sendError(res, 400, body.__error);
      try {
        return sendOk(
          res,
          ctx.collaborationRuntime
            ? await ctx.collaborationRuntime.resolveAttention(runId, attentionId, body)
            : ctx.collaborationStore.resolveAttention(runId, attentionId, body),
        );
      } catch (error) {
        const status = error.code === "COLLABORATION_ATTENTION_REVISION_CONFLICT"
          ? 409
          : error.code === "COLLABORATION_ATTENTION_ACTION_INVALID"
            ? 400
            : 404;
        return sendError(res, status, error.message, {
          reason: error.code || "collaboration_attention_resolution_failed",
        });
      }
    }
    const collaborationArchiveMatch = pathname.match(
      /^\/collaboration\/local\/runs\/([^/]+)\/archive$/,
    );
    if (collaborationArchiveMatch && req.method === "POST") {
      const runId = decodeURIComponent(collaborationArchiveMatch[1]);
      try {
        return sendOk(
          res,
          ctx.collaborationRuntime
            ? await ctx.collaborationRuntime.handleControlOperation("archive", { run_id: runId })
            : { run: ctx.collaborationStore.archiveRun(runId, true) },
        );
      } catch (error) {
        return sendError(res, 409, error.message || "collaboration run could not be archived");
      }
    }
    const collaborationMatch = pathname.match(
      /^\/collaboration\/local\/runs\/([^/]+)(?:\/(start|confirm|replan|begin-planning|begin-implementation|pause|resume|retry|retry-lookup|cancel|messages|budget|approval))?$/,
    );
    if (collaborationMatch) {
      const runId = decodeURIComponent(collaborationMatch[1]);
      const action = collaborationMatch[2] || "";
      if (req.method === "GET" && !action) {
        const run = ctx.collaborationStore.getRun(runId);
        return run ? sendOk(res, { run }) : sendError(res, 404, "collaboration run not found");
      }
      if (req.method === "GET" && action === "messages") {
        const run = ctx.collaborationStore.getRun(runId, { includeMessages: false });
        if (!run) return sendError(res, 404, "collaboration run not found");
        return sendOk(res, {
          messages: ctx.collaborationStore.listMessages(runId, {
            after: url.searchParams.get("after"),
            limit: url.searchParams.get("limit"),
          }),
        });
      }
      if (req.method === "GET" && action === "retry-lookup") {
        return sendOk(res, { run: ctx.collaborationStore.retryForRequest(runId, url.searchParams.get("request_id")) });
      }
      if (req.method === "DELETE" && !action) {
        try {
          const result = ctx.collaborationRuntime
            ? await ctx.collaborationRuntime.handleControlOperation("delete", { run_id: runId })
            : { deleted: ctx.collaborationStore.deleteRun(runId), run_id: runId };
          return result.deleted
            ? sendOk(res, result)
            : sendError(res, 404, "collaboration run not found");
        } catch (error) {
          return sendError(res, 409, error.message || "collaboration run could not be deleted");
        }
      }
      if (req.method !== "POST" || !action) {
        return sendError(res, 405, `method ${req.method} not allowed`);
      }
      const body = await readJsonBody(req).catch((err) => ({ __error: err.message }));
      if (body.__error) return sendError(res, 400, body.__error);
      try {
        const result = action === "start"
          ? { run: ctx.collaborationRuntime
              ? await ctx.collaborationRuntime.start(runId)
              : ctx.collaborationCoordinator.start(runId) }
          : action === "confirm"
            ? { run: ctx.collaborationRuntime
                ? await ctx.collaborationRuntime.confirm(runId, { expectedPlanRevision: body.expected_plan_revision })
                : ctx.collaborationCoordinator.confirm(runId, { expectedPlanRevision: body.expected_plan_revision }) }
          : action === "replan"
            ? { run: ctx.collaborationRuntime
                ? await ctx.collaborationRuntime.revisePlan(runId, body.feedback, { expectedPlanRevision: body.expected_plan_revision })
                : ctx.collaborationStore.requestAdaptivePlanRevision(runId, body.feedback, { expectedPlanRevision: body.expected_plan_revision }) }
          : action === "begin-planning"
            ? { run: ctx.collaborationCoordinator.beginPlanning(runId) }
            : action === "begin-implementation"
              ? { run: ctx.collaborationCoordinator.beginImplementation(runId) }
              : action === "cancel"
                ? { run: ctx.collaborationRuntime
                    ? await ctx.collaborationRuntime.cancel(runId)
                    : ctx.collaborationCoordinator.cancel(runId) }
                : action === "pause"
                  ? { run: ctx.collaborationRuntime
                      ? await ctx.collaborationRuntime.pause(runId)
                      : ctx.collaborationStore.pauseRun(runId) }
                  : action === "resume"
                    ? { run: ctx.collaborationRuntime
                        ? await ctx.collaborationRuntime.resume(runId)
                        : ctx.collaborationStore.resumeRun(runId) }
                    : action === "retry"
                      ? { run: ctx.collaborationRuntime
                          ? await ctx.collaborationRuntime.retry(runId, body.task_id || body.taskId, body.request_id || body.requestId)
                          : (body.task_id || body.taskId
                              ? ctx.collaborationStore.retryAdaptiveTask(runId, body.task_id || body.taskId)
                              : body.request_id || body.requestId
                                ? ctx.collaborationStore.retryRunOnce(runId, body.request_id || body.requestId).run
                                : ctx.collaborationStore.retryRun(runId)) }
                : action === "budget"
                  ? { run: ctx.collaborationRuntime
                      ? await ctx.collaborationRuntime.updateBudget(runId, body)
                      : ctx.collaborationStore.updateBudget(runId, body) }
                  : action === "approval"
                    ? { run: ctx.collaborationRuntime
                        ? await ctx.collaborationRuntime.updateSupervisorApproval(runId, body)
                        : ctx.collaborationStore.updateSupervisorApproval(runId, body) }
                  : ctx.collaborationCoordinator.receive(runId, body);
        return sendOk(res, result);
      } catch (error) {
        return sendError(res, 409, error.message || "collaboration action rejected", {
          reason: error.code || "collaboration_action_rejected",
        });
      }
    }
    if (req.method === "GET" && pathname === "/agent/catalog/status") {
      if (!ctx.agentCatalog) return sendError(res, 503, "agent catalog unavailable");
      return sendOk(res, { catalog: ctx.agentCatalog.status() });
    }
    if (req.method === "GET" && pathname === "/agent/catalog/conversations") {
      if (!ctx.agentCatalog) return sendError(res, 503, "agent catalog unavailable");
      await ctx.agentCatalog.refreshMissingNativeTitles?.();
      const pageSize = url.searchParams.get("page_size");
      const view = url.searchParams.get("view");
      if (pageSize || view === "history" || view === "archived") {
        return sendOk(res, ctx.agentCatalog.listConversationPage({
          collection: view || "history",
          search: url.searchParams.get("search") || "",
          agent: url.searchParams.get("agent") || "",
          deviceId: url.searchParams.get("device_id") || "",
          workspaceId: url.searchParams.get("workspace_id") || "",
          page: url.searchParams.get("page"),
          pageSize,
          autoArchiveDays: url.searchParams.get("auto_archive_days"),
          includeCollaboration: false,
        }));
      }
      return sendOk(res, {
        conversations: ctx.agentCatalog.listConversations({
          search: url.searchParams.get("search") || "",
          agent: url.searchParams.get("agent") || "",
          deviceId: url.searchParams.get("device_id") || "",
          workspaceId: url.searchParams.get("workspace_id") || "",
          status: url.searchParams.get("status") || "",
          limit: url.searchParams.get("limit"),
          offset: url.searchParams.get("offset"),
          includeArchived: url.searchParams.get("archived") === "true",
          includeCollaboration: false,
        }),
      });
    }
    const catalogArchiveMatch = pathname.match(
      /^\/agent\/catalog\/conversations\/([^/]+)\/(archive|restore)$/,
    );
    if (req.method === "POST" && catalogArchiveMatch) {
      if (!ctx.agentCatalog) return sendError(res, 503, "agent catalog unavailable");
      const conversationId = decodeURIComponent(catalogArchiveMatch[1]);
      if (ctx.agentCatalog.isCollaborationConversation?.(conversationId)) {
        return sendError(res, 409, "Use the collaboration session to manage this Agent.", {
          reason: "collaboration_session_only",
        });
      }
      const conversation = ctx.agentCatalog.setConversationArchived(
        conversationId,
        catalogArchiveMatch[2] === "archive",
      );
      if (!conversation) return sendError(res, 404, "agent conversation not found");
      return sendOk(res, { conversation });
    }
    const catalogRenameMatch = pathname.match(
      /^\/agent\/catalog\/conversations\/([^/]+)\/rename$/,
    );
    if (req.method === "PUT" && catalogRenameMatch) {
      if (!ctx.agentCatalog) return sendError(res, 503, "agent catalog unavailable");
      const body = await readJsonBody(req).catch((err) => ({ __error: err.message }));
      if (body.__error) return sendError(res, 400, body.__error);
      const conversationId = decodeURIComponent(catalogRenameMatch[1]);
      if (ctx.agentCatalog.isCollaborationConversation?.(conversationId)) {
        return sendError(res, 409, "Use the collaboration session to manage this Agent.", {
          reason: "collaboration_session_only",
        });
      }
      const row = ctx.agentCatalog.nativeTitleRowById?.(conversationId);
      if (!row) return sendError(res, 404, "agent conversation not found");
      const title = typeof body.title === "string" ? body.title.trim() : "";
      if (!title || title.length > 191) return sendError(res, 400, "invalid title");
      const conversation = ctx.agentCatalog.renameConversation(conversationId, title);
      if (!conversation) return sendError(res, 404, "agent conversation not found");
      // Direct-only installations may never connect to an account relay.
      if (!row.title_revision && row.native_session_id && row.agent_type !== "agy") {
        await renameNativeTitle(row, title);
      }
      return sendOk(res, { conversation });
    }
    if (req.method === "GET" && pathname === "/agent/catalog/workspaces") {
      if (!ctx.agentCatalog) return sendError(res, 503, "agent catalog unavailable");
      const deviceId = url.searchParams.get("device_id") || ctx.deviceId || "";
      return sendOk(res, {
        workspaces: ctx.agentCatalog.listWorkspaces({
          search: url.searchParams.get("search") || "",
          deviceId,
          limit: url.searchParams.get("limit"),
        }).map((workspace) => ({
          ...workspace,
          unattended_execution: assessRegisteredWorkspaceForUnattended(workspace, {
            catalog: ctx.agentCatalog,
            deviceId: deviceId || workspace.device_id || "",
          }),
        })),
        launchCapabilities: await ctx.managedAgentSupervisor?.launchCapabilities?.(),
      });
    }
    if (req.method === "GET" && pathname === "/agent/catalog/workspaces/browse") {
      if (!ctx.agentCatalog) return sendError(res, 503, "agent catalog unavailable");
      try {
        const page = await browseAgentWorkspaces({
          path: url.searchParams.get("path") || "",
          query: url.searchParams.get("query") || "",
          limit: url.searchParams.get("limit"),
          catalog: ctx.agentCatalog,
          deviceId: ctx.deviceId,
        });
        return sendOk(res, page);
      } catch (error) {
        return sendError(res, 400, error.message || "workspace browse failed", {
          reason: error.code || "workspace_browse_failed",
        });
      }
    }
    if (req.method === "POST" && pathname === "/agent/catalog/workspaces/trust") {
      if (!ctx.agentCatalog) return sendError(res, 503, "agent catalog unavailable");
      const body = await readJsonBody(req).catch((err) => ({ __error: err.message }));
      if (body.__error) return sendError(res, 400, body.__error);
      try {
        const workspace = ctx.agentCatalog.trustWorkspace(body.path, {
          deviceId: ctx.deviceId,
        });
        return sendOk(res, {
          workspace: {
            ...workspace,
            unattended_execution: assessRegisteredWorkspaceForUnattended(workspace, {
              catalog: ctx.agentCatalog,
              deviceId: ctx.deviceId,
            }),
          },
        });
      } catch (error) {
        return sendError(res, 400, error.message || "workspace trust failed", {
          reason: error.code || "workspace_trust_failed",
        });
      }
    }
    if (req.method === "POST" && pathname === "/agent/catalog/workspaces/authorize") {
      if (!LOOPBACK_ADDRESSES.has(String(req.socket.remoteAddress || "").toLowerCase())) {
        return sendError(res, 403, "workspace authorization requires loopback", {
          reason: "workspace_authorization_loopback_required",
        });
      }
      if (!ctx.agentCatalog) return sendError(res, 503, "agent catalog unavailable");
      const body = await readJsonBody(req).catch((err) => ({ __error: err.message }));
      if (body.__error) return sendError(res, 400, body.__error);
      try {
        const workspace = await ctx.agentCatalog.authorizeWorkspaceForUnattended(body.path, {
          deviceId: ctx.deviceId,
        });
        return sendOk(res, {
          workspace: {
            ...workspace,
            unattended_execution: assessRegisteredWorkspaceForUnattended(workspace, {
              catalog: ctx.agentCatalog,
              deviceId: ctx.deviceId,
            }),
          },
        });
      } catch (error) {
        return sendError(res, 400, error.message || "workspace authorization failed", {
          reason: error.code || "workspace_authorization_failed",
          reasonCategory: error.reasonCategory || error.readiness?.reason_category || undefined,
          osSettingsHint: error.osSettingsHint || error.readiness?.os_settings_hint || undefined,
        });
      }
    }
    if (req.method === "POST" && pathname === "/agent/local/launch") {
      if (!ctx.managedAgentSupervisor) {
        return sendError(res, 503, "managed Agent launcher unavailable");
      }
      const body = await readJsonBody(req).catch((err) => ({ __error: err.message }));
      if (body.__error) return sendError(res, 400, body.__error);
      try {
        validateIncomingAttachmentRefs(body.initialAttachments, { allowOss: false });
        const result = await ctx.managedAgentSupervisor.start(body);
        return sendOk(res, { launch: result });
      } catch (error) {
        return sendError(
          res,
          ["WORKSPACE_NOT_FOUND", "WORKSPACE_NOT_TRUSTED", "CONVERSATION_ALREADY_ACTIVE"].includes(error.code)
            ? 409
            : 400,
          error.message || "Agent launch failed",
          { reason: error.code || "launch_failed" },
        );
      }
    }
    const catalogConversationMatch = pathname.match(
      /^\/agent\/catalog\/conversations\/([^/]+)$/,
    );
    if (req.method === "DELETE" && catalogConversationMatch) {
      if (!ctx.agentCatalog) return sendError(res, 503, "agent catalog unavailable");
      const conversationId = decodeURIComponent(catalogConversationMatch[1]);
      try {
        const result = deleteLocalAgentConversation(ctx.agentCatalog, conversationId);
        ctx.syncAgentDeletions?.().catch(() => {});
        return sendOk(res, result);
      } catch (error) {
        const status = { invalid_conversation_id: 400, agent_conversation_not_found: 404,
          agent_conversation_active: 409 }[error.code] || 503;
        return sendError(res, status, status === 503 ? "Device cleanup pending" : error.message,
          { reason: status === 503 ? "agent_local_cleanup_pending" : error.code });
      }
    }
    if (req.method === "GET" && catalogConversationMatch) {
      if (!ctx.agentCatalog) return sendError(res, 503, "agent catalog unavailable");
      const conversationId = decodeURIComponent(catalogConversationMatch[1]);
      if (ctx.agentCatalog.isCollaborationConversation?.(conversationId)) {
        return sendError(res, 404, "agent conversation not found");
      }
      const conversation = ctx.agentCatalog.getConversation(conversationId);
      if (!conversation) return sendError(res, 404, "agent conversation not found");
      // The lookup accepts a session ID as well as a conversation ID. Check
      // the resolved identity too, so the alias cannot bypass the worker guard.
      if (ctx.agentCatalog.isCollaborationConversation?.(conversation.conversation_id)) {
        return sendError(res, 404, "agent conversation not found");
      }
      return sendOk(res, { conversation });
    }
    if (pathname === "/agent/local/settings/detail") {
      if (req.method === "GET") {
        const config = readConfig();
        return sendOk(res, {
          profile: agentDetailDefaultFromConfig(config),
          available_profiles: AGENT_DETAIL_PROFILES,
        });
      }
      if (req.method === "PUT") {
        const body = await readJsonBody(req).catch((err) => ({ __error: err.message }));
        if (body.__error) return sendError(res, 400, body.__error);
        try {
          const next = setAgentDetailDefault(readConfig(), body.profile);
          writeConfig(next);
          return sendOk(res, {
            profile: agentDetailDefaultFromConfig(next),
            available_profiles: AGENT_DETAIL_PROFILES,
          });
        } catch (error) {
          return sendError(res, 400, error.message || "invalid agent detail profile");
        }
      }
      return sendError(res, 405, `method ${req.method} not allowed`);
    }
    if (req.method === "POST" && pathname === "/agent/local/subagents") {
      try {
        const payload = await readJsonBody(req);
        return sendOk(res, await nativeSubagentOperation(ctx.externalAgentRegistry, payload));
      } catch (error) { return sendError(res, 400, error.message || "Subagent unavailable"); }
    }
    if (req.method === "GET" && pathname === "/agent/local/events") {
      const sessionId = url.searchParams.get("sessionId");
      const after = url.searchParams.get("after");
      return sendOk(res, ctx.externalAgentRegistry.eventsAfter(
        after,
        {
          sessionIds: sessionId ? [sessionId] : null,
          limit: sessionId && after == null ? url.searchParams.get("limit") : null,
          includeCollaboration: false,
        },
      ));
    }
    if (req.method === "POST" && pathname === "/agent/local/sessions/register") {
      const body = await readJsonBody(req).catch((err) => ({ __error: err.message }));
      if (body.__error) return sendError(res, 400, body.__error);
      return sendOk(res, { session: ctx.externalAgentRegistry.register(body) });
    }

    const localInquiryMatch = pathname.match(
      /^\/agent\/local\/sessions\/([^/]+)\/inquiries\/(approval|change)\/query$/,
    );
    if (localInquiryMatch) {
      if (req.method !== "POST") {
        return sendError(res, 405, `method ${req.method} not allowed`);
      }
      const sessionId = decodeURIComponent(localInquiryMatch[1]);
      if (ctx.externalAgentRegistry.isCollaborationSession(sessionId)) {
        return sendError(res, 409, "Use the collaboration session to access this Agent.", {
          reason: "collaboration_session_only",
        });
      }
      const domain = localInquiryMatch[2];
      const body = await readJsonBody(req).catch((err) => ({ __error: err.message }));
      if (body.__error) return sendError(res, 400, body.__error);
      try {
        let queryPlan = null;
        try {
          queryPlan = await new AiAuditQueryPlanner({
            stateDir: ctx.stateDir || getStateDir(),
            onTelemetry: (fact, context) => ctx.sessionManager?.enqueueAiTelemetryFact?.(fact, context),
          }).plan({
            queryId: body.query_id,
            domain,
            query: body.query,
            telemetryContext: {
              runId: body.runId || body.run_id,
              sessionId,
            },
          });
        } catch {}
        const evidenceBundle = buildAuditEvidenceBundle({
          auditStore: ctx.auditStore,
          sessionId,
          request: { ...body, domain, query_plan: queryPlan },
        });
        ctx.sessionManager?.enqueueAiTelemetryFact?.({
          type: "audit.evidence.answered",
          provider: "originrouter",
          payload: {
            success: true,
            task_kind: "evidence_qa",
            evidence_ref_count: evidenceBundle.evidence?.length || 0,
            status: evidenceBundle.abstained ? "abstained" : "answered",
            metadata: { mode: domain },
          },
        }, {
          runId: body.runId || body.run_id,
          sessionId,
          idempotencyKey: `ai:${body.runId || body.run_id}:${sessionId}:audit.evidence.answered:${body.query_id || "unknown"}`,
        });
        return sendOk(res, { evidence_bundle: evidenceBundle });
      } catch (error) {
        return sendError(res, 400, error.message || "invalid inquiry request", {
          reason: error.code || "invalid_inquiry_request",
        });
      }
    }

    if (req.method === "GET" && pathname === "/agent/local/usage/device") {
      if (!ctx.usageIndexer) return sendError(res, 404, "Device usage unavailable");
      try {
        const filters = Object.fromEntries(["days", "agent", "origin"]
          .filter((key) => url.searchParams.has(key)).map((key) => [key, url.searchParams.get(key)]));
        return sendOk(res, ctx.usageIndexer.deviceUsage(filters));
      } catch (error) {
        if (error.statusCode === 400) return sendError(res, 400, "Invalid usage filter");
        return sendError(res, 500, "Device usage unavailable");
      }
    }

    if (pathname.startsWith("/agent/local/extensions/") && ctx.extensionService) {
      try {
        const target = extensionHttpAction(req.method, pathname);
        if (!target) return sendError(res, 404, "Extension operation unavailable");
        const query = Object.fromEntries(url.searchParams);
        const body = req.method === "GET" ? {} : await readJsonBody(req).catch(() => null);
        if (!body) return sendError(res, 400, "Invalid extension request");
        const result = await ctx.extensionService.handle(target.action, {
          ...query, ...body,
          ...(target.name == null ? {} : { name: target.name }),
          ...(target.id == null ? {} : { id: target.id }),
        });
        return sendOk(res, result);
      } catch (error) {
        return sendError(res, error.statusCode || 500, "Extension operation failed", {
          reason: error.statusCode ? error.code : "extension_operation_failed",
        });
      }
    }
    if (pathname === "/agent/local/injections" && ctx.injectionService) {
      try {
        if (req.method === "GET") return sendOk(res, await ctx.injectionService.get());
        if (req.method === "PUT") {
          const body = await readJsonBody(req).catch(() => null);
          return sendOk(res, await ctx.injectionService.set(body?.config));
        }
        return sendError(res, 405, "Method not allowed");
      } catch (error) {
        return sendError(res, error.statusCode || 500, "Injection configuration unavailable", { reason: error.code });
      }
    }
    const tunnelPath = pathname.match(/^\/ports\/forward\/([a-fA-F0-9-]{36})$/);
    const maintenancePath = tunnelPath && req.method === "DELETE" ? "/ports/forward" : pathname;
    const maintenance = Object.entries(deviceMaintenanceOperations).filter(([, operation]) => operation.path === maintenancePath);
    if (maintenance.length) {
      const match = maintenance.find(([, operation]) => req.method === operation.method);
      if (!match) return sendError(res, 405, "Method not allowed");
      const [type] = match;
      if (!LOOPBACK_ADDRESSES.has(String(req.socket.remoteAddress || "").toLowerCase())) {
        return sendError(res, 403, "Device maintenance requires loopback or E2EE", { reason: "device_maintenance_e2ee_required" });
      }
      if (!ctx.deviceMaintenance) return sendError(res, 404, "Device maintenance unavailable", { reason: "unsupported" });
      try {
        const query = Object.fromEntries(url.searchParams);
        const body = req.method === "GET" ? query : { ...query, ...await readJsonBody(req) };
        if (tunnelPath) body.tunnel_id = tunnelPath[1];
        return sendOk(res, await ctx.deviceMaintenance(type, body));
      } catch (error) {
        return sendError(res, error.statusCode || (error instanceof SyntaxError ? 400 : 500),
          "Device maintenance request failed", { reason: error.code || "device_maintenance_unavailable" });
      }
    }
    if (pathname === "/agent/local/rewind/settings" && ctx.rewindSettingsService) {
      try {
        if (req.method === "GET") return sendOk(res, await ctx.rewindSettingsService.get());
        if (req.method === "PUT") {
          const body = await readJsonBody(req).catch(() => null);
          if (body?.sessionId && typeof body?.sessionEnabled === "boolean") {
            ctx.rewindSettingsService.setSessionOverride(body.sessionId, body.sessionEnabled);
            return sendOk(res, await ctx.rewindSettingsService.get());
          }
          return sendOk(res, await ctx.rewindSettingsService.set(body?.config));
        }
        return sendError(res, 405, "Method not allowed");
      } catch (error) {
        return sendError(res, error.statusCode || 500, "Rewind settings unavailable", { reason: error.code });
      }
    }
    const rewindSessionMatch = pathname.match(/^\/agent\/local\/sessions\/([^/]+)\/rewind\/(status|preview|execute|redo)$/);
    if (rewindSessionMatch && ctx.fileHistoryStore) {
      const sessionId = decodeURIComponent(rewindSessionMatch[1]);
      const op = rewindSessionMatch[2];
      try {
        if (op === "status" && req.method === "GET") {
          return sendOk(res, ctx.fileHistoryStore.getStatus(sessionId));
        }
        if (req.method !== "POST") return sendError(res, 405, "Method not allowed");
        const body = await readJsonBody(req).catch(() => ({}));
        const conversationFile = resolveSessionConversationFile(ctx, sessionId);
        const engine = sessionEngineFor(ctx, sessionId);
        if (op === "preview") {
          return sendOk(res, ctx.fileHistoryStore.previewRewind({
            sessionId,
            targetTurnId: body?.targetTurnId,
            workspace: body?.workspace || "",
            actor: "owner",
            conversationFile: conversationFile
              || (["claude", "codex"].includes(engine) ? "" : undefined),
          }));
        }
        const stopLiveSession = ctx.externalAgentRegistry?.has?.(sessionId)
          ? () => ctx.externalAgentRegistry.stopSession(sessionId)
          : null;
        if (op === "execute") {
          return sendOk(res, await ctx.fileHistoryStore.executeRewind({
            sessionId,
            targetTurnId: body?.targetTurnId,
            mode: body?.mode || "code_and_chat",
            workspace: body?.workspace || "",
            conflictResolutions: body?.conflictResolutions || {},
            // Always the CLI-resolved, whitelisted transcript; a path from
            // the caller is never trusted.
            conversationFile: conversationFile || null,
            stopLiveSession,
            actor: "owner",
          }));
        }
        if (op === "redo") {
          return sendOk(res, await ctx.fileHistoryStore.executeRedo({
            sessionId,
            anchorId: body?.anchorId,
            stopLiveSession,
            actor: "owner",
          }));
        }
      } catch (error) {
        return sendError(res, error.statusCode || 500, error.message || "Rewind operation failed", {
          reason: error.code || "rewind_operation_failed",
          ...(error.blockers ? { blockers: error.blockers } : {}),
          ...(error.conflicts ? { conflicts: error.conflicts } : {}),
        });
      }
    }
    if (pathname === "/agent/local/team/fingerprint" && req.method === "POST") {
      try {
        const body = await readJsonBody(req).catch(() => ({}));
        const cwd = String(body?.cwd || "").trim();
        if (!cwd || !existsSync(cwd) || !statSync(cwd).isDirectory()) {
          return sendError(res, 400, "Valid existing directory cwd is required");
        }
        return sendOk(res, computeRepoFingerprint(cwd));
      } catch (error) {
        return sendError(res, 400, "Failed to compute repo fingerprint", { reason: error.message });
      }
    }
    if (pathname === "/agent/local/team/radar/settings" && ctx.repoRadarCoordinator) {
      if (req.method === "GET") {
        return sendOk(res, {
          mode: ctx.repoRadarCoordinator.mode,
          stealth: ctx.repoRadarCoordinator.stealth,
        });
      }
      if (req.method === "PUT") {
        try {
          const body = await readJsonBody(req).catch(() => ({}));
          if (typeof body?.mode === "string") ctx.repoRadarCoordinator.setMode(body.mode);
          if (typeof body?.stealth === "boolean") ctx.repoRadarCoordinator.setStealth(body.stealth);
          return sendOk(res, {
            mode: ctx.repoRadarCoordinator.mode,
            stealth: ctx.repoRadarCoordinator.stealth,
          });
        } catch (error) {
          return sendError(res, 400, error.message || "Invalid radar settings");
        }
      }
      return sendError(res, 405, "Method not allowed");
    }
    if (pathname === "/agent/local/team/radar/peers" && req.method === "GET" && ctx.repoRadarCoordinator) {
      const fp = url.searchParams.get("repoFingerprint") || "";
      return sendOk(res, { peers: ctx.repoRadarCoordinator.listActivePeers(fp) });
    }
    const teamRoute = pathname.match(
      /^\/agent\/local\/team\/(forks\/(?:export|import)|shared-kit\/sync|grants\/(?:issue|revoke))$/,
    );
    if (teamRoute) {
      if (req.method !== "POST") return sendError(res, 405, "Method not allowed");
      if (!ctx.teamRuntimeService) {
        return sendError(res, 503, "Team runtime is unavailable on this device", { reason: "team_runtime_unavailable" });
      }
      const body = await readJsonBody(req).catch(() => null);
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return sendError(res, 400, "Invalid request body", { reason: "invalid_request_body" });
      }
      const action = teamRoute[1];
      try {
        let data;
        if (action === "forks/export") data = await ctx.teamRuntimeService.exportFork(body);
        else if (action === "forks/import") data = await ctx.teamRuntimeService.importFork(body);
        else if (action === "shared-kit/sync") data = await ctx.teamRuntimeService.syncSharedKit(body);
        else if (action === "grants/issue") data = await ctx.teamRuntimeService.issueGrant(body);
        else data = await ctx.teamRuntimeService.revokeGrant(body);
        return sendOk(res, data);
      } catch (error) {
        const status = Number(error?.statusCode) || 500;
        const reason = error?.code || "team_operation_failed";
        if (status === 404 && reason === "unsupported") {
          return sendError(res, 404, "Current CLI version does not support this operation", { reason: "unsupported" });
        }
        return sendError(res, status, error?.message || "Team operation failed", { reason });
      }
    }
    if (pathname === "/agent/local/context/file") {
      if (req.method !== "GET") return sendError(res, 403, "Context files are read-only");
      try {
        return sendOk(res, await readContextFile({
          path: url.searchParams.get("path"), workspacePath: url.searchParams.get("workspacePath"),
          catalog: ctx.agentCatalog, deviceId: ctx.deviceId, stateDir: ctx.stateDir,
        }));
      } catch (error) {
        return sendError(res, error?.statusCode || 500, "Context file unavailable", {
          reason: sessionContextErrorReason(error),
        });
      }
    }
    if (req.method === "POST" && pathname === "/agent/local/context/wire-snapshot") {
      if (!LOOPBACK_ADDRESSES.has(String(req.socket.remoteAddress || "").toLowerCase())) {
        return sendError(res, 403, "Context snapshots require loopback");
      }
      const body = await readJsonBody(req).catch(() => null);
      if (!body || !ctx.externalAgentRegistry?.has(body.sessionId) ||
          !saveProxySnapshot(body.sessionId, body.summary)) {
        return sendError(res, 400, "Invalid context snapshot");
      }
      return sendOk(res, {});
    }

    const localAgentMatch = pathname.match(
      /^\/agent\/local\/sessions\/([^/]+)\/(update|unregister|events|observation|commands|snapshot|history|audit|message|command|interrupt|stop|interaction|mode|model|effort|autonomy|usage|context)$/,
    );
    if (localAgentMatch) {
      const sessionId = decodeURIComponent(localAgentMatch[1]);
      const action = localAgentMatch[2];
      if (ctx.agentCatalog?.isDeletedIdentity?.({ sessionId })) {
        return sendError(res, 410, "Agent conversation was deleted", { reason: "agent_conversation_deleted" });
      }
      // Workers expose their context through the authenticated read-only API.
      // The collaboration coordinator remains the sole controller.
      const contextRead = req.method === "GET" && action === "context";
      if (
        !contextRead
        && !["update", "unregister", "events", "commands"].includes(action)
        && ctx.externalAgentRegistry.isCollaborationSession(sessionId)
      ) {
        return sendError(res, 409, "Use the collaboration session to access this Agent.", {
          reason: "collaboration_session_only",
        });
      }
      try {
        if (contextRead) {
          try {
            const data = await buildSessionContextManifest(ctx.externalAgentRegistry, sessionId, { deviceId: ctx.deviceId, stateDir: ctx.stateDir });
            return sendOk(res, data);
          } catch (error) {
            return sendError(res, error?.statusCode || 500, "Session context unavailable", {
              reason: sessionContextErrorReason(error),
            });
          }
        }
        if (req.method === "GET" && action === "usage") {
          if (!ctx.usageIndexer) {
            return sendError(res, 501, "Session usage unsupported", { reason: "usage_unsupported" });
          }
          let usage;
          try {
            usage = await ctx.usageIndexer.sessionUsage(sessionId, url.searchParams.get("agent"));
          } catch {
            return sendError(res, 500, "Session usage could not be read", { reason: "usage_error" });
          }
          return usage ? sendOk(res, usage)
            : sendError(res, 404, "Session usage unavailable", { reason: "usage_unavailable" });
        }
        if (req.method === "GET" && action === "snapshot") {
          return sendOk(res, ctx.externalAgentRegistry.controlSnapshot(sessionId));
        }
        if (req.method === "GET" && action === "commands") {
          return sendOk(
            res,
            ctx.externalAgentRegistry.commandsAfter(
              sessionId,
              url.searchParams.get("after"),
            ),
          );
        }
        if (req.method === "GET" && action === "history") {
          const query = url.searchParams;
          const after = query.get("after")?.trim();
          const aroundIndex = query.get("aroundIndex")?.trim();
          return sendOk(
            res,
            ctx.externalAgentRegistry.history(sessionId, {
              beforeCursor: query.get("before"),
              afterCursor: after || null,
              limit: query.get("limit"),
              historyVersion: Number(query.get("historyVersion")),
              ensureDialogue: query.get("ensureDialogue") === "true",
              outline: ["1", "true"].includes(query.get("outline")) ? {
                offset: Number(query.get("outlineOffset")) || 0,
                limit: Number(query.get("outlineLimit")) || 250,
              } : null,
              aroundMessageId: query.get("aroundMessageId"),
              aroundIndex: aroundIndex ? Number(aroundIndex) : null,
              body: query.has("bodyMessageId") ? {
                messageId: query.get("bodyMessageId"),
                sha256: query.get("bodySha256"), offset: Number(query.get("bodyOffset")),
              } : null,
              localAttachments: true,
            }),
          );
        }
        if (req.method === "GET" && action === "audit") {
          return sendOk(
            res,
            ctx.auditStore.list(sessionId, {
              category: url.searchParams.get("category") || "",
              beforeCursor: url.searchParams.get("before"),
              limit: url.searchParams.get("limit"),
            }),
          );
        }
        if (req.method !== "POST") {
          return sendError(res, 405, `method ${req.method} not allowed`);
        }
        const body = await readJsonBody(req).catch((err) => ({ __error: err.message }));
        if (body.__error) return sendError(res, 400, body.__error);
        if (action === "update") {
          return sendOk(res, { session: ctx.externalAgentRegistry.update(sessionId, body) });
        }
        if (action === "unregister") {
          ctx.externalAgentRegistry.unregister(sessionId, body);
          return sendOk(res, { sessionId, status: body.status || "stopped" });
        }
        if (action === "observation") {
          // Streaming output is transient supervisor input. It is not added to
          // session history, audit logs, account relay or the reconnect outbox.
          const turnId = typeof body.turnId === "string" ? body.turnId : "";
          const chunk = typeof body.text === "string" ? body.text : "";
          if (!turnId || turnId.length > 191 || !chunk || chunk.length > 4096) {
            return sendError(res, 400, "invalid output observation");
          }
          if (body.sequence != null && (!Number.isSafeInteger(body.sequence) || body.sequence < 1)) {
            return sendError(res, 400, "invalid output observation sequence");
          }
          ctx.externalAgentRegistry.requireActive(sessionId);
          ctx.externalAgentRegistry.noteWrapperContact(sessionId);
          ctx.externalAgentRegistry.notify("observation", sessionId, { turnId, text: chunk,
            ...(body.sequence == null ? {} : {sequence:body.sequence}) });
          return sendOk(res, { accepted: true });
        }
        if (action === "events") {
          if (["agent.subagent.input.result", "agent.subagent.inspect.result"].includes(body.event?.type)) {
            ctx.externalAgentRegistry.appendEvent(sessionId, body.event);
            return sendOk(res, { accepted: true });
          }
          if (body.event?.type === "user.text" && body.event.origin === "supervisor"
            && /^local-message-supervisor_[0-9a-f-]{36}$/i.test(String(body.event.eventId || ""))
            && typeof body.event.text === "string" && body.event.text.length <= 8192) {
            const messageId = body.event.eventId.slice("local-message-".length);
            try {
              const queued = ctx.externalAgentRegistry.commandsAfter(sessionId, 0).commands.find((command) =>
                command.type === "agent.message" && command.origin === "supervisor" && command.messageId === messageId
                && String(command.message || "").trim() === body.event.text.trim());
              if (queued) ctx.runtimeTaskStore?.appendLog({type:"agent.supervisor.receipt", sessionId, messageId,
                  messageDigest:createHash("sha256").update(body.event.text.trim()).digest("hex"),
                  createdAt:new Date().toISOString()});
            } catch (error) { console.error(`[runtime-supervisor] receipt: ${error.code || error.message}`); }
          }
          if (body.event?.type === "agent.device_tool.approval_result") {
            const event = body.event;
            if (!/^dta_[0-9a-f-]{36}$/i.test(String(event.requestId || "")) || typeof event.accepted !== "boolean") return sendError(res, 400, "invalid device tool approval result");
            ctx.externalAgentRegistry.requireActive(sessionId);
            ctx.externalAgentRegistry.noteWrapperContact(sessionId);
            ctx.externalAgentRegistry.notify("device_tool_approval_result", sessionId, event);
            return sendOk(res, {accepted:true});
          }
          if (body.event?.type === "agent.recovery.interrupt_result") {
            const event = body.event;
            if (typeof event.requestId !== "string" || !event.requestId || event.requestId.length > 96
              || typeof event.turnId !== "string" || !event.turnId || event.turnId.length > 191
              || typeof event.accepted !== "boolean") {
              return sendError(res, 400, "invalid interrupt result");
            }
            ctx.externalAgentRegistry.requireActive(sessionId);
            ctx.externalAgentRegistry.noteWrapperContact(sessionId);
            ctx.externalAgentRegistry.notify("recovery_result", sessionId, event);
            return sendOk(res, { accepted: true });
          }
          const sequence = ctx.externalAgentRegistry.appendEvent(sessionId, body.event || {});
          let session = { sessionId };
          try { session = ctx.externalAgentRegistry.require(sessionId); } catch {}
          ctx.auditStore?.appendEvent({
            sessionId,
            cwd: session.cwd || session.workspace || "",
            agent: session.agent || session.agentType || "",
            runtime: session.runtime || "",
            title: session.title || "",
            runId: session.run_id || session.runId || "",
          }, body.event || {});
          return sendOk(res, { sessionId, sequence });
        }
        if (action === "message") {
          const message = String(body.message || "").trim();
          const attachments = validateIncomingAttachmentRefs(body.attachments, { allowOss: false });
          if ((!message && !body.content?.length && !attachments.length) || message.length > 8192) return sendError(res, 400, "invalid agent message");
          if (body.content?.length && !agyPromptContent(message, body.content, { image: true, embeddedContext: true })) {
            return sendError(res, 400, 'unsupported agent content');
          }
          const command = ctx.externalAgentRegistry.enqueueCommand(sessionId, {
            type: "agent.message",
            sessionId,
            message,
            messageId: body.messageId,
            ...(body.content?.length ? { content: body.content } : {}),
            ...(attachments.length ? { attachments } : {}),
          });
          return sendOk(res, {
            session_id: sessionId,
            accepted: true,
            request_id: command.commandId,
          });
        }
        if (action === "command") {
          // A slash command (or a side-conversation message/close) as the App
          // composes it. The payload is passed through: the runtime that owns
          // the session validates it against the menu it published — the
          // daemon does not second-guess the agents' command tables.
          const requestId = String(body.requestId || "").slice(0, 128);
          const command = ctx.externalAgentRegistry.enqueueCommand(sessionId, {
            type: "agent.command",
            sessionId,
            command: body.command,
            requestId: requestId || undefined,
          });
          return sendOk(res, {
            session_id: sessionId,
            accepted: true,
            request_id: requestId || command.commandId,
          });
        }
        if (action === "interrupt") {
          ctx.externalAgentRegistry.enqueueCommand(sessionId, {
            type: "terminal.interrupt",
            sessionId,
          });
          return sendOk(res, { session_id: sessionId, action, accepted: true });
        }
        if (action === "stop") {
          ctx.externalAgentRegistry.enqueueCommand(sessionId, {
            type: "session.stop",
            sessionId,
          });
          return sendOk(res, { session_id: sessionId, action, accepted: true });
        }
        if (action === "interaction") {
          const command = ctx.externalAgentRegistry.enqueueCommand(sessionId, {
            ...body,
            type: "agent.interaction.resolve",
            sessionId,
          });
          return sendOk(res, {
            session_id: sessionId,
            accepted: true,
            request_id: command.commandId,
          });
        }
        if (action === "mode") {
          const mode = String(body.mode || "").trim();
          if (!mode || mode.length > 32) return sendError(res, 400, "invalid agent mode");
          const command = ctx.externalAgentRegistry.enqueueCommand(sessionId, {
            type: "agent.mode.set",
            sessionId,
            mode,
            requestId: body.requestId,
          });
          return sendOk(res, {
            session_id: sessionId,
            accepted: true,
            request_id: command.commandId,
          });
        }
        if (action === "model") {
          // An empty model clears the override and returns the session to the
          // device route. The runtime validates the target against the
          // provider catalog and answers with an agent.model.status event.
          const model = String(body.model || "").trim();
          const provider = String(body.provider || "").trim();
          if (model.length > 191 || provider.length > 191) {
            return sendError(res, 400, "invalid agent model");
          }
          const command = ctx.externalAgentRegistry.enqueueCommand(sessionId, {
            type: "agent.model.set",
            sessionId,
            model,
            provider,
            requestId: body.requestId,
          });
          return sendOk(res, {
            session_id: sessionId,
            accepted: true,
            request_id: command.commandId,
          });
        }
        if (action === "effort") {
          // The runtime owns the vocabulary: it answers with an
          // agent.effort.status event carrying the levels it can actually
          // run. The daemon only checks the shape of what the App sent.
          const effort = String(body.effort || "").trim().toLowerCase();
          if (!effort || effort.length > 32) {
            return sendError(res, 400, "invalid agent effort");
          }
          const command = ctx.externalAgentRegistry.enqueueCommand(sessionId, {
            type: "agent.effort.set",
            sessionId,
            effort,
            requestId: body.requestId,
          });
          return sendOk(res, {
            session_id: sessionId,
            accepted: true,
            request_id: command.commandId,
          });
        }
        if (action === "autonomy") {
          const profile = String(body.profile || "").trim();
          if (!['manual', 'guarded', 'ai_review', 'unrestricted', 'custom'].includes(profile)) {
            return sendError(res, 400, "invalid agent autonomy profile");
          }
          const rawScopes = Array.isArray(body.allowedScopes)
            ? body.allowedScopes
            : Array.isArray(body.allowed_scopes)
              ? body.allowed_scopes
              : [];
          const knownScopes = new Set(AGENT_AUTONOMY_SCOPES.map((item) => item.id));
          if (rawScopes.some((scope) => !knownScopes.has(String(scope || "")))) {
            return sendError(res, 400, "invalid agent autonomy scope");
          }
          const allowedScopes = profile === "custom"
            ? normalizeAutonomyScopes(rawScopes)
            : [];
          let approvalPolicy = null;
          let aiReviewPolicy = null;
          if (profile === "custom") {
            const bundle = body.policyBundle || body.policy_bundle;
            const policyId = String(body.policyId || body.policy_id || "").trim();
            approvalPolicy = bundle
              ? deployApprovalPolicyBundle(bundle, { stateDir: getStateDir() })
              : policyId
                ? readApprovalPolicy(policyId, { stateDir: getStateDir() })
                : null;
            const expectedRevision = String(
              body.policyRevision || body.policy_revision || "",
            ).replace(/^sha256:/, "").trim();
            if (approvalPolicy && expectedRevision && approvalPolicy.revision !== expectedRevision) {
              return sendError(res, 409, "approval policy revision is not installed on this device");
            }
          }
          if (profile === "ai_review") {
            aiReviewPolicy = aiReviewPolicyFromPayload(body, { required: true });
          }
          const command = ctx.externalAgentRegistry.enqueueCommand(sessionId, {
            type: "agent.autonomy.set",
            sessionId,
            profile,
            allowedScopes: approvalPolicy ? [] : allowedScopes,
            ...(approvalPolicy
              ? {
                  policyId: approvalPolicy.policy.id,
                  policyRevision: approvalPolicy.revision,
                }
              : {}),
            ...(aiReviewPolicy ? { aiReviewPolicy } : {}),
            requestId: body.requestId,
          });
          return sendOk(res, {
            session_id: sessionId,
            accepted: true,
            request_id: command.commandId,
          });
        }
      } catch (error) {
        const notFound = error?.code === "SESSION_NOT_FOUND";
        // The App tells "not registered yet" from every other 404 by this
        // reason, and waits for the wrapper instead of failing the read.
        return sendError(res, notFound ? 404 : 409, error.message || "local agent request failed", {
          reason: notFound ? "session_not_registered" : undefined,
        });
      }
    }

    // /providers/:name (single segment) — GET | PUT | DELETE.
    const providerMatch = pathname.match(/^\/providers\/([^/]+)$/);
    if (providerMatch) {
      const name = decodeURIComponent(providerMatch[1]);
      if (req.method === "GET") {
        try {
          return sendOk(res, { provider: handleProviderShow(ctx, name) });
        } catch (err) {
          return sendError(res, 404, err.message);
        }
      }
      if (req.method === "PUT") {
        const body = await readJsonBody(req).catch((err) => ({ __error: err.message }));
        if (body.__error) return sendError(res, 400, body.__error);
        return handleProviderUpdate(ctx, res, name, body);
      }
      if (req.method === "DELETE") {
        return handleProviderRemove(ctx, res, name);
      }
    }

    // /sessions/:id/{permission,input,interrupt,interaction,stop}
    const sessionMatch = pathname.match(/^\/sessions\/([^/]+)\/(permission|input|interrupt|interaction|stop)$/);
    if (req.method === "POST" && sessionMatch) {
      const sessionId = decodeURIComponent(sessionMatch[1]);
      const action = sessionMatch[2];
      const body = await readJsonBody(req).catch((err) => ({ __error: err.message }));
      if (body.__error) return sendError(res, 400, body.__error);
      return handleSessionControl(ctx, res, sessionId, action, body);
    }

    return sendError(res, 404, `unknown route: ${req.method} ${pathname}`);
  } catch (err) {
    console.error(`[local-api] ${err.stack || err.message}`);
    return sendError(res, 500, err.message || "internal error");
  }
}
