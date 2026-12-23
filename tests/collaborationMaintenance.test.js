import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { AgentCatalog } from "../src/persistence/agentCatalog.js";
import { CollaborationRuntime } from "../src/collaboration/collaborationRuntime.js";
import { CollaborationStore } from "../src/collaboration/collaborationStore.js";

function clockedStore() {
  const clock = { ms: Date.parse("2026-12-23T00:00:00.000Z") };
  const store = new CollaborationStore({
    stateDir: mkdtempSync(join(tmpdir(), "or-maint-")),
    now: () => new Date(clock.ms),
  });
  return { store, clock };
}

test("GC removes expired configuration sessions and keeps ones with no expiry", () => {
  const { store, clock } = clockedStore();
  const expired = store.createConfigurationSession({ objective: "old", coordinator_device_id: "d" });
  const empty = store.createConfigurationSession({ objective: "no expiry", coordinator_device_id: "d" });
  store.db.prepare("UPDATE collaboration_configuration_sessions SET expires_at = '' WHERE configuration_id = ?")
    .run(empty.configuration_id);
  clock.ms += 3 * 86_400_000;
  const fresh = store.createConfigurationSession({ objective: "fresh", coordinator_device_id: "d" });
  const result = store.pruneMaintenance();
  assert.equal(result.configs, 1);
  const ids = store.db.prepare("SELECT configuration_id FROM collaboration_configuration_sessions").all()
    .map((row) => row.configuration_id).sort();
  assert.deepEqual(ids, [empty.configuration_id, fresh.configuration_id].sort());
  assert.ok(expired.configuration_id);
});

test("configuration expiry reads the store clock", () => {
  const { store, clock } = clockedStore();
  const session = store.createConfigurationSession({ objective: "clocked", coordinator_device_id: "d" });
  assert.equal(Date.parse(session.expires_at), clock.ms + 30 * 60_000);
  clock.ms += 31 * 60_000;
  const read = store.getConfigurationSession(session.configuration_id);
  assert.equal(read.state, "failed");
  assert.equal(read.model_error, "configuration_session_expired");
});

test("a delivered cancel can be resent once after a peer reset, inside the window", () => {
  const { store, clock } = clockedStore();
  const enqueue = (outboxId, messageType, target = "worker") => store.enqueueOutbox({
    outboxId, runId: "run-1", messageType, targetDeviceId: target, payload: { runId: "run-1", deliveryId: outboxId },
  });
  enqueue("cancel:1", "collaboration.remote.cancel");
  enqueue("resolve:1", "collaboration.remote.interaction.resolve");
  enqueue("dispatch:1", "collaboration.remote.dispatch");
  enqueue("cancel:other", "collaboration.remote.cancel", "elsewhere");
  for (const id of ["cancel:1", "resolve:1", "dispatch:1", "cancel:other"]) store.markOutboxDelivered(id);
  assert.equal(store.getOutbox("dispatch:1").payload_json, "{}", "dispatch payloads are not retained");

  const requeued = store.requeueOutboxAfterPeerReset("worker").map((item) => item.outbox_id).sort();
  assert.deepEqual(requeued, ["cancel:1", "resolve:1"]);
  assert.equal(store.getOutbox("cancel:1").state, "pending");
  assert.equal(store.getOutbox("cancel:1").payload.deliveryId, "cancel:1");

  // Second delivery clears the payload; no second resend is possible.
  store.markOutboxDelivered("cancel:1");
  store.markOutboxDelivered("resolve:1");
  assert.deepEqual(store.requeueOutboxAfterPeerReset("worker"), []);
  assert.equal(store.getOutbox("cancel:1").payload_json, "{}");

  // Outside the 60 s window nothing is resent, and GC clears the payload.
  enqueue("cancel:late", "collaboration.remote.cancel");
  store.markOutboxDelivered("cancel:late");
  clock.ms += 61_000;
  assert.deepEqual(store.requeueOutboxAfterPeerReset("worker"), []);
  store.pruneMaintenance();
  assert.equal(store.getOutbox("cancel:late").payload_json, "{}");
});

test("the runtime resends after a peer reset only while the Run still needs it", async () => {
  const { store } = clockedStore();
  let resetListener;
  const sent = [];
  const runtime = new CollaborationRuntime({
    store,
    relayClient: {
      onPeerSessionReset(listener) { resetListener = listener; return () => {}; },
      async send(type, payload) { sent.push({ type, payload }); return { accepted: true }; },
    },
    deviceId: "coordinator",
  });
  runtime.syncRun = async () => null;
  store.enqueueOutbox({ outboxId: "resolve:gone", runId: "run-missing", messageType: "collaboration.remote.interaction.resolve",
    targetDeviceId: "worker", payload: { runId: "run-missing" } });
  store.markOutboxDelivered("resolve:gone");
  assert.equal(typeof resetListener, "function");
  await runtime.resendAfterPeerReset("worker");
  assert.equal(store.getOutbox("resolve:gone").state, "cancelled");
  assert.equal(sent.length, 0);
  runtime.close();
});

test("only collaboration-owned identities are deleted from the Agent catalog", () => {
  const catalog = new AgentCatalog({ stateDir: mkdtempSync(join(tmpdir(), "or-catalog-")) });
  const insert = catalog.db.prepare(
    "INSERT INTO agent_runs (run_id, conversation_id, originrouter_session_id, status, started_at) VALUES (?, ?, ?, 'completed', '2026-12-23T00:00:00.000Z')",
  );
  const conversation = catalog.db.prepare(
    "INSERT INTO agent_conversations (conversation_id, agent_type, title, created_at, last_activity_at) VALUES (?, 'codex', 't', '2026-12-23T00:00:00.000Z', '2026-12-23T00:00:00.000Z')",
  );
  conversation.run("collab-run-lead");
  conversation.run("plain-conversation");
  insert.run("r-collab", "collab-run-lead", "collab-lead-1");
  insert.run("r-plain", "plain-conversation", "plain-session");
  catalog.deleteCollaborationRunRecords("run", {
    conversationIds: ["plain-conversation"],
    sessionIds: ["plain-session", "collab-lead-1"],
  });
  const left = catalog.db.prepare("SELECT run_id FROM agent_runs ORDER BY run_id").all().map((row) => row.run_id);
  assert.deepEqual(left, ["r-plain"]);
});

test("remote output buffers are dropped for finished assignments and stay bounded", () => {
  const { store } = clockedStore();
  const runtime = new CollaborationRuntime({ store, deviceId: "worker" });
  runtime.syncRun = async () => null;
  runtime.buffers.set("remote:gone", ["x"]);
  runtime.runMaintenance();
  assert.equal(runtime.buffers.has("remote:gone"), false);
  for (let index = 0; index < 600; index += 1) runtime.buffers.set(`k${index}`, []);
  runtime.trimBuffers();
  assert.equal(runtime.buffers.size, 500);
  assert.equal(runtime.buffers.has("k0"), false);
  assert.equal(runtime.buffers.has("k599"), true);
  runtime.close();
});
