import { normalizeInteractionResolve } from "./agentInteractionContract.js";

const TERMINAL_STATUSES = new Set(["applied", "expired", "failed", "canceled"]);

export function isDeviceToolInteractionId(id) {
  return String(id || "").startsWith("dta_");
}

export function isAuthoritativeTurnIdle(event) {
  if (event.type === "agent.task.failed" && event.commandType) return false;
  return (
    (["agent.task.complete", "agent.task.completed", "agent.task.aborted", "agent.task.failed", "agent.ready"].includes(event.type)
      && event.fullyIdle !== false && event.backgroundActive !== true)
    || (event.type === "agent.turn.state" && event.state === "idle" && event.clearInteractions === true)
  );
}

export class PendingInteractionRegistry {
  constructor({
    onRequested = async () => {},
    onResult = async () => {},
    now = () => Date.now(),
    tombstoneTtlMs = 5 * 60 * 1000,
  } = {}) {
    this.onRequested = onRequested;
    this.onResult = onResult;
    this.now = now;
    this.tombstoneTtlMs = tombstoneTtlMs;
    this.entries = new Map();
    this.tombstones = new Map();
    this.deliveringResults = new Map();
  }

  has(interactionId) {
    this.cleanup();
    const id = String(interactionId || "");
    return Boolean(id) && this.entries.has(id);
  }

  request(request, signal) {
    this.cleanup();
    if (signal?.aborted) return Promise.reject(new Error("interaction_aborted"));
    const interactionId = request?.interactionId;
    if (!interactionId) throw new TypeError("interactionId is required");
    if (this.entries.has(interactionId)) {
      return this.entries.get(interactionId).promise;
    }

    let resolvePromise;
    let rejectPromise;
    const promise = new Promise((resolve, reject) => {
      resolvePromise = resolve;
      rejectPromise = reject;
    });
    const entry = {
      request,
      promise,
      resolve: resolvePromise,
      reject: rejectPromise,
      status: "pending",
      responseId: null,
      resolved: null,
      createdAt: this.now(),
      expiryTimer: null,
    };
    this.entries.set(interactionId, entry);
    void this.onRequested(request);

    const expiresAtMs = Number(request?.expiresAt || 0) * 1000;
    if (expiresAtMs > 0) {
      const delay = Math.max(0, expiresAtMs - this.now());
      entry.expiryTimer = setTimeout(() => {
        const current = this.entries.get(interactionId);
        if (current !== entry || current.status !== "pending") return;
        current.reject(new Error("interaction_expired"));
        void this.markResult(interactionId, "expired", {
          reason: "auto_resolution_timeout",
        });
      }, delay);
    }

    signal?.addEventListener("abort", () => {
      const current = this.entries.get(interactionId);
      if (current !== entry) return;
      if (current.status === "pending") current.reject(new Error("interaction_aborted"));
      void this.markResult(interactionId, "canceled", {
        reason: "native_request_aborted",
      });
    }, { once: true });
    return promise;
  }

  resolve(payload) {
    this.cleanup();
    const normalized = normalizeInteractionResolve(payload);
    const interactionId = normalized.interactionId;
    const responseId = normalized.responseId || `legacy:${interactionId}`;
    const entry = this.entries.get(interactionId);
    if (entry) {
      if (entry.status === "pending") {
        if (entry.expiryTimer) clearTimeout(entry.expiryTimer);
        entry.status = "applying";
        entry.responseId = responseId;
        entry.resolved = { ...normalized, responseId };
        entry.resolve(entry.resolved);
        return { accepted: true, status: "applying", firstDelivery: true };
      }
      if (entry.responseId !== responseId) {
        // A second device may still have a stale card when the first device
        // is already applying its answer. Do not report that second choice as
        // accepted: only the first response is allowed to reach the native
        // runtime. The original interaction remains owned by its first
        // response and can still finish normally.
        void this.onResult({
          interactionId,
          responseId,
          status: "conflict",
          reason: "interaction_already_claimed",
        });
        return {
          accepted: false,
          status: "conflict",
          firstDelivery: false,
          reason: "interaction_already_claimed",
        };
      }
      void this.onResult({
        interactionId,
        responseId,
        status: "applying",
        reason: entry.responseId === responseId ? "duplicate_response" : "already_applying",
      });
      return { accepted: true, status: "applying", firstDelivery: false };
    }

    const tombstone = this.tombstones.get(interactionId);
    if (tombstone) {
      if (tombstone.responseId && tombstone.responseId !== responseId) {
        void this.onResult({ interactionId, responseId, status: "conflict", reason: "interaction_already_claimed" });
        return { accepted: false, status: "conflict", firstDelivery: false, reason: "interaction_already_claimed" };
      }
      void this.onResult({
        interactionId,
        responseId,
        status: tombstone.status,
        reason: "already_resolved",
      });
      return { accepted: true, status: tombstone.status, firstDelivery: false };
    }
    void this.onResult({
      interactionId,
      responseId,
      status: "not_found",
      reason: "interaction_not_pending",
    });
    return { accepted: false, status: "not_found", firstDelivery: false };
  }

  async markResult(interactionId, status, extra = {}) {
    if (!TERMINAL_STATUSES.has(status)) {
      throw new TypeError(`invalid interaction result status: ${status}`);
    }
    const entry = this.entries.get(interactionId);
    if (!entry && this.tombstones.has(interactionId)) {
      return this.deliveringResults.get(interactionId)?.delivery;
    }
    if (entry?.expiryTimer) clearTimeout(entry.expiryTimer);
    // A native outcome can settle a request before a remote answer arrives.
    if (entry?.status === "pending") {
      entry.reject(new Error(extra.reason || status));
    }
    this.entries.delete(interactionId);
    const responseId = extra.responseId || entry?.responseId || null;
    this.tombstones.set(interactionId, {
      status,
      responseId,
      expiresAt: this.now() + this.tombstoneTtlMs,
    });
    const delivery = Promise.resolve(this.onResult({
      interactionId,
      responseId,
      status,
      reason: extra.reason || "",
      action: extra.action || entry?.resolved?.action || null,
      decisionSource: extra.decisionSource || entry?.resolved?.decisionSource || null,
    }));
    const result = { entry, delivery };
    this.deliveringResults.set(interactionId, result);
    try {
      await delivery;
    } finally {
      if (this.deliveringResults.get(interactionId) === result) {
        this.deliveringResults.delete(interactionId);
      }
    }
  }

  snapshot() {
    this.cleanup();
    return [...this.entries.values()]
      .map((entry) => ({
        ...entry.request,
        status: entry.status,
      }));
  }

  async cancelMatching(predicate, reason = "turn_ended") {
    // Abort signals can begin delivery just before a turn starts its sweep.
    const delivering = [...this.deliveringResults]
      .filter(([id, result]) => result.entry && predicate(result.entry, id))
      .map(([, result]) => result.delivery);
    const canceled = [];
    for (const [interactionId, entry] of [...this.entries]) {
      if (!predicate(entry, interactionId)) continue;
      if (this.entries.get(interactionId) !== entry) {
        const result = this.deliveringResults.get(interactionId);
        if (result?.entry === entry) await result.delivery;
        continue;
      }
      if (entry.expiryTimer) clearTimeout(entry.expiryTimer);
      if (entry.status === "pending") entry.reject(new Error(reason));
      await this.markResult(interactionId, "canceled", { reason });
      canceled.push(interactionId);
    }
    await Promise.all(delivering);
    return canceled;
  }

  async cancelAll(reason = "session_stopped") {
    return this.cancelMatching(() => true, reason);
  }

  cleanup() {
    const now = this.now();
    for (const [interactionId, tombstone] of this.tombstones) {
      if (tombstone.expiresAt <= now) this.tombstones.delete(interactionId);
    }
  }
}
