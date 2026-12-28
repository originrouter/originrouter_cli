import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ExternalAgentRelayRouter } from "../src/daemon/externalAgentRelayRouter.js";
import { startLocalApi } from "../src/local/localApi.js";
import { apiTokenPath, ensureApiToken } from "../src/persistence/authToken.js";
import { deviceMaintenanceOperations } from "../src/runtime/deviceMaintenance.js";
import { PROTECTED_DEVICE_MESSAGE_TYPES } from "../src/security/deviceE2eeRelayTransport.js";

test("maintenance routes are available through the authenticated local API", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "originrouter-maintenance-api-"));
  const token = ensureApiToken(stateDir);
  const server = await startLocalApi({
    stateDir, bindAddress: "127.0.0.1",
    deviceMaintenance: (type, body) => ({ type, mode: body.mode }),
  }, { apiTokenPath: apiTokenPath(stateDir) });
  t.after(async () => {
    await server.close();
    rmSync(stateDir, { recursive: true, force: true });
  });

  for (const [type, { path, method }] of Object.entries(deviceMaintenanceOperations)) {
    const route = `http://127.0.0.1:${server.port}${path}`;
    const body = method === "GET" ? undefined : JSON.stringify({ mode: "always" });
    const headers = { "Content-Type": "application/json" };
    assert.equal((await fetch(route, { method, body, headers })).status, 401);
    const response = await fetch(route, { method, body, headers: { ...headers, Authorization: `Bearer ${token}` } });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, type, ...(body ? { mode: "always" } : {}) });
  }
});

test("relay resolves only authenticated owner-device requests and seals correlated replies", async () => {
  const sends = [];
  const operations = [];
  const router = new ExternalAgentRelayRouter({ relayClient: { send: (...args) => sends.push(args) } });
  router.deviceMaintenance = (type) => {
    operations.push(type);
    return { value: true };
  };
  for (const [type, { response, loopbackOnly }] of Object.entries(deviceMaintenanceOperations)) {
    assert.equal(PROTECTED_DEVICE_MESSAGE_TYPES.has(type), true);
    assert.equal(PROTECTED_DEVICE_MESSAGE_TYPES.has(response), true);
    const payload = { type, requestId: "maintenance-test" };
    assert.equal(await router.handle(payload), true);
    assert.deepEqual(sends, []);
    const signed = {
      ...payload,
      __originrouterE2eeSessionId: "secure",
      __originrouterSourceDeviceId: "desktop",
    };
    await router.handle({ ...signed, __originrouterTeamGrant: { id: "grant" } });
    assert.equal(sends.pop()[1].reason, "device_maintenance_owner_only");
    await router.handle(signed);
    if (loopbackOnly) {
      assert.equal(sends.pop()[1].reason, "workspace_forward_requires_loopback");
      continue;
    }
    assert.deepEqual(sends.pop(), [
      response,
      { requestId: "maintenance-test", ok: true, data: { value: true }, targetDeviceId: "desktop" },
      { replySessionId: "secure" },
    ]);
  }
  assert.deepEqual(operations, Object.keys(deviceMaintenanceOperations).filter((type) => !deviceMaintenanceOperations[type].loopbackOnly));
});
