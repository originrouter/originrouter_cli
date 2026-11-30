// Caller-side remote coding bridge, living in the daemon.
//
// One machine opens exactly one relay socket — the daemon's. A wrapper that
// runs a remote-coding route therefore cannot answer its own responses: the
// frames arrive here, on the daemon's connection, encrypted end-to-end with
// a per-request context the daemon never sees. This module is the pipe
// between the two: the local API registers a waiter per request, the daemon
// publishes the envelope on its relay connection, and inbound
// `remote.coding.response.*` frames are dispatched back to the waiter
// untouched. Decryption stays in the caller's process, where the ephemeral
// request keys live.
//
// The waiter registry is keyed by requestId. A request whose HTTP consumer
// goes away is cancelled upstream and dropped, because nothing else will
// ever ask about it again.

const WAITER_TTL_MS = 10 * 60 * 1000;

export class RemoteCodingBridge {
  constructor({ sendFrame }) {
    // sendFrame(type, payload) publishes one frame on the daemon's relay
    // connection. It is the same send the daemon uses for everything else,
    // so targeting is the server's business exactly as it was when callers
    // posted to /relay/v1/messages themselves.
    this._sendFrame = sendFrame;
    this._waiters = new Map();
  }

  /**
   * Register a waiter and publish its request envelope. The waiter must be
   * registered before the envelope goes out or a fast worker reply is lost
   * — the same ordering the direct-relay caller client observed.
   *
   * Returns an object with `close()`: dropping the waiter without a cancel,
   * used when the consumer disconnects mid-stream. Cancellation upstream is
   * a separate explicit operation because a consumer that aborts early wants
   * the worker to stop working, while one that already read `end` does not.
   */
  async open({ requestId, envelope, onFrame }) {
    if (!requestId || typeof onFrame !== "function") {
      throw Object.assign(new Error("invalid remote coding bridge request"), {
        code: "invalid_request",
      });
    }
    if (this._waiters.has(requestId)) {
      throw Object.assign(new Error("duplicate remote coding request"), {
        code: "duplicate_request",
      });
    }
    const waiter = {
      onFrame,
      expiresAt: Date.now() + WAITER_TTL_MS,
    };
    this._waiters.set(requestId, waiter);
    try {
      await this._sendFrame(envelope.type, envelope);
    } catch (error) {
      this._waiters.delete(requestId);
      throw error;
    }
    return {
      close: () => {
        if (this._waiters.get(requestId) === waiter) {
          this._waiters.delete(requestId);
        }
      },
    };
  }

  /** Publish a cancel for a request that is still in flight. */
  async cancel({ requestId, deviceId }) {
    const waiter = this._waiters.get(requestId);
    if (waiter) this._waiters.delete(requestId);
    await this._sendFrame("remote.coding.request.cancel", {
      type: "remote.coding.request.cancel",
      requestId,
      deviceId,
    }).catch(() => {});
  }

  /**
   * Inbound `remote.coding.response.*` frame from the relay. Frames are
   * ciphertext — dispatch is by requestId only, and a frame for a request
   * nobody is waiting on is dropped because its consumer already left.
   *
   * Returns true when the frame was claimed, so the caller knows the
   * pipeline is alive even when the waiter itself is gone.
   */
  dispatch(frame) {
    if (!frame || typeof frame.type !== "string") return false;
    if (!frame.type.startsWith("remote.coding.response.")) return false;
    const requestId = String(frame.requestId || "");
    const waiter = this._waiters.get(requestId);
    if (!waiter) return true;
    try {
      waiter.onFrame(frame);
    } catch {
      // A consumer that throws on a frame is disconnected from the rest of
      // the stream rather than taking the bridge down with it.
    }
    if (
      frame.type === "remote.coding.response.end"
      || frame.type === "remote.coding.response.error"
    ) {
      if (this._waiters.get(requestId) === waiter) {
        this._waiters.delete(requestId);
      }
    }
    return true;
  }

  /** Drop waiters whose stream outlived any plausible request lifetime. */
  sweepExpired() {
    const now = Date.now();
    for (const [requestId, waiter] of this._waiters) {
      if (waiter.expiresAt <= now) {
        this._waiters.delete(requestId);
        try {
          waiter.onFrame({
            type: "remote.coding.response.error",
            requestId,
            code: "timeout",
            message: "remote coding request expired without a response",
          });
        } catch {}
      }
    }
  }

  get size() {
    return this._waiters.size;
  }
}
