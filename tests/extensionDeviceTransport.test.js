import assert from "node:assert/strict";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { AgentInjectionService } from "../src/context/agentInjections.js";
import { publishProxySnapshot } from "../src/context/proxyPayloadTap.js";
import { ExternalAgentRelayRouter } from "../src/daemon/externalAgentRelayRouter.js";
import { ExtensionService } from "../src/extensions/extensionService.js";
import { startLocalApi } from "../src/local/localApi.js";
import { apiTokenPath, ensureApiToken } from "../src/persistence/authToken.js";
import { writeDaemonState } from "../src/persistence/state.js";

test("Direct API serves the sanitized snapshot and applies the same authorization as Bridge", async () => {
  const stateDir = await realpath(await mkdtemp(join(tmpdir(), "extension-transport-")));
  let api;
  try {
    const token = ensureApiToken(stateDir);
    const workspace = join(stateDir, "workspace");
    const home = join(stateDir, "home");
    await Promise.all([mkdir(workspace), mkdir(home)]);
    await writeFile(join(workspace, "AGENTS.md"), "# Instructions");
    const session = { agent: "codex", cwd: workspace, deviceId: "device", sessionId: "session" };
    const worker = { ...session, sessionId: "worker", sessionKind: "collaboration" };
    const sessions = new Map([session, worker].map((row) => [row.sessionId, row]));
    const registry = {
      require: (id) => {
        const row = sessions.get(id);
        if (!row) throw new Error("unknown session");
        return row;
      },
      has: (id) => sessions.has(id),
      isCollaborationSession: (id) => sessions.get(id)?.sessionKind === "collaboration",
    };
    const collaborationInjection = (manifest) => manifest.originrouterInjections
      .find(({ id }) => id === "mcp.originrouter_collab").active;
    const agentCatalog = { getRegisteredWorkspaceWithoutFilesystem: (path) =>
      path === workspace ? { canonical_path: workspace } : null };
    const extensionService = new ExtensionService({ stateDir, home, catalog: agentCatalog, deviceId: "device" });
    const injectionService = new AgentInjectionService({ stateDir });
    api = await startLocalApi({ stateDir, bindAddress: "127.0.0.1",
      externalAgentRegistry: registry, agentCatalog, extensionService, injectionService, deviceId: "device",
    }, { apiTokenPath: apiTokenPath(stateDir) });
    const base = `http://127.0.0.1:${api.port}`;
    writeDaemonState({ localApiBaseUrl: base, localApiTokenPath: apiTokenPath(stateDir) }, stateDir);
    const headers = { authorization: `Bearer ${token}` };
    const request = (path, options) => fetch(base + path, { headers, ...options });
    assert.equal((await fetch(base + "/agent/local/extensions/inventory")).status, 401);
    const direct = await request("/agent/local/injections").then((response) => response.json());
    assert.deepEqual(direct.config.deviceTools, { remoteEnv: true, scheduled: true, drive: true });
    const missingContext = await request("/agent/local/sessions/no-such-session/context");
    assert.equal(missingContext.status, 404);
    assert.equal((await missingContext.json()).reason, "context_unavailable");
    const missingUsage = await request("/agent/local/sessions/session/usage");
    assert.equal(missingUsage.status, 501);
    assert.equal((await missingUsage.json()).reason, "usage_unsupported");
    publishProxySnapshot(stateDir, "session", "/v1/responses", { model: "example",
      instructions: "OPENAI_API_KEY=example-unstructured-secret", input: "user payload",
    }, { authorization: "Bearer example-unstructured-secret" });
    let context;
    for (let attempt = 0; attempt < 30; attempt++) {
      context = await request("/agent/local/sessions/session/context").then((response) => response.json());
      if (context.wireSummary?.available) break;
      await delay(15);
    }
    assert.equal(context.wireSummary.available, true);
    assert.equal(context.wirePayloadPreview.messageCount, 1);
    assert.ok(!JSON.stringify(context).includes("example-unstructured-secret"));
    assert.ok(!JSON.stringify(context).includes("user payload"));
    assert.equal(collaborationInjection(context), false);
    const workerPath = "/agent/local/sessions/worker";
    assert.equal((await fetch(base + workerPath + "/context")).status, 401);
    const workerContextResponse = await request(workerPath + "/context");
    assert.equal(workerContextResponse.status, 200);
    assert.equal(collaborationInjection(await workerContextResponse.json()), true);
    const workerCommand = await request(workerPath + "/command", { method: "POST" });
    assert.equal(workerCommand.status, 409);
    assert.equal((await workerCommand.json()).reason, "collaboration_session_only");
    for (const path of ["../../etc/passwd", "~/.ssh/id_rsa"]) {
      const encoded = encodeURIComponent(path);
      assert.equal((await request(`/agent/local/context/file?path=${encoded}`)).status, 403);
      assert.equal((await request(`/agent/local/context/file?path=${encoded}`, { method: "PUT" })).status, 403);
      assert.equal((await request(`/agent/local/extensions/rules/content?path=${encoded}`)).status, 403);
    }
    const replies = [];
    const router = new ExternalAgentRelayRouter({ registry, catalog: agentCatalog,
      relayClient: { send: (...args) => replies.push(args) }, deviceId: "device",
    });
    router.extensionService = extensionService;
    router.injectionService = injectionService;
    const requestId = "request";
    await router.handle({ requestId, type: "agent.context.session.request", sessionId: "session" });
    assert.deepEqual(replies, []);
    const e2ee = { requestId, __originrouterE2eeSessionId: "pairwise", __originrouterSourceDeviceId: "reader" };
    await router.handle({ ...e2ee, type: "agent.context.session.request", sessionId: "session" });
    assert.equal(replies[0][0], "agent.context.session.result");
    assert.equal(replies[0][1].data.wireSummary.available, true);
    assert.equal(replies[0][1].targetDeviceId, "reader");
    assert.equal(replies[0][2].replySessionId, "pairwise");
    await extensionService.handle("policy.set", { remoteWritePolicy: "direct_only" }, { remote: false });
    await router.handle({ ...e2ee, type: "local_control.extensions.rules.set", path: join(workspace, "AGENTS.md"), workspacePath: workspace });
    assert.equal(replies[1][1].reason, "direct_required");
    await router.handle({ ...e2ee, type: "agent.context.session.request", sessionId: "worker" });
    assert.equal(replies[2][0], "agent.context.session.result");
    assert.equal(replies[2][1].ok, true);
    assert.equal(replies[2][1].sessionId, "worker");
    assert.equal(collaborationInjection(replies[2][1].data), true);
  } finally {
    await api?.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});
