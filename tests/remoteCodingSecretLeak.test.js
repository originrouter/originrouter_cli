// Remote-coding relay transport audit.
//
// One machine opens exactly one relay socket — the daemon's — so the caller
// client no longer knows the relay's WebSocket at all: it publishes each
// encrypted request envelope to the daemon's loopback API and reads the
// response frames back off the same HTTP stream. This test audits what the
// loopback hop must guarantee:
//
//   - the POST goes to the daemon's local API, never to the relay host;
//   - the daemon's local-api bearer authenticates it, never the relay token;
//   - canary secrets are not copied into URLs or normalized error text.
//
// Plaintext headers inside the envelope are not a leak: encryption happens
// one layer up in the relay proxy before this client ever sees the envelope.

import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { RemoteCodingRelayClient } from "../src/relay/remoteCodingRelayClient.js";

const PROMPT_CANARY = `the-secret-prompt-content-${Math.random().toString(36).slice(2, 10)}`;
const KEY_CANARY = `sk-probe-leak-canary-${Math.random().toString(36).slice(2, 10)}`;
const RELAY_TOKEN = "relay-access-token-canary";
const DAEMON_TOKEN = "c".repeat(64);

const stateDir = mkdtempSync(join(tmpdir(), "originrouter-leak-audit-"));

// A loopback server standing in for the daemon's local API. It captures the
// publish POST and answers with an NDJSON stream that stays open: publish
// returns as soon as the stream is up, exactly as in production.
let captured = null;
const fakeDaemon = http.createServer((req, res) => {
  if (req.method === "POST" && req.url === "/local/remote-coding/requests") {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      captured = {
        url: req.url,
        headers: req.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      };
      res.writeHead(200, { "Content-Type": "application/x-ndjson" });
      res.write("");
      res.on("close", () => {});
      // Never ended on purpose: the waiter would time out in production.
    });
    return;
  }
  res.writeHead(404);
  res.end();
});
await new Promise((resolve) => fakeDaemon.listen(0, "127.0.0.1", resolve));
const daemonPort = fakeDaemon.address().port;

writeFileSync(join(stateDir, "daemon.state.json"), JSON.stringify({
  localApiBaseUrl: `http://127.0.0.1:${daemonPort}`,
}));
writeFileSync(join(stateDir, "local-api.token"), DAEMON_TOKEN);

const client = new RemoteCodingRelayClient({
  relayUrl: "https://app-server.easytransnote.com",
  deviceId: "caller-leak",
  authToken: RELAY_TOKEN,
  stateDir,
});

// publishRequest returns as soon as the daemon stream is open. No terminal
// frame ever arrives here, so the waiter audit is about the transport, not
// the response: what matters is where the POST went and what it carried.
const publishPromise = client.publishRequest({
  type: "remote.coding.request",
  requestId: `req-leak-${Date.now()}`,
  sourceDeviceId: "caller-leak",
  targetDeviceId: "worker-leak",
  runtime: "claude",
  method: "POST",
  path: "/v1/messages",
  headers: {
    "content-type": "application/json",
    authorization: `Bearer ${KEY_CANARY}`,
    "x-api-key": KEY_CANARY,
    "anthropic-version": "2023-06-01",
  },
  body: Buffer.from(JSON.stringify({
    messages: [{ role: "user", content: PROMPT_CANARY }],
  })).toString("base64"),
});
const result = await publishPromise;
assert.equal(result.status, 200);
assert.equal(result.body.accepted, true);

await new Promise((resolve) => setTimeout(resolve, 100));
assert.ok(captured, "daemon loopback never saw the publish POST");

// The hop is loopback, never the relay: the URL is the local API path and
// carries nothing of the envelope's addressing or content.
assert.equal(captured.url, "/local/remote-coding/requests");
assert.ok(!captured.url.includes(PROMPT_CANARY));
assert.ok(!captured.url.includes(KEY_CANARY));
assert.ok(!captured.url.includes("app-server.easytransnote.com"));

// The daemon's own bearer authenticates the hop. The relay access token must
// not ride along — the daemon connection is the daemon's problem.
assert.equal(captured.headers.authorization, `Bearer ${DAEMON_TOKEN}`);
assert.ok(JSON.stringify(captured.headers).indexOf(RELAY_TOKEN) === -1,
  "relay token leaked into the daemon hop");

// Normalized results carry no canaries.
const normalizedResult = JSON.stringify(result);
assert.ok(!normalizedResult.includes(PROMPT_CANARY), "prompt leaked into normalized result");
assert.ok(!normalizedResult.includes(KEY_CANARY), "API key leaked into normalized result");

// And the loopback hop is mandatory: with no daemon state there is no
// publish at all, because opening a relay socket is no longer this client's
// job.
const orphan = new RemoteCodingRelayClient({
  relayUrl: "https://app-server.easytransnote.com",
  deviceId: "caller-leak",
  authToken: RELAY_TOKEN,
  stateDir: mkdtempSync(join(tmpdir(), "originrouter-leak-no-daemon-")),
});
let orphanError = null;
try {
  await orphan.publishRequest({
    type: "remote.coding.request",
    requestId: "req-orphan",
    sourceDeviceId: "caller-leak",
    targetDeviceId: "worker-leak",
  });
} catch (error) {
  orphanError = error;
}
assert.ok(orphanError, "publish without a daemon must fail");
assert.equal(orphanError.code, "relay_disconnected");
assert.match(orphanError.message, /daemon is not running/);

await client.close();
fakeDaemon.close();
fakeDaemon.closeAllConnections?.();
console.log("remote coding secret-leak audit ok");
