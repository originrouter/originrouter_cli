import { isDeviceToolInteractionId } from "../runtime/pendingInteractionRegistry.js";
function safeText(value, maxLen = 128) {
  const text = String(value ?? "").trim();
  return text.length > maxLen ? text.slice(0, maxLen) : text;
}

export const VALID_TURN_STATES = new Set([
  "idle",
  "running",
  "waiting_approval",
  "waiting_input",
  "waiting_device",
  "starting",
]);

export function normalizeTurnState(value) {
  const text = safeText(value, 32).toLowerCase();
  return VALID_TURN_STATES.has(text) ? text : "";
}

export function normalizeTurnSeq(value) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
}

const INTERNAL_TELEMETRY_ACTIVITIES = new Set([
  "commands_changed",
  "context_usage",
  "hook",
  "mcp_status",
  "memory_recall",
  "notification",
  "rate_limit",
  "settings_applied",
]);

const NON_ACTIVITY_EVENT_TYPES = new Set([
  "agent.capabilities",
  "agent.commands",
  "agent.mode.status",
  "agent.model.status",
  "agent.effort.status",
  "agent.autonomy.status",
  "agent.detail.status",
  "agent.budget.status",
  "agent.turn.state",
  "agent.usage",
  "agent.session.start",
  "agent.session_id",
  "agent.interaction.canceled",
  "agent.interaction.expired",
  "agent.interaction.failed",
  "agent.interaction.result",
  "session.exited",
  "session_stopped",
  "session_completed",
  "session_failed",
  "session_terminated",
]);

export function isSessionActivityEvent(event) {
  if (!event || typeof event !== "object") return false;
  const type = safeText(event.type, 96);
  if (!type || NON_ACTIVITY_EVENT_TYPES.has(type)) return false;
  if (type === "agent.activity" && INTERNAL_TELEMETRY_ACTIVITIES.has(safeText(event.activity, 64))) {
    return false;
  }
  return true;
}

export function canonicalTurnEventType(value) {
  const type = safeText(value, 64);
  return ({
    "agent.task.completed": "agent.task.complete",
    task_complete: "agent.task.complete",
    task_completed: "agent.task.complete",
    task_result_ready: "agent.task.complete",
    task_failed: "agent.task.failed",
    turn_aborted: "agent.task.aborted",
    task_aborted: "agent.task.aborted",
    "agent.task.interrupted": "agent.task.aborted",
    task_started: "agent.task.started",
    "agent.task.start": "agent.task.started",
  })[type] || type;
}

const INTERACTION_REQUEST_TYPES = new Set([
  "agent.interaction.requested",
  "approval_requested",
  "interaction_requested",
]);

const INTERACTION_RESOLVED_TYPES = new Set([
  "agent.interaction.applied",
  "agent.interaction.expired",
  "agent.interaction.canceled",
  "agent.interaction.failed",
  "agent.permission.resolved",
  "agent.interaction.auto_resolved",
  "approval_applied",
  "approval_expired",
  "approval_failed",
  "interaction_applied",
  "interaction_expired",
  "interaction_canceled",
  "interaction_failed",
]);

const INTERACTION_RESULT_TERMINAL_STATUSES = new Set([
  "applied",
  "expired",
  "canceled",
  "failed",
  "not_found",
]);

const TURN_START_TYPES = new Set([
  "agent.task.started",
  "agent.tool_call.start",
  "tool_call",
]);

const TURN_END_TYPES = new Set([
  "agent.task.complete",
  "agent.task.failed",
  "agent.task.aborted",
  "agent.ready",
  "session_completed",
  "session_failed",
  "session_stopped",
  "session_terminated",
  "session.exited",
  "session.error",
  "session_runtime_error",
]);

const SESSION_TERMINAL_TYPES = new Set([
  "session_completed",
  "session_failed",
  "session_stopped",
  "session_terminated",
  "session.exited",
]);

export function isNonFinalTaskCompletion(event) {
  if (!event || typeof event !== "object") return false;
  return ["agent.task.complete", "agent.task.aborted", "agent.task.failed"].includes(canonicalTurnEventType(event.type))
    && (event.fullyIdle === false || event.backgroundActive === true);
}

export function turnStateForEvent(event, fallback = "unknown") {
  const type = canonicalTurnEventType(event?.type);
  if (type === "agent.task.failed" && event.commandType) return fallback;
  if (type === "agent.turn.state") {
    return normalizeTurnState(event?.state ?? event?.turnState ?? event?.turn_state) || fallback;
  }
  if (isNonFinalTaskCompletion(event)) {
    return fallback === "idle" ? "running" : fallback;
  }
  if (INTERACTION_REQUEST_TYPES.has(type)) {
    return safeText(event?.kind, 32) === "permission"
      || safeText(event?.status, 32) === "waiting_approval"
      ? "waiting_approval"
      : "waiting_input";
  }
  if (TURN_START_TYPES.has(type)) return "running";
  if (TURN_END_TYPES.has(type)) return "idle";
  if (
    INTERACTION_RESOLVED_TYPES.has(type)
    || type === "agent.interaction.result"
    || type === "agent.thinking"
  ) {
    if (
      type === "agent.interaction.result"
      && !INTERACTION_RESULT_TERMINAL_STATUSES.has(safeText(event?.status, 32))
    ) {
      return fallback;
    }
    // A delayed permission timeout/result or trailing thinking block must not
    // resurrect a completed turn.
    return fallback === "idle" ? "idle" : "running";
  }
  return fallback;
}

/**
 * Single authoritative turn-state owner for one Agent session runtime.
 *
 * Every state transition increments `turnSeq` monotonically (`1, 2, 3, ...`)
 * and never resets backwards — even across conversation switches or daemon
 * restarts — so the daemon, cloud server, and App can strictly order state
 * observations across parallel transports (live stream, snapshot, list poll)
 * by comparing `(turn_state, turn_seq)`.
 */
export class TurnStateTracker {
  constructor({ initialState = "idle", initialSeq = 1 } = {}) {
    const normalized = normalizeTurnState(initialState) || "idle";
    this.latchedTurn = normalized === "idle" ? "idle" : "running";
    this.pendingInteractions = new Map();
    this.turnState = normalized;
    this.turnSeq = normalizeTurnSeq(initialSeq) || 1;
  }

  snapshot() {
    return {
      turnState: this.turnState,
      turnSeq: this.turnSeq,
    };
  }

  _computeEffectiveState() {
    if (this.pendingInteractions.size > 0) {
      for (const kind of this.pendingInteractions.values()) {
        if (kind === "permission") return "waiting_approval";
      }
      return "waiting_input";
    }
    return this.latchedTurn;
  }

  _commit(nextState, { forceAdvance = false } = {}) {
    if (nextState !== this.turnState || forceAdvance) {
      this.turnState = nextState;
      this.turnSeq += 1;
    }
    return this.snapshot();
  }

  clearTurnInteractions() {
    for (const id of this.pendingInteractions.keys()) {
      if (!isDeviceToolInteractionId(id)) this.pendingInteractions.delete(id);
    }
  }

  /**
   * Apply a level-triggered authoritative state directly from a provider's
   * native runtime state machine (e.g., AGY conversation_summaries.db /
   * Stop.fullyIdle, Claude session.state / session_state_changed, Codex
   * thread/status/changed). Pending blocking interactions tracked locally
   * still take precedence over plain `running`/`idle` unless cleared.
   */
  setAuthoritativeState(nextState, { clearInteractions = false, forceAdvance = false } = {}) {
    const normalized = normalizeTurnState(nextState);
    if (!normalized) return this.snapshot();
    if (clearInteractions) this.clearTurnInteractions();
    if (normalized === "idle") {
      this.latchedTurn = "idle";
      return this._commit(this._computeEffectiveState(), { forceAdvance });
    }
    if (normalized === "starting") {
      this.latchedTurn = "idle";
      return this._commit(
        this.pendingInteractions.size > 0 ? this._computeEffectiveState() : "starting",
        { forceAdvance },
      );
    }
    this.latchedTurn = "running";
    if (normalized === "waiting_approval" || normalized === "waiting_input" || normalized === "waiting_device") {
      return this._commit(
        this.pendingInteractions.size > 0 ? this._computeEffectiveState() : normalized,
        { forceAdvance },
      );
    }
    return this._commit(this._computeEffectiveState(), { forceAdvance });
  }

  observeEvent(event) {
    if (!event || typeof event !== "object") return this.snapshot();
    const type = canonicalTurnEventType(event.type);
    const interactionId = safeText(event.interactionId || event.callId, 191);

    if (type === "agent.task.failed" && event.commandType) return this.snapshot();
    if (type === "agent.turn.state") {
      return this.setAuthoritativeState(
        event.state ?? event.turnState ?? event.turn_state,
        { clearInteractions: event.clearInteractions === true },
      );
    }

    if (isNonFinalTaskCompletion(event)) {
      this.latchedTurn = "running";
      if (
        this.turnState === "waiting_approval"
        || this.turnState === "waiting_input"
        || this.turnState === "waiting_device"
      ) {
        return this.snapshot();
      }
      return this._commit(this._computeEffectiveState());
    }

    if (INTERACTION_REQUEST_TYPES.has(type)) {
      const kind = safeText(event.kind, 32) === "permission"
        || safeText(event.status, 32) === "waiting_approval"
        ? "permission"
        : "input";
      if (interactionId) {
        this.pendingInteractions.set(interactionId, kind);
      }
      // A session blocked on a live approval/question owns an active turn
      // once the user answers.
      if (!isDeviceToolInteractionId(interactionId)) this.latchedTurn = "running";
      return this._commit(
        interactionId
          ? this._computeEffectiveState()
          : (kind === "permission" ? "waiting_approval" : "waiting_input"),
      );
    }

    if (
      INTERACTION_RESOLVED_TYPES.has(type)
      || (
        type === "agent.interaction.result"
        && INTERACTION_RESULT_TERMINAL_STATUSES.has(safeText(event.status, 32))
      )
    ) {
      if (interactionId) {
        this.pendingInteractions.delete(interactionId);
      }
      return this._commit(this._computeEffectiveState());
    }

    if (TURN_START_TYPES.has(type)) {
      this.latchedTurn = "running";
      return this._commit(this._computeEffectiveState());
    }

    if (TURN_END_TYPES.has(type)) {
      // A finished, aborted, or errored turn cannot leave behind a live
      // blocking approval/question from that turn.
      if (SESSION_TERMINAL_TYPES.has(type) || ["session.error", "session_runtime_error"].includes(type)) {
        this.pendingInteractions.clear();
      } else {
        this.clearTurnInteractions();
      }
      this.latchedTurn = "idle";
      return this._commit(this._computeEffectiveState());
    }

    return this.snapshot();
  }

  stampEvent(event) {
    if (!event || typeof event !== "object") return event;
    const { turnState, turnSeq } = this.observeEvent(event);
    if (turnSeq <= 0) return event;
    return {
      ...event,
      turn_state: turnState,
      turn_seq: turnSeq,
    };
  }

  resetConversation() {
    this.pendingInteractions.clear();
    this.latchedTurn = "idle";
    return this._commit("idle", { forceAdvance: true });
  }

  terminate() {
    this.pendingInteractions.clear();
    this.latchedTurn = "idle";
    return this._commit("idle", {
      forceAdvance: this.turnState !== "idle" || this.turnSeq > 0,
    });
  }
}
