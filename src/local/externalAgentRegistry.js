import { isAuthoritativeTurnIdle, isDeviceToolInteractionId } from "../runtime/pendingInteractionRegistry.js";
import { usageEventTokens } from "../usage/usageTypes.js";
import { clearProxySnapshot } from "../context/proxyPayloadTap.js";
import { randomUUID } from "node:crypto";
import { defaultConversationTitle, looksLikePlaceholderTitle } from "../agent/agentTitleSource.js";
import { redactAgentActivityText } from "../agent/bridgeProjections.js";
import { agentUserTurnAt, epochSeconds } from "../agent/agentRailClocks.js";
import { normalizeAgentWorkspacePath } from "../agent/agentRailKeys.js";
import { workspaceDisplayPath } from "../persistence/agentCatalog.js";
import { emptyHistory, isInitialHistoryRead } from "../agent/historyBody.js";

import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { readClaudeConversationHistory } from "../runtime/claudeConversationHistory.js";
import { readCodexConversationHistory } from "../adapters/codex/jsonlScanner.js";
import { agyTranscriptPath, readAgyConversationHistory } from '../adapters/agy/history.js';
import { isCollaborationSessionPayload } from "../runtime/agentSessionKind.js";
import { MAX_AGENT_EFFORT_LEVELS } from "../runtime/agentEffort.js";
import {
  canonicalTurnEventType,
  isSessionActivityEvent,
  normalizeTurnSeq,
  normalizeTurnState,
  turnStateForEvent,
} from "./turnStateTracker.js";

export { isCollaborationSessionPayload } from "../runtime/agentSessionKind.js";
export { canonicalTurnEventType, turnStateForEvent } from "./turnStateTracker.js";

const MANAGED_HEADLESS_STARTED_BY = new Set([
  "app-remote",
  "app-resume",
  "app-clear",
  "scheduled-task",
  "update-reopen",
]);

function isManagedHeadlessStartedBy(value) {
  return MANAGED_HEADLESS_STARTED_BY.has(safeText(value, 64));
}

const MAX_EVENTS = 500;
const MAX_COMMANDS = 200;
const STALE_AFTER_MS = 90_000;
// A detached row is retained so durable facts — above all the transcript
// locator — stay answerable after the process is gone. The retention is
// bounded; beyond it the oldest dead rows are evicted.
const MAX_DETACHED_SESSIONS = 200;
// The catalog statuses a live process can still be behind. The presence
// reconcile uses the same set.
const LIVE_STATUSES = new Set([
  "running",
  "starting",
  "waiting_approval",
  "waiting_input",
  "waiting_device",
]);

const RENDERABLE_HISTORY_EVENT_TYPES = new Set([
  "user.text",
  "user_message",
  "agent.text",
  "agent_message",
  "agent.thinking",
  "agent.tool_call.start",
  "agent.tool_call.end",
  "tool_call",
  "exec_command_begin",
  "exec_command_end",
  "patch_apply_begin",
  "patch_apply_end",
  "plan.updated",
  "agent.subagent.started",
  "agent.subagent.interacted",
  "agent.subagent.interrupted",
  "agent.subagent.completed",
  "agent.interaction.requested",
  "approval_requested",
  "interaction_requested",
  "agent.interaction.auto_resolved",
]);

export function hasRenderableHistoryMessages(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return false;
  return messages.some((msg) => {
    if (!msg || typeof msg !== "object") return false;
    const role = safeText(msg.role, 32).trim().toLowerCase();
    if (role === "user" || role === "assistant") {
      return Boolean(msg.attachments?.length) || String(msg.text ?? msg.content ?? "").trim().length > 0;
    }
    const event = msg.event && typeof msg.event === "object" ? msg.event : msg;
    const type = safeText(event.type || event.eventType || event.event_type, 96).trim();
    return RENDERABLE_HISTORY_EVENT_TYPES.has(type);
  });
}

export function isTranscriptExpectingEvent(event) {
  const type = canonicalTurnEventType(event?.type);
  return RENDERABLE_HISTORY_EVENT_TYPES.has(type)
    || type === "agent.task.started";
}

export function transcriptPendingReason(options, history, {
  live, launching, turnState, events, initialMessagePending, resumePending,
}) {
  if (!live || !isInitialHistoryRead(options) || history.hasMore ||
      hasRenderableHistoryMessages(history.messages)) return undefined;
  if (launching) return "launching";
  const state = normalizeTurnState(turnState);
  if (state && state !== "idle") return "active_turn";
  if (initialMessagePending || events.some(isTranscriptExpectingEvent)) return "activity";
  if (history.messages?.length > 0) return "bootstrap_metadata";
  if (resumePending) return "resume_pending";
  return undefined;
}

function nowIso() {
  return new Date().toISOString();
}

function safeText(value, maxLength) {
  return String(value || "").slice(0, maxLength);
}

function applyAuthoritativeTurnState(session, payload) {
  const incomingSeq = normalizeTurnSeq(payload?.turn_seq ?? payload?.turnSeq);
  const incomingState = normalizeTurnState(payload?.turn_state ?? payload?.turnState);
  if (incomingSeq <= 0 || !incomingState) return false;
  const currentSeq = normalizeTurnSeq(session?.turnSeq);
  if (incomingSeq > currentSeq) {
    session.turnSeq = incomingSeq;
    session.turnState = incomingState;
  }
  return true;
}

// Whether a run now holds a different conversation than it did.
//
// The provider's own id is what says which conversation this is: our own
// conversation id is minted per launch, so it cannot. The label the runtime
// sends is the label of the run, and it can change under the run — the
// catalog finds the row that already holds this conversation and moves the
// run onto it — without the reader going anywhere.
//
// So the provider's id decides whenever both sides know it. The label
// decides only when it is the only evidence there is: the run is learning
// which conversation it is in, or neither side knows the provider's id. A
// payload that says nothing about the conversation is not evidence of a
// change.
function conflictsWithAgyRun(session, payload) {
  const incoming = safeText(payload?.nativeSessionId, 191);
  return session?.agent === "agy" && incoming && session.nativeSessionId && incoming !== session.nativeSessionId;
}

function conversationChangedFor(session, payload = {}) {
  const native = safeText(payload.nativeSessionId, 191);
  const held = safeText(session?.nativeSessionId, 191);
  if (native && held) return native !== held;
  if (held && !native) return false;
  const label = safeText(payload.conversationId, 96);
  const heldLabel = safeText(session?.conversationLabel, 96);
  return Boolean(label && heldLabel && label !== heldLabel);
}

// Turn activity is latched by turn events alone (see `turnStateForEvent`).
// `session.status` describes the long-lived CLI process: a healthy idle Agent
// sits at `running` for hours, so it must never imply an active turn. Pending
// interactions are the authoritative source for the waiting states because the
// latch cannot observe an approval that expired without an event.
function resolveTurnState(session, publicStatus) {
  if (publicStatus === "waiting_approval" || publicStatus === "waiting_input") {
    return publicStatus;
  }
  if (publicStatus === "waiting_device") return "waiting_device";
  if (publicStatus === "starting") return "starting";
  // A process that is gone cannot own a turn, whatever the latch last saw.
  if (publicStatus !== "running") return "idle";
  const latched = safeText(session?.turnState, 32);
  if (normalizeTurnSeq(session?.turnSeq) > 0) {
    if (
      latched === "running"
      || latched === "waiting_approval"
      || latched === "waiting_input"
      || latched === "waiting_device"
    ) {
      return latched;
    }
    return "idle";
  }
  return latched === "running" ? "running" : "idle";
}

function isInternalTelemetryActivity(event) {
  if (event?.type !== "agent.activity") return false;
  return new Set([
    "commands_changed",
    "context_usage",
    "hook",
    "mcp_status",
    "memory_recall",
    "notification",
    "rate_limit",
    "settings_applied",
  ]).has(safeText(event?.activity, 64));
}

const USER_ACTIVITY_COMMAND_TYPES = new Set([
  "agent.message",
  "agent.command",
  "terminal.input",
  "agent.interaction.resolve",
  "agent.mode.set",
  "agent.model.set",
  "agent.effort.set",
  "agent.autonomy.set",
]);

function approvalPolicySummary(value) {
  if (!value || typeof value !== "object") return null;
  const id = safeText(value.id, 64);
  const revision = safeText(value.revision, 128);
  if (!id || !revision) return null;
  return {
    id,
    name: safeText(value.name, 128) || id,
    revision,
    source: safeText(value.source, 32) || "device",
  };
}

function aiReviewPolicySummary(value) {
  if (!value || typeof value !== "object") return null;
  const templateId = safeText(value.templateId, 84);
  const contentHash = safeText(value.contentHash, 64);
  const version = Number(value.version);
  if (!templateId || !/^[a-f0-9]{64}$/.test(contentHash) || !Number.isSafeInteger(version) || version < 0) return null;
  return { templateId, contentHash, version, name: safeText(value.name, 128) || templateId };
}

function approvalPolicyCapabilitiesSummary(value) {
  if (!value || typeof value !== "object") return null;
  const versions = Array.isArray(value.versions)
    ? value.versions.map(Number).filter(Number.isInteger).slice(0, 8)
    : [];
  const latestVersion = Number(value.latest_version);
  if (!versions.length || !Number.isInteger(latestVersion)) return null;
  return {
    versions,
    latest_version: latestVersion,
    registry_hash: safeText(value.registry_hash, 64),
  };
}

const CLAUDE_PLAN_EXTS = new Set([".md", ".markdown"]);
const CODEX_GENERATED_IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg"]);

/**
 * Declares session-scoped native artifact roots outside `cwd` for each
 * supported agent runtime. New coding agents that emit deliverables outside
 * `cwd` register one entry here without changing transport, OSS encryption,
 * or the App Inspector UI.
 */
export function resolveAgentArtifactRoots(session, { home = homedir() } = {}) {
  const agent = safeText(session?.agent, 32).toLowerCase();
  const roots = [];
  if (agent === "agy") {
    let brainDir = null;
    if (typeof session?.transcriptPath === "string" && session.transcriptPath.trim()) {
      // .../.gemini/antigravity-cli/brain/<nativeSessionId>/.system_generated/logs/transcript.jsonl
      const candidate = dirname(dirname(dirname(session.transcriptPath)));
      if (candidate && candidate !== "." && candidate !== "/") brainDir = candidate;
    } else if (session?.nativeSessionId) {
      const tp = agyTranscriptPath(session.nativeSessionId, home);
      if (tp) brainDir = dirname(dirname(dirname(tp)));
    }
    if (brainDir) {
      roots.push({
        namespace: "artifacts",
        dir: brainDir,
        blockedSegments: [".system_generated", ".user_uploaded"],
      });
    }
  } else if (agent === "claude") {
    const claudeDir = process.env.CLAUDE_CONFIG_DIR || join(home, ".claude");
    roots.push({
      namespace: "plans",
      dir: join(claudeDir, "plans"),
      allowedExts: CLAUDE_PLAN_EXTS,
    });
  } else if (agent === "codex") {
    const codexDir = process.env.CODEX_HOME || join(home, ".codex");
    roots.push({
      namespace: "generated_images",
      dir: join(codexDir, "generated_images"),
      allowedExts: CODEX_GENERATED_IMAGE_EXTS,
    });
  }
  return roots;
}

const historyReaders = new Map([
  ['agy', readAgyConversationHistory],
  ['claude', readClaudeConversationHistory],
  ['codex', readCodexConversationHistory],
]);

export class ExternalAgentRegistry {
  constructor({ now = () => Date.now(), catalog = null, runtimeTaskStore = null, attachmentStore = null } = {}) {
    this.now = now;
    this.catalog = catalog;
    this.attachmentStore = attachmentStore;
    this.runtimeTaskStore = runtimeTaskStore;
    this.sessions = new Map();
    // Cursors are process-local. Consumers use this id to detect a daemon
    // restart before applying a cursor from the previous process.
    this.eventStreamId = `local_stream_${randomUUID()}`;
    this.eventCursor = 0;
    this.listeners = new Set();
    this.rehydrate();
  }

  subscribe(listener) {
    if (typeof listener !== "function") return () => {};
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  has(sessionId) {
    return this.sessions.has(String(sessionId || ""));
  }

  // The registry holds two kinds of fact with different lifetimes. Attachment
  // — is the Agent process here? — is volatile and dies with the daemon. The
  // run's identity — its session id, the conversation it belongs to, where
  // its transcript lives — is durable and already written to the catalog by
  // `register`.
  //
  // Rebuilding the durable half on boot is what keeps a finished session
  // answerable: `history()` reads the transcript the row still names, and
  // `session_not_registered` once again means "this daemon never heard of
  // the run" instead of "the run ended".
  //
  // A run the catalog last saw as `running` is kept `running` for one stale
  // window: if its wrapper survived the restart it calls home within seconds
  // (`noteWrapperContact` re-attaches it), and if it did not, `expireStale`
  // finishes the row and the catalog entry with the same bookkeeping an
  // unregister would have done. Every other status is dead for certain and
  // stays dead.
  rehydrate() {
    if (!this.catalog?.listRunsForRegistry) return;
    let rows;
    try {
      rows = this.catalog.listRunsForRegistry();
    } catch (error) {
      console.error(
        `[agent-registry] rehydrating from the catalog failed: `
        + `${error?.message || error}`,
      );
      return;
    }
    for (const row of rows || []) {
      const sessionId = safeText(row.originrouter_session_id, 64);
      if (!sessionId || this.sessions.has(sessionId)) continue;
      const startedAtMs = Date.parse(row.started_at) || 0;
      const exitedAtMs = Date.parse(row.exited_at) || 0;
      const status = safeText(row.status, 32);
      // Any status that could still describe a live process — the same set
      // the presence reconcile treats as live — earns the re-attach window.
      // It lands as `running` because that is the only live status
      // `expireStale` and `requireActive` understand; the finer waiting
      // states rebuild themselves from the first event after re-attach.
      const live = LIVE_STATUSES.has(status);
      // The field set mirrors `register` minus everything only a live
      // process provides. Both halves must stay in sync: `project` reads all
      // of it, and an unlisted field comes back `undefined` on the wire.
      this.sessions.set(sessionId, {
        sessionId,
        sessionKind: isCollaborationSessionPayload({
          sessionId,
          runId: row.run_id,
          startedBy: row.started_by,
        })
          ? "collaboration"
          : "interactive",
        agent: safeText(row.agent_type, 32) || "unknown",
        runtime: safeText(row.runtime, 64),
        supportsRuntimeRecovery: false,
        supportsDeviceTools: false,
        title:
          safeText(row.title, 191)
          || defaultConversationTitle(row.agent_type || "Agent"),
        deviceId: safeText(row.device_id, 191),
        deviceName: safeText(row.device_name, 191),
        cwd: safeText(row.workspace_path, 1024),
        pid: Number(row.pid) || null,
        startedBy: safeText(row.started_by, 64),
        managed: isManagedHeadlessStartedBy(row.started_by),
        status: live ? "running" : status || "stopped",
        conversationId: safeText(row.conversation_id, 96) || sessionId,
        conversationLabel: safeText(row.conversation_id, 96) || sessionId,
        nativeSessionId: safeText(row.native_session_id, 191),
        transcriptPath: safeText(row.transcript_locator, 4096),
        startedAt: safeText(row.started_at, 64) || nowIso(),
        lastTurnAt: Number(row.last_turn_at) || epochSeconds(row.started_at),
        // The grace window is what separates "the catalog thinks it is
        // running" from "it is running": it starts now, and the first
        // wrapper call re-attaches the row before `expireStale` retires it.
        lastSeenAtMs: live ? this.now() : exitedAtMs || startedAtMs || this.now(),
        lastActivityAtMs: Date.parse(row.last_activity_at) || exitedAtMs || startedAtMs || this.now(),
        idleStopRequestedAtMs: null,
        attached: false,
        attachedAtMs: startedAtMs || null,
        detachedAtMs: live ? null : exitedAtMs || startedAtMs || this.now(),
        events: [],
        eventIds: new Set(),
        eventSequence: 0,
        syncStreamId: randomUUID(),
        commands: [],
        commandSequence: 0,
        commandStreamId: `local_commands_${randomUUID()}`,
        pendingInteractions: new Set(),
        pendingInteractionRequests: new Map(),
        pendingInteractionKinds: new Map(),
        mode: "default",
        modeControl: "unsupported",
        availableModes: [],
        model: row.native_config === 1 || row.agent_type === 'agy' ? row.model || null : null,
        modelProvider: null,
        modelSource: row.native_config === 1 || row.agent_type === 'agy' ? 'native' : 'device',
        modelControl: "unsupported",
        effort: null,
        effortControl: "unsupported",
        availableEfforts: [],
        autonomyRevision: 0,
        autonomyProfile: "manual",
        autonomyControl: "unsupported",
        availableAutonomyProfiles: [],
        allowedAutonomyScopes: [],
        availableAutonomyScopes: [],
        approvalPolicy: null,
        aiReviewPolicy: null,
        autonomyStatus: null,
        controlResults: new Map(),
        approvalPolicyCapabilities: null,
        detailProfile: "concise",
        detailSource: "builtin_default",
        currentStep: "Stopped",
        turnState: "idle",
        turnSeq: 0,
      });
    }
    this.evictDetachedOverflow();
  }

  // The retained half of the map is bounded. Detached rows are evicted oldest
  // first; a detached row that is still `running` is in its re-attach window
  // and is never evicted by retention.
  evictDetachedOverflow() {
    const detached = [...this.sessions.values()].filter(
      (session) => session.attached === false && session.status !== "running",
    );
    if (detached.length <= MAX_DETACHED_SESSIONS) return;
    const evict = detached.length - MAX_DETACHED_SESSIONS;
    detached.sort(
      (a, b) =>
        (Number(a.detachedAtMs) || Number(a.lastSeenAtMs) || 0)
        - (Number(b.detachedAtMs) || Number(b.lastSeenAtMs) || 0),
    );
    for (const session of detached.slice(0, evict)) {
      this.sessions.delete(session.sessionId);
    }
  }

  // Every wrapper endpoint is a live call: a session that asks its daemon
  // anything proves its process is still here. Attachment is authoritative
  // presence, so the proof re-attaches a detached row rather than leaving it
  // to contradict the very call it just answered.
  noteWrapperContact(sessionId) {
    const session = this.sessions.get(String(sessionId || ""));
    if (!session || session.attached !== false) return;
    session.attached = true;
    session.attachedAtMs = this.now();
    session.detachedAtMs = null;
    session.lastSeenAtMs = this.now();
    if (session.status !== "running") session.status = "running";
    this.notify("updated", session.sessionId, {
      status: "running",
      attached: true,
      attachedAt: new Date(session.attachedAtMs).toISOString(),
    });
  }

  isCollaborationSession(sessionId) {
    return this.sessions.get(String(sessionId || ""))?.sessionKind === "collaboration";
  }

  notify(type, sessionId, payload = {}) {
    for (const listener of this.listeners) {
      try {
        listener({ type, sessionId, payload });
      } catch {}
    }
  }

  // Attachment is the CLI's first-class presence fact: an Agent process is
  // attached from registration until it unregisters or goes stale. Cloud and
  // App state are projections of this, never a second source of truth.
  attachmentOf(sessionId) {
    const session = this.sessions.get(String(sessionId || ""));
    if (!session) return null;
    const status = this.publicStatus(session);
    const currentStep = status === "waiting_approval"
      ? "Waiting for approval"
      : status === "waiting_input"
        ? "Waiting for input"
        : status === "running"
          ? session.currentStep
          : status === "starting"
            ? "Starting"
            : "Stopped";
    return {
      sessionId: session.sessionId,
      attached: session.attached !== false,
      status,
      current_step: currentStep,
      attachedAtMs: Number(session.attachedAtMs) || null,
      detachedAtMs: Number(session.detachedAtMs) || null,
      lastSeenAtMs: Number(session.lastSeenAtMs) || null,
      attached_at: session.attachedAtMs
        ? new Date(session.attachedAtMs).toISOString()
        : null,
      detached_at: session.detachedAtMs
        ? new Date(session.detachedAtMs).toISOString()
        : null,
      last_activity_at: session.lastSeenAtMs
        ? new Date(session.lastSeenAtMs).toISOString()
        : null,
    };
  }

  /**
   * Return an active, attached session currently owning the given conversation
   * or provider native session, or null when none is live. Expires stale rows
   * first so a dead process never falsely blocks a resume.
   */
  findActiveSessionByConversation({
    conversationId = "",
    agentType = "",
    nativeSessionId = "",
    excludeSessionId = "",
  } = {}) {
    this.expireStale();
    const targetConversation = safeText(conversationId, 96);
    const targetAgent = safeText(agentType, 32).toLowerCase();
    const targetNative = safeText(nativeSessionId, 191);
    const excluded = safeText(excludeSessionId, 64);
    if (!targetConversation && !targetNative) return null;
    for (const session of this.sessions.values()) {
      if (excluded && session.sessionId === excluded) continue;
      if (session.attached === false) continue;
      const status = this.publicStatus(session);
      if (!LIVE_STATUSES.has(status)) continue;
      const matchesConversation = Boolean(
        targetConversation && session.conversationId === targetConversation,
      );
      const matchesNative = Boolean(
        targetNative
        && session.nativeSessionId === targetNative
        && (!targetAgent || session.agent === targetAgent),
      );
      if (!matchesConversation && !matchesNative) continue;
      return {
        sessionId: session.sessionId,
        conversationId: session.conversationId,
        agent: session.agent,
        nativeSessionId: session.nativeSessionId,
        status,
        pid: session.pid || null,
        managed: Boolean(session.managed),
      };
    }
    return null;
  }

  registerLaunching(payload) {
    const sessionId = safeText(payload?.sessionId, 64);
    if (!sessionId) throw new Error("sessionId is required");
    const existing = this.sessions.get(sessionId);
    // If the child process already registered before the supervisor finished
    // bookkeeping, never downgrade the live session back to `starting`.
    if (existing) return this.project(existing);
    this.catalog?.requireUndeletedIdentity?.({ ...payload, sessionId });
    const nowMs = this.now();
    const agent = safeText(payload?.agent, 32) || "unknown";
    const conversationId = safeText(payload?.conversationId, 96) || sessionId;
    const syncStreamId = randomUUID();
    const events = [];
    const eventIds = new Set();
    let eventSequence = 0;
    const initialMessage = String(payload?.initialMessage || "").trim();
    if (initialMessage && !payload?.isResume) {
      eventSequence = 1;
      this.eventCursor += 1;
      const launchEventId = `local-message-launch:${sessionId}`;
      events.push({
        eventId: launchEventId,
        sessionId,
        type: "user.text",
        provider: agent,
        text: initialMessage,
        localSequence: eventSequence,
        syncStreamId,
        localCursor: this.eventCursor,
        createdAt: Math.floor(nowMs / 1000),
      });
      eventIds.add(launchEventId);
    }
    const persistedTranscriptPath = payload?.isResume
      ? safeText(this.catalog?.getConversationTranscriptLocator?.(conversationId), 4096)
      : "";
    const session = {
      sessionId,
      sessionKind: isCollaborationSessionPayload({ ...payload, sessionId })
        ? "collaboration" : "interactive",
      agent,
      runtime: safeText(payload?.runtime, 64),
      supportsSubagentInput: false,
      supportsRuntimeRecovery: false,
      supportsDeviceTools: false,
      title: safeText(payload?.title, 191) || defaultConversationTitle(agent || "Agent"),
      deviceId: safeText(payload?.deviceId, 191),
      deviceName: safeText(payload?.deviceName, 191),
      cwd: safeText(payload?.cwd, 1024),
      injectionToolGroups: Array.isArray(payload?.injectionToolGroups) ? payload.injectionToolGroups.filter(
        (group) => group === "remote_env" || group === "scheduled" || group === "drive",
      ) : existing?.injectionToolGroups,
      customInstructionsTokens: Number(payload?.customInstructionsTokens) || 0,
      contextMetadata: null,
      contextMcpStatus: null,
      contextRuntimeVersion: null,
      contextUsage: null,
      pid: Number(payload?.pid) || null,
      startedBy: safeText(payload?.startedBy || payload?.started_by, 64) || "app-remote",
      managed: true,
      status: "starting",
      launching: true,
      conversationId,
      conversationLabel: conversationId,
      nativeSessionId: safeText(payload?.nativeSessionId, 191),
      transcriptPath: safeText(payload?.transcriptPath, 4096) || persistedTranscriptPath || "",
      startedAt: nowIso(),
      startedAtMs: nowMs,
      resumePending: payload?.isResume === true && !persistedTranscriptPath && !payload?.transcriptPath,
      lastSeenAtMs: nowMs,
      lastActivityAtMs: nowMs,
      idleStopRequestedAtMs: null,
      attached: true,
      attachedAtMs: nowMs,
      detachedAtMs: null,
      events,
      eventIds,
      eventSequence,
      syncStreamId,
      commands: [],
      commandMenu: [],
      promptCapabilities: {},
      usage: null,
      commandSequence: 0,
      commandStreamId: `local_commands_${randomUUID()}`,
      pendingInteractions: new Set(),
      pendingInteractionRequests: new Map(),
      pendingInteractionKinds: new Map(),
      mode: "default",
      modeControl: "unsupported",
      availableModes: [],
      model: null,
      modelProvider: null,
      modelSource: payload?.nativeConfig === true || agent === "agy" ? "native" : "device",
      modelControl: "unsupported",
      availableModels: [],
      effort: null,
      effortControl: "unsupported",
      availableEfforts: [],
      autonomyRevision: 0,
      autonomyProfile: safeText(payload?.autonomyProfile || payload?.permissionProfile, 32) || "manual",
      autonomyControl: "unsupported",
      availableAutonomyProfiles: [],
      allowedAutonomyScopes: [],
      availableAutonomyScopes: [],
      approvalPolicy: null,
      aiReviewPolicy: null,
      autonomyStatus: null,
      controlResults: new Map(),
      approvalPolicyCapabilities: null,
      detailProfile: "concise",
      detailSource: "builtin_default",
      currentStep: "Starting",
      turnState: "starting",
      turnSeq: 0,
    };
    this.sessions.set(sessionId, session);
    const projected = this.project(session);
    this.notify("registered", sessionId, {
      ...payload,
      session: projected,
    });
    return projected;
  }

  register(payload) {
    const sessionId = safeText(payload?.sessionId, 64);
    if (!sessionId) throw new Error("sessionId is required");
    this.catalog?.requireUndeletedIdentity?.({ ...payload, sessionId });
    const existing = this.sessions.get(sessionId);
    if (conflictsWithAgyRun(existing, payload)) return this.project(existing);
    const incomingConversationId = safeText(payload?.conversationId, 96);
    const conversationChanged = existing
      ? conversationChangedFor(existing, {
        conversationId: incomingConversationId,
        nativeSessionId: payload?.nativeSessionId,
      })
      : false;
    const incomingTurnSeq = normalizeTurnSeq(payload?.turn_seq ?? payload?.turnSeq);
    const incomingTurnState = normalizeTurnState(payload?.turn_state ?? payload?.turnState);
    const existingTurnSeq = normalizeTurnSeq(existing?.turnSeq);
    let initialTurnState = "idle";
    let initialTurnSeq = existingTurnSeq;
    if (conversationChanged) {
      clearProxySnapshot(sessionId);
      initialTurnState = "idle";
      const maxSeq = Math.max(existingTurnSeq, incomingTurnSeq);
      initialTurnSeq = maxSeq > 0
        ? (incomingTurnSeq > existingTurnSeq && incomingTurnState === "idle"
          ? incomingTurnSeq
          : maxSeq + 1)
        : 0;
    } else if (incomingTurnSeq > 0 && incomingTurnState) {
      if (incomingTurnSeq >= existingTurnSeq) {
        initialTurnState = incomingTurnState;
        initialTurnSeq = incomingTurnSeq;
      } else {
        initialTurnState = existing?.turnState || "idle";
        initialTurnSeq = existingTurnSeq;
      }
    } else if (
      !existing?.launching &&
      ["running", "waiting_approval", "waiting_input"].includes(
        safeText(payload?.turnState || payload?.turn_state, 32),
      )
    ) {
      initialTurnState = "running";
    }
    const session = {
      sessionId,
      sessionKind: existing?.sessionKind === "collaboration"
        || isCollaborationSessionPayload({ ...payload, sessionId })
        ? "collaboration" : "interactive",
      agent: safeText(payload?.agent, 32) || "unknown",
      runtime: safeText(payload?.runtime, 64) || existing?.runtime || "",
      supportsSubagentInput: payload?.supportsSubagentInput === true,
      supportsRuntimeRecovery: payload?.supportsRuntimeRecovery === true,
      supportsDeviceTools: payload?.supportsDeviceTools === true,
      // A session registers before it has a title of its own, so the
      // placeholder stands until the agent produces one.
      title:
        safeText(payload?.title, 191)
        || defaultConversationTitle(payload?.agent || "Agent"),
      deviceId: safeText(payload?.deviceId, 191),
      deviceName: safeText(payload?.deviceName, 191),
      cwd: safeText(payload?.cwd, 1024),
      pid: Number(payload?.pid) || null,
      startedBy: safeText(payload?.startedBy || payload?.started_by, 64) || existing?.startedBy || "",
      managed: payload?.managed === true
        || existing?.managed === true
        || isManagedHeadlessStartedBy(payload?.startedBy || payload?.started_by),
      status: "running",
      conversationId:
        incomingConversationId ||
        existing?.conversationId ||
        sessionId,
      // The label the runtime named. It is the label of this run, and it is
      // kept apart from the conversation's own id: the catalog may find the
      // row that already holds this conversation and move the run onto it,
      // and the label then changes without the reader going anywhere.
      conversationLabel:
        incomingConversationId ||
        existing?.conversationLabel ||
        sessionId,
      nativeSessionId:
        safeText(payload?.nativeSessionId, 191) ||
        existing?.nativeSessionId ||
        "",
      transcriptPath:
        safeText(payload?.transcriptPath, 4096) ||
        existing?.transcriptPath ||
        safeText(
          this.catalog?.getConversationTranscriptLocator?.(
            incomingConversationId || existing?.conversationId || sessionId,
          ),
          4096,
        ) ||
        "",
      startedAt:
        safeText(payload?.startedAt, 64) || existing?.startedAt || nowIso(),
      startedAtMs: existing?.startedAtMs ?? (Date.parse(payload?.startedAt || "") || this.now()),
      resumePending: !conversationChanged &&
        (payload?.resumePending === true || existing?.resumePending === true),
      lastTurnAt: conversationChanged || existing?.launching
        ? Math.floor(this.now() / 1000)
        : existing?.lastTurnAt || epochSeconds(payload?.startedAt) || Math.floor(this.now() / 1000),
      lastSeenAtMs: this.now(),
      lastActivityAtMs:
        (!existing || conversationChanged || existing.launching || !LIVE_STATUSES.has(existing.status))
          ? this.now()
          : (Number(existing.lastActivityAtMs) || this.now()),
      idleStopRequestedAtMs:
        (!existing || conversationChanged || existing.launching || !LIVE_STATUSES.has(existing.status))
          ? null
          : (existing.idleStopRequestedAtMs || null),
      // Re-registration is a fresh attach. The previous detach (if any) is
      // cleared so the cloud projection flips back to attached on one fact
      // instead of inferring it from a later event.
      attached: true,
      attachedAtMs: this.now(),
      detachedAtMs: null,
      events: conversationChanged ? [] : existing?.events || [],
      eventIds:
        (!conversationChanged && existing?.eventIds) ||
        new Set(
          (conversationChanged ? [] : existing?.events || [])
            .map((event) => safeText(event?.eventId, 96))
            .filter(Boolean),
        ),
      eventSequence: conversationChanged ? 0 : existing?.eventSequence || 0,
      syncStreamId: (!conversationChanged && existing?.syncStreamId) || randomUUID(),
      commands: existing?.commands || [],
      // The command *menu* the session advertises (slash commands it can
      // answer for `agent.command`). Kept apart from `commands`, which is the
      // pending-command queue the session poller drains.
      commandMenu: Array.isArray(payload?.commandMenu)
        ? payload.commandMenu.slice(0, 128)
        : existing?.commandMenu || [],
      promptCapabilities: existing?.promptCapabilities || {},
      usage: conversationChanged ? null : existing?.usage || null,
      contextUsage: conversationChanged ? null : existing?.contextUsage || null,
      contextMetadata: conversationChanged ? null : existing?.contextMetadata || null,
      contextMcpStatus: conversationChanged ? null : existing?.contextMcpStatus || null,
      contextRuntimeVersion: conversationChanged ? null : existing?.contextRuntimeVersion || null,
      commandSequence: existing?.commandSequence || 0,
      commandStreamId: existing?.commandStreamId || `local_commands_${randomUUID()}`,
      pendingInteractions:
        conversationChanged
          ? new Set()
          : existing?.pendingInteractions || new Set(),
      pendingInteractionRequests:
        conversationChanged
          ? new Map()
          : existing?.pendingInteractionRequests || new Map(),
      pendingInteractionKinds:
        conversationChanged
          ? new Map()
          : existing?.pendingInteractionKinds || new Map(),
      mode: safeText(payload?.mode, 32) || existing?.mode || "default",
      modeControl:
        safeText(payload?.modeControl, 16) ||
        existing?.modeControl ||
        "unsupported",
      availableModes: Array.isArray(payload?.availableModes)
        ? payload.availableModes.slice(0, 16)
        : existing?.availableModes || [],
      // The session's own model. Null means the session follows the device
      // route, which is the default and the fallback.
      //
      // Not the register payload's `model`: that one names the model the
      // *device* is routed to, which is the device's fact and belongs to the
      // catalog. The session's own model is the runtime's word — it states
      // the model when the session starts and again on every change — and
      // that event is the only thing that writes this field. Reading the
      // payload's model here put a model the session had not chosen on a
      // session that had chosen none, and the two readings disagreed about
      // what the field meant.
      model: (existing?.model ?? safeText(payload?.sessionModel, 191)) || null,
      modelProvider: existing?.modelProvider ?? null,
      modelSource: existing?.modelSource || (payload.nativeConfig === true || payload.agent === 'agy' ? 'native' : 'device'),
      // Same rule as effort: the runtime folds its last model status into the
      // register metadata, so a rebuilt record keeps the model and whether it
      // can be changed — the payload's `model` stays reserved for the device
      // route it names.
      modelControl:
        safeText(payload?.modelControl, 16) ||
        existing?.modelControl ||
        "unsupported",
      availableModels: Array.isArray(payload?.availableModels)
        ? payload.availableModels.slice(0, 256)
        : existing?.availableModels || [],
      // The session's own reasoning effort. Null means the runtime has not
      // said yet — the runtime owns the vocabulary, so the App renders the
      // level list it publishes rather than a list of its own.
      //
      // The control and the list of levels are the runtime's capability, and
      // they are told at registration: a daemon that restarts rebuilds the
      // session record from this payload, and a session that came back
      // without its levels came back without a control.
      effort: existing?.effort ?? null,
      effortControl:
        safeText(payload?.effortControl, 16) ||
        existing?.effortControl ||
        "unsupported",
      availableEfforts: Array.isArray(payload?.availableEfforts)
        ? payload.availableEfforts.slice(0, MAX_AGENT_EFFORT_LEVELS)
        : existing?.availableEfforts || [],
      autonomyRevision: existing?.autonomyRevision || 0,
      autonomyProfile:
        existing?.autonomyStatus?.autonomyProfile || safeText(payload?.autonomyProfile, 32) ||
        existing?.autonomyProfile ||
        "manual",
      autonomyControl:
        safeText(payload?.autonomyControl, 16) ||
        existing?.autonomyControl ||
        "unsupported",
      availableAutonomyProfiles: Array.isArray(
        payload?.availableAutonomyProfiles,
      )
        ? payload.availableAutonomyProfiles.slice(0, 8)
        : existing?.availableAutonomyProfiles || [],
      allowedAutonomyScopes: Array.isArray(payload?.allowedAutonomyScopes)
        ? payload.allowedAutonomyScopes.slice(0, 32)
        : existing?.allowedAutonomyScopes || [],
      availableAutonomyScopes: Array.isArray(payload?.availableAutonomyScopes)
        ? payload.availableAutonomyScopes.slice(0, 32)
        : existing?.availableAutonomyScopes || [],
      approvalPolicy:
        Object.hasOwn(payload, "approvalPolicy")
          ? approvalPolicySummary(payload.approvalPolicy)
          : existing?.approvalPolicy || null,
      aiReviewPolicy: Object.hasOwn(payload || {}, "aiReviewPolicy")
        ? aiReviewPolicySummary(payload.aiReviewPolicy)
        : existing?.aiReviewPolicy || null,
      autonomyStatus: existing?.autonomyStatus || null,
      controlResults: existing?.controlResults || new Map(),
      approvalPolicyCapabilities:
        approvalPolicyCapabilitiesSummary(payload?.approvalPolicyCapabilities) ||
        existing?.approvalPolicyCapabilities ||
        null,
      detailProfile:
        safeText(payload?.detailProfile, 16) ||
        existing?.detailProfile ||
        "concise",
      detailSource:
        safeText(payload?.detailSource, 32) ||
        existing?.detailSource ||
        "builtin_default",
      currentStep: conversationChanged || existing?.launching
        ? "Running locally"
        : existing?.currentStep || "Running locally",
      launching: false,
      // Registration of a fresh process starts idle so a dead run never
      // resurrects a stale stop button. A live wrapper reconnecting after a
      // transient bridge drop or daemon restart reports its own latched turn
      // state and monotonic `turnSeq` so an in-flight turn (e.g. a long command
      // or native prompt) does not falsely flip to idle, and stale registrations
      // can never regress a newer turn sequence.
      turnState: initialTurnState,
      turnSeq: initialTurnSeq,
    };
    if (session.transcriptPath) session.resumePending = false;
    this.sessions.set(sessionId, session);
    try {
      const existingConversation = this.catalog?.listConversations?.({
        conversationId: session.conversationId, includeArchived: true, limit: 1,
      })?.[0];
      const incomingTitle = safeText(payload?.title, 191);
      const reusingExistingAutoTitle = Boolean(
        existingConversation
        && !existingConversation.title_is_custom
        && incomingTitle
        && incomingTitle === safeText(existingConversation.title, 191),
      );
      const conversation = this.catalog?.upsertSession({
        ...payload, sessionKind: session.sessionKind,
        lastTurnAt: session.lastTurnAt,
        // A registration can carry an old launch title across reconnects or
        // resumes. It may name a new conversation, but it must neither undo a
        // later rename nor promote an existing automatic title to custom.
        titleIsCustom: payload.titleIsCustom === true
          && !existingConversation?.title_is_custom
          && !reusingExistingAutoTitle,
      });
      // The catalog may know a better label for this conversation: a
      // resumed conversation is the row that already holds it, and every run
      // of one conversation carries the same id.
      //
      // The label is not the identity — the provider's id is — so a label
      // that changes here is not the reader switching conversation, and the
      // run keeps the history it has.
      const adopted = safeText(conversation?.conversation_id, 96);
      if (adopted && adopted !== session.conversationId) {
        session.conversationId = adopted;
      }
      this.adoptConversationTitle(session, conversation);
    } catch (error) {
      if (error.code === "agent_conversation_deleted") {
        this.sessions.delete(sessionId);
        throw error;
      }
      // The catalog refused the write. The run still works — it is the
      // App's view of the conversation that is degraded — but a failure
      // that is not reported is a failure nobody can fix.
      console.error(
        `[agent-registry] the catalog refused the write for ${sessionId}: `
        + `${error?.message || error}`,
      );
    }
    this.notify("registered", sessionId, {
      ...payload,
      session: this.project(session),
    });
    return this.project(session);
  }

  update(sessionId, payload = {}) {
    const session = this.require(sessionId);
    if (conflictsWithAgyRun(session, payload)) return this.project(session);
    this.catalog?.requireUndeletedIdentity?.({ ...session, ...payload, sessionId });
    this.noteWrapperContact(sessionId);
    const nextConversationId = safeText(payload.conversationId, 96);
    // A run that now holds a different conversation starts over: the events
    // and the pending interactions it collected belong to the conversation it
    // left.
    //
    // Which conversation it holds is decided by the provider's id, not by the
    // label — the label is the run's own, and the catalog may move the run
    // onto the row that already holds this conversation without the reader
    // going anywhere.
    if (conversationChangedFor(session, payload)) {
      clearProxySnapshot(sessionId);
      session.resumePending = false;
      session.usage = null;
      session.contextUsage = null;
      session.contextMetadata = null;
      session.contextMcpStatus = null;
      session.contextRuntimeVersion = null;
      if (nextConversationId) {
        session.conversationId = nextConversationId;
        session.conversationLabel = nextConversationId;
      }
      session.events = [];
      session.eventIds = new Set();
      session.eventSequence = 0;
      session.syncStreamId = randomUUID();
      session.pendingInteractions = new Set();
      session.pendingInteractionRequests = new Map();
      session.pendingInteractionKinds = new Map();
      session.currentStep = "Running locally";
      const incomingSeq = normalizeTurnSeq(payload.turn_seq ?? payload.turnSeq);
      const incomingState = normalizeTurnState(payload.turn_state ?? payload.turnState);
      const currentSeq = normalizeTurnSeq(session.turnSeq);
      const maxSeq = Math.max(currentSeq, incomingSeq);
      session.turnState = "idle";
      session.turnSeq = maxSeq > 0
        ? (incomingSeq > currentSeq && incomingState === "idle"
          ? incomingSeq
          : maxSeq + 1)
        : 0;
    } else if (nextConversationId && nextConversationId !== session.conversationLabel) {
      session.conversationLabel = nextConversationId;
    }
    if (payload.nativeSessionId) {
      session.nativeSessionId = safeText(payload.nativeSessionId, 191);
    }
    if (payload.transcriptPath) {
      session.transcriptPath = safeText(payload.transcriptPath, 4096);
      if (session.transcriptPath) session.resumePending = false;
    }
    if (Number.isInteger(Number(payload.pid)) && Number(payload.pid) > 0) {
      session.pid = Number(payload.pid);
    }
    if (payload.status) session.status = safeText(payload.status, 32);
    // The title the agent produced, once it has one. The session's own copy
    // is what the rail falls back to when the conversation row has nothing
    // better to say.
    //
    // A placeholder never displaces a real name. Until the agent has named
    // the conversation, the runtime reports the placeholder we wrote — and
    // that must not wipe a name the run already carries.
    if (payload.title !== undefined) {
      const incoming = safeText(payload.title, 191);
      const agent = safeText(session.agent, 32) || "unknown";
      if (incoming && (
        !looksLikePlaceholderTitle(incoming, agent)
        || looksLikePlaceholderTitle(session.title, agent)
      )) {
        session.title = incoming;
      }
    }
    if (!applyAuthoritativeTurnState(session, payload) && (payload.turnState || payload.turn_state)) {
      const nextTurn = safeText(payload.turnState || payload.turn_state, 32);
      if (nextTurn !== session.turnState) {
        session.turnState = nextTurn;
        if (normalizeTurnSeq(session.turnSeq) > 0) {
          session.turnSeq = normalizeTurnSeq(session.turnSeq) + 1;
        }
      }
    }
    session.lastSeenAtMs = this.now();
    try {
      const conversation = this.catalog?.updateSession(sessionId, payload);
      // The label of a conversation can change under a run — a resumed
      // conversation adopts the row that already holds it — without the
      // reader having gone anywhere. The provider's id is what says which
      // conversation this is, so a label the catalog vouches for is taken
      // without treating it as a switch.
      const adopted = safeText(conversation?.conversation_id, 96);
      if (adopted && adopted !== session.conversationId) {
        session.conversationId = adopted;
      }
      this.adoptConversationTitle(session, conversation);
    } catch (error) {
      console.error(
        `[agent-registry] the catalog refused the update for ${sessionId}: `
        + `${error?.message || error}`,
      );
    }
    this.notify("updated", sessionId, payload);
    return this.project(session);
  }

  // The name a run shows is the conversation's name.
  //
  // A resumed run has no name of its own until the agent produces one, and
  // until then the runtime reports the placeholder we wrote. The
  // conversation it resumes does have a name — the catalog holds it — so
  // the run takes it, and a placeholder never displaces a real one.
  //
  // This is the same rule the catalog and the server keep: a name somebody
  // chose is never lost, a placeholder never displaces a name, and between
  // two real names the newest wins.
  adoptConversationTitle(session, conversation) {
    const agent = safeText(session?.agent, 32) || "unknown";
    const conversationTitle = safeText(conversation?.title, 191);
    if (!conversationTitle) return;
    if (looksLikePlaceholderTitle(conversationTitle, agent)) return;
    if (!looksLikePlaceholderTitle(session?.title, agent)) return;
    session.title = conversationTitle;
  }

  heartbeat(sessionId, payload = null) {
    const session = this.require(sessionId);
    this.noteWrapperContact(sessionId);
    if (payload && typeof payload === "object") {
      applyAuthoritativeTurnState(session, payload);
    }
    session.lastSeenAtMs = this.now();
    return this.project(session);
  }

  unregister(sessionId, { status = "stopped", preserveActivityAt = false } = {}) {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    const keepActivityAt = preserveActivityAt === true || Boolean(session.idleStopRequestedAtMs);
    session.status = safeText(status, 32) || "stopped";
    session.lastSeenAtMs = this.now();
    session.idleStopRequestedAtMs = null;
    session.attached = false;
    session.detachedAtMs = this.now();
    const currentSeq = normalizeTurnSeq(session.turnSeq);
    if (session.turnState !== "idle" || currentSeq > 0) {
      session.turnState = "idle";
      if (currentSeq > 0) {
        session.turnSeq = currentSeq + 1;
      }
    }
    try {
      this.catalog?.finishSession(sessionId, {
        status: session.status,
        exitedAt: new Date(this.now()).toISOString(),
        preserveActivityAt: keepActivityAt,
      });
    } catch {}
    // The process is gone but the run is not: the row stays so its durable
    // facts — above all the transcript — remain answerable, exactly as a
    // rehydrated row does after a daemon restart. What does not stay is
    // anything only a live process could still consume: the undelivered
    // commands and the approvals it can no longer resolve. The event tail
    // survives trimmed to the tail a control snapshot would publish.
    session.commands = [];
    session.pendingInteractions.clear();
    session.pendingInteractionRequests.clear();
    session.pendingInteractionKinds.clear();
    if (session.events.length > 100) {
      session.events = session.events.slice(-100);
      session.eventIds = new Set(
        session.events.map((event) => event.eventId).filter(Boolean),
      );
    }
    this.notify("unregistered", sessionId, {
      status: session.status,
      attached: false,
      detachedAt: new Date(session.detachedAtMs).toISOString(),
      session: this.project(session),
    });
    this.evictDetachedOverflow();
    return true;
  }

  appendEvent(sessionId, event) {
    const session = this.require(sessionId);
    if (['agent.subagent.input.result', 'agent.subagent.inspect.result'].includes(event?.type)) {
      this.notify('subagent-result', sessionId, event);
      return session.eventSequence;
    }
    // Events are deliberately not proof of life: the wrapper replays its
    // outbox on reconnect, so an arriving event can be stale content from a
    // dead run, and watchers that distrust events from detached sessions
    // would see the replay re-attach the row and then trust every event
    // after it. Attachment is re-established by a direct call — a poll, a
    // heartbeat, a registration — never by the event stream itself.
    const providedEventId = safeText(event?.eventId, 96);
    if (providedEventId && session.eventIds.has(providedEventId)) {
      return session.eventSequence;
    }
    session.eventSequence += 1;
    const lastTurnAt = agentUserTurnAt(event, this.now());
    if (lastTurnAt) session.lastTurnAt = Math.max(session.lastTurnAt || 0, lastTurnAt);
    if (event?.type === 'agent.capabilities') {
      const capabilities = event.promptCapabilities || {};
      session.promptCapabilities = {
        image: capabilities.image === true, embeddedContext: capabilities.embeddedContext === true,
        ...(capabilities.attachments === true ? {
          attachments: true, file: capabilities.file === true,
          maxAttachmentBytes: Number(capabilities.maxAttachmentBytes) || 0,
          maxAttachments: Number(capabilities.maxAttachments) || 0,
        } : {}),
      };
    }
    if (event?.type === 'agent.commands' && Array.isArray(event.commands)) session.commandMenu = event.commands.slice(0, 128);
    if (event?.type === "agent.activity" && event.activity === "session_metadata") {
      session.contextMetadata = event.metadata;
    }
    if (event?.type === "agent.activity" && event.activity === "mcp_status") {
      session.contextMcpStatus = event.metadata?.servers;
      session.contextRuntimeVersion = safeText(event.metadata?.runtimeVersion, 80);
    }
    if (event?.type === "agent.activity" && event.activity === "context_usage") {
      session.contextUsage = event.metadata?.available === true ? event.metadata : null;
    }
    if (event?.type === 'agent.usage') {
      const tokenUsage = usageEventTokens(event);
      if (tokenUsage) event = { ...event, tokenUsage };
      // Runtime context reports and billed-token events can arrive separately.
      const previous = session.usage;
      if (previous) {
        const preserve = [];
        if (!Object.hasOwn(event, "contextUsedTokens")) {
          preserve.push("contextUsedTokens", "lastCacheReadTokens", "lastUncachedInputTokens", "lastCacheWriteTokens");
        }
        if (!Object.hasOwn(event, "contextWindowTokens")) preserve.push("contextWindowTokens");
        if (!tokenUsage && event.amountMicros == null) {
          preserve.push("sampledTokens", "tokenUsage", "amountMicros", "currency", "costSource");
        }
        event = { ...event };
        for (const key of preserve) {
          if (Object.hasOwn(previous, key)) event[key] = previous[key];
        }
      }
      session.usage = { ...event };
    }
    if (event?.type === 'agent.model.status') session.modelChangeStrategy = safeText(event.changeStrategy, 64);
    this.eventCursor += 1;
    session.lastSeenAtMs = this.now();
    if (isSessionActivityEvent(event)) {
      session.lastActivityAtMs = this.now();
      session.idleStopRequestedAtMs = null;
    }
    const storedEvent = {
      ...event,
      eventId: safeText(event?.eventId, 96) || `local_event_${randomUUID()}`,
      sessionId,
      localSequence: session.eventSequence,
      syncStreamId: session.syncStreamId,
      localCursor: this.eventCursor,
      createdAt: event?.createdAt || Math.floor(this.now() / 1000),
    };
    session.events.push(storedEvent);
    session.eventIds.add(storedEvent.eventId);
    const interactionId = String(event?.interactionId || event?.callId || "");
    if ([
      "agent.interaction.requested",
      "approval_requested",
      "interaction_requested",
    ].includes(event?.type) && interactionId) {
      session.pendingInteractions.add(interactionId);
      session.pendingInteractionRequests.set(interactionId, storedEvent);
      session.pendingInteractionKinds.set(
        interactionId,
        safeText(event?.kind, 32) || "input",
      );
    }
    if (
      interactionId &&
      [
        "agent.interaction.applied",
        "agent.interaction.expired",
        "agent.interaction.canceled",
        "agent.interaction.failed",
        "agent.permission.resolved",
        "agent.interaction.auto_resolved",
      ].includes(event?.type)
    ) {
      session.pendingInteractions.delete(interactionId);
      session.pendingInteractionRequests.delete(interactionId);
      session.pendingInteractionKinds.delete(interactionId);
    }
    if (
      event?.type === "agent.interaction.result" &&
      interactionId &&
      ["applied", "expired", "canceled", "failed", "not_found"].includes(
        event?.status,
      )
    ) {
      session.pendingInteractions.delete(interactionId);
      session.pendingInteractionRequests.delete(interactionId);
      session.pendingInteractionKinds.delete(interactionId);
    }
    const eventTurnSeq = normalizeTurnSeq(event?.turn_seq ?? event?.turnSeq);
    if (event && isAuthoritativeTurnIdle(event) && (!eventTurnSeq || eventTurnSeq >= normalizeTurnSeq(session.turnSeq))) {
      for (const id of session.pendingInteractions) {
        if (isDeviceToolInteractionId(id)) continue;
        session.pendingInteractions.delete(id);
        session.pendingInteractionRequests.delete(id);
        session.pendingInteractionKinds.delete(id);
      }
    }
    if (event?.type === "agent.mode.status") {
      session.mode = safeText(event?.mode, 32) || session.mode;
      session.modeControl =
        safeText(event?.modeControl, 16) || session.modeControl;
      session.availableModes = Array.isArray(event?.availableModes)
        ? event.availableModes.slice(0, 16)
        : session.availableModes;
      if (event.requestId) {
        session.controlResults.set(event.requestId, event);
        while (session.controlResults.size > 32) session.controlResults.delete(session.controlResults.keys().next().value);
      }
    }
    if (event?.type === "agent.model.status") {
      if (Array.isArray(event.availableModels)) session.availableModels = event.availableModels.slice(0, 256);
      // The model is a fact about the session, and it can be cleared: an
      // empty model means the session is back on the device route, so the
      // value is assigned rather than kept when it is blank.
      session.model = safeText(event?.model, 191) || null;
      session.modelProvider = safeText(event?.modelProvider, 191) || null;
      session.modelSource =
        safeText(event?.source, 16) || session.modelSource || "device";
      session.modelControl =
        safeText(event?.modelControl, 16) || session.modelControl;
      if (event.requestId) {
        session.controlResults.set(event.requestId, event);
        while (session.controlResults.size > 32) session.controlResults.delete(session.controlResults.keys().next().value);
      }
    }
    if (event?.type === "agent.effort.status") {
      // The runtime publishes the levels it can actually run. An empty
      // effort means the runtime fell back to its own default, so the value
      // is assigned rather than kept when it is blank.
      session.effort = safeText(event?.effort, 16) || null;
      session.effortControl =
        safeText(event?.effortControl, 16) || session.effortControl;
      session.availableEfforts = Array.isArray(event?.availableEfforts)
        ? event.availableEfforts
            .map((item) => safeText(item, 16))
            .filter(Boolean)
            .slice(0, MAX_AGENT_EFFORT_LEVELS)
        : session.availableEfforts;
      if (event.requestId) {
        session.controlResults.set(event.requestId, event);
        while (session.controlResults.size > 32) {
          session.controlResults.delete(session.controlResults.keys().next().value);
        }
      }
    }
    if (event?.type === "agent.autonomy.status" &&
        (Number(event.autonomyRevision || 0) >= Number(session.autonomyRevision || 0))) {
      session.autonomyRevision = Number(event.autonomyRevision || 0);
      session.autonomyProfile =
        safeText(event?.autonomyProfile, 32) || session.autonomyProfile;
      session.autonomyControl =
        safeText(event?.autonomyControl, 16) || session.autonomyControl;
      session.availableAutonomyProfiles = Array.isArray(
        event?.availableAutonomyProfiles,
      )
        ? event.availableAutonomyProfiles.slice(0, 8)
        : session.availableAutonomyProfiles;
      session.allowedAutonomyScopes = Array.isArray(
        event?.allowedAutonomyScopes,
      )
        ? event.allowedAutonomyScopes.slice(0, 32)
        : session.allowedAutonomyScopes;
      session.availableAutonomyScopes = Array.isArray(
        event?.availableAutonomyScopes,
      )
        ? event.availableAutonomyScopes.slice(0, 32)
        : session.availableAutonomyScopes;
      session.approvalPolicy = approvalPolicySummary(event?.approvalPolicy);
      session.aiReviewPolicy = aiReviewPolicySummary(event?.aiReviewPolicy);
      session.autonomyStatus = event;
      if (event.requestId) {
        session.controlResults.set(event.requestId, event);
        while (session.controlResults.size > 32) {
          session.controlResults.delete(session.controlResults.keys().next().value);
        }
      }
      session.approvalPolicyCapabilities =
        approvalPolicyCapabilitiesSummary(event?.approvalPolicyCapabilities) ||
        session.approvalPolicyCapabilities;
    }
    if (event?.type === "agent.detail.status") {
      session.detailProfile =
        safeText(event?.detailProfile, 16) || session.detailProfile;
      session.detailSource =
        safeText(event?.detailSource, 32) || session.detailSource;
    }
    // The side conversation's liveness is a session fact the snapshot must
    // restate: an App that opens the session after the thread already exists
    // learns it here, since no event will say so again.
    if (event?.type === "agent.side.opened") {
      session.sideOpen = true;
      session.sideCapability =
        safeText(event?.capability, 32) || session.sideCapability;
    }
    if (event?.type === "agent.side.closed") {
      session.sideOpen = false;
    }
    const previousTurnSeq = normalizeTurnSeq(session.turnSeq);
    if (!applyAuthoritativeTurnState(session, event)) {
      const previousTurn = session.turnState || "idle";
      const nextTurn = turnStateForEvent(event, previousTurn);
      session.turnState = nextTurn;
      if (nextTurn !== previousTurn && normalizeTurnSeq(session.turnSeq) > 0) {
        session.turnSeq = normalizeTurnSeq(session.turnSeq) + 1;
      }
    }
    if (session.turnState !== "waiting_approval") session.nativeWaitingPrompt = false;
    else if (event.type === "agent.turn.state" && normalizeTurnSeq(event.turn_seq ?? event.turnSeq) >= previousTurnSeq) {
      session.nativeWaitingPrompt = event.nativeWaitingPrompt === true && event.waitingFor === "permission_prompt";
    }
    const resolvedSeq = normalizeTurnSeq(session.turnSeq);
    if (resolvedSeq > 0) {
      storedEvent.turn_state = resolveTurnState(session, this.publicStatus(session));
      storedEvent.turn_seq = resolvedSeq;
    }
    session.currentStep = session.turnState === "idle" &&
      (String(event?.type || "").startsWith("agent.interaction.") ||
        event?.type === "agent.permission.resolved")
      ? session.currentStep
      : this.stepForEvent(event, session.currentStep);
    try {
      this.catalog?.recordEvent(sessionId, lastTurnAt ? { ...event, lastTurnAt } : event);
    } catch {}
    if (session.events.length > MAX_EVENTS) {
      session.events.splice(0, session.events.length - MAX_EVENTS);
      session.eventIds = new Set(
        session.events.map((item) => item.eventId).filter(Boolean),
      );
    }
    this.notify("event", sessionId, storedEvent);
    return session.eventSequence;
  }

  eventsAfter(after = 0, { sessionIds = null, includeCollaboration = true, limit = null } = {}) {
    const wanted =
      Array.isArray(sessionIds) && sessionIds.length > 0
        ? new Set(sessionIds.map(String))
        : null;
    const events = [];
    let cursor = Number(after) || 0;
    const sessions = wanted ? Array.from(wanted, (id) => this.sessions.get(id)).filter(Boolean) : this.sessions.values();
    for (const session of sessions) {
      if (this.catalog?.isDeletedIdentity?.(session)) {
        this.sessions.delete(session.sessionId);
        continue;
      }
      for (const event of session.events) {
        const eventCursor = Number(event.localCursor || 0);
        if (
          eventCursor > Number(after || 0)
          && (includeCollaboration || session.sessionKind !== "collaboration")
        ) events.push(event);
        // Hidden events still advance the cursor so ordinary clients do not
        // repeatedly scan a collaboration-only tail of the shared stream.
        cursor = Math.max(cursor, eventCursor);
      }
    }
    events.sort(
      (a, b) => Number(a.localCursor || 0) - Number(b.localCursor || 0),
    );
    const requestedLimit = Number(limit);
    return {
      events: Number.isInteger(requestedLimit) && requestedLimit > 0
        ? events.slice(-requestedLimit)
        : events,
      cursor,
      latestCursor: this.eventCursor,
      streamId: this.eventStreamId,
    };
  }

  enqueueCommand(sessionId, command) {
    const session = this.requireActive(sessionId);
    if (command.type === "agent.message" && command.messageId) {
      const previous = session.commands.find((item) =>
        item.type === "agent.message" && item.messageId === command.messageId,
      );
      if (previous) return previous;
    }
    session.commandSequence += 1;
    const item = {
      ...command,
      commandId:
        safeText(command?.commandId, 96) || `local_command_${randomUUID()}`,
      commandSequence: session.commandSequence,
      createdAt: Math.floor(this.now() / 1000),
    };
    session.commands.push(item);
    if (session.commands.length > MAX_COMMANDS) {
      session.commands.splice(0, session.commands.length - MAX_COMMANDS);
    }
    if (USER_ACTIVITY_COMMAND_TYPES.has(item.type)) {
      session.lastActivityAtMs = this.now();
      session.idleStopRequestedAtMs = null;
    } else if (item.type === "session.stop" && item.reason === "idle_timeout") {
      session.idleStopRequestedAtMs = this.now();
    }
    // Watchers that act on a session need to know when someone told it to
    // stop: the runtime supervisor must never "recover" from an interrupt.
    this.notify("command", sessionId, item);
    return item;
  }

  /**
   * Gracefully stop a live external agent session and wait for it to detach so
   * Turn Rewind / Redo never truncates a JSONL file while a live process is
   * still appending to it.
   */
  async stopSession(sessionId, { reason = "rewind_stop", timeoutMs = 4000 } = {}) {
    const id = String(sessionId || "").trim();
    const session = this.sessions.get(id);
    if (!session) return { stopped: true, alreadyDetached: true };
    const status = this.publicStatus(session);
    if (session.attached === false || !LIVE_STATUSES.has(status)) {
      return { stopped: true, alreadyDetached: true };
    }
    this.enqueueCommand(id, { type: "session.stop", reason });
    const deadline = Date.now() + Math.max(250, timeoutMs);
    while (Date.now() < deadline) {
      const current = this.sessions.get(id);
      if (!current || current.attached === false || !LIVE_STATUSES.has(this.publicStatus(current))) {
        return { stopped: true, alreadyDetached: false };
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    throw Object.assign(
      new Error("Live session did not stop before Turn Rewind timeout; aborting to protect transcript."),
      { code: "rewind_session_stop_timeout", statusCode: 409 },
    );
  }

  lifecycleCandidates() {
    const items = [];
    for (const session of this.sessions.values()) {
      const status = this.publicStatus(session);
      if (!LIVE_STATUSES.has(status)) continue;
      items.push({
        sessionId: session.sessionId,
        conversationId: session.conversationId || session.sessionId,
        agent: session.agent,
        sessionKind: session.sessionKind,
        managed: session.managed === true,
        pid: Number(session.pid) || null,
        status,
        turnState: resolveTurnState(session, status),
        attached: session.attached !== false,
        pendingInteractions: session.pendingInteractions.size,
        lastActivityAtMs: Number(session.lastActivityAtMs) || Date.parse(session.startedAt) || this.now(),
        idleStopRequestedAtMs: session.idleStopRequestedAtMs || null,
      });
    }
    return items;
  }

  // The few facts a watcher needs about one session, without projecting the
  // whole row. Null when the session is not registered here.
  sessionFacts(sessionId) {
    const session = this.sessions.get(String(sessionId || ""));
    if (!session) return null;
    const status = this.publicStatus(session);
    return {
      sessionId: session.sessionId,
      sessionKind: session.sessionKind,
      agent: session.agent,
      runtime: session.runtime,
      supportsRuntimeRecovery: session.supportsRuntimeRecovery,
      supportsDeviceTools: session.supportsDeviceTools,
      cwd: session.cwd,
      status,
      turnState: resolveTurnState(session, status),
      turnSeq: normalizeTurnSeq(session.turnSeq),
      attached: session.attached !== false,
      pendingInteractions: session.pendingInteractions.size,
    };
  }

  commandsAfter(sessionId, after = 0) {
    const session = this.requireActive(sessionId);
    this.noteWrapperContact(sessionId);
    const commands = session.commands.filter(
      (item) => Number(item.commandSequence || 0) > Number(after || 0),
    );
    return { commands, cursor: session.commandSequence, streamId: session.commandStreamId };
  }

  #readSessionTranscript(session, options) {
    const reader = historyReaders.get(session.agent);
    return reader
      ? reader(session.transcriptPath, {
          ...options, stateDir: this.catalog?.stateDir,
          ...(this.attachmentStore ? { attachmentContext: {
            store: this.attachmentStore, conversationKey: session.conversationId, cwd: session.cwd,
          } } : {}),
        })
      : emptyHistory(options);
  }

  /**
   * The native transcript file for a run, if one is known.
   *
   * The live row remembers the path the runtime registered; a row rebuilt
   * after a restart (or a session this process never held) falls back to the
   * catalog's conversation locator, which is what history reads.
   */
  transcriptPathForSession(sessionId) {
    const id = String(sessionId || "").trim();
    if (!id) return "";
    const live = this.sessions.get(id);
    if (live) {
      const direct = safeText(live.transcriptPath, 4096);
      if (direct) return direct;
      const convId = safeText(live.conversationId, 96);
      const viaCatalog = convId
        ? safeText(this.catalog?.getConversationTranscriptLocator?.(convId), 4096)
        : "";
      if (viaCatalog) return viaCatalog;
      return "";
    }
    const saved = this.catalog?.getConversation?.(id);
    if (!saved) return "";
    const viaCatalog = safeText(
      this.catalog?.getConversationTranscriptLocator?.(saved.conversation_id),
      4096,
    );
    if (viaCatalog) return viaCatalog;
    return "";
  }

  attachmentConversation(sessionId, { scanTranscript = false } = {}) {
    let session;
    try {
      session = this.require(sessionId);
    } catch (error) {
      if (error.code !== "SESSION_NOT_FOUND") throw error;
      const saved = this.catalog?.getConversation?.(sessionId);
      if (!saved) throw error;
      const conversationId = saved.conversation_id;
      this.catalog?.requireUndeletedIdentity?.({ conversationId, sessionId });
      session = {
        conversationId, agent: saved.agent_type, cwd: saved.workspace_path,
        transcriptPath: this.catalog?.getConversationTranscriptLocator?.(conversationId),
      };
    }
    if (session.sessionKind === "collaboration" ||
        this.catalog?.isCollaborationConversation?.(session.conversationId)) {
      throw Object.assign(new Error("collaboration_session_only"), { code: "collaboration_session_only" });
    }
    if (scanTranscript) {
      try { this.#readSessionTranscript(session, { limit: 1, attachmentMode: "all" }); }
      catch { /* Staged attachments remain available if the native transcript cannot be reopened. */ }
    }
    return session.conversationId;
  }

  workspaceFileContext(sessionId, { allowCollaboration = false } = {}) {
    let session;
    try {
      session = this.require(sessionId);
    } catch (error) {
      if (error.code !== "SESSION_NOT_FOUND") throw error;
      const saved = this.catalog?.getConversation?.(sessionId);
      if (!saved) throw error;
      const conversationId = saved.conversation_id;
      this.catalog?.requireUndeletedIdentity?.({ conversationId, sessionId });
      session = {
        conversationId,
        agent: saved.agent_type,
        cwd: saved.workspace_path,
        nativeSessionId: saved.native_session_id || "",
        transcriptPath: this.catalog?.getConversationTranscriptLocator?.(conversationId) || "",
      };
    }
    if (!allowCollaboration && (session.sessionKind === "collaboration" ||
        this.catalog?.isCollaborationConversation?.(session.conversationId))) {
      throw Object.assign(new Error("collaboration_session_only"), { code: "collaboration_session_only" });
    }
    const trustedArtifactDirs = resolveAgentArtifactRoots(session);
    if (!session.cwd && !trustedArtifactDirs.length) {
      throw Object.assign(new Error("workspace_file_unavailable"), { code: "workspace_file_unavailable" });
    }
    return { conversationId: session.conversationId, cwd: session.cwd, trustedArtifactDirs };
  }

  history(sessionId, options) {
    const session = this.require(sessionId);
    const transcriptPath = this.transcriptPathForSession(sessionId);
    const history = this.#readSessionTranscript({ ...session, transcriptPath }, options);
    if (options?.historyVersion === 2 && options.body) {
      if (!history.bodyChunk) throw new Error("History body unavailable");
      return history;
    }
    if (options?.historyVersion === 2 && options.outline) return history;
    const status = this.publicStatus(session);
    const ageMs = this.now() - session.startedAtMs;
    const pendingReason = transcriptPendingReason(options, history, {
      live: this.isLiveSession(session, status),
      launching: session.launching || status === "starting",
      turnState: resolveTurnState(session, status),
      events: session.events,
      resumePending: session.resumePending && !session.transcriptPath && ageMs >= 0 && ageMs < 5000,
    });
    return {
      ...(this.runtimeTaskStore?.annotateHistory(sessionId, history) || history),
      ...(pendingReason ? { transcriptPending: true, pendingReason } : {}),
      conversationId: session.conversationId,
      nativeSessionId: session.nativeSessionId,
      detailProfile: session.detailProfile,
      detailSource: session.detailSource,
    };
  }

  collaborationHistoryFromCatalog(sessionId, conversationId, options) {
    const matches = (saved) => saved?.runs?.some((run) => run.originrouter_session_id === sessionId);
    let saved = conversationId ? this.catalog?.getConversation?.(conversationId) : null;
    if (!matches(saved)) saved = this.catalog?.getConversation?.(sessionId);
    if (!matches(saved)) {
      throw Object.assign(new Error("Bot history is unavailable."), { code: "BOT_SESSION_UNAVAILABLE" });
    }
    this.catalog.requireUndeletedIdentity({ conversationId: saved.conversation_id, sessionId });
    return {
      ...this.#readSessionTranscript({
        conversationId: saved.conversation_id,
        agent: saved.agent_type,
        cwd: saved.workspace_path,
        transcriptPath: this.catalog.getConversationTranscriptLocator(saved.conversation_id),
      }, options),
      conversationId: saved.conversation_id,
      nativeSessionId: saved.native_session_id,
    };
  }

  sessionSync(sessionId, { streamId, afterSequence } = {}) {
    const session = this.require(sessionId);
    const cursor = Number.isSafeInteger(afterSequence) && afterSequence >= 0 ? afterSequence : 0;
    const latest = session.eventSequence;
    const first = session.events[0]?.localSequence ?? latest + 1;
    const reset = Boolean(streamId && streamId !== session.syncStreamId) || cursor > latest;
    const from = reset ? first - 1 : Math.max(cursor, first - 1);
    const events = [];
    let bytes = 0;
    for (const event of session.events) {
      if (event.localSequence <= from) continue;
      const size = Buffer.byteLength(JSON.stringify(event));
      if (events.length && (events.length >= 64 || bytes + size > 384 * 1024)) break;
      events.push(event);
      bytes += size;
    }
    const through = events.at(-1)?.localSequence ?? latest;
    return {
      ...this.controlSnapshot(sessionId, { includeEvents: false }),
      syncVersion: 1,
      syncStreamId: session.syncStreamId,
      syncLatestSequence: latest,
      syncThroughSequence: through,
      syncHistoryRequired: reset || cursor < first - 1,
      events,
    };
  }

  controlSnapshot(sessionId, { includeEvents = true } = {}) {
    const session = this.require(sessionId);
    // Pending requests must outlive the bounded telemetry/event tail. An
    // App returning from Settings may subscribe after hundreds of events.
    const interactions = [...session.pendingInteractionRequests.values()];
    const projected = this.project(session);
    return {
      interactions,
      ...(includeEvents ? { events: session.events.slice(-100) } : {}),
      session: projected,
      // Must stay identical to `session.turn_state`. Publishing the raw latch
      // here made the snapshot contradict the session projection, and the App
      // alternated between them on every refresh.
      turn_state: projected.turn_state,
      turn_seq: projected.turn_seq,
      nativeWaitingPrompt: projected.nativeWaitingPrompt,
      event_cursor: this.eventCursor,
      stream_id: this.eventStreamId,
      mode: session.mode,
      // The session's own model. `null` means the device route answers.
      model: session.model,
      modelProvider: session.modelProvider,
      modelSource: session.modelSource,
      modelControl: session.modelControl,
      changeStrategy: session.modelChangeStrategy || '',
      ...(session.modelSource === 'native' ? { availableModels: session.availableModels || [] } : {}),
      // The session's own reasoning effort, and the levels the runtime
      // published for it.
      effort: session.effort,
      effortControl: session.effortControl,
      availableEfforts: session.availableEfforts,
      autonomyProfile: session.autonomyProfile,
      autonomy:
        session.autonomyStatus,
      // The session's slash-command menu — the App renders exactly this list.
      commands: session.commandMenu || [],
      promptCapabilities: session.promptCapabilities || {},
      ...(session.usage ? {
        usage: session.usage,
        ...(session.usage.tokenUsage ? { tokenUsage: session.usage.tokenUsage } : {}),
      } : {}),
      // The side conversation's liveness — the App's surface tracks it, and
      // a snapshot is the only place a late joiner can learn the thread is
      // already open. `null` never reaches the wire: a session that never
      // had a side thread still gets the explicit false.
      sideOpen: session.sideOpen === true,
      sideCapability: session.sideCapability || null,
      controlResults: [...session.controlResults.values()],
    };
  }

  list({ includeCollaboration = true } = {}) {
    this.expireStale();
    const rows = [];
    for (const session of this.sessions.values()) {
      if (this.catalog?.isDeletedIdentity?.(session)) this.sessions.delete(session.sessionId);
      else if (includeCollaboration || session.sessionKind !== "collaboration") rows.push(this.project(session));
    }
    const live = (row) => row.status === "waiting_device" || (row.attached && LIVE_STATUSES.has(row.status));
    return rows.sort((left, right) =>
      Number(live(right)) - Number(live(left))
      || right.last_turn_at - left.last_turn_at
      || (left.session_id < right.session_id ? -1 : Number(left.session_id > right.session_id)));
  }

  expireStale() {
    const cutoff = this.now() - STALE_AFTER_MS;
    for (const session of this.sessions.values()) {
      if ((session.status === "running" || session.status === "starting") && session.lastSeenAtMs < cutoff) {
        const keepActivityAt = Boolean(session.idleStopRequestedAtMs);
        session.status = "stopped";
        session.idleStopRequestedAtMs = null;
        session.attached = false;
        session.detachedAtMs = this.now();
        const currentSeq = normalizeTurnSeq(session.turnSeq);
        if (session.turnState !== "idle" || currentSeq > 0) {
          session.turnState = "idle";
          if (currentSeq > 0) {
            session.turnSeq = currentSeq + 1;
          }
        }
        try {
          this.catalog?.finishSession(session.sessionId, {
            status: "stopped",
            exitedAt: new Date(this.now()).toISOString(),
            preserveActivityAt: keepActivityAt,
          });
        } catch {}
        // The detach is a fact the cloud must learn even though the local
        // listener only runs while a relay connection is up; the next relay
        // open replays it through the presence reconcile.
        this.notify("updated", session.sessionId, {
          status: "stopped",
          attached: false,
          detachedAt: new Date(session.detachedAtMs).toISOString(),
        });
      }
    }
  }

  project(session) {
    const status = this.publicStatus(session);
    const conversation = this.catalog?.getConversation?.(session.conversationId);
    const turnState = resolveTurnState(session, status);
    return {
      session_id: session.sessionId,
      session_kind: session.sessionKind,
      conversation_id: session.conversationId,
      native_session_id: session.nativeSessionId,
      agent_type: session.agent,
      title: conversation?.title_revision || conversation?.title_is_custom || !looksLikePlaceholderTitle(conversation?.title, session.agent)
        ? conversation.title : session.title || conversation?.title,
      title_is_custom: Boolean(conversation?.title_is_custom),
      title_revision: conversation?.title_revision || 0,
      title_sync_pending: Boolean(conversation?.title_sync_pending),
      ...(conversation?.first_prompt_preview
        && (session.agent === "agy" || session.agent === "claude")
        && conversation.agent_type === session.agent
        && conversation.native_session_id === session.nativeSessionId
        && !conversation.title_is_custom
        && !conversation.title_revision
        && looksLikePlaceholderTitle(conversation.title || session.title, session.agent)
        ? { first_prompt_preview: redactAgentActivityText(conversation.first_prompt_preview, 1024) }
        : {}),
      summary: conversation?.summary || "",
      status,
      turn_state: turnState,
      turn_seq: normalizeTurnSeq(session.turnSeq),
      nativeWaitingPrompt: turnState === "waiting_approval" && session.nativeWaitingPrompt === true,
      device_id: session.deviceId,
      device_name: session.deviceName,
      pid: session.pid || null,
      runtime: session.runtime || "",
      started_by: session.startedBy || "",
      managed_headless: Boolean(session.managed),
      workspace_id: conversation?.workspace_id || "",
      workspace_path: session.cwd,
      workspace_display_path: normalizeAgentWorkspacePath(conversation?.workspace_display_path || workspaceDisplayPath(session.cwd)),
      current_step: status === "waiting_approval"
        ? "Waiting for approval"
        : status === "waiting_input"
          ? "Waiting for input"
          : status === "running"
            ? session.currentStep
            : status === "starting"
              ? "Starting"
              : "Stopped",
      last_activity_at: new Date(session.lastSeenAtMs).toISOString(),
      created_at: epochSeconds(conversation?.created_at || session.startedAt),
      last_turn_at: session.lastTurnAt || epochSeconds(session.startedAt),
      // Attachment is the authoritative presence fact. `status` describes the
      // turn; `attached` describes whether the Agent process is still here.
      // The cloud mirrors both and must never derive one from the other.
      attached: session.attached !== false,
      attached_at: session.attachedAtMs
        ? new Date(session.attachedAtMs).toISOString()
        : null,
      detached_at: session.detachedAtMs
        ? new Date(session.detachedAtMs).toISOString()
        : null,
      pending_approval_count: session.pendingInteractions.size,
      control_path: "local",
      mode: session.mode,
      mode_control: session.modeControl,
      available_modes: session.availableModes,
      // The session's own model. `null` means the device route answers, and
      // the App offers that as the first row rather than hiding it.
      model: session.model,
      model_provider: session.modelProvider,
      model_source: session.modelSource,
      model_control: session.modelControl,
      effort: session.effort,
      effort_control: session.effortControl,
      available_efforts: session.availableEfforts,
      autonomy_profile: session.autonomyProfile,
      autonomy_revision: session.autonomyRevision,
      autonomy_control: session.autonomyControl,
      available_autonomy_profiles: session.availableAutonomyProfiles,
      allowed_autonomy_scopes: session.allowedAutonomyScopes,
      available_autonomy_scopes: session.availableAutonomyScopes,
      approval_policy: session.approvalPolicy,
      ai_review_policy: session.aiReviewPolicy,
      approval_policy_capabilities: session.approvalPolicyCapabilities,
      detail_profile: session.detailProfile,
      detail_source: session.detailSource,
    };
  }

  publicStatus(session) {
    if (session.status !== "running" || session.pendingInteractions.size === 0) {
      return session.status;
    }
    for (const interactionId of session.pendingInteractions) {
      if (session.pendingInteractionKinds.get(interactionId) === "permission") {
        return "waiting_approval";
      }
    }
    return "waiting_input";
  }

  isLiveSession(session, status = this.publicStatus(session)) {
    return session.attached !== false && LIVE_STATUSES.has(status);
  }

  stepForEvent(event, fallback) {
    switch (canonicalTurnEventType(event?.type)) {
      case "agent.interaction.requested":
        return "Waiting for input";
      case "approval_requested":
        return "Waiting for approval";
      case "interaction_requested":
        return "Waiting for input";
      case "agent.interaction.result":
        return event?.status === "applying"
          ? "Applying response"
          : "Running locally";
      case "agent.interaction.auto_resolved":
        return "Continuing automatically";
      case "agent.thinking":
        return "Thinking";
      case "agent.tool_call.start":
        return `Running ${safeText(event?.tool, 64) || "tool"}`;
      case "agent.tool_call.end":
        return "Running locally";
      case "agent.task.started":
        return "Working";
      case "agent.task.complete":
        return "Ready";
      case "agent.task.aborted":
        return "Interrupted";
      case "agent.task.failed":
        return "Task needs attention";
      case "agent.ready":
        return "Ready";
      case "agent.activity":
        if (isInternalTelemetryActivity(event)) {
          return fallback || "Running locally";
        }
        return safeText(event?.summary, 191) || "Running locally";
      case "agent.detail.status":
        return fallback || "Running locally";
      default:
        return fallback || "Running locally";
    }
  }

  require(sessionId) {
    const session = this.sessions.get(String(sessionId || ""));
    if (this.catalog?.isDeletedIdentity?.(session || { sessionId })) {
      this.sessions.delete(String(sessionId));
      throw Object.assign(new Error("Agent conversation was deleted"), { code: "agent_conversation_deleted" });
    }
    if (!session) {
      const error = new Error("unknown local agent session");
      error.code = "SESSION_NOT_FOUND";
      throw error;
    }
    return session;
  }

  requireActive(sessionId) {
    const session = this.require(sessionId);
    if (session.status !== "running" && session.status !== "starting") {
      const error = new Error("local agent session is not active");
      error.code = "SESSION_NOT_ACTIVE";
      throw error;
    }
    return session;
  }
}
