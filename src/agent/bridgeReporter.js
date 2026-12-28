import { currentControlUrl } from "../constants.js";
import { publicAutonomyStatus } from "../runtime/agentPermissionState.js";
import { randomUUID } from "node:crypto";
import { basename, resolve } from "node:path";

import { readCodingAuth } from "../persistence/codingAuth.js";
import { accountNamespace, activeAccountStateDir, accountSelectionRoot, isAccountStateDir } from "../persistence/accounts.js";
import { getStateDir } from "../persistence/state.js";
import { DEFAULT_ORIGINROUTER_CONTROL_BASE_URL } from "../config/providerRoutes.js";
import { ensureFreshAccessToken } from "../runtime/oauthTokenRefresher.js";
import { accessTokenFor, OAUTH_RESOURCES } from "../runtime/authContract.js";
import { slotForAlias } from "../runtime/agentModelRewrite.js";
import { agentUserTurnAt, epochSeconds } from "./agentRailClocks.js";
import { normalizeAgentWorkspacePath } from "./agentRailKeys.js";
import {
  isNonFinalTaskCompletion,
  normalizeTurnSeq,
  normalizeTurnState,
} from "../local/turnStateTracker.js";
import {
  compactText,
  projectRuntimeEvent,
  redactAgentActivityText,
  normalizeAgentActivityEventType,
  shouldSyncAgentActivitySnapshot,
  updateAgentActivitySnapshot,
  safeAgentBudgets,
  safeCompatibilityStatus,
  safeIsoTimestamp,
  safeLocalControlProviders,
  safeLocalControlRoutes,
  safeRemoteShareCatalog,
  safeText,
} from "./bridgeProjections.js";

export {
  normalizeAgentActivityEventType,
  redactAgentActivityText,
  shouldSyncAgentActivitySnapshot,
  updateAgentActivitySnapshot,
} from "./bridgeProjections.js";

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_APPROVAL_POLL_INTERVAL_MS = 2_000;
const DEFAULT_AGENT_SESSION_HEARTBEAT_INTERVAL_MS = 30_000;

function apiBase() {
  return currentControlUrl(
    process.env.ORIGINROUTER_SERVER_BASE_URL
    || process.env.ORIGINROUTER_CONTROL_BASE_URL
    || DEFAULT_ORIGINROUTER_CONTROL_BASE_URL
  ).replace(/\/+$/, "");
}


export function captureRelayAccountContext(stateDir) {
  // A verified pre-account-directory credential selects and migrates its
  // account on first read. Bind only after that existing migration runs.
  readCodingAuth(stateDir);
  const expectedAccountStateDir = activeAccountStateDir(stateDir);
  return { stateDir: expectedAccountStateDir, expectedAccountStateDir,
    accountSelectionRoot: accountSelectionRoot(stateDir) };
}

function relayAccountIsCurrent(expectedAccountStateDir, selectionRoot) {
  return !selectionRoot || !expectedAccountStateDir
    || resolve(activeAccountStateDir(selectionRoot)) === resolve(expectedAccountStateDir);
}

async function resolveRelayAuth({
  stateDir,
  readCodingAuthFn,
  ensureFreshAccessTokenFn,
  expectedAccountStateDir,
  accountSelectionRoot,
}) {
  const accountIsCurrent = () => relayAccountIsCurrent(expectedAccountStateDir, accountSelectionRoot);
  if (!accountIsCurrent()) return { error: "account_context_changed" };
  let credential;
  try {
    credential = await ensureFreshAccessTokenFn({
      stateDir,
      resource: OAUTH_RESOURCES.RELAY,
    });
    if (!credential && readCodingAuthFn) credential = readCodingAuthFn(stateDir);
  } catch {
    return { error: "no_coding_auth" };
  }
  if (!accountIsCurrent()) return { error: "account_context_changed" };
  if (expectedAccountStateDir) {
    const expectedNamespace = isAccountStateDir(expectedAccountStateDir)
      ? basename(expectedAccountStateDir).toLowerCase() : null;
    if (accountNamespace(credential?.accountScope) !== expectedNamespace) {
      return { error: "account_context_changed" };
    }
  }
  const token = accessTokenFor(credential, OAUTH_RESOURCES.RELAY)?.token;
  if (!token) return { error: "no_access_token" };
  if (!credential.deviceId) return { error: "no_device_id" };
  return { credential, token };
}

export function createAttachmentGrantClient(account) {
  return async (kind, body) => {
    const auth = await resolveRelayAuth({ ...account, readCodingAuthFn: readCodingAuth,
      ensureFreshAccessTokenFn: ensureFreshAccessToken });
    if (auth.error) throw new Error(auth.error);
    const response = await fetch(`${apiBase()}/cli/v1/attachments/${kind}-grant`, {
      method: "POST",
      headers: { Authorization: `Bearer ${auth.token}`, "X-OriginRouter-Device-Id": auth.credential.deviceId,
        "Content-Type": "application/json" },
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error(`attachment_${kind}_grant_http_${response.status}`);
    return response.json();
  };
}

export function createDriveApiClient(account) {
  return async (path, { method = "GET", body } = {}) => {
    const auth = await resolveRelayAuth({
      ...account,
      readCodingAuthFn: readCodingAuth,
      ensureFreshAccessTokenFn: ensureFreshAccessToken,
    });
    if (auth.error) {
      const err = new Error(`Cloud Drive auth failed: ${auth.error}`);
      err.code = "DRIVE_AUTH_UNAVAILABLE";
      throw err;
    }
    const response = await fetch(`${apiBase()}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${auth.token}`,
        "X-OriginRouter-Device-Id": auth.credential.deviceId,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      const err = new Error(`Cloud Drive HTTP ${response.status}: ${text.slice(0, 200)}`);
      err.code = `DRIVE_HTTP_${response.status}`;
      throw err;
    }
    return response.json();
  };
}

export async function requestAgentDeletionSync({ action, id, identity }, account) {
  const auth = await resolveRelayAuth({ ...account, readCodingAuthFn: readCodingAuth,
    ensureFreshAccessTokenFn: ensureFreshAccessToken });
  if (auth.error) return { ok: false, error: auth.error };
  const key = encodeURIComponent(id || "");
  const routes = {
    check: ["GET", `/catalog/conversations/${key}/deletion-check?${action === "check" ? new URLSearchParams(identity) : ""}`],
    lookup: ["POST", "/conversation-deletions/lookup"],
    delete: ["DELETE", `/catalog/conversations/${key}`],
  };
  const [method, path] = routes[action];
  const body = method === "GET" ? undefined : JSON.stringify(identity);
  try {
    const response = await fetch(`${apiBase()}/cli/v1/agent${path}`, {
      method,
      headers: { Authorization: `Bearer ${auth.token}`, "X-OriginRouter-Device-Id": auth.credential.deviceId,
        ...(body ? { "Content-Type": "application/json" } : {}) },
      body,
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
    });
    const payload = await response.json();
    if (!relayAccountIsCurrent(account.expectedAccountStateDir, account.accountSelectionRoot)) {
      return { ok: false, error: "account_changed" };
    }
    const data = payload?.data;
    const valid = action === "lookup" ? Array.isArray(data?.matches) : typeof data?.conversation_id === "string";
    return { ok: response.ok && payload?.code === 0 && valid, status: response.status,
      data, error: payload?.detail?.code || (valid ? null : "invalid_deletion_response") };
  } catch {
    return { ok: false, error: "request_failed" };
  }
}

export function buildRuntimeEventEnvelope({
  sessionId,
  agentType,
  nativeSessionId = "",
  title,
  deviceName,
  workspaceDisplayPath,
  eventType,
  event = null,
  riskLevel = null,
  summary = null,
  sequence = 0,
  clientEventId = null,
} = {}) {
  const projected = projectRuntimeEvent({ eventType, event, summary, riskLevel });
  if (!projected) return null;
  const userTurnAt = agentUserTurnAt(event);
  const createdAt = projected.eventType === "session_started" ? epochSeconds(event?.createdAt) : 0;
  const native = safeText(nativeSessionId, 191);
  const displayPath = normalizeAgentWorkspacePath(safeText(workspaceDisplayPath, 4096));
  const turnState = normalizeTurnState(event?.turn_state ?? event?.turnState);
  const turnSeq = normalizeTurnSeq(event?.turn_seq ?? event?.turnSeq);
  const reportsModel = projected.eventType === "session_started" || projected.eventType === "agent.model.status";
  const runtime = reportsModel ? safeText(event?.runtime, 32) : "";
  const modelSource = safeText(projected.modelSource || (reportsModel ? event?.source : ""), 16);
  const nativeModels = modelSource === "native" && Array.isArray(event?.availableModels)
    ? event.availableModels.slice(0, 256).map((item) => ({
        id: safeText(item?.id, 191),
        displayName: safeText(item?.displayName, 191),
        provider: safeText(item?.provider, 191),
        providerName: safeText(item?.providerName, 191),
      })).filter((item) => item.id)
    : null;
  return {
    session_id: safeText(sessionId, 64),
    agent_type: safeText(agentType, 32),
    // Sent as "" until the provider hands us its conversation id (codex: at
    // startup, claude: on the first `agent.session.start`). The server only
    // writes it when non-empty, so the empty reports that precede it cannot
    // erase a value recorded by an earlier run of the same session.
    ...(native ? { native_session_id: native } : {}),
    ...(runtime ? { runtime } : {}),
    ...(reportsModel && typeof event?.supportsSubagentInput === "boolean"
      ? { supports_subagent_input: event.supportsSubagentInput }
      : {}),
    title: safeText(typeof title === "function" ? title() : title, 191),
    device_name: safeText(deviceName, 191),
    ...(displayPath ? { workspace_display_path: displayPath } : {}),
    event_type: safeText(projected.eventType, 64),
    status: safeText(projected.status, 32),
    summary: compactText(projected.summary, 512),
    detail: compactText(projected.detail, 512),
    current_step: compactText(projected.currentStep, 255),
    interaction_id: safeText(projected.interactionId, 191),
    action: safeText(projected.action, 64),
    risk_level: safeText(projected.riskLevel, 16) || "medium",
    command_preview: compactText(projected.commandPreview, 512),
    mode: safeText(projected.mode, 32),
    mode_control: safeText(projected.modeControl, 16),
    available_modes: projected.availableModes || [],
    // The session's own model. Empty is a state — the session follows the
    // device route.
    //
    // Routed catalogues stay in the device snapshot. The models in the
    // official client's catalogue belong to this running native session.
    model: safeText(projected.model || (modelSource === "native" ? event?.model : ""), 191),
    model_provider: safeText(projected.modelProvider, 191),
    model_source: modelSource,
    model_control: safeText(projected.modelControl || (modelSource === "native" ? event?.modelControl : ""), 16),
    ...(reportsModel && nativeModels ? { available_models: nativeModels } : {}),
    // Whether the device accepted the change, and why it refused. Null means
    // the device was not asked — the status only states what the session runs
    // on.
    model_accepted: projected.modelAccepted ?? null,
    model_reason: safeText(projected.modelReason, 191),
    // The session's own reasoning effort. Empty is a state — the runtime has
    // not said, and the session runs on the runtime's own default.
    //
    // The levels travel with the fact: the runtime owns the vocabulary, and
    // the App renders the list it is given instead of one of its own.
    effort: safeText(projected.effort, 16),
    effort_control: safeText(projected.effortControl, 16),
    available_efforts: projected.availableEfforts || [],
    effort_accepted: projected.effortAccepted ?? null,
    effort_reason: safeText(projected.effortReason, 191),
    ...(publicAutonomyStatus(event) ? {
      autonomy_status: publicAutonomyStatus(event),
    } : {}),
    ...(turnState && turnSeq > 0 ? { turn_state: turnState, turn_seq: turnSeq } : {}),
    ...(createdAt ? { created_at: createdAt, last_turn_at: createdAt } : {}),
    ...(userTurnAt ? { user_turn_started: true, last_turn_at: userTurnAt } : {}),
    ...(event?.preserveActivityAt === true
      || event?.preserve_activity_at === true
      || event?.reason === "idle_timeout"
      ? { preserve_activity_at: true }
      : {}),
    sequence: Math.max(0, Number.parseInt(String(sequence || 0), 10) || 0),
    client_event_id: safeText(clientEventId, 96),
  };
}

export function createRuntimeEventReporter({
  sessionId,
  agentType,
  nativeSessionId = "",
  title,
  deviceName,
  workspaceDisplayPath = "",
  stateDir = getStateDir(),
  expectedAccountStateDir,
  accountSelectionRoot: selectionRoot,
  reportRuntimeEventFn = reportRuntimeEvent,
  enabled = true,
  telemetryQueue = null,
  telemetryUploader = null,
  telemetryContext = null,
  getTurnState = null,
} = {}) {
  if (!enabled) {
    return {
      report: () => Promise.resolve({ ok: true, skipped: true }),
      flush: () => Promise.resolve({ ok: true, skipped: true }),
    };
  }
  let sequence = 0;
  let tail = Promise.resolve();
  const deliveredDedupeKeys = new Set();
  const pendingDedupeKeys = new Set();
  // Agent runtimes are generally single-turn per session. Keep this state at
  // the reporting boundary so a clean process exit cannot masquerade as a
  // completed task, while still allowing real structured turn results to
  // notify the user.
  let taskActive = false;
  let taskIdleViaStateAt = 0;
  let lastReportedTurnSeq = 0;
  let activeDirectRootTaskId = "";
  const startedAt = Math.floor(Date.now() / 1000);

  const sendRuntimeEvent = (payload) => reportRuntimeEventFn(payload, {
    stateDir, expectedAccountStateDir, accountSelectionRoot: selectionRoot,
  }).catch(() => ({ ok: false, error: "request_failed" }));

  const sendWithRetry = async (payload) => {
    let result = { ok: false, error: "request_failed" };
    for (let attempt = 0; attempt < 3; attempt += 1) {
      result = await sendRuntimeEvent(payload);
      if (result?.ok) return result;
      if (result?.status === 422 && (payload.last_turn_at || payload.created_at || payload.user_turn_started)) {
        const legacy = { ...payload };
        delete legacy.last_turn_at;
        delete legacy.created_at;
        delete legacy.user_turn_started;
        return sendRuntimeEvent(legacy);
      }
      if (attempt < 2) {
        await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
      }
    }
    return result;
  };

  const report = (eventType, extra = {}) => {
    const rawEventObj = eventType === "agent.event"
      ? extra.event
      : eventType === "session.started" ? { createdAt: startedAt, ...extra } : extra;
    let eventForEnvelope = rawEventObj;
    if (
      typeof getTurnState === "function"
      && (!rawEventObj || typeof rawEventObj !== "object" || !normalizeTurnSeq(rawEventObj.turn_seq ?? rawEventObj.turnSeq))
    ) {
      const snapshot = getTurnState();
      const snapState = normalizeTurnState(snapshot?.turnState ?? snapshot?.turn_state);
      const snapSeq = normalizeTurnSeq(snapshot?.turnSeq ?? snapshot?.turn_seq);
      if (snapState && snapSeq > 0) {
        eventForEnvelope = {
          ...(rawEventObj && typeof rawEventObj === "object" ? rawEventObj : {}),
          turn_state: snapState,
          turn_seq: snapSeq,
        };
      }
    }
    const payload = buildRuntimeEventEnvelope({
      sessionId,
      agentType,
      // A getter, because the native id for claude arrives partway through the
      // run: reading the captured string would pin every later report to the
      // empty value the reporter was created with.
      nativeSessionId: typeof nativeSessionId === "function"
        ? nativeSessionId()
        : nativeSessionId,
      title,
      deviceName,
      workspaceDisplayPath,
      eventType,
      event: eventForEnvelope,
      riskLevel: extra.riskLevel,
      summary: extra.summary,
      sequence: sequence + 1,
      clientEventId: eventType === "agent.event" && extra.event?.eventId
        ? extra.event.eventId
        : `orev_${randomUUID()}`,
    });
    if (!payload) return tail;
    if (telemetryQueue?.enqueue) {
      const rawEvent = eventType === "agent.event" ? extra.event : extra;
      const context = typeof telemetryContext === "function"
        ? telemetryContext()
        : (telemetryContext || {});
      const rawTaskId = rawEvent?.taskId || rawEvent?.task_id
        || (String(rawEvent?.type || "").startsWith("agent.task.") ? rawEvent?.id : "");
      const isDirectWrapper = context?.bundleOrigin === "direct_wrapper"
        || context?.bundle_origin === "direct_wrapper";
      const routedModel = isDirectWrapper ? context?.sessionModel : null;
      if (isDirectWrapper && String(rawEvent?.type || "") === "agent.task.started" && rawTaskId) {
        activeDirectRootTaskId = String(rawTaskId);
      }
      const rootTaskId = rawEvent?.rootTaskId || rawEvent?.root_task_id
        || (isDirectWrapper ? activeDirectRootTaskId || rawTaskId : "");
      telemetryQueue.enqueue({
        eventId: payload.client_event_id,
        idempotencyKey: `runtime:${sessionId}:${payload.sequence}:${payload.event_type}`,
        eventType: payload.event_type,
        occurredAt: rawEvent?.createdAt || rawEvent?.created_at || new Date().toISOString(),
        sessionId,
        agentType,
        eventSeq: payload.sequence,
        taskId: rawTaskId || undefined,
        rootTaskId: rootTaskId || undefined,
        parentTaskId: rawEvent?.parentTaskId || rawEvent?.parent_task_id,
        agentId: rawEvent?.agentId || rawEvent?.agent_id,
        parentAgentId: rawEvent?.parentAgentId || rawEvent?.parent_agent_id,
        delegationId: rawEvent?.delegationId || rawEvent?.delegation_id || rawEvent?.parentToolUseId,
        delegationDepth: rawEvent?.delegationDepth || rawEvent?.delegation_depth,
        delegationDetected: rawEvent?.delegationDetected ?? rawEvent?.delegation_detected
          ?? ["subagent", "subagent_started", "subagent_stopped"].includes(rawEvent?.activity),
        taskRole: rawEvent?.taskRole || rawEvent?.task_role,
        taskKind: rawEvent?.taskKind || rawEvent?.task_kind,
        modelTier: rawEvent?.modelTier || rawEvent?.model_tier,
        attempt: rawEvent?.attempt,
        provider: routedModel && (!rawEvent?.provider || rawEvent.provider === agentType)
          ? routedModel.provider : rawEvent?.provider,
        model: routedModel && (!rawEvent?.model || slotForAlias(agentType, rawEvent.model) === "main")
          ? routedModel.model : rawEvent?.model,
        responseId: rawEvent?.responseId || rawEvent?.response_id,
        gatewayResponseIds: rawEvent?.gatewayResponseIds
          || rawEvent?.gateway_response_ids
          || (rawEvent?.gatewayResponseId || rawEvent?.gateway_response_id
            ? [rawEvent.gatewayResponseId || rawEvent.gateway_response_id]
            : undefined),
        payload: {
          summary: rawEvent?.summary || payload.summary,
          status: rawEvent?.status || payload.status,
          type: rawEvent?.type || eventType,
          activity: rawEvent?.activity,
          visibility: rawEvent?.visibility,
          metadata: rawEvent?.metadata,
          tool: rawEvent?.tool,
          call_id: rawEvent?.callId || rawEvent?.call_id,
          is_error: rawEvent?.isError ?? rawEvent?.is_error,
          token_usage: rawEvent?.tokenUsage || rawEvent?.token_usage,
          sampled_tokens: rawEvent?.sampledTokens || rawEvent?.sampled_tokens,
          amount_micros: rawEvent?.amountMicros ?? rawEvent?.amount_micros,
          currency: rawEvent?.currency,
          cost_source: rawEvent?.costSource || rawEvent?.cost_source,
          duration_ms: rawEvent?.durationMs ?? rawEvent?.duration_ms,
          num_turns: rawEvent?.numTurns ?? rawEvent?.num_turns,
          stop_reason: rawEvent?.stopReason || rawEvent?.stop_reason,
          retry: rawEvent?.retry,
          retry_count: rawEvent?.retryCount ?? rawEvent?.retry_count,
          verification_passed: rawEvent?.verificationPassed ?? rawEvent?.verification_passed,
          task_completed: rawEvent?.taskCompleted
            ?? rawEvent?.task_completed
            ?? ["agent.task.complete", "agent.task.completed", "task_complete"].includes(rawEvent?.type),
          task_failed: rawEvent?.taskFailed
            ?? rawEvent?.task_failed
            ?? ["agent.task.failed", "task_failed", "turn_aborted"].includes(rawEvent?.type),
          retry_attempt: rawEvent?.retryAttempt
            ?? rawEvent?.retry_attempt
            ?? rawEvent?.metadata?.attempt,
          event_seq: payload.sequence,
          task_role: rawEvent?.taskRole || rawEvent?.task_role,
          task_kind: rawEvent?.taskKind || rawEvent?.task_kind,
          model_tier: rawEvent?.modelTier || rawEvent?.model_tier,
          risk_level: rawEvent?.riskLevel || rawEvent?.risk_level,
          decision: rawEvent?.decision,
          confidence: rawEvent?.confidence,
          success: rawEvent?.success,
          response_id: rawEvent?.responseId || rawEvent?.response_id,
          gateway_response_ids: rawEvent?.gatewayResponseIds
            || rawEvent?.gateway_response_ids
            || (rawEvent?.gatewayResponseId || rawEvent?.gateway_response_id
              ? [rawEvent.gatewayResponseId || rawEvent.gateway_response_id]
              : undefined),
        },
      }, {
        ...context,
        sessionId,
        agentType,
        provider: rawEvent?.provider || context.provider,
        model: rawEvent?.model || context.model,
      });
      if (telemetryUploader?.schedule) telemetryUploader.schedule();
      else if (telemetryUploader?.flush) void telemetryUploader.flush().catch(() => {});
    }
    const rawEventForLatch = eventType === "agent.event" ? extra.event : extra;
    const isNonFinalComplete = isNonFinalTaskCompletion(rawEventForLatch);
    if (rawEventForLatch?.type === "agent.turn.state") {
      if (["running", "waiting_approval", "waiting_input", "waiting_device"].includes(payload.turn_state)) {
        taskActive = true;
        taskIdleViaStateAt = 0;
      } else if (payload.turn_state === "idle") {
        // Record when authoritative level state moved to idle so a task_complete /
        // result event arriving a few milliseconds later can still emit one
        // `task_result_ready` notification instead of being silently dropped.
        if (taskActive) taskIdleViaStateAt = Date.now();
        taskActive = false;
      }
    } else if (payload.event_type === "agent.task.started") {
      // Launching a runtime and receiving the provider's structured turn
      // start can describe the same task. One activity event is enough unless
      // the authoritative `turn_seq` has advanced to a newer turn.
      if (taskActive && !payload.user_turn_started && !(payload.turn_seq > lastReportedTurnSeq)) return tail;
      taskActive = true;
      taskIdleViaStateAt = 0;
    } else if (isNonFinalComplete) {
      // Main turn paused while background tasks or subagents continue running.
      // Keep the reporter's active latch open and never fire an early completion notice.
      taskActive = true;
      taskIdleViaStateAt = 0;
      return tail;
    } else if (
      payload.event_type === "agent.task.complete" ||
      payload.event_type === "agent.task.failed"
    ) {
      const recentlyClosedByState = taskIdleViaStateAt > 0 && Date.now() - taskIdleViaStateAt < 5_000;
      if (taskActive || recentlyClosedByState) {
        payload.event_type = payload.event_type === "agent.task.complete"
          ? "task_result_ready"
          : "task_failed";
        payload.summary = payload.event_type === "task_result_ready"
          ? "Task result ready"
          : "Task needs attention";
        payload.current_step = payload.summary;
        taskActive = false;
        taskIdleViaStateAt = 0;
      }
    } else if (payload.event_type === "agent.task.aborted") {
      // Aborts are terminal for the current turn even though the long-lived
      // Agent process remains online. Do not let a later session heartbeat or
      // reconnect resurrect the turn as active.
      taskActive = false;
      taskIdleViaStateAt = 0;
      payload.summary = "Task interrupted";
      payload.current_step = payload.summary;
    } else if (
      payload.event_type === "agent.ready" ||
      payload.event_type === "session_runtime_error"
    ) {
      // A provider can recover to ready or hit a runtime error without emitting
      // a separate task result. Both end the active turn and must clear the
      // reporter's active-turn latch.
      taskActive = false;
      taskIdleViaStateAt = 0;
    } else if (
      eventType === "session.exited" &&
      payload.status === "failed" &&
      taskActive
    ) {
      // If an active task loses its runtime before it can emit a structured
      // failure, report one actionable task failure. A later clean exit
      // cannot emit another notification because taskActive is now false.
      payload.event_type = "task_failed";
      payload.summary = "Task interrupted before completion";
      payload.current_step = payload.summary;
      taskActive = false;
    }
    let dedupeKey = "";
    if (payload.event_type === "approval_requested" || payload.event_type === "interaction_requested") {
      dedupeKey = `approval_requested:${payload.interaction_id}`;
    }
    if ([
      "approval_applied", "approval_expired", "approval_failed",
      "interaction_applied", "interaction_expired", "interaction_failed", "interaction_canceled",
    ].includes(payload.event_type)) {
      dedupeKey = `${payload.event_type}:${payload.interaction_id}`;
    }
    if (
      dedupeKey
      && (deliveredDedupeKeys.has(dedupeKey) || pendingDedupeKeys.has(dedupeKey))
    ) {
      return tail;
    }
    if (dedupeKey) pendingDedupeKeys.add(dedupeKey);
    if (payload.turn_seq > lastReportedTurnSeq) {
      lastReportedTurnSeq = payload.turn_seq;
    }
    sequence += 1;
    tail = tail
      .then(() => sendWithRetry(payload))
      .then((result) => {
        if (dedupeKey && result?.ok) deliveredDedupeKeys.add(dedupeKey);
        return result;
      })
      .catch(() => ({ ok: false, error: "request_failed" }))
      .finally(() => {
        if (dedupeKey) pendingDedupeKeys.delete(dedupeKey);
      });
    return tail;
  };

  return {
    report,
    flush: () => tail,
  };
}

export async function reportRuntimeEvent(payload, {
  stateDir = getStateDir(),
  fetchFn = globalThis.fetch,
  readCodingAuthFn = readCodingAuth,
  ensureFreshAccessTokenFn = ensureFreshAccessToken,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  expectedAccountStateDir,
  accountSelectionRoot: selectionRoot,
} = {}) {
  if (!payload) return { ok: false, error: "empty_runtime_event" };
  const resolved = await resolveRelayAuth({
    stateDir,
    readCodingAuthFn,
    ensureFreshAccessTokenFn,
    expectedAccountStateDir,
    accountSelectionRoot: selectionRoot,
  });
  if (resolved.error) return { ok: false, error: resolved.error };
  const { credential: auth, token } = resolved;
  if (typeof fetchFn !== "function") {
    return { ok: false, error: "fetch_unavailable" };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetchFn(`${apiBase()}/cli/v1/agent/runtime-event`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        "X-OriginRouter-Device-Id": auth.deviceId,
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    return { ok: resp.ok, status: resp.status };
  } catch {
    return { ok: false, error: "request_failed" };
  } finally {
    clearTimeout(timer);
  }
}

// A runtime task asked for the user. Its own endpoint, not `runtime-event`:
// that one rewrites the session row's status and step, and asking for the
// user is not a turn event. Only identifiers and a closed reason leave the
// device; the card's name and the session's content stay inside E2EE.
export async function reportSupervisorEscalation({ sessionId, eventId, reason }, {
  stateDir = getStateDir(),
  fetchFn = globalThis.fetch,
  readCodingAuthFn = readCodingAuth,
  ensureFreshAccessTokenFn = ensureFreshAccessToken,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  const resolved = await resolveRelayAuth({ stateDir, readCodingAuthFn, ensureFreshAccessTokenFn });
  if (resolved.error) return { ok: false, error: resolved.error };
  const { credential: auth, token } = resolved;
  if (typeof fetchFn !== "function") return { ok: false, error: "fetch_unavailable" };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetchFn(`${apiBase()}/cli/v1/agent/supervisor/escalations`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        "X-OriginRouter-Device-Id": auth.deviceId,
      },
      body: JSON.stringify({
        session_id: safeText(sessionId, 64),
        event_id: safeText(eventId, 96),
        reason: ["card_action", "limit_reached", "needs_user"].includes(reason) ? reason : "card_action",
      }),
      signal: controller.signal,
    });
    return { ok: resp.ok, status: resp.status };
  } catch {
    return { ok: false, error: "request_failed" };
  } finally {
    clearTimeout(timer);
  }
}

export function buildAgentConversationMetadata(payload = {}) {
  const createdAt = safeIsoTimestamp(payload.createdAt || payload.created_at);
  const lastActivityAt = safeIsoTimestamp(
    payload.lastActivityAt || payload.last_activity_at,
  );
  const archivedAt = safeIsoTimestamp(payload.archivedAt || payload.archived_at);
  return {
    conversation_id: safeText(payload.conversationId || payload.conversation_id, 96),
    // The session this conversation's current run belongs to. The device is
    // the only side that knows both ids — the run was started under a
    // session id, and the conversation is the book that run lives in — so
    // the link travels with the report.
    session_id: safeText(payload.sessionId || payload.session_id, 64),
    agent_type: safeText(payload.agentType || payload.agent_type, 32) || "unknown",
    native_session_id: safeText(payload.nativeSessionId || payload.native_session_id, 191),
    title: redactAgentActivityText(payload.title, 191),
    // Whether a person chose this title. Without it the cloud cannot tell a
    // rename from an automatic title, and a later automatic title would
    // silently undo the rename.
    title_is_custom: payload.titleIsCustom === true || payload.title_is_custom === true,
    summary: redactAgentActivityText(payload.summary, 4096),
    first_prompt_preview: redactAgentActivityText(
      payload.firstPromptPreview || payload.first_prompt_preview,
      1024,
    ),
    last_message_preview: redactAgentActivityText(
      payload.lastMessagePreview || payload.last_message_preview,
      1024,
    ),
    status: safeText(payload.status, 32) || "running",
    workspace_id: safeText(payload.workspaceId || payload.workspace_id, 96),
    workspace_name: safeText(payload.workspaceName || payload.workspace_name, 191),
    workspace_display_path: safeText(
      payload.workspaceDisplayPath || payload.workspace_display_path,
      4096,
    ),
    runtime: safeText(payload.runtime, 64),
    provider: safeText(payload.provider, 191),
    model: safeText(payload.model, 191),
    permission_profile: safeText(
      payload.permissionProfile || payload.permission_profile,
      64,
    ),
    permission_revision: Number(payload.permissionRevision || payload.permission_revision) || 0,
    artifact_count: Math.max(0, Number.parseInt(String(payload.artifactCount || 0), 10) || 0),
    ...(createdAt ? { created_at: createdAt } : {}),
    ...(lastActivityAt ? { last_activity_at: lastActivityAt } : {}),
    ...(archivedAt ? { archived_at: archivedAt } : {}),
  };
}

export async function reportAgentConversationMetadata(payload, {
  stateDir = getStateDir(),
  fetchFn = globalThis.fetch,
  readCodingAuthFn = readCodingAuth,
  ensureFreshAccessTokenFn = ensureFreshAccessToken,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  insertOnly = false,
  expectedAccountStateDir,
  accountSelectionRoot,
  memoryConsent,
} = {}) {
  let body = buildAgentConversationMetadata(payload);
  if (body.agent_type === "agy" && !body.native_session_id) return { ok: true, skipped: true };
  if (!body.conversation_id) return { ok: false, error: "invalid_conversation_id" };
  const resolved = await resolveRelayAuth({
    stateDir,
    readCodingAuthFn,
    ensureFreshAccessTokenFn,
    expectedAccountStateDir,
    accountSelectionRoot,
  });
  if (resolved.error) return { ok: false, error: resolved.error };
  const { credential: auth, token } = resolved;
  if (typeof fetchFn !== "function") return { ok: false, error: "fetch_unavailable" };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const consent = memoryConsent ?? await fetchAgentMemoryConsent({
      stateDir, fetchFn, readCodingAuthFn, ensureFreshAccessTokenFn, timeoutMs,
      expectedAccountStateDir, accountSelectionRoot,
    });
    if (!relayAccountIsCurrent(expectedAccountStateDir, accountSelectionRoot)) {
      return { ok: false, error: "account_changed" };
    }
    if (!catalogMemoryAllowed(consent, body.created_at, body.last_activity_at)) {
      body = { ...body, title: "", title_is_custom: false, summary: "",
        first_prompt_preview: "", last_message_preview: "" };
    }
    const send = (candidate) => fetchFn(
      `${apiBase()}/cli/v1/agent/catalog/conversations${insertOnly ? "/backfill" : ""}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
          "X-OriginRouter-Device-Id": auth.deviceId,
        },
        body: JSON.stringify(candidate),
        signal: controller.signal,
      },
    );
    let resp;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        resp = await send(body);
      } catch (error) {
        if (attempt === 2) throw error;
        await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
        continue;
      }
      const retryable = resp.status === 408 || resp.status === 429 || resp.status >= 500;
      if (resp.ok || !retryable || attempt === 2) break;
      await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
    }
    let legacyFallback = false;
    if (resp.status === 422 && !insertOnly) {
      // A 422 means the server refused the shape of the report, and its
      // schema forbids fields it does not know. Two things can be unknown
      // to it: the link to the session, and the source timestamps.
      //
      // The link goes first. It is the newer field, and a report without it
      // is still a report — the device's own fact, which the cloud asks
      // again on the next one. The timestamps say when the conversation was
      // last alive, and dropping those is what stops the sync.
      let candidate = body;
      if (candidate.session_id) {
        candidate = { ...candidate };
        delete candidate.session_id;
        resp = await send(candidate);
      }
      if (
        resp.status === 422
        && (candidate.created_at
          || candidate.last_activity_at
          || candidate.archived_at)
      ) {
        const legacyBody = { ...candidate };
        delete legacyBody.created_at;
        delete legacyBody.last_activity_at;
        delete legacyBody.archived_at;
        resp = await send(legacyBody);
        legacyFallback = resp.ok;
      }
    }
    // The server returns the row actually stored after applying its title and
    // permission rules. Preserve it when available so future reconciliation
    // can compare against cloud state instead of assuming our input won.
    let conversation;
    if (resp.ok && typeof resp.json === "function") {
      try {
        const payload = await resp.json();
        const saved = payload?.data?.conversation;
        if (saved && typeof saved === "object" && !Array.isArray(saved)
            && saved.conversation_id === body.conversation_id) {
          conversation = saved;
        }
      } catch {
        // Older servers and empty responses still acknowledge the write.
      }
    }
    return { ok: resp.ok, status: resp.status, legacyFallback,
      ...(conversation ? { conversation } : {}) };
  } catch {
    return { ok: false, error: "request_failed" };
  } finally {
    clearTimeout(timer);
  }
}

export async function exchangeNativeTitles(body, { stateDir, expectedAccountStateDir, accountSelectionRoot }) {
  const current = () => relayAccountIsCurrent(expectedAccountStateDir, accountSelectionRoot);
  const auth = await resolveRelayAuth({ stateDir, expectedAccountStateDir, accountSelectionRoot,
    readCodingAuthFn: readCodingAuth, ensureFreshAccessTokenFn: ensureFreshAccessToken });
  if (auth.error || !current()) return null;
  const response = await fetch(`${apiBase()}/cli/v1/agent/catalog/conversations/titles`, {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${auth.token}`,
      "X-OriginRouter-Device-Id": auth.credential.deviceId },
    body: JSON.stringify(body), signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
  });
  if (!response.ok) return null;
  const payload = await response.json();
  return current() && payload.code === 0 && Array.isArray(payload.data?.states)
    && Array.isArray(payload.data?.pending) ? payload.data : null;
}

export async function reconcileAgentCatalogPreview(change, {
  stateDir = getStateDir(),
  fetchFn = globalThis.fetch,
  readCodingAuthFn = readCodingAuth,
  ensureFreshAccessTokenFn = ensureFreshAccessToken,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  expectedAccountStateDir,
  accountSelectionRoot,
  memoryConsent,
  conversationCreatedAt,
} = {}) {
  const limits = { summary: 4096, first_prompt_preview: 1024, last_message_preview: 1024 };
  const field = change?.field;
  const limit = Object.hasOwn(limits, field) ? limits[field] : 0;
  const conversationId = safeText(change?.conversation_id, 96);
  if (!limit || !conversationId) return { ok: false, error: "invalid_preview_change" };
  const resolved = await resolveRelayAuth({ stateDir, readCodingAuthFn, ensureFreshAccessTokenFn, expectedAccountStateDir, accountSelectionRoot });
  if (resolved.error) return { ok: false, error: resolved.error };
  if (typeof fetchFn !== "function") return { ok: false, error: "fetch_unavailable" };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const consent = memoryConsent ?? await fetchAgentMemoryConsent({
      stateDir, fetchFn, readCodingAuthFn, ensureFreshAccessTokenFn, timeoutMs,
      expectedAccountStateDir, accountSelectionRoot,
    });
    if (!consent.ok || !consent.enabled) return { ok: false, error: "memory_consent_unavailable" };
    const latestResume = consent.pausedIntervals?.at(-1)?.[1];
    if (latestResume !== undefined && (latestResume === null || !(Date.parse(conversationCreatedAt) >= latestResume))) {
      return { ok: true, applied: false };
    }
    if (!relayAccountIsCurrent(expectedAccountStateDir, accountSelectionRoot)) {
      return { ok: false, error: "account_changed" };
    }
    // Catalog sync trims and truncates before the common redactor replaces
    // line breaks. Apply that same ordering to both sides of the comparison.
    const projected = (value) => redactAgentActivityText(String(value ?? "").trim().slice(0, limit), limit);
    const body = { conversation_id: conversationId, [field]: {
      expected: projected(change.previous_value),
      value: projected(change.next_value),
    } };
    const response = await fetchFn(`${apiBase()}/cli/v1/agent/catalog/conversations/reconcile-previews`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${resolved.token}`,
        "X-OriginRouter-Device-Id": resolved.credential.deviceId },
      body: JSON.stringify(body), signal: controller.signal,
    });
    if (!response.ok) return { ok: false, status: response.status };
    const json = await response.json();
    const current = json?.data?.previews?.[field];
    if (json?.code !== 0 || typeof current !== "string") {
      return { ok: false, error: "invalid_preview_response" };
    }
    return { ok: true, applied: current === body[field].value, current };
  } catch {
    return { ok: false, error: "request_failed" };
  } finally {
    clearTimeout(timer);
  }
}

export function catalogMemoryAllowed(consent, createdAt, lastActivityAt) {
  if (!consent?.ok || !consent.enabled) return false;
  const intervals = consent.pausedIntervals || [];
  if (!intervals.length) return true;
  const start = Date.parse(createdAt);
  const end = Date.parse(lastActivityAt);
  return start > 0 && end >= start && !intervals.some(
    ([disabled, enabled]) => end >= disabled && (enabled === null || start < enabled),
  );
}

export async function fetchAgentMemoryConsent({
  stateDir = getStateDir(),
  fetchFn = globalThis.fetch,
  readCodingAuthFn = readCodingAuth,
  ensureFreshAccessTokenFn = ensureFreshAccessToken,
  timeoutMs = 10_000,
  expectedAccountStateDir,
  accountSelectionRoot,
} = {}) {
  const resolved = await resolveRelayAuth({ stateDir, readCodingAuthFn, ensureFreshAccessTokenFn,
    expectedAccountStateDir, accountSelectionRoot });
  if (resolved.error) return { ok: false, error: resolved.error };
  if (typeof fetchFn !== "function") return { ok: false, error: "fetch_unavailable" };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchFn(`${apiBase()}/cli/v1/agent/memory-consent`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${resolved.token}`,
        "X-OriginRouter-Device-Id": resolved.credential.deviceId,
      },
      signal: controller.signal,
    });
    let payload = null;
    try { payload = await response.json(); } catch {}
    if (!relayAccountIsCurrent(expectedAccountStateDir, accountSelectionRoot)) return { ok: false, error: "account_changed" };
    if (response.status === 404) {
      return { ok: false, error: "memory_consent_unavailable", status: 404 };
    }
    const enabled = payload?.data?.enabled;
    const pausedIntervals = payload?.data?.paused_intervals_ms;
    const validIntervals = pausedIntervals === undefined || (Array.isArray(pausedIntervals)
      && pausedIntervals.every((interval) => Array.isArray(interval) && interval.length === 2
        && Number.isSafeInteger(interval[0]) && interval[0] >= 0
        && (interval[1] === null || Number.isSafeInteger(interval[1]) && interval[1] > interval[0])));
    return {
      ok: response.ok && typeof enabled === "boolean" && validIntervals,
      status: response.status,
      enabled: typeof enabled === "boolean" ? enabled : undefined,
      ...(Array.isArray(pausedIntervals) && validIntervals ? { pausedIntervals } : {}),
      error: response.ok
        ? (typeof enabled === "boolean" && validIntervals ? null : "invalid_consent_response")
        : (typeof payload?.detail?.code === "string" ? payload.detail.code : `http_${response.status}`),
    };
  } catch {
    return { ok: false, error: "request_failed" };
  } finally {
    clearTimeout(timer);
  }
}

export async function reportAgentHistoryManifest(action, body, {
  stateDir = getStateDir(), fetchFn = globalThis.fetch, readCodingAuthFn = readCodingAuth,
  ensureFreshAccessTokenFn = ensureFreshAccessToken, timeoutMs = 30_000,
  expectedAccountStateDir, accountSelectionRoot,
  memoryConsentRevision,
} = {}) {
  if (!["start", "complete", "status"].includes(action)) return { ok: false, error: "invalid_manifest_action" };
  const resolved = await resolveRelayAuth({ stateDir, readCodingAuthFn, ensureFreshAccessTokenFn,
    expectedAccountStateDir, accountSelectionRoot });
  if (resolved.error) return { ok: false, error: resolved.error };
  if (typeof fetchFn !== "function") return { ok: false, error: "fetch_unavailable" };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchFn(`${apiBase()}/cli/v1/agent/history/manifests/${action}`, {
      method: "POST", headers: { "Content-Type": "application/json",
        Authorization: `Bearer ${resolved.token}`, "X-OriginRouter-Device-Id": resolved.credential.deviceId },
      body: JSON.stringify({ ...body, memory_consent_revision: memoryConsentRevision }), signal: controller.signal,
    });
    let payload = null;
    try { payload = await response.json(); } catch {}
    if (!relayAccountIsCurrent(expectedAccountStateDir, accountSelectionRoot)) return { ok: false, error: "account_changed" };
    const pending = payload?.data?.pending_chunk_ids;
    const validPending = Array.isArray(pending) && typeof payload?.data?.published === "boolean" && Array.isArray(body?.chunk_ids)
      && pending.every((id) => typeof id === "string" && body.chunk_ids.includes(id))
      && new Set(pending).size === pending.length;
    const valid = payload?.code === 0 && (action === "start"
      ? payload?.data?.state === "syncing" : action === "complete"
        ? payload?.data?.state === "stored" : validPending);
    return { ok: response.ok && valid, status: response.status,
      ...(action === "status" && valid ? { pendingChunkIds: pending, published: payload.data.published } : {}),
      error: response.ok ? (valid ? null : "invalid_manifest_response")
        : (typeof payload?.detail?.code === "string" ? payload.detail.code : `http_${response.status}`) };
  } catch {
    return { ok: false, error: "request_failed" };
  } finally {
    clearTimeout(timer);
  }
}

export async function reportAgentHistoryChunk(document, {
  stateDir = getStateDir(),
  fetchFn = globalThis.fetch,
  readCodingAuthFn = readCodingAuth,
  ensureFreshAccessTokenFn = ensureFreshAccessToken,
  timeoutMs = 30_000,
  expectedAccountStateDir,
  accountSelectionRoot,
  memoryConsentRevision,
} = {}) {
  if (!document || typeof document !== "object") {
    return { ok: false, error: "invalid_history_chunk" };
  }
  const resolved = await resolveRelayAuth({
    stateDir,
    readCodingAuthFn,
    ensureFreshAccessTokenFn,
    expectedAccountStateDir,
    accountSelectionRoot,
  });
  if (resolved.error) return { ok: false, error: resolved.error };
  const { credential: auth, token } = resolved;
  if (document.device_id !== auth.deviceId) {
    return { ok: false, error: "device_mismatch" };
  }
  if (typeof fetchFn !== "function") return { ok: false, error: "fetch_unavailable" };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchFn(`${apiBase()}/cli/v1/agent/history/chunks`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        "X-OriginRouter-Device-Id": auth.deviceId,
      },
      body: JSON.stringify({ document, memory_consent_revision: memoryConsentRevision }),
      signal: controller.signal,
    });
    let payload = null;
    try { payload = await response.json(); } catch {}
    if (!relayAccountIsCurrent(expectedAccountStateDir, accountSelectionRoot)) return { ok: false, error: "account_changed" };
    return {
      ok: response.ok && payload?.code === 0,
      status: response.status,
      data: payload?.data,
      error: response.ok ? (payload?.code === 0 ? null : "invalid_history_response") : payload?.detail?.code || payload?.code || `http_${response.status}`,
      retryable: response.status >= 500 || response.status === 429,
    };
  } catch {
    return { ok: false, error: "request_failed", retryable: true };
  } finally {
    clearTimeout(timer);
  }
}

export async function reportAgentSessionHeartbeat(sessionId, {
  stateDir = getStateDir(),
  fetchFn = globalThis.fetch,
  readCodingAuthFn = readCodingAuth,
  ensureFreshAccessTokenFn = ensureFreshAccessToken,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  expectedAccountStateDir,
  accountSelectionRoot: selectionRoot,
  turnState = "",
  turnSeq = 0,
} = {}) {
  const normalizedSessionId = safeText(sessionId, 64);
  if (!normalizedSessionId) return { ok: false, error: "invalid_session_id" };
  const resolved = await resolveRelayAuth({
    stateDir,
    readCodingAuthFn,
    ensureFreshAccessTokenFn,
    expectedAccountStateDir,
    accountSelectionRoot: selectionRoot,
  });
  if (resolved.error) return { ok: false, error: resolved.error };
  const { credential: auth, token } = resolved;
  if (typeof fetchFn !== "function") {
    return { ok: false, error: "fetch_unavailable" };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const encodedSessionId = encodeURIComponent(normalizedSessionId);
    const normalizedTurnState = normalizeTurnState(turnState);
    const normalizedTurnSeq = normalizeTurnSeq(turnSeq);
    const hasTurnSnapshot = Boolean(normalizedTurnState && normalizedTurnSeq > 0);
    const headers = {
      Authorization: `Bearer ${token}`,
      "X-OriginRouter-Device-Id": auth.deviceId,
      ...(hasTurnSnapshot ? { "Content-Type": "application/json" } : {}),
    };
    const resp = await fetchFn(
      `${apiBase()}/cli/v1/agent/sessions/${encodedSessionId}/heartbeat`,
      {
        method: "POST",
        headers,
        ...(hasTurnSnapshot
          ? { body: JSON.stringify({ turn_state: normalizedTurnState, turn_seq: normalizedTurnSeq }) }
          : {}),
        signal: controller.signal,
      },
    );
    return { ok: resp.ok, status: resp.status };
  } catch {
    return { ok: false, error: "request_failed" };
  } finally {
    clearTimeout(timer);
  }
}

export function startAgentSessionHeartbeat({
  sessionId,
  stateDir = getStateDir(),
  intervalMs = DEFAULT_AGENT_SESSION_HEARTBEAT_INTERVAL_MS,
  reportHeartbeatFn = reportAgentSessionHeartbeat,
  expectedAccountStateDir,
  accountSelectionRoot: selectionRoot,
  getTurnState = null,
} = {}) {
  let stopped = false;
  let inFlight = false;
  let timer = null;

  const tick = async () => {
    if (stopped || inFlight) return;
    inFlight = true;
    try {
      const snapshot = typeof getTurnState === "function" ? getTurnState() : null;
      await reportHeartbeatFn(sessionId, {
        stateDir,
        expectedAccountStateDir,
        accountSelectionRoot: selectionRoot,
        ...(snapshot
          ? {
              turnState: snapshot.turnState ?? snapshot.turn_state ?? "",
              turnSeq: snapshot.turnSeq ?? snapshot.turn_seq ?? 0,
            }
          : {}),
      });
    } catch {
      // Presence is best-effort. The stale-session timeout is the fallback.
    } finally {
      inFlight = false;
    }
  };

  timer = setInterval(() => {
    void tick();
  }, Math.max(5_000, intervalMs));

  return () => {
    stopped = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  };
}

export async function reportLocalControlRuntime(payload, {
  stateDir = getStateDir(),
  fetchFn = globalThis.fetch,
  readCodingAuthFn = readCodingAuth,
  ensureFreshAccessTokenFn = ensureFreshAccessToken,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  const resolved = await resolveRelayAuth({
    stateDir,
    readCodingAuthFn,
    ensureFreshAccessTokenFn,
  });
  if (resolved.error) return { ok: false, error: resolved.error };
  const { credential: auth, token } = resolved;
  if (typeof fetchFn !== "function") {
    return { ok: false, error: "fetch_unavailable" };
  }

  const compatibility = safeCompatibilityStatus(payload?.compatibility);
  const body = {
    cli_running: payload?.cliRunning !== false,
    cli_version: safeText(payload?.cliVersion, 64),
    cli_uptime_seconds: Math.max(0, Number.parseInt(String(payload?.cliUptimeSeconds ?? 0), 10) || 0),
    proxy_running: Boolean(payload?.proxyRunning),
    proxy_base_url: safeText(payload?.proxyBaseUrl, 255),
    remote_share_running: Boolean(payload?.remoteShareRunning),
    remote_share_base_url: safeText(payload?.remoteShareBaseUrl, 255),
    remote_share_catalog: safeRemoteShareCatalog(payload?.remoteShareCatalog),
    remote_share_e2ee_policy:
      payload?.remoteShareE2eePolicy === "required" ? "required" : "off",
    remote_share_e2ee_public_key: safeText(payload?.remoteShareE2eePublicKey, 256),
    agent_detail_profile: safeText(payload?.agentDetailProfile, 16) || "concise",
    providers: safeLocalControlProviders(payload?.providers),
    routes: safeLocalControlRoutes(payload?.routes),
    agent_budgets: safeAgentBudgets(payload?.agentBudgets),
    ...(payload?.agentDefaults && typeof payload.agentDefaults === "object"
      ? { agent_defaults: payload.agentDefaults }
      : {}),
    ...(payload?.sessionLifecycle && typeof payload.sessionLifecycle === "object"
      ? { session_lifecycle: payload.sessionLifecycle }
      : {}),
    ...(payload?.claudeRuntime && typeof payload.claudeRuntime === "object"
      ? { claude_runtime: payload.claudeRuntime }
      : {}),
    ...(compatibility ? { compatibility } : {}),
    ...(payload?.updates?.supported === true ? { updates: payload.updates } : {}),
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetchFn(`${apiBase()}/cli/v1/local-control/runtime`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        "X-OriginRouter-Device-Id": auth.deviceId,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    return { ok: resp.ok, status: resp.status };
  } catch {
    return { ok: false, error: "request_failed" };
  } finally {
    clearTimeout(timer);
  }
}

export async function reportDailyUsage(payload, {
  account = captureRelayAccountContext(getStateDir()),
  fetchFn = globalThis.fetch,
  readCodingAuthFn = readCodingAuth,
  ensureFreshAccessTokenFn = ensureFreshAccessToken,
} = {}) {
  const auth = await resolveRelayAuth({ ...account, readCodingAuthFn, ensureFreshAccessTokenFn });
  if (auth.error) return { ok: false, error: auth.error };
  try {
    // The daemon wraps this fetch with the same DPoP transport as its
    // authenticated runtime heartbeat.
    const response = await fetchFn(`${apiBase()}/cli/v1/local-control/usage-daily`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${auth.token}`,
        "X-OriginRouter-Device-Id": auth.credential.deviceId,
      },
      body: JSON.stringify(payload),
      redirect: "error",
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
    });
    if (!response.ok || !relayAccountIsCurrent(account.expectedAccountStateDir, account.accountSelectionRoot)) {
      let errorCode = null;
      if (!response.ok) {
        try {
          const payload = await response.json();
          errorCode = payload?.detail?.code || payload?.code || null;
        } catch {}
      }
      return {
        ok: false,
        status: response.status,
        ...(errorCode ? { errorCode } : {}),
        ...(response.status === 404 && errorCode !== "device_not_found" ? { routeMissing: true } : {}),
      };
    }
    const envelope = await response.json();
    return { ok: envelope.code === 0 && envelope.data?.recorded === true, status: response.status };
  } catch {
    return { ok: false, error: "request_failed" };
  }
}

// `terminal.activity` was removed at the source (2026-10-07).
//
// The reporter counted PTY chunks/lines/bytes and posted a summary every 2 s
// whenever the terminal produced ANY byte. No layer of the chain consumed it:
// the CLI never read it back, the server registered a summary but kept it out
// of `_STEP_BY_EVENT` so it could not move `current_step`, and the App had no
// renderer or filter branch for it. Its only effect was 51k identical
// "Terminal activity detected" rows that crowded real turn events out of the
// App's most-recent-100 window — and, before the step tables above were fixed,
// the send/stop button flicker.

function approvalDecisionToRuntimeDecision(approval) {
  const decision = String(approval?.decision || "").trim().toLowerCase();
  if (decision === "allow") {
    return approval?.remember_for_session ? "approved_for_session" : "approved";
  }
  if (decision === "deny") {
    return "denied";
  }
  return "";
}

export async function pollResolvedApprovals({
  sessionId,
  stateDir = getStateDir(),
  fetchFn = globalThis.fetch,
  readCodingAuthFn = readCodingAuth,
  ensureFreshAccessTokenFn = ensureFreshAccessToken,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  limit = 20,
  expectedAccountStateDir,
  accountSelectionRoot: selectionRoot,
} = {}) {
  const normalizedSessionId = safeText(sessionId, 64);
  if (!normalizedSessionId) {
    return { ok: false, error: "invalid_session_id", approvals: [] };
  }
  const resolved = await resolveRelayAuth({
    stateDir,
    readCodingAuthFn,
    ensureFreshAccessTokenFn,
    expectedAccountStateDir,
    accountSelectionRoot: selectionRoot,
  });
  if (resolved.error) {
    return { ok: false, error: resolved.error, approvals: [] };
  }
  const { credential: auth, token } = resolved;
  if (typeof fetchFn !== "function") {
    return { ok: false, error: "fetch_unavailable", approvals: [] };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const url = new URL(`${apiBase()}/cli/v1/agent/approvals/decisions`);
    url.searchParams.set("session_id", normalizedSessionId);
    url.searchParams.set("limit", String(limit));
    const resp = await fetchFn(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        "X-OriginRouter-Device-Id": auth.deviceId,
      },
      signal: controller.signal,
    });
    if (!resp.ok) {
      return { ok: false, status: resp.status, approvals: [] };
    }
    const json = await resp.json().catch(() => ({}));
    if (!relayAccountIsCurrent(expectedAccountStateDir, selectionRoot)) {
      return { ok: false, error: "account_context_changed", approvals: [] };
    }
    const items = Array.isArray(json?.data?.approvals) ? json.data.approvals : [];
    const approvals = items
      .map((item) => {
        const approvalId = safeText(item?.approval_id, 64);
        const runtimeDecision = approvalDecisionToRuntimeDecision(item);
        if (!approvalId || !runtimeDecision) return null;
        return {
          approvalId,
          interactionId: safeText(item?.interaction_id, 191) || approvalId,
          sessionId: safeText(item?.session_id, 64) || normalizedSessionId,
          runtimeDecision,
          rememberForSession: Boolean(item?.remember_for_session),
          decidedAt: Number(item?.decided_at || 0),
        };
      })
      .filter(Boolean);
    return { ok: true, approvals };
  } catch {
    return { ok: false, error: "request_failed", approvals: [] };
  } finally {
    clearTimeout(timer);
  }
}

export function startApprovalDecisionPolling({
  sessionId,
  onDecision,
  stateDir = getStateDir(),
  fetchFn = globalThis.fetch,
  readCodingAuthFn = readCodingAuth,
  ensureFreshAccessTokenFn = ensureFreshAccessToken,
  intervalMs = DEFAULT_APPROVAL_POLL_INTERVAL_MS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  limit = 20,
  expectedAccountStateDir,
  accountSelectionRoot: selectionRoot,
} = {}) {
  if (typeof onDecision !== "function") {
    return () => {};
  }
  const seen = new Set();
  let timer = null;
  let stopped = false;
  let inFlight = false;

  const tick = async () => {
    if (stopped || inFlight) return;
    inFlight = true;
    try {
      const result = await pollResolvedApprovals({
        sessionId,
        stateDir,
        fetchFn,
        readCodingAuthFn,
        ensureFreshAccessTokenFn,
        timeoutMs,
        limit,
        expectedAccountStateDir,
        accountSelectionRoot: selectionRoot,
      });
      if (!result.ok) return;
      for (const approval of result.approvals) {
        if (!relayAccountIsCurrent(expectedAccountStateDir, selectionRoot)) return;
        if (!approval || seen.has(approval.approvalId)) continue;
        try {
          const applied = await onDecision({
            type: "agent.permission.resolve",
            sessionId: approval.sessionId,
            approvalId: approval.approvalId,
            callId: approval.interactionId,
            interactionId: approval.interactionId,
            decision: approval.runtimeDecision,
            decisionSource: "app_remote",
          });
          if (applied !== false) seen.add(approval.approvalId);
        } catch {
          // Keep the approval unseen so the next poll can retry delivery.
        }
      }
    } finally {
      inFlight = false;
    }
  };

  void tick();
  timer = setInterval(() => {
    void tick();
  }, Math.max(500, intervalMs));

  return () => {
    stopped = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  };
}
