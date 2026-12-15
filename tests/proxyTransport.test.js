import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { connect } from "node:net";
import test from "node:test";
import WebSocket, { WebSocketServer } from "ws";
import {
  createHttpConnectWebSocketAgent, installDaemonProxyTransport, maskProxyUrl,
  resolveDaemonProxyConfig, shouldBypassProxy,
} from "../src/utils/proxyTransport.js";
import { RelayClient } from "../src/relay/relayClient.js";

async function listen(t, server) {
  const sockets = new Set();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  return server.address().port;
}

test("loopback and configured host rules bypass the CONNECT proxy", () => {
  for (const url of [
    "127.0.0.1", "http://localhost:8080", "http://localhost.:8080", "ws://[::1]:9000", "::1", "[::1]",
  ]) assert.ok(shouldBypassProxy(url));
  const rules = [".example.com", "exact.test"];
  assert.ok(shouldBypassProxy("https://example.com", rules));
  assert.ok(shouldBypassProxy("https://api.example.com", rules));
  assert.ok(shouldBypassProxy("https://exact.test", rules));
  assert.ok(!shouldBypassProxy("https://api.exact.test", rules));
  assert.ok(!shouldBypassProxy("https://notexample.com", rules));
  assert.ok(shouldBypassProxy("https://any.test", ["*"]));
});

test("proxy credentials are masked and discovery can be disabled", () => {
  assert.equal(maskProxyUrl("http://user:pass@127.0.0.1:7890"), "http://***@127.0.0.1:7890");
  assert.equal(maskProxyUrl("http://127.0.0.1:7890"), "http://127.0.0.1:7890");
  let discoveries = 0;
  const exec = () => {
    discoveries += 1;
    return "HTTPEnable : 1\nHTTPProxy : 127.0.0.1\nHTTPPort : 7890\n";
  };
  const disabled = resolveDaemonProxyConfig({ currentPlatform: "darwin", env: { ORIGINROUTER_NO_PROXY: "1" }, exec });
  assert.equal(disabled.source, "none");
  assert.equal(discoveries, 0);
  assert.equal(resolveDaemonProxyConfig({ currentPlatform: "darwin", env: {}, exec }).source, "system");
  const socks = resolveDaemonProxyConfig({ env: { ORIGINROUTER_PROXY: "socks5h://user:pass@127.0.0.1:7890" } });
  assert.equal(socks.httpProxy, null);
  assert.equal(socks.unsupportedSocks, "socks5h://***@127.0.0.1:7890");
  assert.equal(socks.source, "originrouter_proxy");
});

test("Relay WebSocket tunnels through an authenticated HTTP CONNECT proxy", { timeout: 5_000 }, async (t) => {
  const upstream = createServer();
  const webSockets = new WebSocketServer({ server: upstream });
  t.after(() => webSockets.close());
  const upstreamPort = await listen(t, upstream);
  let proxyRequest;
  const proxy = createServer();
  proxy.on("connect", (request, client, head) => {
    proxyRequest = request;
    const target = connect(upstreamPort, "127.0.0.1");
    target.on("error", () => client.destroy());
    client.on("close", () => target.destroy());
    target.once("connect", () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) target.write(head);
      target.pipe(client).pipe(target);
    });
  });
  const proxyPort = await listen(t, proxy);
  const agent = createHttpConnectWebSocketAgent("http://user:p%40ss@127.0.0.1:" + proxyPort);
  t.after(() => { agent.destroy(); agent.httpAgent.destroy(); });
  const client = new RelayClient({
    relayUrl: "http://relay.test:" + upstreamPort, deviceId: "device", wsAgent: agent,
  });
  const connected = once(webSockets, "connection");
  const loop = client.connectEvents(() => {});
  const [socket] = await Promise.race([connected, loop.then(() => assert.fail("Relay never connected"))]);
  assert.equal(proxyRequest.url, "relay.test:" + upstreamPort);
  assert.equal(proxyRequest.headers["proxy-authorization"], "Basic " + Buffer.from("user:p@ss").toString("base64"));
  assert.equal(socket.readyState, WebSocket.OPEN);
  socket.close();
  await loop;
});

test("global fetch goes through CONNECT for remote hosts and bypasses it for loopback", { timeout: 5_000 }, async (t) => {
  const upstream = createServer((_request, response) => response.end("ok"));
  const upstreamPort = await listen(t, upstream);
  const proxy = createServer();
  const destinations = [];
  proxy.on("connect", (request, client, head) => {
    destinations.push(request.url);
    const target = connect(upstreamPort, "127.0.0.1");
    target.on("error", () => client.destroy());
    client.on("close", () => target.destroy());
    target.once("connect", () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) target.write(head);
      target.pipe(client).pipe(target);
    });
  });
  const port = await listen(t, proxy);
  const logs = [];
  const installed = installDaemonProxyTransport({
    env: { HTTP_PROXY: "http://user:password@127.0.0.1:" + port },
    log: { log: (message) => logs.push(message) },
  });
  t.after(() => installed.close());
  for (const host of ["127.0.0.1", "relay.test"]) {
    const response = await fetch("http://" + host + ":" + upstreamPort, { signal: AbortSignal.timeout(2500) });
    assert.equal(await response.text(), "ok");
  }
  assert.deepEqual(destinations, ["relay.test:" + upstreamPort]);
  assert.ok(logs[0].includes("http://***@"));
  assert.ok(!logs[0].includes("password"));
});
