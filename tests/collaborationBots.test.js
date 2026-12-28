import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CollaborationRuntime } from "../src/collaboration/collaborationRuntime.js";
import { CollaborationStore } from "../src/collaboration/collaborationStore.js";
import { PlanImplementVerifyCoordinator } from "../src/collaboration/planImplementVerifyCoordinator.js";
import { AgentCatalog } from "../src/persistence/agentCatalog.js";
import { ExternalAgentRegistry } from "../src/local/externalAgentRegistry.js";

function setup(t) {
  const stateDir = mkdtempSync(join(tmpdir(), "or-bots-"));
  const store = new CollaborationStore({ stateDir });
  const coordinator = new PlanImplementVerifyCoordinator({ store });
  const commands = [];
  const registry = {
    subscribe: () => () => {},
    has: () => true,
    enqueueCommand: (sessionId, command) => commands.push([sessionId, command]),
    history: (sessionId) => ({ messages: [{ messageId: sessionId, text: "native history" }] }),
    sessionSync: () => ({ events: [] }),
  };
  const runtime = new CollaborationRuntime({
    store, coordinator, registry, deviceId: "laptop",
    capabilityProvider: () => ({
      runtimes: [{ id: "codex", available: true }],
      trusted_workspaces: [{ workspace_id: "work" }],
    }),
  });
  runtime.dispatchForState = async () => {};
  t.after(() => { runtime.close(); store.close(); rmSync(stateDir, { recursive: true, force: true }); });
  return { runtime, store, commands, stateDir };
}

const member = (node_id, is_coordinator, preferred_runtime) => ({
  node_id, role_label: node_id, preferred_runtime, is_coordinator, responsibility: "Work on the objective",
  permission_mode: is_coordinator ? "ask" : "read_only",
  device_preference: { mode: "current" },
});
const preset = {
  preset_id: "parallel", name: "Parallel",
  spec: {
    protocol_version: "1", topology_kind: "parallel",
    nodes: [member("coordinator", true, "claude"), member("worker", false, "codex")],
    edges: [{ from: "coordinator", to: "worker", kind: "dispatch" }],
  },
};

test("preset launch validates capabilities, falls back to an installed runtime and preserves high-risk review", async (t) => {
  const { runtime } = setup(t);
  const request = { objective: "Compare two parser implementations", preset, fine_tune: false };
  const { run } = await runtime.handleControlOperation("create", { request });
  assert.equal(run.preset_id, "parallel");
  assert.equal(run.state, "executing");
  assert.equal(run.plan_status, "confirmed");
  assert.equal(run.agents.coordinator.runtime, "codex");
  assert.equal(run.tasks[0].task_key, "__session_turn__");
  const { run: highRisk } = await runtime.handleControlOperation("create", {
    request: { ...request, objective: "Review the production release process" },
  });
  assert.equal(highRisk.state, "designing");
  assert.equal(highRisk.plan_status, "draft");
  await assert.rejects(runtime.handleControlOperation("create", {
    request: { ...request, preset_bindings: { worker: { device_id: "missing" } } },
  }), { code: "PRESET_DEVICE_OFFLINE", offline_nodes: ["worker"] });
});

test("Bot history and steer are bound to the run and participant", async (t) => {
  const { runtime, store, commands } = setup(t);
  const { run } = await runtime.handleControlOperation("create", {
    request: { objective: "Check the parser", preset },
  });
  store.updateAgent(run.run_id, "coordinator", { originrouterSessionId: "session-lead" });
  const task = store.addAdaptiveTask(run.run_id, {
    taskKey: "worker-task", participantId: "worker", mode: "read_only",
  });
  store.updateAgent(run.run_id, "worker", { originrouterSessionId: "session-worker", currentTaskId: task.task_id });
  await assert.rejects(runtime.handleControlOperation("participant_history", {
    run_id: run.run_id, participant_id: "coordinator", session_id: "session-worker",
  }), { code: "BOT_SESSION_UNAVAILABLE" });
  const { history } = await runtime.handleControlOperation("participant_history", {
    run_id: run.run_id, participant_id: "worker", session_id: "session-worker",
  });
  assert.equal(history.messages[0].text, "native history");
  const steer = {
    run_id: run.run_id, participant_id: "worker", message: "Check the second case", request_id: "user-request-1",
  };
  assert.deepEqual(await runtime.handleControlOperation("steer_agent", steer), { accepted: true, coordinator_notified: true });
  assert.deepEqual(await runtime.handleControlOperation("steer_agent", steer), { accepted: true, coordinator_notified: true });
  assert.deepEqual(commands.map(([session]) => session), ["session-worker", "session-lead"]);
  store.resetAdaptiveActiveTasks(run.run_id);
  assert.equal(store.getRun(run.run_id).agents.worker.originrouter_session_id, "session-worker");
});

test("a direct preset returns to the coordinator when the last child reports after it", async (t) => {
  const { runtime, store } = setup(t);
  const { run } = await runtime.handleControlOperation("create", {
    request: { objective: "Check the parser", preset },
  });
  const initial = run.tasks.find((task) => task.task_key === "__session_turn__");
  const worker = store.addAdaptiveTask(run.run_id, {
    taskKey: "check-worker", participantId: "worker", mode: "read_only",
  });
  store.updateAgent(run.run_id, "coordinator", { currentTaskId: initial.task_id });
  store.updateAgent(run.run_id, "worker", { currentTaskId: worker.task_id });
  await runtime.handleAdaptiveTurnCompleted(store.getRun(run.run_id), "coordinator", "Checks delegated", "first");
  assert.equal(store.getRun(run.run_id).state, "executing");
  await runtime.handleAdaptiveTurnCompleted(store.getRun(run.run_id), "worker", "Timeout edge passes", "second");
  const dispatches = [];
  runtime.dispatch = async (_run, role, prompt, { taskId }) => {
    dispatches.push({ role, prompt, taskId });
    store.updateAgent(run.run_id, role, { currentTaskId: taskId });
  };
  runtime.dispatchForState = () => runtime.dispatchAdaptive(store.getRun(run.run_id));
  const wrappingUp = await runtime.dispatchForState();
  assert.equal(wrappingUp.state, "executing");
  assert.equal(dispatches.length, 1);
  assert.equal(dispatches[0].role, "coordinator");
  assert.match(dispatches[0].prompt, /Timeout edge passes/);
  await runtime.handleAdaptiveTurnCompleted(wrappingUp, "coordinator", "Verified", "final");
  assert.equal(store.getRun(run.run_id).state, "completed");
  assert.equal(dispatches.length, 1);
});

test("Bot history reads a finished native transcript beyond the registry window and skips steady-state pages", async (t) => {
  const { runtime, store, stateDir } = setup(t);
  const { run } = await runtime.handleControlOperation("create", { request: { objective: "Check the parser", preset } });
  const file = join(stateDir, "claude.jsonl");
  writeFileSync(file, ["Earlier question", "Latest question"].map((content, index) => JSON.stringify({
    type: "user", uuid: `message-${index}`, timestamp: `2026-11-03T00:0${index}:00Z`, message: { content },
  })).join("\n"));
  const catalog = new AgentCatalog({ stateDir });
  t.after(() => catalog.close());
  const registry = new ExternalAgentRegistry({ catalog });
  const sessionId = "collab-local-history";
  const conversationId = "native-bot-conversation";
  registry.register({ sessionId, conversationId, agent: "claude", nativeSessionId: "native-bot", startedBy: "collaboration-runtime", transcriptPath: file });
  store.updateAgent(run.run_id, "worker", { originrouterSessionId: sessionId, conversationId });
  const input = { run_id: run.run_id, participant_id: "worker", session_id: sessionId };
  runtime.registry = registry;
  const firstPage = await runtime.handleControlOperation("participant_history", { ...input, limit: 1 });
  assert.equal(firstPage.history.messages[0].text, "Latest question");
  for (const includeHistory of [false, "false"]) {
    const steady = await runtime.handleControlOperation("participant_history", {
      ...input, include_history: includeHistory, stream_id: firstPage.live.syncStreamId,
    });
    assert.equal(steady.history, undefined);
  }
  const gap = await runtime.handleControlOperation("participant_history", {
    ...input, include_history: "false", stream_id: "a-previous-registry",
  });
  assert.equal(gap.history.messages.length, 2);

  const restarted = new ExternalAgentRegistry({ catalog });
  restarted.sessions.delete(sessionId);
  runtime.registry = restarted;
  const restored = await runtime.handleControlOperation("participant_history", { ...input, limit: 1 });
  assert.equal(restored.history.messages[0].text, "Latest question");
  assert.deepEqual(restored.live.events, []);
  const catalogPoll = await runtime.handleControlOperation("participant_history", {
    ...input, include_history: "false", stream_id: restored.live.syncStreamId,
  });
  assert.equal(catalogPoll.history, undefined);
  const older = await runtime.handleControlOperation("participant_history", {
    ...input, include_history: "false", limit: 1, before_cursor: restored.history.nextCursor,
  });
  assert.equal(older.history.messages[0].text, "Earlier question");
  await assert.rejects(runtime.handleControlOperation("participant_history", { ...input, participant_id: "coordinator" }),
    { code: "BOT_SESSION_UNAVAILABLE" });

  const remoteSessionId = "collab-remote-history";
  registry.register({ sessionId: remoteSessionId, conversationId: "remote-history", agent: "claude",
    nativeSessionId: "remote-native", startedBy: "collaboration-remote", transcriptPath: file });
  store.upsertRemoteAssignment({ assignmentId: "remote-history-assignment", runId: "remote-run", taskId: "remote-task",
    role: "worker", sourceDeviceId: "coordinator-device", targetDeviceId: "laptop", workspaceId: "work",
    deliveryId: "remote-history-delivery", runtime: "claude", phase: "read_only" });
  store.updateRemoteAssignment("remote-history-assignment", {
    status: "completed", originrouterSessionId: remoteSessionId, conversationId: "remote-history",
  });
  const remote = await runtime.handleControlOperation("participant_history", {
    run_id: "remote-run", participant_id: "worker", session_id: remoteSessionId,
  });
  assert.equal(remote.history.messages.at(-1).text, "Latest question");
  assert.deepEqual(remote.live.events, []);
});
