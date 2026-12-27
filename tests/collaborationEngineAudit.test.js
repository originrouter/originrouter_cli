import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { parsePlannerOutput } from "../src/collaboration/adaptivePlan.js";
import { publicCapabilitySnapshot } from "../src/collaboration/collaborationAutoConfig.js";
import { CollaborationRuntime } from "../src/collaboration/collaborationRuntime.js";
import { CollaborationStore } from "../src/collaboration/collaborationStore.js";
import { assertNoSecretFields, telemetryTokenUsage } from "../src/collaboration/collaborationStorePrimitives.js";
import { PlanImplementVerifyCoordinator } from "../src/collaboration/planImplementVerifyCoordinator.js";
import { usageEventTokens } from "../src/usage/usageTypes.js";

async function withStore(fn) {
  const dir = mkdtempSync(join(tmpdir(), "or-collab-audit-"));
  const store = new CollaborationStore({ stateDir: dir });
  try {
    return await fn(store, dir);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("runnableAdaptiveTasks dispatches at most one task per participant and scopes writer locks by device", () => withStore((store) => {
  const run = store.createRun({
    objective: "Parallel work across devices without double-dispatching one participant",
    participants: [
      { participant_id: "local_dev", runtime: "claude", device_id: "dev-a", workspace_id: "/repo", planner: true },
      { participant_id: "local_peer", runtime: "codex", device_id: "dev-a", workspace_id: "/repo" },
      { participant_id: "remote_dev", runtime: "codex", device_id: "dev-b", workspace_id: "/repo" },
    ],
    budget: { max_concurrency: 3 },
  });
  store.transition(run.run_id, "designing");
  store.setAdaptivePlan(run.run_id, {
    version: 1,
    title: "Concurrency checks",
    summary: "Check participant uniqueness and cross-device writer isolation",
    tasks: [
      { id: "r1", title: "Read 1", instructions: "Read 1", participant_id: "local_dev", depends_on: [], mode: "read_only", deliverable: "d1" },
      { id: "r2", title: "Read 2", instructions: "Read 2", participant_id: "local_dev", depends_on: [], mode: "read_only", deliverable: "d2" },
      { id: "w_local", title: "Write local", instructions: "Write local", participant_id: "local_peer", depends_on: [], mode: "workspace_write", deliverable: "d3" },
      { id: "w_remote", title: "Write remote", instructions: "Write remote", participant_id: "remote_dev", depends_on: [], mode: "workspace_write", deliverable: "d4" },
    ],
  });
  store.confirmAdaptivePlan(run.run_id);

  const batch = store.runnableAdaptiveTasks(run.run_id);
  const keys = batch.map((item) => item.task_key);
  assert.deepEqual(keys, ["r1", "w_local", "w_remote"]);
}));

test("same-device workspace_write tasks still serialize strictly", () => withStore((store) => {
  const run = store.createRun({
    objective: "Serialize same-device writes",
    participants: [
      { participant_id: "w1", runtime: "claude", device_id: "dev-a", workspace_id: "/repo", planner: true },
      { participant_id: "w2", runtime: "codex", device_id: "dev-a", workspace_id: "/repo" },
    ],
    budget: { max_concurrency: 2 },
  });
  store.transition(run.run_id, "designing");
  store.setAdaptivePlan(run.run_id, {
    version: 1,
    title: "Same device writes",
    summary: "Must serialize",
    tasks: [
      { id: "edit1", title: "Edit 1", instructions: "Edit 1", participant_id: "w1", depends_on: [], mode: "workspace_write", deliverable: "d1" },
      { id: "edit2", title: "Edit 2", instructions: "Edit 2", participant_id: "w2", depends_on: [], mode: "workspace_write", deliverable: "d2" },
    ],
  });
  store.confirmAdaptivePlan(run.run_id);

  const batch = store.runnableAdaptiveTasks(run.run_id);
  assert.deepEqual(batch.map((item) => item.task_key), ["edit1"]);
}));

test("parsePlannerOutput extracts fenced and prose-wrapped JSON plans cleanly", () => {
  const fenced = [
    "I reviewed the repository and drafted the plan below:",
    "```json",
    JSON.stringify({
      title: "Fix retry",
      summary: "Update backoff",
      tasks: [{
        id: "t1",
        title: "Implement",
        instructions: "Edit retry.js",
        participant_id: "builder",
        depends_on: [],
        mode: "workspace_write",
        deliverable: "Patch",
      }],
    }),
    "```",
    "Let me know if you want changes.",
  ].join("\n");
  const parsedFenced = parsePlannerOutput(fenced, { participantIds: ["builder"] });
  assert.equal(parsedFenced.title, "Fix retry");
  assert.equal(parsedFenced.tasks.length, 1);

  const proseWrapped = `Here is the structured plan: {"title":"Check","summary":"Run check","tasks":[{"id":"c1","title":"Check","instructions":"Check","participant_id":"builder","depends_on":[],"mode":"read_only","deliverable":"Notes"}]} Done.`;
  const parsedProse = parsePlannerOutput(proseWrapped, { participantIds: ["builder"] });
  assert.equal(parsedProse.title, "Check");
});

test("publicCapabilitySnapshot unwraps slot-keyed resolved_routes to flat provider/model", () => {
  const snapshot = publicCapabilitySnapshot([{
    deviceId: "dev-1",
    deviceName: "MacBook",
    local: true,
    online: true,
    capabilities: {
      runtimes: [{ id: "claude", available: true }, { id: "codex", available: true }],
      trusted_workspaces: [],
      providers: [],
      resolved_routes: {
        claude: { main: { provider: "originrouter-cloud", model: "deepseek-v4.1-flash" }, opus: null },
        codex: { main: { provider: "originrouter-cloud", model: "gpt-6.2-sol" } },
      },
      permission_profiles: [{ id: "guarded" }],
    },
  }]);
  assert.deepEqual(snapshot.devices[0].resolved_routes, {
    codex: { provider: "originrouter-cloud", model: "gpt-6.2-sol" },
    claude: { provider: "originrouter-cloud", model: "deepseek-v4.1-flash" },
  });
});

test("terminal transitions settle active agents and pending attention syncs waiting_approval", async () => {
  await withStore(async (store) => {
    const sent = [];
    const relayClient = {
      send: async (type, payload) => {
        sent.push({ type, payload });
        return { accepted: true };
      },
    };
    const registry = {
      list: () => [],
      subscribe: () => () => {},
      enqueueCommand: () => {},
    };
    const coordinator = new PlanImplementVerifyCoordinator({ store });
    const runtime = new CollaborationRuntime({
      store,
      coordinator,
      supervisor: { start: async () => ({ sessionId: "s1", conversationId: "c1" }) },
      registry,
      relayClient,
      deviceId: "dev-local",
    });
    try {
      const run = store.createRun({
        objective: "Check approval sync and terminal agent cleanup",
        participants: [
          { participant_id: "builder", runtime: "claude", device_id: "dev-local", workspace_id: "/repo", planner: true },
        ],
      });
      store.transition(run.run_id, "designing");
      store.setAdaptivePlan(run.run_id, {
        version: 1,
        title: "Single task",
        summary: "Summary",
        tasks: [{
          id: "t1",
          title: "Run check",
          instructions: "Check",
          participant_id: "builder",
          depends_on: [],
          mode: "workspace_write",
          deliverable: "Result",
        }],
      });
      store.confirmAdaptivePlan(run.run_id);
      const executing = store.getRun(run.run_id);
      const task = executing.tasks.find((item) => item.task_key === "t1");
      store.updateAgent(run.run_id, "builder", {
        status: "running",
        originrouterSessionId: "sess-1",
        currentTaskId: task.task_id,
      });

      await runtime.handleRegistryNotification({
        type: "event",
        sessionId: "sess-1",
        payload: {
          type: "agent.interaction.requested",
          eventId: "ev-1",
          interactionId: "int-1",
          kind: "permission",
          title: "Approve write to auth.js",
          prompt: "Write auth.js",
          createdAt: new Date().toISOString(),
        },
      });
      // Snapshot and server projection both report waiting_approval immediately.
      const snapshot = store.getSnapshot(run.run_id);
      assert.equal(snapshot.run.state, "waiting_approval");
      const projectedStates = sent
        .filter((item) => item.type === "collaboration.run.project")
        .map((item) => item.payload.state);
      assert.ok(projectedStates.includes("waiting_approval"));

      // Terminal transition settles active agent status and clears current_task_id.
      const done = store.transition(run.run_id, "completed");
      assert.equal(done.agents.builder.status, "idle");
      assert.equal(done.agents.builder.current_task_id, null);
    } finally {
      runtime.close();
    }
  });
});

test("capabilitiesForDevice handles timeout during slow relayClient.send without unhandledRejection", async (t) => {
  await withStore(async (store) => {
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let releaseSend;
    const relayClient = {
      send: () => new Promise((resolve) => { releaseSend = resolve; }),
    };
    const runtime = new CollaborationRuntime({
      store,
      coordinator: new PlanImplementVerifyCoordinator({ store }),
      supervisor: { start: async () => ({}) },
      registry: { list: () => [], subscribe: () => () => {}, enqueueCommand: () => {} },
      relayClient,
      deviceId: "dev-local",
    });
    try {
      const pending = runtime.capabilitiesForDevice("dev-remote");
      t.mock.timers.tick(10_500);
      await Promise.resolve();
      releaseSend({ accepted: true });
      await assert.rejects(pending, { code: "COLLABORATION_CAPABILITY_TIMEOUT" });
      await Promise.resolve();
      assert.equal(unhandled.length, 0);
    } finally {
      t.mock.timers.reset();
      process.off("unhandledRejection", onUnhandled);
      runtime.close();
    }
  });
});

test("assertNoSecretFields accepts all usageEventTokens fields produced by live adapters", () => {
  const enriched = usageEventTokens({
    tokenUsage: {
      inputTokens: 1200,
      cacheReadInputTokens: 400,
      cacheWriteInputTokens: 100,
      cacheWrite5mInputTokens: 100,
      outputTokens: 300,
      reasoningTokens: 50,
    },
  });
  assert.doesNotThrow(() => assertNoSecretFields({ token_usage: enriched }));
  const telemetry = telemetryTokenUsage(enriched);
  assert.equal(telemetry.cache_read_input_tokens, 400);
  assert.equal(telemetry.cache_write_input_tokens, 100);
  assert.equal(telemetry.cache_write_5m_input_tokens, 100);

  // Also accept budget policy token keys and uncachedInputTokens-only telemetry payloads.
  assert.doesNotThrow(() => assertNoSecretFields({
    daily_token_limit: 50000,
    weekly_token_limit: 200000,
    remaining_tokens: 12000,
  }));
  const uncachedOnly = telemetryTokenUsage({
    uncachedInputTokens: 700,
    cacheReadTokens: 200,
    cacheWriteTokens: 100,
    outputTokens: 150,
  });
  assert.equal(uncachedOnly.input_tokens, 1000);
  assert.equal(uncachedOnly.output_tokens, 150);
});

test("parsePlannerOutput prefers plan object with tasks over preceding JSON snippets", () => {
  const output = [
    "Inspected package.json:",
    "```json",
    '{"name": "demo", "port": 8080}',
    "```",
    "Proposed plan:",
    "```json",
    JSON.stringify({
      title: "Real Plan",
      summary: "Actual plan after snippet",
      tasks: [{
        id: "t1",
        title: "Verify",
        instructions: "Run checks",
        participant_id: "builder",
        depends_on: [],
        mode: "read_only",
        deliverable: "Report",
      }],
    }),
    "```",
  ].join("\n");
  const parsed = parsePlannerOutput(output, { participantIds: ["builder"] });
  assert.equal(parsed.title, "Real Plan");
  assert.equal(parsed.tasks[0].id, "t1");
});

test("local vs coordinator_device_id aliases serialize workspace_write tasks", () => withStore((store) => {
  const run = store.createRun({
    objective: "Prevent local/device-id alias write collisions",
    coordinator_device_id: "dev-coord",
    participants: [
      { participant_id: "a", runtime: "claude", device_id: "local", workspace_id: "/repo", planner: true },
      { participant_id: "b", runtime: "codex", device_id: "dev-coord", workspace_id: "/repo" },
    ],
    budget: { max_concurrency: 2 },
  });
  store.transition(run.run_id, "designing");
  store.setAdaptivePlan(run.run_id, {
    version: 1,
    title: "Alias write test",
    summary: "Must serialize",
    tasks: [
      { id: "w1", title: "W1", instructions: "W1", participant_id: "a", depends_on: [], mode: "workspace_write", deliverable: "d1" },
      { id: "w2", title: "W2", instructions: "W2", participant_id: "b", depends_on: [], mode: "workspace_write", deliverable: "d2" },
    ],
  });
  store.confirmAdaptivePlan(run.run_id);
  assert.deepEqual(store.runnableAdaptiveTasks(run.run_id).map((t) => t.task_key), ["w1"]);
}));

test("late agent.usage records after terminal state and fail() preserves idle finished agents", async () => {
  await withStore(async (store) => {
    const commands = [];
    const runtime = new CollaborationRuntime({
      store,
      coordinator: new PlanImplementVerifyCoordinator({ store }),
      supervisor: { start: async () => ({ sessionId: "s1", conversationId: "c1" }) },
      registry: {
        list: () => [],
        subscribe: () => () => {},
        enqueueCommand: (sessionId, cmd) => commands.push({ sessionId, cmd }),
      },
      relayClient: { send: async () => ({ accepted: true }) },
      deviceId: "dev-local",
    });
    try {
      const run = store.createRun({
        objective: "Check terminal usage and fail agent preservation",
        participants: [
          { participant_id: "lead", runtime: "claude", device_id: "dev-local", workspace_id: "/repo", planner: true },
          { participant_id: "worker", runtime: "codex", device_id: "dev-local", workspace_id: "/repo" },
        ],
      });
      store.transition(run.run_id, "designing");
      store.setAdaptivePlan(run.run_id, {
        version: 1,
        title: "Two steps",
        summary: "Summary",
        tasks: [
          { id: "t1", title: "Step 1", instructions: "One", participant_id: "lead", depends_on: [], mode: "read_only", deliverable: "D1" },
          { id: "t2", title: "Step 2", instructions: "Two", participant_id: "worker", depends_on: ["t1"], mode: "read_only", deliverable: "D2" },
        ],
      });
      store.confirmAdaptivePlan(run.run_id);
      const t2 = store.getRun(run.run_id).tasks.find((t) => t.task_key === "t2");
      // lead finished cleanly and holds an idle reusable session; worker is actively running t2.
      store.updateAgent(run.run_id, "lead", { status: "idle", originrouterSessionId: "sess-lead", currentTaskId: "" });
      store.updateAgent(run.run_id, "worker", { status: "running", originrouterSessionId: "sess-worker", currentTaskId: t2.task_id });

      await runtime.fail(run.run_id, new Error("worker boom"));
      const failed = store.getRun(run.run_id);
      assert.equal(failed.agents.lead.status, "idle");
      assert.equal(failed.agents.worker.status, "failed");

      // Late agent.usage after terminal transition must still be recorded!
      await runtime.handleRegistryNotification({
        type: "event",
        sessionId: "sess-worker",
        payload: {
          type: "agent.usage",
          eventId: "late-usage-001",
          sampledTokens: 4321,
          amountMicros: 1200,
          currency: "USD",
          costSource: "gateway",
          createdAt: new Date().toISOString(),
        },
      });
      const afterUsage = store.getRun(run.run_id);
      assert.equal(afterUsage.usage.sampled_tokens, 4321);
    } finally {
      runtime.close();
    }
  });
});

test("getSnapshot and effectiveProjectedState match during planning-phase attention", async () => {
  await withStore(async (store) => {
    const runtime = new CollaborationRuntime({
      store,
      coordinator: new PlanImplementVerifyCoordinator({ store }),
      supervisor: { start: async () => ({}) },
      registry: { list: () => [], subscribe: () => () => {}, enqueueCommand: () => {} },
      relayClient: { send: async () => ({ accepted: true }) },
      deviceId: "dev-local",
    });
    try {
      const run = store.createRun({
        objective: "Planning attention parity",
        participants: [
          { participant_id: "lead", runtime: "claude", device_id: "dev-local", workspace_id: "/repo", planner: true },
        ],
      });
      store.transition(run.run_id, "designing");
      store.createAttention(run.run_id, {
        participantId: "lead",
        kind: "approval",
        title: "Read external file",
        summary: "Allow read",
        actions: ["allow", "deny"],
        idempotencyKey: "plan-att-1",
      });
      const current = store.getRun(run.run_id);
      assert.equal(runtime.effectiveProjectedState(current), "waiting_approval");
      assert.equal(store.getSnapshot(run.run_id).run.state, "waiting_approval");
    } finally {
      runtime.close();
    }
  });
});
