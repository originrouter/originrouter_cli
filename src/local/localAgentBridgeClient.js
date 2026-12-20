import { isAuthoritativeTurnIdle, isDeviceToolInteractionId } from "../runtime/pendingInteractionRegistry.js";
import { readApiToken } from "../persistence/authToken.js";
import { readDaemonState } from "../persistence/state.js";
import { LocalAuditStore } from "../persistence/localAuditStore.js";
import { TurnStateTracker, normalizeTurnSeq } from "./turnStateTracker.js";
import { MAX_AGENT_EFFORT_LEVELS } from "../runtime/agentEffort.js";

const DEFAULT_POLL_MS = 250;

function daemonEndpoint(stateDir) {
  const state = readDaemonState();
  const token = readApiToken(stateDir);
  const baseUrl = String(state?.localApiBaseUrl || "").replace(/\/+$/, "");
  if (!baseUrl || !token) return null;
  return { baseUrl, token };
}

async function request(endpoint, method, path, body = null, { timeoutMs = 3000 } = {}) {
  const response = await fetch(`${endpoint.baseUrl}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${endpoint.token}`,
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    let detail = null;
    try {
      detail = await response.json();
    } catch {}
    const error = new Error(detail?.error || `local agent bridge HTTP ${response.status}`);
    if (detail?.reason) error.code = String(detail.reason);
    error.status = response.status;
    throw error;
  }
  return response.json();
}

export class LocalAgentBridgeClient {
  constructor({
    stateDir,
    sessionId,
    onCommand,
    onConnectionChange = null,
    pollIntervalMs = DEFAULT_POLL_MS,
    endpointProvider = daemonEndpoint,
    turnTracker = null,
  }) {
    this.stateDir = stateDir;
    this.sessionId = sessionId;
    this.auditStore = new LocalAuditStore({ stateDir });
    this.sessionMetadata = { sessionId };
    this.latestStatusEvents = new Map();
    this.onCommand = onCommand;
    this.onConnectionChange = onConnectionChange;
    this.pollIntervalMs = pollIntervalMs;
    this.endpointProvider = endpointProvider;
    this.endpoint = null;
    this.commandCursor = 0;
    this.commandStreamId = null;
    this.messageReceipts = new Map();
    this.pollingCommands = false;
    this.pollTimer = null;
    this.heartbeatTimer = null;
    // Events are produced by the terminal independently of the daemon's
    // availability. Keep a small in-memory outbox so a short daemon restart
    // cannot make a permission/interaction event disappear permanently.
    this.pendingEvents = [];
    this.pendingInteractions = new Map();
    this.turnTracker = turnTracker || new TurnStateTracker();
    this.flushingEvents = false;
    this.flushPromise = null;
    this.maxPendingEvents = 256;
    this.closed = false;
    // What the daemon last said about this session. The daemon's catalog may
    // know the conversation this run belongs to — a resumed conversation is
    // the row that already holds it — and the run has to be told, so the
    // device and the cloud name the same conversation.
    this.registeredSession = null;
  }

  get connected() {
    return Boolean(this.endpoint);
  }

  get turnState() {
    return this.turnTracker.turnState;
  }

  get turnSeq() {
    return this.turnTracker.turnSeq;
  }

  setEndpoint(endpoint) {
    const wasConnected = this.connected;
    this.endpoint = endpoint;
    if (wasConnected !== this.connected) {
      try {
        this.onConnectionChange?.(this.connected);
      } catch {}
    }
  }

  async start(metadata) {
    this.sessionMetadata = { ...metadata, sessionId: this.sessionId };
    this.pollTimer = setInterval(
      () => void this.pollCommands(),
      this.pollIntervalMs,
    );
    this.heartbeatTimer = setInterval(() => void this.heartbeat(), 20_000);
    return this.connect();
  }

  async connect() {
    if (this.closed) return false;
    if (this.endpoint) return true;
    const endpoint = this.endpointProvider(this.stateDir);
    if (!endpoint) return false;
    try {
      const registered = await request(
        endpoint,
        "POST",
        "/agent/local/sessions/register",
        {
          ...this.sessionMetadata,
          turnState: this.turnState,
          turnSeq: this.turnSeq,
        },
      );
      this.adoptRegisteredSession(registered);
      this.setEndpoint(endpoint);
      // Delivered requests are no longer in the outbox, but can still be
      // waiting in the native terminal when the daemon loses its memory.
      // Rehydrate them on reconnect. Stable event ids deduplicate a normal
      // reconnect to the same daemon.
      for (const event of [...this.latestStatusEvents.values(), ...this.pendingInteractions.values()]) {
        if (!this.pendingEvents.some((queued) => queued === event ||
            (event.eventId && queued.eventId === event.eventId))) {
          this.pendingEvents.push(event);
        }
      }
      void this.flushEvents();
      return true;
    } catch {
      this.setEndpoint(null);
      return false;
    }
  }

  async update(payload) {
    // Keep reconnect registration authoritative even when the daemon is
    // temporarily unavailable. Claude can switch its native conversation via
    // /clear or /resume while the bridge is disconnected.
    const nativeChanged = Boolean(
      payload.nativeSessionId && this.sessionMetadata.nativeSessionId &&
      payload.nativeSessionId !== this.sessionMetadata.nativeSessionId,
    );
    const labelChangedWithoutNative = Boolean(
      !this.sessionMetadata.nativeSessionId &&
      payload.conversationId && this.sessionMetadata.conversationId &&
      payload.conversationId !== this.sessionMetadata.conversationId,
    );
    if (nativeChanged || labelChangedWithoutNative) {
      this.pendingInteractions.clear();
      this.turnTracker.resetConversation();
      payload = {
        ...payload,
        turnState: this.turnState,
        turnSeq: this.turnSeq,
      };
    }
    // Re-registration must carry the provenance of the latest runtime title.
    if (payload.title !== undefined && payload.titleIsCustom === undefined) {
      payload = { ...payload, titleIsCustom: false };
    }
    this.sessionMetadata = { ...this.sessionMetadata, ...payload };
    if (this.closed || !(await this.connect())) return false;
    try {
      const updated = await request(
        this.endpoint,
        "POST",
        `/agent/local/sessions/${encodeURIComponent(this.sessionId)}/update`,
        payload,
      );
      this.adoptRegisteredSession(updated);
      return true;
    } catch {
      this.setEndpoint(null);
      return false;
    }
  }

  // The daemon answers with the session as it now stands. Its catalog may
  // have folded this run into the row of the conversation it belongs to —
  // a resumed conversation is the row that already holds it — and the
  // runtime has to be told, or it keeps naming the attempt instead of the
  // conversation.
  adoptRegisteredSession(response) {
    const session = response?.session || response?.data?.session || null;
    if (!session || typeof session !== "object") return null;
    this.registeredSession = session;
    if (session.conversation_id && session.native_session_id
        && session.native_session_id === this.sessionMetadata.nativeSessionId) {
      this.sessionMetadata.conversationId = session.conversation_id;
    }
    return session;
  }

  // The conversation the daemon resolved for this run, when it knows one.
  get resolvedConversationId() {
    return String(this.registeredSession?.conversation_id || "").trim();
  }

  // Ask the local daemon's managed supervisor to spawn a fresh session (used
  // by managed `/clear` so the cleared conversation gets its own session and
  // conversation identity rather than mutating this run in place).
  async launchManagedSession(payload) {
    if (this.closed || !(await this.connect())) {
      const error = new Error("local agent bridge unavailable");
      error.code = "bridge_unavailable";
      throw error;
    }
    const response = await request(
      this.endpoint,
      "POST",
      "/agent/local/launch",
      payload,
      { timeoutMs: 10_000 },
    );
    return response?.launch || response?.data?.launch || null;
  }

  // Unlike normal events, output samples are never persisted or replayed:
  // a sample delivered after a daemon reconnect could belong to an old turn.
  async sendObservation(turnId, text, sequence = null) {
    if (this.closed || !this.endpoint || !turnId || !text) return false;
    try {
      await request(
        this.endpoint,
        "POST",
        `/agent/local/sessions/${encodeURIComponent(this.sessionId)}/observation`,
        { turnId, text, ...(sequence == null ? {} : { sequence }) },
      );
      return true;
    } catch {
      return false;
    }
  }

  // Approval results are ephemeral capability decisions. Never persist or
  // replay them across daemon reconnection; an unconfirmed result fails shut.
  async sendDeviceToolApprovalResult(event) {
    if (this.closed || !this.endpoint) return false;
    try {
      await request(this.endpoint, "POST", `/agent/local/sessions/${encodeURIComponent(this.sessionId)}/events`, {event});
      return true;
    } catch { return false; }
  }

  async sendEvent(event) {
    if (this.closed) return false;
    if (event?.type === "agent.message.result" && this.messageReceipts.has(event.messageId)) {
      this.messageReceipts.set(event.messageId, event);
    }
    if (event && typeof event === "object" && !normalizeTurnSeq(event.turn_seq ?? event.turnSeq)) {
      event = this.turnTracker.stampEvent(event);
    }
    if (["agent.autonomy.status", "agent.mode.status", "agent.detail.status", "agent.model.status", "agent.effort.status", "agent.commands", "agent.capabilities"].includes(event?.type)
        || (event?.type === 'agent.usage' && event.provider === 'agy')) {
      // The runtime outlives the daemon. Reconnect must rehydrate current
      // configuration even when its original telemetry was delivered.
      //
      // The model is part of that configuration, and it is the only one a
      // reader can change: a daemon restart rebuilds the session record from
      // the register metadata, which does not carry the session's own model.
      // Without the replay a session the reader had pinned silently fell back
      // to the device route on the daemon's next start.
      this.latestStatusEvents.set(event.type, event);
      if (event.type === 'agent.commands') this.sessionMetadata = { ...this.sessionMetadata, commandMenu: event.commands || [] };
      if (event.type === "agent.autonomy.status") {
        this.sessionMetadata = { ...this.sessionMetadata,
          autonomyProfile: event.autonomyProfile,
          autonomyRevision: event.autonomyRevision,
          autonomyControl: event.autonomyControl,
          availableAutonomyProfiles: event.availableAutonomyProfiles,
          allowedAutonomyScopes: event.allowedAutonomyScopes,
          availableAutonomyScopes: event.availableAutonomyScopes,
          approvalPolicy: event.approvalPolicy, aiReviewPolicy: event.aiReviewPolicy,
        };
      }
      if (event.type === "agent.effort.status") {
        // The effort is configuration too: a daemon restart rebuilds the
        // session record from the register metadata, so the level and the
        // levels the runtime can take have to travel with it. Without them
        // a session the reader had put on a level came back without a
        // control at all.
        this.sessionMetadata = { ...this.sessionMetadata,
          effort: event.effort ?? null,
          effortControl: event.effortControl || "unsupported",
          availableEfforts: Array.isArray(event.availableEfforts)
            ? event.availableEfforts.slice(0, MAX_AGENT_EFFORT_LEVELS)
            : [],
        };
      }
      if (event.type === "agent.model.status") {
        // The model is the third half of that same configuration. The effort
        // fields already travel in the register metadata for a daemon
        // restart; the model's did not, so a rebuilt session record reported
        // 'unsupported' until the runtime happened to state it again.
        this.sessionMetadata = { ...this.sessionMetadata,
          sessionModel: event.model ?? null,
          modelControl: event.modelControl || "unsupported",
          availableModels: Array.isArray(event.availableModels)
            ? event.availableModels.slice(0, 256)
            : [],
        };
      }
    }
    const interactionId = event?.interactionId || event?.callId;
    if (interactionId && event.type === "agent.interaction.requested") {
      this.pendingInteractions.set(interactionId, event);
    } else if (interactionId && (
      (event.type === "agent.interaction.result" &&
        ["applied", "expired", "canceled", "failed", "not_found"].includes(event.status)) ||
      ["agent.permission.resolved", "agent.interaction.applied", "agent.interaction.expired",
        "agent.interaction.canceled", "agent.interaction.failed", "agent.interaction.auto_resolved"].includes(event.type)
    )) {
      this.pendingInteractions.delete(interactionId);
    }
    const eventTurnSeq = normalizeTurnSeq(event?.turn_seq ?? event?.turnSeq);
    if (event && isAuthoritativeTurnIdle(event) && eventTurnSeq >= this.turnTracker.turnSeq) {
      for (const id of this.pendingInteractions.keys()) {
        if (!isDeviceToolInteractionId(id)) this.pendingInteractions.delete(id);
      }
    }
    this.pendingEvents.push(event);
    if (this.pendingEvents.length > this.maxPendingEvents) {
      const dropped = this.pendingEvents.shift();
      // The audit chain remains the durable fallback for events that cannot
      // be delivered before the bounded outbox fills up.
      if (dropped) this.auditStore.appendEvent(this.sessionMetadata, dropped);
    }
    return this.flushEvents();
  }

  async flushEvents() {
    if (this.closed) return this.pendingEvents.length === 0;
    while (this.flushPromise) {
      await this.flushPromise;
      if (this.closed || this.pendingEvents.length === 0) {
        return this.pendingEvents.length === 0;
      }
    }
    this.flushingEvents = true;
    const run = (async () => {
      let delivered = true;
      try {
        if (!(await this.connect())) return false;
        while (this.pendingEvents.length > 0 && this.endpoint && !this.closed) {
          const event = this.pendingEvents[0];
          try {
            await request(
              this.endpoint,
              "POST",
              `/agent/local/sessions/${encodeURIComponent(this.sessionId)}/events`,
              { event },
            );
            this.pendingEvents.shift();
          } catch {
            delivered = false;
            this.setEndpoint(null);
            break;
          }
        }
        return delivered && this.pendingEvents.length === 0;
      } finally {
        this.flushingEvents = false;
        if (this.flushPromise === run) this.flushPromise = null;
      }
    })();
    this.flushPromise = run;
    return run;
  }

  async pollCommands() {
    if (this.closed || this.pollingCommands || !(await this.connect())) return;
    this.pollingCommands = true;
    try {
      let data;
      // Sequence numbers belong to one daemon/session command stream, not
      // the lifetime of this terminal wrapper. A restarted daemon starts at
      // one again, even when the wrapper has already consumed many commands.
      for (let attempt = 0; attempt < 2; attempt++) {
        const after = this.commandCursor;
        const result = await request(
          this.endpoint,
          "GET",
          `/agent/local/sessions/${encodeURIComponent(this.sessionId)}/commands?after=${after}`,
        );
        data = result?.data || result || {};
        const streamId = data.streamId || null;
        if (streamId && streamId !== this.commandStreamId) {
          this.commandStreamId = streamId;
          this.commandCursor = 0;
          if (after > 0) {
            // The first response was filtered using the old cursor. Fetch
            // from zero rather than treating that empty response as an ack.
            if (attempt === 1) return;
            continue;
          }
        }
        break;
      }
      for (const command of data.commands || []) {
        const sequence = Number(command?.commandSequence || 0);
        if (sequence > 0 && sequence <= this.commandCursor) continue;
        if (sequence > 0) {
          // Advance before applying the command so a slow handler cannot cause
          // the same terminal input to be replayed by another poll.
          this.commandCursor = Math.max(this.commandCursor, sequence);
        }
        const messageId = command.type === "agent.message" ? command.messageId : null;
        if (messageId) {
          if (this.messageReceipts.has(messageId)) {
            const receipt = this.messageReceipts.get(messageId);
            if (receipt) await this.sendEvent(receipt);
            continue;
          }
          this.messageReceipts.set(messageId, null);
          if (this.messageReceipts.size > 256) {
            this.messageReceipts.delete(this.messageReceipts.keys().next().value);
          }
        }
        await this.onCommand?.(command);
      }
      this.commandCursor = Math.max(
        this.commandCursor,
        Number(data.cursor || 0),
      );
    } catch {
      // The daemon may be restarting. Remote Relay remains independent.
      this.setEndpoint(null);
    } finally {
      this.pollingCommands = false;
    }
  }

  async heartbeat() {
    if (!(await this.connect())) return false;
    return this.update({
      status: "running",
      turnState: this.turnState,
      turnSeq: this.turnSeq,
    });
  }

  async close(status = "stopped") {
    if (this.closed) return;
    this.closed = true;
    this.turnTracker.terminate();
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    const endpoint = this.endpoint;
    this.setEndpoint(null);
    for (const event of this.pendingEvents.splice(0)) {
      this.auditStore.appendEvent(this.sessionMetadata, event);
    }
    if (!endpoint) return;
    try {
      await request(
        endpoint,
        "POST",
        `/agent/local/sessions/${encodeURIComponent(this.sessionId)}/unregister`,
        { status },
      );
    } catch {}
  }
}
