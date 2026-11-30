// Stage 9.5 — RemoteCodingProxyManager uses coding-key.json.deviceId for the caller identity.
//
// One machine opens exactly one relay socket — the daemon's — so the inner
// RemoteCodingRelayClient no longer has a WebSocket URL to inspect. What the
// deviceId still decides is the caller identity stamped into every published
// envelope: `sourceDeviceId`. When ORIGINROUTER_RELAY_AUTH=on the manager
// must use the deviceId from coding-key.json, not the one passed to its
// constructor, or the relay refuses the envelope as device_mismatch.
//
// The assertion runs through a loopback stand-in for the daemon's local API:
// it captures the envelope the proxy publishes for one inbound HTTP request
// and inspects sourceDeviceId.

import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { RemoteCodingProxyManager } from "../src/proxy/remoteCodingProxyManager.js";
import { generateRemoteCodingIdentity } from "../src/crypto/remoteCodingE2ee.js";
import { makeOAuthCredential } from "./support/oauthCredential.js";

const tmpStateDir = mkdtempSync(join(tmpdir(), "rcpm-devid-"));
const DAEMON_TOKEN = "d".repeat(64);
try {
  writeFileSync(join(tmpStateDir, "coding-key.json"), JSON.stringify(
    makeOAuthCredential({ deviceId: "prod-X-from-coding-key" }),
    null,
    2,
  ));

  // A loopback server standing in for both halves the client touches: the
  // daemon's local API (the publish POST) and the relay's e2ee directory
  // (a one-shot GET the caller still makes directly). The directory answers
  // for any device with a fresh identity — pinning is not what this test
  // audits.
  const workerIdentity = generateRemoteCodingIdentity();
  let capturedEnvelope = null;
  const fake = http.createServer((req, res) => {
    if (req.method === "GET" && req.url?.endsWith("/e2ee")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        code: 0,
        data: {
          policy: "required",
          protocol: "e2ee-v1",
          public_key: workerIdentity.publicKey,
        },
      }));
      return;
    }
    if (req.method === "POST" && req.url === "/local/remote-coding/requests") {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        capturedEnvelope = (JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") || {}).envelope || null;
        res.writeHead(200, { "Content-Type": "application/x-ndjson" });
        res.write("");
        // The stream stays open: the publish itself is what is asserted.
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => fake.listen(0, "127.0.0.1", resolve));
  const port = fake.address().port;

  writeFileSync(join(tmpStateDir, "daemon.state.json"), JSON.stringify({
    localApiBaseUrl: `http://127.0.0.1:${port}`,
  }));
  writeFileSync(join(tmpStateDir, "local-api.token"), DAEMON_TOKEN);

  const prevAuth = process.env.ORIGINROUTER_RELAY_AUTH;
  process.env.ORIGINROUTER_RELAY_AUTH = "on";
  try {
    const mgr = new RemoteCodingProxyManager({
      stateDir: tmpStateDir,
      relayUrl: `http://127.0.0.1:${port}`,
      deviceId: "WRONG-CONSTRUCTOR-DEVICE-ID", // intentionally wrong
      targetDeviceId: "worker-target",
    });
    const r = await mgr.start();
    assert.equal(r.ok, true, `start failed: ${JSON.stringify(r)}`);

    // One inbound HTTP request becomes one published envelope.
    const status = mgr.status();
    await new Promise((resolve, reject) => {
      const req = http.request({
        host: "127.0.0.1",
        port: status.port,
        method: "POST",
        path: "/v1/messages",
        headers: { "content-type": "application/json" },
      }, (res) => {
        res.resume();
        res.on("end", resolve);
      });
      req.on("error", reject);
      req.end(JSON.stringify({ messages: [] }));
      // The response never completes — no terminal frame — so resolve on a
      // short wait once the publish had time to land.
      setTimeout(resolve, 300);
    });

    assert.ok(capturedEnvelope, "no envelope captured at the daemon loopback");
    assert.equal(
      capturedEnvelope.sourceDeviceId,
      "prod-X-from-coding-key",
      `envelope sourceDeviceId did not use coding-key deviceId: ${capturedEnvelope.sourceDeviceId}`,
    );
    assert.notEqual(capturedEnvelope.sourceDeviceId, "WRONG-CONSTRUCTOR-DEVICE-ID");

    await mgr.stop();
  } finally {
    if (prevAuth === undefined) delete process.env.ORIGINROUTER_RELAY_AUTH;
    else process.env.ORIGINROUTER_RELAY_AUTH = prevAuth;
  }
  fake.close();
  fake.closeAllConnections?.();
  console.log("remote coding proxy manager deviceId ok");
} finally {
  rmSync(tmpStateDir, { recursive: true, force: true });
}
