import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { ClaudeAdapter } from "../src/adapters/claudeAdapter.js";
import { startClaudeHookServer } from "../src/adapters/claude/hookServer.js";
import { publishStructuredAgentEvent, registerPtyInteraction } from "../src/local/agentSessionPrimitives.js";
import { resolveWithAutonomy } from "../src/runtime/agentAutonomyPolicy.js";
import { PendingInteractionRegistry } from "../src/runtime/pendingInteractionRegistry.js";

async function openAdapter(t) {
  let acknowledgeRequest;
  const adapter = new ClaudeAdapter({
    cwd: process.cwd(),
    args: [],
    hookServerFactory: (callbacks) => startClaudeHookServer({
      ...callbacks,
      permissionTimeoutMs: 0,
      onPermissionRequest(...args) {
        callbacks.onPermissionRequest(...args);
        acknowledgeRequest(args[0]);
      },
      onElicitationRequest(...args) {
        callbacks.onElicitationRequest(...args);
        acknowledgeRequest(args[0]);
      },
    }),
  });
  await adapter.beforeStart({ sessionId: "local-claude-test", send() {} });
  t.after(() => {
    adapter.turnPlugin = null;
    adapter.cleanup();
  });

  const post = (path, payload, signal) => fetch(`http://127.0.0.1:${adapter.hookServer.port}/hook/${path}`, {
    method: "POST",
    body: JSON.stringify({ session_id: "native-claude-test", ...payload }),
    signal,
  });
  const hook = async (hook_event_name, payload = {}) => {
    const response = await post("event", { hook_event_name, ...payload });
    assert.equal(await response.text(), "ok");
  };
  const hold = async (path, payload, contentType = "text/plain") => {
    const controller = new AbortController();
    t.after(() => controller.abort());
    const registered = new Promise((resolve) => { acknowledgeRequest = resolve; });
    const response = post(path, payload, controller.signal).then(async (res) => {
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("content-type"), contentType);
      return res.text();
    });
    void response.catch(() => {});
    return { id: await registered, response, controller };
  };

  return { adapter, hook, hold };
}

test("terminal AskUserQuestion closes the matching compacted prompt and releases the HTTP hold silently", { timeout: 5000 }, async (t) => {
  const { adapter, hook, hold } = await openAdapter(t);
  const ask = { prompt_id: "before", tool_name: "AskUserQuestion", tool_input: { questions: [{ question: "Which plan?" }] } };
  const question = await hold("permission-request", ask);
  const other = await hold("permission-request", { ...ask, tool_input: { questions: [{ question: "What color?" }] } });
  adapter.scanStructuredEvents();

  await hook("PostToolUse", { ...ask, prompt_id: "after", tool_input: { ...ask.tool_input, answers: { q1: "Plan A" }, annotations: [] } });
  assert.equal(await question.response, "ok");
  assert.deepEqual([...adapter.pendingInteractionInputs.keys()], [other.id]);
  const events = adapter.scanStructuredEvents();
  assert.deepEqual(events.filter(({ type }) => type === "agent.permission.resolved"), [{
    type: "agent.permission.resolved", provider: "claude", callId: question.id,
    decision: "approved", status: "applied", reason: "handled_in_terminal", decisionSource: "terminal",
  }]);
  assert.equal(events.some(({ type }) => type === "agent.interaction.result"), false);

  await hook("Stop");
  assert.equal(await other.response, "ok");
  assert.equal(adapter.pendingInteractionInputs.size, 0);
});

test("ElicitationResult and disconnect close their own pending HTTP holds", { timeout: 5000 }, async (t) => {
  const { adapter, hook, hold } = await openAdapter(t);
  const first = await hold("elicitation", { elicitation_id: "form-1", mcp_server_name: "mcp-a" });
  const second = await hold("elicitation", { elicitation_id: "form-2", mcp_server_name: "mcp-b" });
  adapter.scanStructuredEvents();
  await hook("ElicitationResult", { mcp_server_name: "mcp-a", action: "accept" });
  assert.equal(await first.response, "ok");
  assert.deepEqual([...adapter.pendingInteractionInputs.keys()], [second.id]);

  second.controller.abort();
  await assert.rejects(second.response, { name: "AbortError" });
  while (adapter.pendingInteractionInputs.size > 0) await delay(5, undefined, { signal: t.signal });
  assert.equal(adapter.hookServer.releaseElicitationSilently(second.id), false);
  const results = adapter.scanStructuredEvents().filter(({ type }) => type === "agent.permission.resolved");
  assert.deepEqual(results.map(({ callId, status, reason }) => [callId, status, reason]), [
    ["form-1", "applied", "handled_in_terminal"],
    ["form-2", "canceled", "client_disconnected"],
  ]);
});

test("Claude prompt and turn sweeps wait for background work or authoritative idle", { timeout: 5000 }, async (t) => {
  const { adapter, hook, hold } = await openAdapter(t);
  const ask = (prompt_id) => hold("permission-request", { prompt_id, tool_name: "Bash", tool_input: { command: "pwd" } });
  const unscoped = await ask(null);
  await hook("UserPromptSubmit", { prompt_id: "old" });
  const old = await ask("old");
  await hook("UserPromptSubmit", { prompt_id: "new" });
  assert.equal(await old.response, "ok");
  assert.deepEqual([...adapter.pendingInteractionInputs.keys()], [unscoped.id]);

  const child = await ask("new");
  await hook("SubagentStart", { agent_id: "child" });
  await hook("Stop", { prompt_id: "new" });
  await hook("UserPromptSubmit", { prompt_id: "latest" });
  await hook("Stop", { prompt_id: "latest", background_tasks: [{ type: "agent" }] });
  await hook("UserPromptSubmit", { prompt_id: "later" });
  assert.deepEqual([...adapter.pendingInteractionInputs.keys()], [unscoped.id, child.id]);
  assert.equal(adapter.scanStructuredEvents().some(({ type }) => type === "agent.task.complete"), false);

  adapter.turnPlugin = "test-turn-plugin";
  adapter.observeNativeSessionState({ status: "idle" });
  assert.deepEqual(await Promise.all([unscoped.response, child.response]), ["ok", "ok"]);
  const events = adapter.scanStructuredEvents();
  assert.equal(events.filter(({ type }) => type === "agent.permission.resolved").length, 2);
  assert.equal(events.at(-1).type, "agent.turn.state");
  assert.equal(events.at(-1).clearInteractions, true);
});

for (const profile of ["manual", "guarded"]) {
  test(`PTY scanning preserves ownership of a ${profile} permission reply`, { timeout: 5000 }, async (t) => {
    const { adapter, hold } = await openAdapter(t);
    const permission = await hold("permission-request", {
      prompt_id: "prompt",
      tool_name: "Read",
      tool_input: { file_path: "package.json" },
    }, "application/json");
    const request = adapter.scanStructuredEvents().find(({ type }) => type === "agent.interaction.requested");
    assert.equal(request.interactionId, permission.id);

    const registeredInteractions = new Map();
    const results = [];
    const published = [];
    const interactions = new PendingInteractionRegistry({
      onResult: async (result) => { results.push(result); },
    });

    let acknowledgeAdapterCall;
    const adapterCalled = new Promise((resolve) => { acknowledgeAdapterCall = resolve; });
    let releaseAdapter;
    const adapterReturn = new Promise((resolve) => { releaseAdapter = resolve; });
    t.after(() => releaseAdapter());
    const applying = registerPtyInteraction(request, {
      adapter: {
        async resolvePermission(payload) {
          const applied = adapter.resolvePermission(payload);
          acknowledgeAdapterCall();
          await adapterReturn;
          return applied;
        },
      },
      interactions,
      registeredInteractions,
      resolveRequest: (requestInteraction) => resolveWithAutonomy({
        request, profile, workspaceRoot: process.cwd(), requestInteraction,
      }),
      publishAutoResolved: async (resolved, applied) => {
        published.push({
          type: "agent.interaction.auto_resolved",
          interactionId: resolved.interactionId,
          status: applied === false ? "failed" : "applied",
        });
      },
    });
    applying.catch(() => {});
    if (profile === "manual") {
      assert.equal(interactions.resolve({
        interactionId: permission.id, responseId: "app-response", action: "allow",
        response: { remember_for_session: true }, decisionSource: "app_remote",
      }).accepted, true);
    }

    await adapterCalled;
    assert.equal(JSON.parse(await permission.response).hookSpecificOutput.decision.behavior, "allow");
    for (const event of adapter.scanStructuredEvents()) {
      await publishStructuredAgentEvent(event, {
        interactions, registeredInteractions, publish: async (item) => { published.push(item); },
      });
    }
    assert.deepEqual(results, [], "the adapter acknowledgement cannot settle the interaction");
    assert.equal(registeredInteractions.has(permission.id), true);
    assert.deepEqual(published.map(({ type }) => type), ["agent.permission.resolved"]);
    assert.equal(published[0].sessionRulePending, profile === "manual");

    releaseAdapter();
    await applying;
    assert.equal(registeredInteractions.size, 0);
    if (profile === "manual") {
      assert.deepEqual(results.map(({ status, responseId, decisionSource }) => [status, responseId, decisionSource]), [
        ["applied", "app-response", "app_remote"],
      ]);
    } else {
      assert.deepEqual(results, []);
      assert.deepEqual(published.slice(1), [{
        type: "agent.interaction.auto_resolved", interactionId: permission.id, status: "applied",
      }]);
    }
  });
}

test("PTY session waits for the result dispatch before publishing a fully idle turn", async () => {
  const seen = [];
  let releaseDelivery;
  const delivery = new Promise((resolve) => { releaseDelivery = resolve; });
  const interactions = new PendingInteractionRegistry({
    onResult: async (result) => {
      await delivery;
      seen.push({ type: "agent.interaction.result", ...result });
    },
  });
  const request = { interactionId: "pending" };
  const pending = assert.rejects(interactions.request(request), /turn_ended/);
  const registeredInteractions = new Map([[request.interactionId, { request, resolving: false }]]);
  const publish = async (event) => { seen.push(event); };
  const paused = { type: "agent.task.complete", fullyIdle: false, backgroundActive: true };
  await publishStructuredAgentEvent(paused, { interactions, registeredInteractions, publish });
  const commandError = { type: "agent.task.failed", commandType: "agent.message" };
  await publishStructuredAgentEvent(commandError, { interactions, registeredInteractions, publish });
  assert.equal(interactions.has(request.interactionId), true);
  const complete = { type: "agent.task.complete", fullyIdle: true };
  const published = publishStructuredAgentEvent(complete, { interactions, registeredInteractions, publish });
  await pending;
  assert.deepEqual(seen, [paused, commandError]);
  releaseDelivery();
  await published;
  assert.deepEqual(seen.map(({ type }) => type), [paused.type, commandError.type, "agent.interaction.result", complete.type]);
  assert.equal(seen[2].status, "canceled");
  assert.equal(registeredInteractions.size, 0);
});
