import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { CollaborationRuntime } from "../src/collaboration/collaborationRuntime.js";
import { CollaborationStore } from "../src/collaboration/collaborationStore.js";
import { PlanImplementVerifyCoordinator } from "../src/collaboration/planImplementVerifyCoordinator.js";

class Registry {
  constructor() { this.sessions = new Map(); this.commands = []; }
  subscribe() { return () => {}; }
  list() { return [...this.sessions.values()]; }
  enqueueCommand(sessionId, command) { this.commands.push({ sessionId, command }); }
}

// One local and one remote participant. `localBlocked` stands in for the
// daemon's real check of this device's Agent budget.
function fixture() {
  const budget = { localBlocked: false };
  const store = new CollaborationStore({
    stateDir: mkdtempSync(join(tmpdir(), "or-local-budget-")),
    isLocalAgentBudgetBlocked: () => budget.localBlocked,
  });
  const coordinator = new PlanImplementVerifyCoordinator({ store });
  const registry = new Registry();
  const sent = [];
  const runtime = new CollaborationRuntime({
    store,
    coordinator,
    registry,
    supervisor: { async start() { throw new Error("no launches in this test"); } },
    relayClient: { async send(type, payload) { sent.push({ type, payload }); return { accepted: true }; } },
    deviceId: "device-local",
  });
  const run = coordinator.create({
    objective: "Budgeted run",
    agents: {
      lead: { runtime: "codex", device_id: "device-local", workspace_id: "w", responsibilities: ["research"] },
      worker: { runtime: "claude", device_id: "device-remote", workspace_id: "w", responsibilities: ["implement"] },
    },
    budget: { token_limit: 1000 },
  });
  coordinator.start(run.run_id);
  store.db.prepare("UPDATE collaboration_agents SET originrouter_session_id = ?, current_task_id = ? WHERE run_id = ? AND role = 'lead'")
    .run("collab-lead-1", run.task_ids[0], run.run_id);
  store.db.prepare("UPDATE collaboration_agents SET current_task_id = ?, fencing_token = 3, attempt = 1 WHERE run_id = ? AND role = 'worker'")
    .run(run.task_ids[0], run.run_id);
  runtime.dispatchForState = async () => null;
  runtime.syncRun = async () => null;
  return { budget, store, runtime, registry, sent, runId: run.run_id };
}

test("a local budget hold interrupts local and remote Agents once", async () => {
  const { budget, store, runtime, registry, sent, runId } = fixture();
  budget.localBlocked = true;
  assert.equal(runtime.handleLocalAgentBudgetExhausted("collab-lead-1", { reason: "agent_budget_exhausted" }), true);
  await new Promise((resolve) => setImmediate(resolve));
  const run = store.getRun(runId);
  assert.equal(run.state, "budget_exhausted");
  assert.equal(run.pause_reason, "budget_exhausted");
  assert.equal(run.resume_state, "researching");
  assert.deepEqual(registry.commands.map((item) => [item.sessionId, item.command.type]),
    [["collab-lead-1", "terminal.interrupt"]]);
  const cancels = () => store.db.prepare(
    "SELECT COUNT(*) AS n FROM collaboration_outbox WHERE message_type = 'collaboration.remote.cancel'",
  ).get().n;
  assert.equal(cancels(), 1);
  assert.ok(sent.length <= 1);

  // A later usage event for the same session stops only that session again.
  assert.equal(runtime.handleLocalAgentBudgetExhausted("collab-lead-1", {}), true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(registry.commands.length, 2);
  assert.equal(cancels(), 1);
});

test("no automatic restore path releases a Run while the local budget holds it", () => {
  const { budget, store, runtime, runId } = fixture();
  budget.localBlocked = true;
  runtime.handleLocalAgentBudgetExhausted("collab-lead-1", {});

  // Raising the task budget must not restore it.
  assert.equal(store.updateBudget(runId, { token_limit: 5000 }).state, "budget_exhausted");
  // Clearing an account block must not restore it either.
  store.setAccountBudgetBlocked(runId, true);
  const cleared = store.setAccountBudgetBlocked(runId, false);
  assert.equal(cleared.restored, false);
  assert.equal(cleared.run.state, "budget_exhausted");
  // A policy sweep leaves it held.
  assert.deepEqual(runtime.syncLocalBudgetRuns(), []);
  // Manual resume reports the local hold by name.
  assert.equal(store.getSnapshot(runId).capabilities.can_resume, false);
  assert.throws(() => store.resumeRun(runId), { code: "COLLABORATION_LOCAL_BUDGET_EXHAUSTED" });
});

test("the local hold lifts automatically once the local budget is available", () => {
  const { budget, store, runtime, runId } = fixture();
  budget.localBlocked = true;
  runtime.handleLocalAgentBudgetExhausted("collab-lead-1", {});
  const calls = [];
  runtime.dispatchForState = async (id, options) => { calls.push([id, options]); return null; };

  budget.localBlocked = false;
  assert.deepEqual(runtime.syncLocalBudgetRuns(), [runId]);
  const run = store.getRun(runId);
  assert.equal(run.state, "researching");
  assert.equal(run.resume_state, null);
  assert.equal(run.pause_reason, null);
  assert.deepEqual(calls, [[runId, { recovery: true }]]);
  assert.deepEqual(runtime.syncLocalBudgetRuns(), []);
});

test("manual resume from budget_exhausted works once every budget allows it", () => {
  const { budget, store, runtime, runId } = fixture();
  budget.localBlocked = true;
  runtime.handleLocalAgentBudgetExhausted("collab-lead-1", {});
  budget.localBlocked = false;
  assert.equal(store.getSnapshot(runId).capabilities.can_resume, true);
  assert.equal(store.resumeRun(runId).state, "researching");
});

test("an account-held Run does not lift through the local sweep", () => {
  const { budget, store, runtime, runId } = fixture();
  store.setAccountBudgetBlocked(runId, true);
  budget.localBlocked = false;
  assert.deepEqual(runtime.syncLocalBudgetRuns(), []);
  assert.equal(store.getRun(runId).state, "budget_exhausted");
  assert.equal(store.getSnapshot(runId).capabilities.can_resume, false);
});

test("an unreadable local budget keeps the Run held", () => {
  const store = new CollaborationStore({
    stateDir: mkdtempSync(join(tmpdir(), "or-local-budget-throw-")),
    isLocalAgentBudgetBlocked: () => { throw new Error("budget store closed"); },
  });
  assert.equal(store.localAgentBudgetBlocked({ agents: {} }), true);
});
