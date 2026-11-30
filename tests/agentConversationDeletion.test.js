import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

import { AgentCatalog } from "../src/persistence/agentCatalog.js";
import { LocalAuditStore } from "../src/persistence/localAuditStore.js";
import { activateAccount } from "../src/persistence/accounts.js";
import { checkRemoteAgentResume, deleteLocalAgentConversation, syncAgentConversationDeletions } from "../src/agent/agentConversationDeletion.js";
import { ExternalAgentRegistry } from "../src/local/externalAgentRegistry.js";
import { saveAgyCompactionOutcome } from "../src/adapters/agy/history.js";

function home(t) {
  const directory = mkdtempSync(join(tmpdir(), "originrouter-delete-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function run(catalog, sessionId, status = "stopped", overrides = {}) {
  return catalog.upsertSession({ conversationId: "book", sessionId,
    nativeSessionId: "native-thread", agent: "claude", status,
    exitedAt: status === "stopped" ? new Date().toISOString() : null, ...overrides });
}

test("upgrading an existing deletion queue preserves rows and adds the retry clock", (t) => {
  const stateDir = home(t);
  const previous = new AgentCatalog({ stateDir });
  previous.db.exec(`
    ALTER TABLE agent_conversation_deletions DROP COLUMN next_cloud_attempt;
    INSERT INTO agent_conversation_deletions
      (conversation_id, agent_type, native_session_id, requested_at, local_cleaned, pending_cloud)
    VALUES ('legacy', 'claude', 'native', '2026-11-29T06:00:00Z', 1, 1);
  `);
  previous.close();

  for (let pass = 0; pass < 2; pass++) {
    const catalog = new AgentCatalog({ stateDir });
    try {
      assert.deepEqual(catalog.db.prepare(`SELECT conversation_id, pending_cloud, next_cloud_attempt
        FROM agent_conversation_deletions`).get(), {
        conversation_id: "legacy", pending_cloud: 1, next_cloud_attempt: 0,
      });
    } finally {
      catalog.close();
    }
  }
});

test("CLI command deletes a conversation and all its runs across daemon restarts", (t) => {
  const stateDir = home(t);
  const catalog = new AgentCatalog({ stateDir });
  const nativePath = join(stateDir, "provider-history.jsonl");
  writeFileSync(nativePath, "native-history");
  run(catalog, "run-one", "stopped", { transcriptPath: nativePath });
  run(catalog, "run-two");
  run(catalog, "keep", "stopped", { conversationId: "another", nativeSessionId: "another" });
  writeFileSync(join(stateDir, "sessions.jsonl"), '{"sessionId":"run-one"}\n{"sessionId":"keep"}\n');
  const registry = new ExternalAgentRegistry({ catalog });
  const audit = new LocalAuditStore({ stateDir });
  const record = { category: "change", correlationId: "change-one", phase: "created" };
  assert.ok(audit.append("run-one", record));
  const cmd = spawnSync(process.execPath, ["bin/originrouter.js", "agent", "history", "delete", "run-two", "--yes", "--json"], {
    cwd: new URL("../", import.meta.url),
    env: { ...process.env, ORIGINROUTER_HOME: stateDir }, encoding: "utf8",
  });
  assert.equal(cmd.status, 0, cmd.stderr);
  assert.equal(JSON.parse(cmd.stdout).state, "removed");
  assert.equal(catalog.getConversation("book"), null);
  assert.equal(catalog.getConversation("run-two"), null);
  assert.equal(readFileSync(nativePath, "utf8"), "native-history");
  assert.equal(audit.append("run-one", { ...record, phase: "late" }), null);
  assert.deepEqual(audit.list("run-one").records, []);
  assert.match(readFileSync(join(stateDir, "sessions.jsonl"), "utf8"), /keep/);
  assert.doesNotMatch(readFileSync(join(stateDir, "sessions.jsonl"), "utf8"), /run-one/);
  assert.deepEqual(registry.list().map((row) => row.session_id), ["keep"]);
  assert.throws(() => registry.require("run-two"), { code: "agent_conversation_deleted" });
  catalog.close();
  const reopened = new AgentCatalog({ stateDir });
  t.after(() => reopened.close());
  assert.deepEqual(reopened.listRunsForRegistry().map((row) => row.originrouter_session_id), ["keep"]);
  assert.throws(() => run(reopened, "resumed", "stopped", { conversationId: "new-label" }), { code: "agent_conversation_deleted" });
  assert.equal(deleteLocalAgentConversation(reopened, "run-one").conversation_id, "book");
});

test("active runs block deletion before any rows are removed", (t) => {
  const catalog = new AgentCatalog({ stateDir: home(t) });
  t.after(() => catalog.close());
  run(catalog, "one");
  run(catalog, "active", "running");
  assert.throws(() => deleteLocalAgentConversation(catalog, "book"), { code: "agent_conversation_active" });
  assert.equal(catalog.getConversation("book").runs.length, 2);
});

test("AGY deletion removes the wrapper's compaction outcomes for that conversation", (t) => {
  const catalog = new AgentCatalog({ stateDir: home(t) });
  t.after(() => catalog.close());
  run(catalog, "agy-run", "stopped", { agent: "agy" });
  saveAgyCompactionOutcome(catalog.stateDir, "native-thread", 7, "aborted");
  saveAgyCompactionOutcome(catalog.stateDir, "another-native-thread", 8, "failed");
  deleteLocalAgentConversation(catalog, "book");
  const files = readdirSync(join(catalog.stateDir, "agy-compactions"));
  assert.equal(files.length, 1);
  assert.deepEqual(JSON.parse(readFileSync(join(catalog.stateDir, "agy-compactions", files[0]), "utf8")), { 8: "failed" });
});

test("offline account deletion persists until the account confirms it", async (t) => {
  const stateDir = home(t);
  activateAccount(stateDir, "test-account");
  const catalog = new AgentCatalog({ stateDir });
  t.after(() => catalog.close());
  mkdirSync(join(catalog.stateDir, "audit"), { recursive: true });
  run(catalog, "one");
  assert.equal(deleteLocalAgentConversation(catalog, "book").state, "sync_pending");
  await syncAgentConversationDeletions(catalog, stateDir, async () => ({ ok: false }));
  assert.equal(deleteLocalAgentConversation(catalog, "book").state, "sync_pending");
  catalog.db.prepare("UPDATE agent_conversation_deletions SET next_cloud_attempt=0").run();
  const actions = [];
  await syncAgentConversationDeletions(catalog, stateDir, async (request) => {
    actions.push(request.action);
    return { ok: true, data: { conversation_id: "book", conversation_ids: ["book"], session_ids: ["one"], state: "removed" } };
  });
  assert.deepEqual(actions, ["delete"]);
  assert.equal(deleteLocalAgentConversation(catalog, "book").state, "removed");
});

test("outgoing deletion cleans legacy runs named by the server on account acceptance", async (t) => {
  const stateDir = home(t);
  activateAccount(stateDir, "test-account");
  const catalog = new AgentCatalog({ stateDir });
  t.after(() => catalog.close());
  run(catalog, "one");
  run(catalog, "legacy-run", "stopped", { conversationId: "legacy-row", nativeSessionId: "" });
  const audit = new LocalAuditStore({ stateDir });
  assert.ok(audit.append("legacy-run", { category: "change", correlationId: "legacy", phase: "created" }));
  assert.equal(deleteLocalAgentConversation(catalog, "book").state, "sync_pending");
  assert.ok(catalog.getConversation("legacy-row"));
  const actions = [];
  const receipt = {
    conversation_id: "account-book", conversation_ids: ["account-book"], session_ids: ["one", "legacy-run"],
    agent_type: "claude", native_session_id: "native-thread", state: "removed",
  };
  await syncAgentConversationDeletions(catalog, stateDir, async (request) => {
    actions.push(request.action);
    assert.equal(request.action, "delete");
    return { ok: true, data: receipt };
  });
  assert.deepEqual(actions, ["delete"]);
  assert.equal(catalog.getConversation("legacy-row"), null);
  assert.deepEqual(audit.list("legacy-run").records, []);
  assert.equal(deleteLocalAgentConversation(catalog, "account-book").state, "removed");
});

test("queued remote resumes require an account deletion check before starting", async (t) => {
  const stateDir = home(t);
  const resume = { resumeConversationId: "book", agentType: "claude", nativeSessionId: "native-thread" };
  await assert.rejects(checkRemoteAgentResume(resume, stateDir, async (request) => {
    assert.deepEqual(request, { action: "check", id: "book", identity: {
      agent_type: "claude", native_session_id: "native-thread",
    } });
    return { ok: true, data: { deleted: true } };
  }), { code: "agent_conversation_deleted" });
  await assert.rejects(checkRemoteAgentResume(resume, stateDir, async () => ({ ok: false, status: 503 })),
    { code: "agent_deletion_check_unavailable" });
  await checkRemoteAgentResume(resume, stateDir, async () => ({ ok: false, status: 404 }));
  await checkRemoteAgentResume(resume, stateDir, async () => ({ ok: true, data: { deleted: false } }));
  await checkRemoteAgentResume({}, stateDir, async () => assert.fail("new runs need no deletion check"));
});

test("offline history retries every run in bounded batches and persists account acceptance", async (t) => {
  const stateDir = home(t);
  activateAccount(stateDir, "test-account");
  const catalog = new AgentCatalog({ stateDir });
  const ids = Array.from({ length: 201 }, (_, i) => `run-${i}`);
  for (const id of ids) run(catalog, id);
  deleteLocalAgentConversation(catalog, "book");
  let failLastBatch = true;
  const seen = [];
  const receipt = { conversation_id: "book", conversation_ids: ["book"], session_ids: [], state: "removed" };
  const send = async (request) => {
    assert.equal(request.action, "delete");
    assert.ok(request.identity.session_ids.length <= 200);
    if (failLastBatch && request.identity.session_ids.length === 1) return { ok: false };
    seen.push(...request.identity.session_ids);
    return { ok: true, data: receipt };
  };
  await syncAgentConversationDeletions(catalog, stateDir, send);
  assert.equal(deleteLocalAgentConversation(catalog, "book").state, "sync_pending");
  catalog.db.prepare("UPDATE agent_conversation_deletions SET next_cloud_attempt=0").run();
  failLastBatch = false;
  await syncAgentConversationDeletions(catalog, stateDir, send);
  assert.deepEqual(new Set(seen), new Set(ids));
  catalog.close();
  const reopened = new AgentCatalog({ stateDir });
  t.after(() => reopened.close());
  await syncAgentConversationDeletions(reopened, stateDir, () => assert.fail("already synchronized"));
  assert.equal(deleteLocalAgentConversation(reopened, "book").state, "removed");
});

test("reconnect checks every catalog page and removes matching idle history only", async (t) => {
  const stateDir = home(t);
  activateAccount(stateDir, "test-account");
  const catalog = new AgentCatalog({ stateDir });
  t.after(() => catalog.close());
  for (let i = 0; i < 201; i++) run(catalog, `old-${i}`);
  run(catalog, "keep", "stopped", { conversationId: "keep", nativeSessionId: "other" });
  run(catalog, "live", "running", { conversationId: "live", nativeSessionId: "active" });
  run(catalog, "empty", "stopped", { conversationId: "no-runs", nativeSessionId: "empty" });
  catalog.db.prepare("DELETE FROM agent_runs WHERE conversation_id='no-runs'").run();
  const seen = [];
  await syncAgentConversationDeletions(catalog, stateDir, async ({ action, identity }) => {
    assert.equal(action, "lookup");
    assert.ok(identity.length <= 200);
    seen.push(...identity);
    const matches = identity.flatMap((row, i) => ["old-99", "live", ""].includes(row.session_id) ? [i] : []);
    return { ok: true, data: { matches } };
  });
  assert.equal(seen.length, 204);
  assert.ok(catalog.getConversation("keep"));
  assert.ok(catalog.getConversation("live"));
  assert.equal(catalog.getConversation("book"), null);
  assert.equal(catalog.getConversation("no-runs"), null);
  const runIds = [];
  await syncAgentConversationDeletions(catalog, stateDir, async ({ action, id, identity }) => {
    assert.equal(action, "delete");
    assert.equal(identity.local_only, true);
    runIds.push(...identity.session_ids);
    return { ok: true, data: { conversation_id: id, conversation_ids: [id], session_ids: [], state: "removed" } };
  }, { outgoingOnly: true });
  assert.equal(new Set(runIds).size, 201);
});
