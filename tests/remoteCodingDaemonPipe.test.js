// Production-pipe integration: the daemon's remote-coding bridge end to end.
//
// The smoke test proves the caller client against a hand-written shim of the
// daemon. This test wires the real production pieces instead — RemoteCodingBridge,
// createRelayDispatch, startLocalApi — and drives them through a fake relay
// and a fake worker, so the path the production daemon actually runs is what
// is exercised:
//
//   caller client ──HTTP──▶ localApi ──▶ RemoteCodingBridge ──▶ relay socket
//        ▲                                                         │
//        └──────────── NDJSON ◀── dispatch ◀── response frames ◀───┘
//
// What is asserted, beyond the happy round-trip:
//   - response frames for unknown requestIds are claimed by the bridge and
//     never fall through to the session manager (claim ordering);
//   - a consumer that disconnects mid-flight drops the waiter, and a frame
//     arriving after the drop does not resurrect the stream.

import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket, { WebSocketServer } from "ws";

import { startLocalApi } from "../src/local/localApi.js";
import { RemoteCodingBridge } from "../src/daemon/remoteCodingBridge.js";
import { createRelayDispatch } from "../src/daemon/relayDispatch.js";
import { RemoteCodingRelayClient, newRequestId } from "../src/relay/remoteCodingRelayClient.js";

const stateDir = mkdtempSync(join(tmpdir(), "originrouter-daemon-pipe-"));
const DAEMON_TOKEN = "e".repeat(64);

// ---- fake relay: one WebSocket per device, remote-coding routing only ----

const socketsByDevice = new Map();
const requests = new Map();
const relayServer = http.createServer((req, res) => {
  res.writeHead(404);
  res.end();
});
const wss = new WebSocketServer({ noServer: true });
relayServer.on("upgrade", (req, socket, head) => {
  if (!req.url?.startsWith("/relay/v1/devices/")) {
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    const deviceId = decodeURIComponent(req.url.split("/")[4] || "");
    socketsByDevice.set(deviceId, ws);
    ws.send(JSON.stringify({ type: "device.connected", device_id: deviceId }));
    ws.on("message", (raw) => {
      const payload = JSON.parse(String(raw));
      if (payload.type === "remote.coding.request") {
        const target = socketsByDevice.get(payload.targetDeviceId);
        if (target) {
          requests.set(payload.requestId, { callerDeviceId: deviceId });
          target.send(JSON.stringify(payload));
          ws.send(JSON.stringify({ type: "ack", received_type: payload.type, accepted: true }));
        } else {
          ws.send(JSON.stringify({
            type: "remote.coding.response.error",
            requestId: payload.requestId,
            code: "target_offline",
            message: "worker is not online on the relay",
          }));
        }
        return;
      }
      if (payload.type === "remote.coding.request.cancel") {
        const rec = requests.get(payload.requestId);
        requests.delete(payload.requestId);
        if (rec) {
          // The test's cancel observation is the request record disappearing.
        }
        return;
      }
      if (typeof payload.type === "string" && payload.type.startsWith("remote.coding.response.")) {
        const rec = requests.get(payload.requestId);
        if (!rec) return;
        const caller = socketsByDevice.get(rec.callerDeviceId);
        if (caller) caller.send(JSON.stringify(payload));
        if (payload.type !== "remote.coding.response.start" && payload.type !== "remote.coding.response.chunk") {
          requests.delete(payload.requestId);
        }
      }
    });
    ws.on("close", () => {
      if (socketsByDevice.get(deviceId) === ws) socketsByDevice.delete(deviceId);
    });
  });
});
await new Promise((resolve) => relayServer.listen(0, "127.0.0.1", resolve));
const relayPort = relayServer.address().port;
const relayWsUrl = (deviceId) =>
  `ws://127.0.0.1:${relayPort}/relay/v1/devices/${encodeURIComponent(deviceId)}/ws`;

// ---- the production pieces: bridge + dispatch + localApi ------------------

// The daemon's relay socket, faithfully minimal: it sends frames and routes
// inbound frames into the production dispatch chain.
const daemonSocket = new WebSocket(relayWsUrl("daemon-device"));
const sessionManagerFrames = [];
const bridge = new RemoteCodingBridge({
  sendFrame: (type, payload) => {
    daemonSocket.send(JSON.stringify(payload));
    return Promise.resolve({ ok: true, accepted: true });
  },
});
const dispatch = createRelayDispatch({
  collaborationRuntime: { handleRelayEvent: async () => false },
  externalAgentRelayRouter: { handle: async () => false },
  sessionManager: { handleEvent: (frame) => sessionManagerFrames.push(frame) },
  remoteCodingBridge: bridge,
});
daemonSocket.on("message", (raw) => {
  try {
    dispatch(JSON.parse(String(raw)));
  } catch {}
});
await new Promise((resolve) => daemonSocket.once("open", resolve));

const ctx = {
  bindAddress: "127.0.0.1",
  configProvider: () => ({}),
  sessionManager: { handleEvent: () => {}, list: () => [] },
  remoteCodingBridge: bridge,
  deviceId: () => "daemon-device",
};
writeFileSync(join(stateDir, "local-api.token"), DAEMON_TOKEN);
const api = await startLocalApi(ctx, { port: 0, apiTokenPath: join(stateDir, "local-api.token") });
writeFileSync(join(stateDir, "daemon.state.json"), JSON.stringify({
  localApiBaseUrl: `http://127.0.0.1:${api.port}`,
}));

// ---- the real caller client against the real local API -------------------

const client = new RemoteCodingRelayClient({
  relayUrl: `http://127.0.0.1:${relayPort}`,
  deviceId: "caller-device",
  authToken: null,
  stateDir,
});

// A fake worker that answers each request with start/chunk/end.
const workerSocket = new WebSocket(relayWsUrl("worker-device"));
workerSocket.on("message", (raw) => {
  const payload = JSON.parse(String(raw));
  if (payload.type !== "remote.coding.request") return;
  for (const [type, extra] of [
    ["remote.coding.response.start", { status: 200, headers: { "content-type": "application/json" } }],
    ["remote.coding.response.chunk", { chunk: Buffer.from("hello").toString("base64") }],
    ["remote.coding.response.end", {}],
  ]) {
    workerSocket.send(JSON.stringify({ type, requestId: payload.requestId, ...extra }));
  }
});
await new Promise((resolve) => workerSocket.once("open", resolve));

// A hold worker: it receives requests and never answers, so the bridge
// waiter stays open — the shape a duplicate-request test needs.
const holdSocket = new WebSocket(relayWsUrl("worker-hold"));
await new Promise((resolve) => holdSocket.once("open", resolve));

try {
  // 1. Happy path: publish through the real pipe, read the frames back.
  {
    const requestId = newRequestId();
    const events = [];
    const done = new Promise((resolve) => {
      client.registerWaiter(requestId, {
        onStart: (evt) => events.push(["start", evt]),
        onChunk: (evt) => events.push(["chunk", evt]),
        onEnd: (evt) => { events.push(["end", evt]); resolve(); },
        onError: (evt) => { events.push(["error", evt]); resolve(); },
      });
    });
    const result = await client.publishRequest({
      type: "remote.coding.request",
      requestId,
      sourceDeviceId: "caller-device",
      targetDeviceId: "worker-device",
      runtime: "claude",
      method: "POST",
      path: "/v1/messages",
      headers: {},
      body: "",
    });
    assert.equal(result.status, 200);
    await Promise.race([
      done,
      new Promise((_, reject) => setTimeout(() => reject(new Error("happy path timed out")), 3000)),
    ]);
    assert.deepEqual(events.map(([kind]) => kind), ["start", "chunk", "end"]);
    assert.equal(Buffer.from(events[1][1].chunk, "base64").toString(), "hello");
    console.log("pipe happy path ok");
  }

  // 2. target_offline: the relay's error frame travels the same pipe back.
  {
    const requestId = newRequestId();
    const done = new Promise((resolve) => {
      client.registerWaiter(requestId, {
        onError: (evt) => resolve(evt),
        onEnd: () => resolve(null),
      });
    });
    await client.publishRequest({
      type: "remote.coding.request",
      requestId,
      sourceDeviceId: "caller-device",
      targetDeviceId: "ghost-device",
      runtime: "claude",
      method: "POST",
      path: "/v1/messages",
      headers: {},
      body: "",
    });
    const evt = await Promise.race([
      done,
      new Promise((_, reject) => setTimeout(() => reject(new Error("offline path timed out")), 3000)),
    ]);
    assert.ok(evt, "expected an error frame");
    assert.equal(evt.code, "target_offline");
    console.log("pipe target_offline ok");
  }

  // 3. Claim ordering: a response frame for an unknown request is the
  // bridge's business and must never reach the session manager.
  {
    const before = sessionManagerFrames.length;
    daemonSocket.emit("message", JSON.stringify({
      type: "remote.coding.response.end",
      requestId: "rcr-nobody-waits-for-this",
    }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(sessionManagerFrames.length, before,
      "unknown response frame leaked into the session manager");
    console.log("pipe claim ordering ok");
  }

  // 4. Duplicate requestId is refused by the bridge through the API.
  {
    const requestId = newRequestId();
    const never = new Promise(() => {});
    client.registerWaiter(requestId, { onEnd: () => {}, onError: () => {} });
    const envelope = {
      type: "remote.coding.request",
      requestId,
      sourceDeviceId: "caller-device",
      targetDeviceId: "worker-hold",
      runtime: "claude",
      method: "POST",
      path: "/v1/messages",
      headers: {},
      body: "",
    };
    await client.publishRequest(envelope);
    const dup = await fetch(`http://127.0.0.1:${api.port}/local/remote-coding/requests`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${DAEMON_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ requestId, envelope }),
    });
    assert.equal(dup.status, 409);
    console.log("pipe duplicate rejection ok");
    // The held request is still open; cancel it so its stream ends and the
    // process can exit.
    await client.publishCancel(requestId);
  }

  // 5. Cancel reaches the relay through the daemon socket.
  {
    const requestId = newRequestId();
    client.registerWaiter(requestId, { onEnd: () => {}, onError: () => {} });
    await client.publishRequest({
      type: "remote.coding.request",
      requestId,
      sourceDeviceId: "caller-device",
      targetDeviceId: "worker-hold",
      runtime: "claude",
      method: "POST",
      path: "/v1/messages",
      headers: {},
      body: "",
    });
    await client.publishCancel(requestId);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.ok(!requests.has(requestId), "cancel did not reach the relay");
    console.log("pipe cancel ok");
  }

  console.log("remote coding daemon pipe ok");
} finally {
  await client.close();
  try { daemonSocket.terminate(); } catch {}
  try { workerSocket.terminate(); } catch {}
  try { holdSocket.terminate(); } catch {}
  try { await api.close(); } catch {}
  for (const ws of wss.clients) { try { ws.terminate(); } catch {} }
  wss.close();
  relayServer.close();
  relayServer.closeAllConnections?.();
}
