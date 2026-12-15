import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import test from "node:test";
import { WebSocketServer } from "ws";

import { postJson, RelayClient } from "../src/relay/relayClient.js";

/**
 * A wrapper hands relaying to its daemon once the daemon connects. Its own
 * socket must close then: left open, it kept the device "online" at the relay
 * while ignoring every frame, so a command sent after the daemon dropped
 * vanished instead of being refused as offline.
 */
test("disconnect closes the events socket and lets connectEvents return", async () => {
  const server = new WebSocketServer({ port: 0 });
  await once(server, "listening");
  const { port } = server.address();
  const connections = [];
  server.on("connection", (socket) => connections.push(socket));

  try {
    const client = new RelayClient({
      relayUrl: `http://127.0.0.1:${port}`,
      deviceId: "cli-device",
    });
    let opened = false;
    // Waiting on the server-side "connection" event is not enough: under a
    // loaded runner the client's own "open" can still be in flight, and a
    // disconnect() issued before it leaves connectEvents waiting forever.
    const loop = client.connectEvents(() => {}, { onOpen: () => { opened = true; } });
    const deadline = Date.now() + 10_000;
    while (!opened) {
      assert.ok(Date.now() < deadline, "the events socket never opened");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const serverSide = connections[0];
    const closed = once(serverSide, "close");

    client.disconnect();

    await Promise.race([
      loop,
      new Promise((_, reject) => setTimeout(() => reject(new Error("connectEvents did not return")), 2_000)),
    ]);
    await closed;
    assert.equal(client._ws, null);
  } finally {
    // A listener left running would keep this file's process alive and swallow
    // its TAP output, hanging the parallel batch with nothing reported.
    for (const socket of connections) socket.terminate();
    server.close();
  }
});

test("disconnect before any socket is a no-op", () => {
  const client = new RelayClient({ relayUrl: "http://127.0.0.1:1", deviceId: "cli-device" });
  client.disconnect();
  assert.equal(client._ws, null);
});

test("postJson aborts when a server leaves the request hanging", { timeout: 5_000 }, async (t) => {
  const server = createServer(() => {});
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  await assert.rejects(postJson("http://127.0.0.1:" + server.address().port, {}, { timeoutMs: 100 }), {
    name: "TimeoutError",
  });
});

test("RelayClient defaults to a 15s WebSocket handshake timeout and accepts an override", () => {
  const options = { relayUrl: "http://127.0.0.1:1", deviceId: "cli-device" };
  assert.equal(new RelayClient(options).handshakeTimeoutMs, 15_000);
  assert.equal(new RelayClient({ ...options, handshakeTimeoutMs: 80 }).handshakeTimeoutMs, 80);
});
