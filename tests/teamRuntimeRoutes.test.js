import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { startLocalApi } from "../src/local/localApi.js";
import { ensureApiToken } from "../src/persistence/authToken.js";
import { ExternalAgentRelayRouter } from "../src/daemon/externalAgentRelayRouter.js";
import { PROTECTED_DEVICE_MESSAGE_TYPES } from "../src/security/deviceE2eeRelayTransport.js";
import { ensureDeviceE2eeIdentity } from "../src/crypto/deviceE2eeIdentity.js";
import { TeamRuntimeService } from "../src/team/teamRuntimeService.js";

function makeService(overrides = {}) {
  return {
    async exportFork(body) { return { fork: { fileId: `file-${body.sessionId}`, sizeBytes: 12, redactedSecretCount: 2 } }; },
    async importFork(body) { return { sessionId: `imp-${body.fileId}`, engine: "claude", workspace: "/w", worktreePath: null }; },
    async syncSharedKit(body) { return { appliedPath: `/w/${body.itemId}`, version: 2 }; },
    async issueGrant(body) { return { grant: { grant_id: `g-${body.groupId}`, role: body.role } }; },
    async revokeGrant(body) { return { revoked: true, rotated: true, grantId: body.grantId }; },
    computeRepoFingerprint(cwd) { return { repoFingerprint: "repo_abc", cwd }; },
    getRadarSettings() { return { mode: "warn", stealth: false }; },
    setRadarSettings(body) { return { mode: body.mode || "warn", stealth: Boolean(body.stealth) }; },
    listRadarPeers(fp) { return { peers: [{ repoFingerprint: fp }] }; },
    ...overrides,
  };
}

async function withLocalApi(service, fn) {
  const root = mkdtempSync(join(tmpdir(), "or-team-api-"));
  const tokenFile = join(root, "api.token");
  const token = ensureApiToken(root);
  const { writeFileSync } = await import("node:fs");
  writeFileSync(tokenFile, token, { mode: 0o600 });
  const api = await startLocalApi({
    stateDir: root,
    bindAddress: "127.0.0.1",
    sessionManager: {},
    teamRuntimeService: service,
  }, { port: 0, apiTokenPath: tokenFile });
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  try {
    await fn(`http://127.0.0.1:${api.port}`, headers);
  } finally {
    await api.close();
    rmSync(root, { recursive: true, force: true });
  }
}

test("team local HTTP routes dispatch to the team runtime and surface errors", async () => {
  let failOnce = false;
  await withLocalApi(makeService({
    async exportFork(body) {
      if (failOnce) throw Object.assign(new Error("boom"), { code: "team_fork_too_large", statusCode: 413 });
      return { fork: { fileId: "f1", sessionId: body.sessionId } };
    },
  }), async (base, headers) => {
    const ok = await fetch(`${base}/agent/local/team/forks/export`, {
      method: "POST", headers,
      body: JSON.stringify({ groupId: 10, sessionId: "s1", forkMode: "full" }),
    });
    assert.equal(ok.status, 200);
    const okBody = await ok.json();
    assert.equal(okBody.ok, true);
    assert.equal(okBody.fork.fileId, "f1");
    failOnce = true;
    const bad = await fetch(`${base}/agent/local/team/forks/export`, {
      method: "POST", headers,
      body: JSON.stringify({ groupId: 10, sessionId: "s1" }),
    });
    assert.equal(bad.status, 413);
    const badBody = await bad.json();
    assert.equal(badBody.reason, "team_fork_too_large");
    const sync = await fetch(`${base}/agent/local/team/shared-kit/sync`, {
      method: "POST", headers,
      body: JSON.stringify({ groupId: 10, itemId: "kit-1", targetWorkspace: "/w" }),
    });
    assert.equal((await sync.json()).appliedPath, "/w/kit-1");
    const grant = await fetch(`${base}/agent/local/team/grants/issue`, {
      method: "POST", headers,
      body: JSON.stringify({ groupId: 10, sessionId: "s1", role: "viewer" }),
    });
    assert.equal((await grant.json()).grant.role, "viewer");
    const revoke = await fetch(`${base}/agent/local/team/grants/revoke`, {
      method: "POST", headers,
      body: JSON.stringify({ groupId: 10, grantId: "g-1" }),
    });
    assert.equal((await revoke.json()).revoked, true);
  });
});

test("fork export resolves a finished session through the catalog conversation locator", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "or-team-export-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, "state");
  const deviceId = "local-cli";
  ensureDeviceE2eeIdentity(stateDir, { deviceId });
  const peer = ensureDeviceE2eeIdentity(join(root, "peer"), { deviceId: "peer-cli" }).public_identity;
  const transcriptPath = join(root, "session.jsonl");
  writeFileSync(transcriptPath, JSON.stringify({
    type: "user", uuid: "u1", message: { role: "user", content: "Hello" },
  }) + "\n");
  const calls = [];
  const service = new TeamRuntimeService({
    stateDir,
    deviceId,
    externalAgentRegistry: { transcriptPathForSession: () => "" },
    agentCatalog: {
      getConversation(id) {
        assert.equal(id, "finished-run");
        return { conversation_id: "catalog-id", agent_type: "claude", workspace_path: root, title: "Finished" };
      },
      getConversationTranscriptLocator(id) {
        assert.equal(id, "catalog-id");
        return transcriptPath;
      },
    },
    apiClient: async (path, { body }) => {
      calls.push(path);
      if (path.endsWith("/peer-keys")) {
        return {
          peers: [{
            user_id: 102,
            device_id: peer.device_id,
            key_id: peer.key_id,
            dh_public_key: peer.agreement_public_key,
          }],
        };
      }
      if (path.endsWith("/upload-grant")) {
        assert.equal(body.meta.engine, "claude");
        assert.equal(body.meta.title, "Finished");
        return { file_id: "fork-1", upload_url: "https://uploads.example.test/fork" };
      }
      return { file_id: "fork-1" };
    },
    fetchFn: async (_, { body }) => {
      assert.ok(body.get("file").size > 0);
      return { ok: true };
    },
  });

  const exported = await service.exportFork({ groupId: 10, sessionId: "finished-run" });
  assert.equal(exported.fork.fileId, "fork-1");
  assert.deepEqual(calls, [
    "/cli/v1/groups/10/peer-keys",
    "/cli/v1/groups/10/forks/upload-grant",
    "/cli/v1/groups/10/forks/fork-1/complete",
  ]);
});

test("relay router answers agent.team.* RPCs and rejects team-grant callers", async () => {
  const sent = [];
  const router = new ExternalAgentRelayRouter({
    registry: {},
    relayClient: { send: async (type, payload) => { sent.push({ type, payload }); } },
  });
  router.teamRuntimeService = makeService();
  const request = (type, extra = {}, meta = {}) => Object.defineProperties({
    type, requestId: "r1", ...extra,
  }, {
    __originrouterE2eeSessionId: { value: "pair-1" },
    __originrouterSourceDeviceId: { value: "phone" },
    ...meta,
  });

  await router.handle(request("agent.team.fork.export", { groupId: 10, sessionId: "s1" }));
  assert.equal(sent.at(-1).type, "agent.team.fork.export.result");
  assert.equal(sent.at(-1).payload.ok, true);
  assert.equal(sent.at(-1).payload.data.fork.fileId, "file-s1");

  await router.handle(request("agent.team.radar.settings.set", { mode: "block", stealth: true }));
  assert.deepEqual(sent.at(-1).payload.data, { mode: "block", stealth: true });

  await router.handle(request("agent.team.fingerprint", { cwd: "/repo" }));
  assert.equal(sent.at(-1).payload.data.repoFingerprint, "repo_abc");

  await router.handle(request("agent.team.grant.issue", { groupId: 10 }, {
    __originrouterTeamGrant: { value: { grantId: "g", role: "copilot" } },
  }));
  assert.equal(sent.at(-1).payload.ok, false);
  assert.equal(sent.at(-1).payload.error, "owner_only");

  router.teamRuntimeService = null;
  await router.handle(request("agent.team.grant.revoke", { groupId: 10, grantId: "g" }));
  assert.equal(sent.at(-1).payload.error, "unsupported");
});

test("team and rewind reply types are protected device messages", () => {
  for (const type of [
    "agent.rewind.status.result",
    "agent.rewind.preview.result",
    "agent.rewind.execute.result",
    "agent.rewind.redo.result",
    "agent.team.fork.export",
    "agent.team.fork.export.result",
    "agent.team.shared_kit.sync.result",
    "agent.team.grant.revoke.result",
    "agent.team.radar.peers.result",
  ]) {
    assert.equal(PROTECTED_DEVICE_MESSAGE_TYPES.has(type), true, `${type} must stay E2EE-protected`);
  }
});
