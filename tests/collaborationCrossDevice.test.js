import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CollaborationStore } from "../src/collaboration/collaborationStore.js";
import { PlanImplementVerifyCoordinator } from "../src/collaboration/planImplementVerifyCoordinator.js";
import { CollaborationRuntime } from "../src/collaboration/collaborationRuntime.js";
import { ensureDeviceE2eeIdentity } from "../src/crypto/deviceE2eeIdentity.js";
import { storeDeviceE2eeDirectoryCache } from "../src/security/deviceE2eeDirectoryCache.js";
import { DeviceE2eeRelayTransport } from "../src/security/deviceE2eeRelayTransport.js";
import { SessionManager } from "../src/daemon/sessionManager.js";
import { createRelayDispatch } from "../src/daemon/relayDispatch.js";

class Registry {
  constructor() { this.sessions = new Map(); this.listeners = new Set(); this.commands = []; }
  subscribe(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  list() { return [...this.sessions.values()]; }
  has(id) { return this.sessions.has(id); }
  add(id) { this.sessions.set(id, { session_id: id, status: "running" }); }
  enqueueCommand(sessionId, command) { this.commands.push({ sessionId, command }); return command; }
  emit(sessionId, event) {
    for (const listener of this.listeners) listener({ type: "event", sessionId, payload: event });
  }
}

function node(deviceId, network, { stateDir, identity, identities, envelopes, controls }) {
  const credential = {
    sessionId: `or_ses_${deviceId}`,
    accessTokens: { control: { token: `or_at_${deviceId}` } },
  };
  storeDeviceE2eeDirectoryCache(stateDir, {
    policy: { epoch: 1, new_device_approval_required: false },
    identities: identities.map((item) => ({
      ...item.public_identity,
      trust_status: "trusted",
    })),
  }, { namespace: credential.sessionId });
  const store = new CollaborationStore({ stateDir });
  const coordinator = new PlanImplementVerifyCoordinator({ store });
  const catalog = {
    getWorkspace() { return null; },
    getTrustedWorkspaceForPath() { return null; },
    trustWorkspace(path, { deviceId: trustedDeviceId }) {
      return {
        workspace_id: `workspace-${trustedDeviceId}`,
        device_id: trustedDeviceId,
        canonical_path: path,
        trusted: true,
      };
    },
  };
  const registry = new Registry();
  const launches = [];
  const supervisor = {
    async start(payload) {
      launches.push(payload);
      registry.add(payload.sessionId);
      return { launchId: payload.launchId, sessionId: payload.sessionId, conversationId: payload.conversationId };
    },
  };
  const relayClient = new DeviceE2eeRelayTransport({
    relayClient: {
      async send(type, payload) {
        controls.push({ deviceId, type, payload });
        return { data: { accepted: true, queued: false, reason: "" } };
      },
      async sendEnvelope(envelope) {
        envelopes.push(envelope);
        const target = network.get(envelope.target_device_id);
        if (!target) {
          return { data: { accepted: false, queued: false, reason: "target_offline" } };
        }
        const clear = await target.transport.handleInbound(envelope);
        // The real dispatch chain, not a direct handler call. Calling
        // `runtime.handleRelayEvent` here skips the ordering that caused the
        // outage this test never caught: a type answered by two handlers, the
        // earlier one claiming every frame it was not meant to see.
        await target.dispatchRoutedRelayEvent(clear);
        return { data: { accepted: true, queued: false, reason: "" } };
      },
    },
    localIdentity: identity,
    stateDir,
    controlBaseUrl: "https://example.invalid",
    credentialProvider: async () => credential,
  });
  const runtime = new CollaborationRuntime({
    store, coordinator, registry, supervisor, relayClient, deviceId, catalog,
    capabilityProvider: () => ({
      schema_version: 1,
      device: { device_id: deviceId },
      runtimes: [{ id: "codex", available: true }],
      trusted_workspaces: [],
      freshness: { stale: false, source: "account_e2ee" },
    }),
    registrationTimeoutMs: 100, pollIntervalMs: 1,
  });
  const sessionManager = new SessionManager({
    relayClient,
    deviceId,
    defaultExecutor: null,
    agentCatalog: catalog,
    stateDir,
  });
  const dispatchRoutedRelayEvent = createRelayDispatch({
    collaborationRuntime: runtime,
    externalAgentRelayRouter: { async handle() { return false; } },
    sessionManager,
  });
  const value = {
    store, coordinator, registry, launches, runtime, transport: relayClient,
    sessionManager, dispatchRoutedRelayEvent,
  };
  network.set(deviceId, value);
  return value;
}

const root = mkdtempSync(join(tmpdir(), "originrouter-collaboration-e2ee-"));
const sourceStateDir = join(root, "device-a");
const workerStateDir = join(root, "device-b");
const sourceIdentity = ensureDeviceE2eeIdentity(sourceStateDir, { deviceId: "device-a" });
const workerIdentity = ensureDeviceE2eeIdentity(workerStateDir, { deviceId: "device-b" });
const identities = [sourceIdentity, workerIdentity];
const envelopes = [];
const controls = [];
const network = new Map();
const source = node("device-a", network, {
  stateDir: sourceStateDir,
  identity: sourceIdentity,
  identities,
  envelopes,
  controls,
});
const worker = node("device-b", network, {
  stateDir: workerStateDir,
  identity: workerIdentity,
  identities,
  envelopes,
  controls,
});
const workerCapabilities = await source.runtime.capabilitiesForDevice("device-b");
assert.equal(workerCapabilities.device.device_id, "device-b");
assert.equal(workerCapabilities.freshness.source, "account_e2ee");
const remoteBrowsePage = await source.runtime.browseWorkspacesOnDevice("device-b", {
  path: root,
  query: "device-b",
});
assert.equal(remoteBrowsePage.entries.some((entry) => entry.name === "device-b"), true);
const trustedRemoteWorkspace = await source.runtime.trustWorkspaceOnDevice(
  "device-b",
  workerStateDir,
);
assert.equal(trustedRemoteWorkspace.device_id, "device-b");
assert.equal(trustedRemoteWorkspace.trusted, true);
assert.equal(trustedRemoteWorkspace.unattended_execution.remote_eligible, true);
assert.equal(trustedRemoteWorkspace.unattended_execution.status, "ready");
const appCreated = await worker.runtime.handleControlOperation("create", {
  request: {
    objective: "Exercise encrypted App collaboration control.",
    participants: [{
      participant_id: "planner",
      runtime: "codex",
      device_id: "device-b",
      workspace_id: workerStateDir,
      planner: true,
    }],
  },
});
assert.equal(appCreated.run.coordinator_device_id, "device-b");
const appSnapshot = await worker.runtime.handleControlOperation("snapshot", {
  run_id: appCreated.run.run_id,
});
assert.equal(appSnapshot.snapshot.schema_version, 2);
assert.equal(appSnapshot.snapshot.run.state, "created");
const appRuns = await worker.runtime.handleControlOperation("list_runs", {});
assert.ok(appRuns.runs.some((item) => item.run_id === appCreated.run.run_id));
const appRunPage = await worker.runtime.handleControlOperation("list_runs", {
  category: "active",
  page: 1,
  page_size: 5,
});
assert.equal(appRunPage.page, 1);
assert.equal(appRunPage.page_size, 5);
assert.ok(appRunPage.runs.some((item) => item.run_id === appCreated.run.run_id));
const run = source.coordinator.create({
  objective: "Implement and verify cross-device export.",
  agents: {
    lead: { runtime: "codex", device_id: "device-a", workspace_id: "workspace-a", responsibilities: ["research", "review_plan", "verify_result"] },
    worker: { runtime: "claude", device_id: "device-b", workspace_id: workerStateDir, permission_profile: "guarded", responsibilities: ["propose_plan", "implement", "rework"] },
  },
});

await source.runtime.start(run.run_id);
await new Promise((resolve) => setImmediate(resolve));
let current = source.store.getRun(run.run_id);
const leadSession = current.agents.lead.originrouter_session_id;
source.registry.emit(leadSession, { type: "agent.text", text: "Cross-device research", eventId: "a-research" });
source.registry.emit(leadSession, { type: "agent.task.complete", eventId: "a-research-done" });
await source.runtime.queue;

current = source.store.getRun(run.run_id);
assert.equal(current.state, "planning");
assert.equal(current.agents.worker.status, "dispatched");
assert.equal(worker.launches.length, 1);
assert.equal(worker.launches[0].permissionProfile, "manual", "remote child Runtime must not bypass the Session Supervisor");
const dispatchEnvelope = envelopes.find((item) => item.target_device_id === "device-b");
assert.ok(dispatchEnvelope, "remote dispatch must use an E2EE envelope");
assert.equal(dispatchEnvelope.protocol, "e2ee-v2");
assert.equal(JSON.stringify(dispatchEnvelope).includes("Cross-device research"), false);
assert.equal(JSON.stringify(dispatchEnvelope).includes("Implement and verify cross-device export"), false);
assert.ok(controls.every((item) => item.payload.objectivePreview !== "Implement and verify cross-device export"));
const assignment = worker.store.getRemoteAssignment(`assign-${run.run_id}-worker`);
assert.ok(assignment);
assert.equal(assignment.fencing_token, current.agents.worker.fencing_token);
const workerSession = assignment.originrouter_session_id;
await worker.runtime.flushOutbox();
assert.equal(source.store.getRun(run.run_id).agents.worker.originrouter_session_id, workerSession);
assert.ok(controls.some((item) => item.type === "collaboration.run.project" &&
  item.payload.participants.some((participant) => participant.originrouter_session_id === workerSession)));
const steer = {
  run_id: run.run_id, participant_id: "worker",
  message: "Include the timeout edge case", request_id: "worker-correction",
};
assert.deepEqual(await source.runtime.handleControlOperation("steer_agent", steer), { accepted: true, coordinator_notified: true });
assert.deepEqual(await source.runtime.handleControlOperation("steer_agent", steer), { accepted: true, coordinator_notified: true });
assert.equal(worker.registry.commands.filter((item) =>
  item.sessionId === workerSession && item.command.message === steer.message).length, 1);
assert.equal(source.registry.commands.filter((item) =>
  item.sessionId === leadSession && item.command.messageId === `steer-sync-${steer.request_id}`).length, 1);
assert.ok(envelopes.every((item) => !JSON.stringify(item).includes(steer.message)));
worker.store.updateRemoteAssignment(assignment.assignment_id, { status: "idle" });
const lateSteer = { ...steer, request_id: "late-worker-correction", message: "A later correction" };
await assert.rejects(source.runtime.handleControlOperation("steer_agent", lateSteer), { code: "BOT_STEER_TASK_CHANGED" });
assert.ok(!worker.registry.commands.some((item) => item.command.messageId === lateSteer.request_id));
assert.ok(!source.registry.commands.some((item) => item.command.messageId === `steer-sync-${lateSteer.request_id}`));
worker.store.updateRemoteAssignment(assignment.assignment_id, { status: "running" });
// Blocking and restoring the budget must fence the old remote attempt and
// actually deliver a fresh task to the resumed worker.
await source.runtime.handleRelayEvent({ type: "collaboration.budget.status", targetDeviceId: "device-a", run_id: run.run_id, blocked: true });
assert.equal(source.store.getRun(run.run_id).state, "budget_exhausted");
assert.equal(worker.store.getRemoteAssignment(assignment.assignment_id).status, "budget_exhausted");
await worker.runtime.handleRemoteAgentNotification(assignment, { type: "registered", sessionId: workerSession, payload: { nativeSessionId: "remote-late-native" } });
await worker.runtime.handleRemoteAgentNotification(assignment, { type: "unregistered", sessionId: workerSession, payload: { status: "stopped" } });
assert.equal(worker.store.getRemoteAssignment(assignment.assignment_id).status, "budget_exhausted", "late registration must not reopen an interrupted remote assignment");
assert.equal(worker.store.getRemoteAssignment(assignment.assignment_id).native_session_id, "remote-late-native");
const delayedResolution = {
  type: "collaboration.remote.interaction.resolve", sourceDeviceId: "device-a", targetDeviceId: "device-b",
  runId: run.run_id, taskId: assignment.task_id, role: assignment.role,
  sessionId: workerSession, interactionId: "interrupted-approval",
  attempt: assignment.attempt, fencingToken: assignment.fencing_token,
  command: { action: "allow" },
};
const resolutionsBeforeInterruption = worker.registry.commands.filter((item) => item.command.type === "agent.interaction.resolve").length;
await worker.runtime.handleRelayEvent(delayedResolution);
assert.equal(worker.registry.commands.filter((item) => item.command.type === "agent.interaction.resolve").length, resolutionsBeforeInterruption);
for (const event of [
  { type: "agent.task.aborted", eventId: "remote-late-abort" },
  { type: "agent.task.complete", status: "aborted", eventId: "remote-late-completion" },
]) {
  await worker.runtime.handleRemoteAgentNotification(worker.store.getRemoteAssignment(assignment.assignment_id), {
    type: "event", sessionId: workerSession, payload: event,
  });
  assert.equal(worker.store.getRemoteAssignment(assignment.assignment_id).status, "budget_exhausted");
  assert.equal(source.store.getRun(run.run_id).state, "budget_exhausted");
}
await source.runtime.handleRelayEvent({
  type: "collaboration.remote.error", sourceDeviceId: "device-b", targetDeviceId: "device-a",
  assignmentId: assignment.assignment_id, runId: run.run_id, taskId: assignment.task_id,
  role: assignment.role, attempt: assignment.attempt, fencingToken: assignment.fencing_token,
  code: "LATE_ABORT", message: "Interrupted after the budget was exhausted",
});
assert.equal(source.store.getRun(run.run_id).state, "budget_exhausted");
const commandsBeforeResume = worker.registry.commands.filter((item) => item.command.type === "agent.message").length;
await source.runtime.handleRelayEvent({ type: "collaboration.budget.status", targetDeviceId: "device-a", run_id: run.run_id, blocked: false });
await new Promise((resolve) => setImmediate(resolve));
const resumedAssignment = worker.store.getRemoteAssignment(assignment.assignment_id);
assert.ok(resumedAssignment.fencing_token > assignment.fencing_token);
assert.equal(resumedAssignment.status, "running");
await worker.runtime.flushOutbox();
await worker.transport.send("collaboration.remote.event", {
  protocolVersion: "1", sourceDeviceId: "device-b", targetDeviceId: "device-a",
  assignmentId: assignment.assignment_id, runId: run.run_id, taskId: assignment.task_id,
  role: assignment.role, attempt: assignment.attempt, fencingToken: assignment.fencing_token,
  sessionId: "stale-wrapper", eventId: "late-session-bound",
  event: { type: "session.bound", payload: { session_id: "stale-wrapper", device_id: "device-b" } },
});
assert.equal(source.store.getRun(run.run_id).agents.worker.originrouter_session_id, resumedAssignment.originrouter_session_id);
await source.transport.send("collaboration.remote.steer", {
  protocolVersion: "1", sourceDeviceId: "device-a", targetDeviceId: "device-b",
  runId: run.run_id, taskId: assignment.task_id, role: assignment.role,
  attempt: assignment.attempt, fencingToken: assignment.fencing_token,
  sessionId: workerSession, requestId: "stale-steer", message: "Stale instruction",
});
assert.ok(!worker.registry.commands.some((item) => item.command.messageId === "stale-steer"));
const lateUsage = {
  type: "collaboration.remote.usage", sourceDeviceId: "device-b", targetDeviceId: "device-a",
  assignmentId: assignment.assignment_id, runId: run.run_id, taskId: assignment.task_id,
  role: assignment.role, attempt: assignment.attempt, fencingToken: assignment.fencing_token,
  usageId: "old-turn-usage-001", sampledTokens: 23, amountMicros: 100, currency: "USD", costSource: "configured",
};
const usageBeforeLateReceipt = source.store.getRun(run.run_id).usage.sampled_tokens;
assert.equal(source.store.hasDispatchedRemoteAttempt(lateUsage), true);
const storedDispatch = source.store.db.prepare("SELECT dispatch_metadata_json, payload_json FROM collaboration_outbox WHERE message_type = 'collaboration.remote.dispatch' AND run_id = ? ORDER BY created_at LIMIT 1").get(run.run_id);
assert.equal(storedDispatch.payload_json, "{}");
assert.equal(storedDispatch.dispatch_metadata_json.includes("prompt"), false);
source.store.db.prepare("UPDATE collaboration_outbox SET dispatch_metadata_json = '{}' WHERE run_id = ? AND message_type = 'collaboration.remote.dispatch'").run(run.run_id);
assert.equal(source.store.hasDispatchedRemoteAttempt(lateUsage), true, "older dispatched events also prove the attempt");
await source.runtime.handleRelayEvent(lateUsage);
await source.runtime.handleRelayEvent(lateUsage);
assert.equal(source.store.getRun(run.run_id).usage.sampled_tokens, usageBeforeLateReceipt + 23, "late usage is counted once after recovery");
await source.runtime.handleRelayEvent({ ...lateUsage, sourceDeviceId: "wrong-device", usageId: "forged-device-usage" });
await source.runtime.handleRelayEvent({ ...lateUsage, attempt: 99, fencingToken: 99, usageId: "forged-attempt-usage" });
assert.equal(source.store.getRun(run.run_id).usage.sampled_tokens, usageBeforeLateReceipt + 23, "unrecognized attempts and devices cannot add usage");
await worker.runtime.handleRelayEvent(delayedResolution);
assert.equal(worker.registry.commands.filter((item) => item.command.type === "agent.interaction.resolve").length, resolutionsBeforeInterruption, "the old turn cannot authorize the resumed Agent");
assert.equal(worker.registry.commands.filter((item) => item.command.type === "agent.message").length, commandsBeforeResume + 1);
const interruptsBeforeStalePause = worker.registry.commands.filter((item) => item.command.type === "terminal.interrupt").length;
await worker.runtime.handleRelayEvent({
  type: "collaboration.remote.pause", sourceDeviceId: "device-a", targetDeviceId: "device-b",
  assignmentId: assignment.assignment_id, runId: run.run_id, taskId: assignment.task_id,
  role: assignment.role, attempt: assignment.attempt, fencingToken: assignment.fencing_token,
});
assert.equal(worker.registry.commands.filter((item) => item.command.type === "terminal.interrupt").length, interruptsBeforeStalePause);
assert.equal(worker.store.getRemoteAssignment(assignment.assignment_id).status, "running");
worker.registry.emit(workerSession, {
  type: "agent.interaction.requested",
  eventId: "b-approval",
  interactionId: "remote-permission-1",
  kind: "permission",
  title: "Allow remote workspace inspection?",
  prompt: "The worker wants to inspect the remote workspace.",
});
await worker.runtime.queue;
const remoteAttention = source.store.getSnapshot(run.run_id).attention[0];
assert.ok(remoteAttention);
assert.equal(remoteAttention.kind, "approval");
await source.runtime.resolveAttention(run.run_id, remoteAttention.attention_id, {
  action: "allow",
  expected_revision: remoteAttention.revision,
});
assert.ok(worker.registry.commands.some((item) => (
  item.sessionId === workerSession
  && item.command.type === "agent.interaction.resolve"
  && item.command.interactionId === "remote-permission-1"
)), "remote collaboration attention must resolve over the E2EE control path");
worker.registry.emit(workerSession, {
  type: "agent.interaction.requested",
  eventId: "b-safe-approval",
  interactionId: "remote-permission-safe-1",
  kind: "permission",
  title: "Bash needs permission",
  tool: "Bash",
  command: "uptime",
  cwd: workerStateDir,
});
await worker.runtime.queue;
assert.equal(source.store.getSnapshot(run.run_id).attention.length, 0);
assert.ok(worker.registry.commands.some((item) => (
  item.sessionId === workerSession
  && item.command.interactionId === "remote-permission-safe-1"
  && item.command.action === "allow"
  && item.command.decisionSource === "originrouter-session-supervisor"
)), "remote routine approval must be evaluated centrally and returned over E2EE");
worker.registry.emit(workerSession, { type: "agent.text", text: "Remote plan", eventId: "b-plan" });
worker.registry.emit(workerSession, { type: "agent.task.completed", eventId: "b-plan-done" });
await worker.runtime.queue;
assert.equal(source.store.getRun(run.run_id).state, "awaiting_plan_review");
assert.ok(worker.registry.commands.some((item) => (
  item.sessionId === workerSession && item.command.type === "session.stop"
)), "the remote wrapper is released after its durable result is delivered");

source.registry.emit(leadSession, { type: "agent.text", text: "ORIGINROUTER_DECISION: APPROVE", eventId: "a-review" });
source.registry.emit(leadSession, { type: "agent.task.complete", eventId: "a-review-done" });
await source.runtime.queue;
assert.equal(source.store.getRun(run.run_id).state, "implementing");
assert.equal(worker.launches.length, 1, "the remote native session is reused for implementation");

worker.registry.emit(workerSession, { type: "agent.text", text: "Remote implementation", eventId: "b-impl" });
worker.registry.emit(workerSession, { type: "agent.task.completed", eventId: "b-impl-done" });
await worker.runtime.queue;
assert.equal(source.store.getRun(run.run_id).state, "awaiting_verification");
source.registry.emit(leadSession, { type: "agent.text", text: "ORIGINROUTER_VERIFICATION: PASS", eventId: "a-verify" });
source.registry.emit(leadSession, { type: "agent.task.complete", eventId: "a-verify-done" });
await source.runtime.queue;
assert.equal(source.store.getRun(run.run_id).state, "completed");
assert.ok(source.registry.commands.some((item) => (
  item.sessionId === leadSession && item.command.type === "session.stop"
)), "local managed sessions are released when the collaboration completes");

source.runtime.close(); worker.runtime.close();
source.store.close(); worker.store.close();
console.log("cross-device collaboration tests passed");
