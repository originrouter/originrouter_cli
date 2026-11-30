// Caller-side remote coding client — a loopback client of the local daemon.
//
// One machine opens exactly one relay socket, and that socket belongs to the
// daemon: a wrapper that connected to the relay itself would either fight the
// daemon for the device identity or sit on a connection whose frames it must
// never answer. So this client no longer knows what a relay WebSocket is. It
// publishes each encrypted request envelope through the daemon's local API
// and reads the response frames back off the same HTTP stream; the daemon
// pipes frames in both directions without ever seeing the plaintext, because
// the per-request decryption context lives here in the caller's process.
//
// `getTargetE2ee` still talks to the relay directly: the directory is a
// one-shot read, not a connection, and pinning the target's key is exactly
// the kind of decision the caller must make with its own eyes.

import { randomUUID } from "node:crypto";
import { decryptRemoteCodingResponse } from "../crypto/remoteCodingE2ee.js";
import { readApiToken } from "../persistence/authToken.js";
import { readDaemonState } from "../persistence/state.js";

export function newRequestId() {
  return `rcr-${randomUUID()}`;
}

function daemonEndpoint(stateDir) {
  const state = stateDir ? readDaemonState(stateDir) : null;
  const token = stateDir ? readApiToken(stateDir) : null;
  const baseUrl = String(state?.localApiBaseUrl || "").replace(/\/+$/, "");
  if (!baseUrl || !token) return null;
  return { baseUrl, token };
}

export class RemoteCodingRelayClient {
  constructor({
    relayUrl,
    deviceId,
    authToken = null,
    fetchFn = globalThis.fetch,
    proofProvider = null,
    stateDir = null,
  }) {
    this.relayUrl = relayUrl;
    this.deviceId = deviceId;
    this.authToken = authToken;
    this.fetchFn = fetchFn;
    // Kept for the e2ee directory read: the relay still answers that GET to
    // a bearer or a proof, and the caller's identity there is its own.
    this.proofProvider = proofProvider;
    this.stateDir = stateDir;
    this._waiters = new Map();
    this._cryptoContexts = new Map();
    this._closed = false;
    this._streams = new Map();
  }

  setAuthToken(token) {
    // The bearer token mattered when this client authenticated its own relay
    // connection. The daemon connection is the daemon's problem now; the
    // token is still used for the e2ee directory read below.
    this.authToken = token;
  }

  async subscribe() {
    // Nothing to subscribe: response frames arrive on the per-request HTTP
    // stream that publishRequest opens. Kept so existing start sequences do
    // not need to know the transport changed.
    if (this._closed) throw new Error("client closed");
  }

  async _authHeaders(method, url) {
    if (!this.authToken) return {};
    const proof = await this.proofProvider?.({ method, url, token: this.authToken });
    if (proof) return proof;
    return { Authorization: `Bearer ${this.authToken}` };
  }

  _endpoint() {
    const endpoint = daemonEndpoint(this.stateDir);
    if (!endpoint) {
      throw Object.assign(
        new Error("the OriginRouter daemon is not running on this machine"),
        { code: "relay_disconnected" },
      );
    }
    return endpoint;
  }

  _dispatch(evt) {
    const w = this._waiters.get(evt.requestId);
    if (!w) return;
    const cryptoContext = this._cryptoContexts.get(evt.requestId);
    if (cryptoContext) {
      const serverControlError = evt.type === "remote.coding.response.error"
        && !evt.protocol
        && ["target_offline", "timeout"].includes(evt.code);
      if (!serverControlError) {
        try {
          evt = decryptRemoteCodingResponse(cryptoContext, evt);
        } catch (error) {
          w.onError?.({
            code: error?.code || "e2ee_decryption_failed",
            message: error?.message || "encrypted response could not be verified",
          });
          this._waiters.delete(evt.requestId);
          this._cryptoContexts.delete(evt.requestId);
          return;
        }
      }
    }
    if (evt.type === "remote.coding.response.start") {
      w.onStart?.(evt);
      return;
    }
    if (evt.type === "remote.coding.response.chunk") {
      w.onChunk?.(evt);
      return;
    }
    if (evt.type === "remote.coding.response.end") {
      w.onEnd?.(evt);
      this._waiters.delete(evt.requestId);
      this._cryptoContexts.delete(evt.requestId);
      this._endStream(evt.requestId);
      return;
    }
    if (evt.type === "remote.coding.response.error") {
      w.onError?.(evt);
      this._waiters.delete(evt.requestId);
      this._cryptoContexts.delete(evt.requestId);
      this._endStream(evt.requestId);
    }
  }

  _failWaiter(requestId, err) {
    const w = this._waiters.get(requestId);
    if (!w) return;
    this._waiters.delete(requestId);
    this._cryptoContexts.delete(requestId);
    try {
      w.onError?.({
        code: "relay_disconnected",
        message: err?.message || String(err),
      });
    } catch {}
  }

  _endStream(requestId) {
    const controller = this._streams.get(requestId);
    if (controller) {
      this._streams.delete(requestId);
      try { controller.abort(); } catch {}
    }
  }

  async getTargetE2ee(targetDeviceId) {
    const url = `${this.relayUrl}/relay/v1/devices/${encodeURIComponent(targetDeviceId)}/e2ee`;
    const headers = await this._authHeaders("GET", url);
    const response = await this.fetchFn(url, { method: "GET", headers });
    let body = {};
    try { body = await response.json(); } catch {}
    if (!response.ok) {
      const error = new Error(body?.detail?.code || body?.error || `e2ee directory returned ${response.status}`);
      error.code = body?.detail?.code || "e2ee_directory_unavailable";
      throw error;
    }
    return body?.data || body;
  }

  async publishRequest(envelope) {
    if (this._closed) throw new Error("client closed");
    const endpoint = this._endpoint();
    const requestId = String(envelope.requestId || "");
    const controller = new AbortController();
    this._streams.set(requestId, controller);
    let response;
    try {
      response = await this.fetchFn(`${endpoint.baseUrl}/local/remote-coding/requests`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${endpoint.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ requestId, envelope }),
        signal: controller.signal,
      });
    } catch (error) {
      this._streams.delete(requestId);
      throw Object.assign(
        new Error(`remote coding bridge unreachable: ${error?.message || error}`),
        { code: "relay_disconnected" },
      );
    }
    if (!response.ok || !response.body) {
      this._streams.delete(requestId);
      let detail = {};
      try { detail = await response.json(); } catch {}
      throw Object.assign(
        new Error(detail?.error || `remote coding bridge returned ${response.status}`),
        { code: detail?.reason || "relay_disconnected" },
      );
    }
    // Frames arrive as NDJSON for as long as the request lives. The read is
    // detached from this call: publishRequest returns as soon as the stream
    // is open, exactly as the WebSocket publish did.
    void this._readStream(requestId, response.body);
    return { status: 200, body: { ok: true, accepted: true } };
  }

  async _readStream(requestId, body) {
    const decoder = new TextDecoder();
    let buffered = "";
    try {
      for await (const chunk of body) {
        buffered += decoder.decode(chunk, { stream: true });
        let newline = buffered.indexOf("\n");
        while (newline !== -1) {
          const line = buffered.slice(0, newline).trim();
          buffered = buffered.slice(newline + 1);
          newline = buffered.indexOf("\n");
          if (!line) continue;
          let evt;
          try { evt = JSON.parse(line); } catch { continue; }
          this._dispatch(evt);
        }
      }
    } catch {
      // Aborts land here when the request completes — the waiter is already
      // gone in that case, so _failWaiter is a no-op.
    } finally {
      this._streams.delete(requestId);
      // A stream that ends without a terminal frame means the pipe broke:
      // the daemon went away or the connection dropped. The waiter must not
      // hang forever on silence.
      this._failWaiter(requestId, new Error("remote coding stream ended before a response"));
    }
  }

  async publishCancel(requestId) {
    if (this._closed) return;
    let endpoint;
    try {
      endpoint = this._endpoint();
    } catch {
      return;
    }
    await this.fetchFn(`${endpoint.baseUrl}/local/remote-coding/cancel`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${endpoint.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ requestId }),
      signal: AbortSignal.timeout(5000),
    }).catch(() => {});
  }

  registerWaiter(requestId, callbacks) {
    this._waiters.set(requestId, callbacks);
    return () => {
      if (this._waiters.get(requestId) === callbacks) {
        this._waiters.delete(requestId);
      }
      this._cryptoContexts.delete(requestId);
    };
  }

  setCryptoContext(requestId, context) {
    if (context) this._cryptoContexts.set(requestId, context);
    else this._cryptoContexts.delete(requestId);
  }

  async close() {
    this._closed = true;
    for (const [requestId, controller] of this._streams) {
      try { controller.abort(); } catch {}
      this._streams.delete(requestId);
    }
    for (const [requestId] of this._waiters) {
      this._failWaiter(requestId, new Error("client closed"));
    }
    this._waiters.clear();
    this._cryptoContexts.clear();
  }
}
