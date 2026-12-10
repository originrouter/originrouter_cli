import { deleteLocalAgentConversation } from "../agent/agentConversationDeletion.js";
import { readConfig } from "../persistence/state.js";
import { agentSessionLifecycleFromConfig } from "../runtime/agentSessionLifecycle.js";

const DEFAULT_INTERVAL_MS = 5 * 60 * 1000;
const DEFAULT_STARTUP_GRACE_MS = 2 * 60 * 1000;
const DEFAULT_CLOCK_JUMP_THRESHOLD_MS = 2 * 60 * 1000;
const DEFAULT_STOP_GRACE_MS = 15_000;
const DEFAULT_FORCE_KILL_GRACE_MS = 60_000;
const DEFAULT_MAX_DELETES_PER_SWEEP = 20;
const HOUR_MS = 60 * 60 * 1000;
const DEFAULT_POST_STOP_DELETE_GRACE_MS = 24 * HOUR_MS;

const STOPPABLE_TURN_STATES = new Set([
  "idle",
  "waiting_approval",
  "waiting_input",
]);

function defaultSignalPid(pid, signal) {
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) return false;
  try {
    process.kill(pid, signal);
    return true;
  } catch (error) {
    if (error?.code === "ESRCH") return false;
    return false;
  }
}

function defaultIsPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

export class SessionLifecycleSweeper {
  constructor({
    registry,
    catalog,
    runtimeTaskStore = null,
    readConfigFn = readConfig,
    deleteConversationFn = deleteLocalAgentConversation,
    onConversationsDeleted = null,
    onSessionForceStopped = null,
    now = () => Date.now(),
    intervalMs = DEFAULT_INTERVAL_MS,
    startupGraceMs = DEFAULT_STARTUP_GRACE_MS,
    clockJumpThresholdMs = DEFAULT_CLOCK_JUMP_THRESHOLD_MS,
    stopGraceMs = DEFAULT_STOP_GRACE_MS,
    forceKillGraceMs = DEFAULT_FORCE_KILL_GRACE_MS,
    postStopDeleteGraceMs = DEFAULT_POST_STOP_DELETE_GRACE_MS,
    maxDeletesPerSweep = DEFAULT_MAX_DELETES_PER_SWEEP,
    signalPidFn = defaultSignalPid,
    isPidAliveFn = defaultIsPidAlive,
    log = (message) => console.log(`[session-lifecycle] ${message}`),
  }) {
    this.registry = registry;
    this.catalog = catalog;
    this.runtimeTaskStore = runtimeTaskStore;
    this.readConfigFn = readConfigFn;
    this.deleteConversationFn = deleteConversationFn;
    this.onConversationsDeleted = onConversationsDeleted;
    this.onSessionForceStopped = onSessionForceStopped;
    this.now = now;
    this.intervalMs = intervalMs;
    this.startupGraceMs = startupGraceMs;
    this.clockJumpThresholdMs = clockJumpThresholdMs;
    this.stopGraceMs = stopGraceMs;
    this.forceKillGraceMs = forceKillGraceMs;
    this.postStopDeleteGraceMs = Math.max(0, Number(postStopDeleteGraceMs) || 0);
    this.maxDeletesPerSweep = maxDeletesPerSweep;
    this.signalPidFn = signalPidFn;
    this.isPidAliveFn = isPidAliveFn;
    this.log = log;

    this.startedAtMs = this.now();
    this.lastTickAtMs = this.startedAtMs;
    this.resumeGraceUntilMs = this.startedAtMs + this.startupGraceMs;
    this.timer = null;
    this.running = false;
    this.escalatedTermAt = new Map();
  }

  start() {
    if (this.timer) return;
    this.startedAtMs = this.now();
    this.lastTickAtMs = this.startedAtMs;
    this.resumeGraceUntilMs = this.startedAtMs + this.startupGraceMs;
    this.timer = setInterval(() => {
      void this.sweep().catch((error) => {
        console.error(`[session-lifecycle] sweep failed: ${error?.message || error}`);
      });
    }, this.intervalMs);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.escalatedTermAt.clear();
  }

  isSessionProtectedByRuntimeTask(sessionId) {
    try {
      return this.runtimeTaskStore?.recoveryFor?.(sessionId)?.pending === true;
    } catch {
      return false;
    }
  }

  async sweep({ bypassGrace = false } = {}) {
    if (this.running) {
      return { skipped: "already_running", stopRequested: 0, forceStopped: 0, deleted: 0 };
    }
    this.running = true;
    try {
      const nowMs = this.now();
      const deltaMs = nowMs - this.lastTickAtMs;
      this.lastTickAtMs = nowMs;

      if (!bypassGrace) {
        if (deltaMs > this.intervalMs + this.clockJumpThresholdMs) {
          this.resumeGraceUntilMs = Math.max(
            this.resumeGraceUntilMs,
            nowMs + this.startupGraceMs,
          );
          return { skipped: "wake_grace", stopRequested: 0, forceStopped: 0, deleted: 0 };
        }
        if (nowMs < this.resumeGraceUntilMs) {
          return { skipped: "startup_grace", stopRequested: 0, forceStopped: 0, deleted: 0 };
        }
      }

      const policy = agentSessionLifecycleFromConfig(this.readConfigFn());
      let stopRequested = 0;
      let forceStopped = 0;
      let deleted = 0;

      const liveSessions = this.registry?.lifecycleCandidates?.() || [];
      const activeSessionIds = new Set(liveSessions.map((item) => item.sessionId));
      const activeConversationIds = new Set(liveSessions.map((item) => item.conversationId));
      for (const trackedId of [...this.escalatedTermAt.keys()]) {
        if (!activeSessionIds.has(trackedId)) {
          this.escalatedTermAt.delete(trackedId);
        }
      }

      if (policy.idleStopAfterHours > 0) {
        const stopThresholdMs = policy.idleStopAfterHours * HOUR_MS;
        for (const candidate of liveSessions) {
          if (candidate.managed !== true) continue;
          if (candidate.sessionKind === "collaboration") continue;
          if (candidate.status === "starting") continue;
          if (!STOPPABLE_TURN_STATES.has(candidate.turnState)) continue;
          if (this.isSessionProtectedByRuntimeTask(candidate.sessionId)) continue;
          if (nowMs - candidate.lastActivityAtMs < stopThresholdMs) continue;

          if (!candidate.idleStopRequestedAtMs) {
            try {
              this.registry.enqueueCommand(candidate.sessionId, {
                type: "session.stop",
                sessionId: candidate.sessionId,
                reason: "idle_timeout",
              });
              stopRequested += 1;
              this.log(
                `auto-stopping idle managed session ${candidate.sessionId} (${candidate.agent}, state=${candidate.turnState}, idle=${Math.floor((nowMs - candidate.lastActivityAtMs) / HOUR_MS)}h)`,
              );
            } catch {
              // Session may have already detached between listing and enqueue.
            }
            continue;
          }

          const stopElapsedMs = nowMs - candidate.idleStopRequestedAtMs;
          if (stopElapsedMs < this.stopGraceMs) continue;

          const alive = candidate.pid ? this.isPidAliveFn(candidate.pid) : false;
          if (alive && !this.escalatedTermAt.has(candidate.sessionId)) {
            this.signalPidFn(candidate.pid, "SIGTERM");
            this.escalatedTermAt.set(candidate.sessionId, nowMs);
            if (stopElapsedMs < this.forceKillGraceMs) continue;
          }

          if (alive && stopElapsedMs >= this.forceKillGraceMs) {
            this.signalPidFn(candidate.pid, "SIGKILL");
          }

          if (!alive || stopElapsedMs >= this.forceKillGraceMs) {
            this.escalatedTermAt.delete(candidate.sessionId);
            const unregistered = this.registry.unregister(candidate.sessionId, {
              status: "stopped",
              preserveActivityAt: true,
            });
            if (unregistered) {
              forceStopped += 1;
              this.log(
                `force-stopped unresponsive idle session ${candidate.sessionId} (${candidate.agent})`,
              );
              try {
                await this.onSessionForceStopped?.(candidate);
              } catch {}
            }
          }
        }
      }

      if (policy.idleDeleteAfterHours > 0 && this.catalog?.listExpiredStoppedConversationIds) {
        const deleteThresholdMs = policy.idleDeleteAfterHours * HOUR_MS;
        const cutoffIso = new Date(nowMs - deleteThresholdMs).toISOString();
        const exitedBeforeIso = this.postStopDeleteGraceMs > 0
          ? new Date(nowMs - this.postStopDeleteGraceMs).toISOString()
          : null;
        const expiredIds = this.catalog.listExpiredStoppedConversationIds({
          cutoffIso,
          exitedBeforeIso,
          limit: this.maxDeletesPerSweep,
        });
        for (const conversationId of expiredIds) {
          if (activeConversationIds.has(conversationId)) continue;
          try {
            this.deleteConversationFn(this.catalog, conversationId);
            deleted += 1;
          } catch (error) {
            if (
              error?.code !== "agent_conversation_active"
              && error?.code !== "agent_conversation_not_found"
            ) {
              console.error(
                `[session-lifecycle] auto-delete failed for ${conversationId}: ${error?.message || error}`,
              );
            }
          }
        }
        if (deleted > 0) {
          this.log(`auto-deleted ${deleted} inactive stopped conversation(s)`);
          try {
            await this.onConversationsDeleted?.();
          } catch {}
        }
      }

      return { skipped: null, stopRequested, forceStopped, deleted };
    } finally {
      this.running = false;
    }
  }
}
