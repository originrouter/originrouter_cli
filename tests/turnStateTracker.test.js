import test from "node:test";
import assert from "node:assert/strict";

import { isSessionActivityEvent, TurnStateTracker } from "../src/local/turnStateTracker.js";
import { mapClaudeSdkMessage } from "../src/runtime/claudeSdkEvents.js";
import { mapCodexAppServerEvent } from "../src/adapters/codex/eventMapper.js";
import { ExternalAgentRegistry } from "../src/local/externalAgentRegistry.js";
import { LocalAgentBridgeClient } from "../src/local/localAgentBridgeClient.js";
import {
  buildRuntimeEventEnvelope,
  createRuntimeEventReporter,
  startAgentSessionHeartbeat,
} from "../src/agent/bridgeReporter.js";

test("diagnostic context usage keeps the idle clock intact", () => {
  const snapshot = { type: "agent.activity", activity: "context_usage", visibility: "diagnostic" };
  assert.equal(isSessionActivityEvent(snapshot), false);
  let now = 100;
  const registry = new ExternalAgentRegistry({ now: () => now });
  registry.register({ sessionId: "run", agent: "claude" });
  const session = registry.require("run");
  session.idleStopRequestedAtMs = 110;
  now = 130;
  registry.appendEvent("run", snapshot);
  assert.equal(session.lastActivityAtMs, 100);
  assert.equal(session.idleStopRequestedAtMs, 110);
});

test("child Codex usage and context-only events preserve the main context and route cost", () => {
  const registry = new ExternalAgentRegistry();
  registry.register({ sessionId: "codex-main", agent: "codex" });
  const mapped = (inputTokens, modelContextWindow, isMainThread) => mapCodexAppServerEvent({
    type: "token_count", last: { inputTokens, cachedInputTokens: 3 }, modelContextWindow,
  }, { isMainThread })[0];
  const main = mapped(10, 100, true);
  assert.equal(main.lastUncachedInputTokens, 7);
  registry.appendEvent("codex-main", main);
  const child = mapped(5, 20, false);
  assert.equal(Object.hasOwn(child, "contextUsedTokens"), false);
  registry.appendEvent("codex-main", { ...child, amountMicros: 80, currency: "USD", costSource: "configured" });
  const session = registry.require("codex-main");
  assert.equal(session.usage.contextUsedTokens, 10);
  assert.equal(session.usage.contextWindowTokens, 100);
  assert.equal(session.usage.lastCacheReadTokens, 3);
  const priced = session.usage;
  registry.appendEvent("codex-main", { type: "agent.usage", contextUsedTokens: 12, amountMicros: null });
  for (const key of ["amountMicros", "currency", "costSource", "sampledTokens", "tokenUsage"]) {
    assert.deepEqual(session.usage[key], priced[key]);
  }
  assert.equal(session.usage.contextUsedTokens, 12);
  assert.equal(session.usage.lastCacheReadTokens, undefined);
});

test("Claude usage matches the primary model and clears ambiguous windows", () => {
  const usage = (modelUsage, primaryModel) => mapClaudeSdkMessage({
    type: "result", usage: { input_tokens: 20 }, modelUsage,
  }, { primaryModel })[0];
  const models = { "claude-main": { contextWindow: 1000 }, "claude-child": { contextWindow: 100, inputTokens: 500 } };
  assert.equal(usage(models, "CLAUDE-MAIN[1m]").contextWindowTokens, 1000);
  assert.equal(usage(models, "unknown").contextWindowTokens, null);
  assert.equal(usage({ "claude-main": models["claude-main"] }, "alias").contextWindowTokens, 1000);
  assert.equal(usage({ ...models, "claude-main": {} }, "claude-main").contextWindowTokens, null);
  assert.equal(usage(models, "claude-main").contextUsedTokens, undefined);
});

test("TurnStateTracker advances turnSeq monotonically across turns, interactions, and resets", () => {
  const tracker = new TurnStateTracker();
  assert.deepEqual(tracker.snapshot(), { turnState: "idle", turnSeq: 1 });

  const started = tracker.stampEvent({ type: "agent.task.started" });
  assert.equal(started.turn_state, "running");
  assert.equal(started.turn_seq, 2);

  // Mid-turn events keep the same seq without churning.
  const toolStart = tracker.stampEvent({ type: "agent.tool_call.start", callId: "c1" });
  assert.equal(toolStart.turn_state, "running");
  assert.equal(toolStart.turn_seq, 2);

  // Pending approval transitions to waiting_approval and advances seq.
  const asked = tracker.stampEvent({
    type: "agent.interaction.requested",
    interactionId: "i1",
    kind: "permission",
  });
  assert.equal(asked.turn_state, "waiting_approval");
  assert.equal(asked.turn_seq, 3);

  // Resolving approval returns to running and advances seq.
  const resolved = tracker.stampEvent({
    type: "agent.interaction.result",
    interactionId: "i1",
    status: "applied",
  });
  assert.equal(resolved.turn_state, "running");
  assert.equal(resolved.turn_seq, 4);

  // Completing the turn returns to idle and advances seq.
  const completed = tracker.stampEvent({ type: "agent.task.complete" });
  assert.equal(completed.turn_state, "idle");
  assert.equal(completed.turn_seq, 5);

  // Trailing thinking block never resurrects a finished turn.
  const trailingThinking = tracker.stampEvent({ type: "agent.thinking", text: "summary" });
  assert.equal(trailingThinking.turn_state, "idle");
  assert.equal(trailingThinking.turn_seq, 5);

  // Conversation switch advances seq strictly even when already idle.
  assert.deepEqual(tracker.resetConversation(), { turnState: "idle", turnSeq: 6 });

  // Terminate advances seq strictly.
  assert.deepEqual(tracker.terminate(), { turnState: "idle", turnSeq: 7 });
});

test("ExternalAgentRegistry enforces monotonic turn_seq and ignores stale updates/events", () => {
  const registry = new ExternalAgentRegistry({ now: () => 1_700_000_000_000 });
  const initial = registry.register({
    sessionId: "sess-seq-1",
    agent: "agy",
    nativeSessionId: "native-1",
    turnState: "idle",
    turnSeq: 1,
  });
  assert.equal(initial.turn_state, "idle");
  assert.equal(initial.turn_seq, 1);

  registry.appendEvent("sess-seq-1", {
    type: "agent.task.started",
    eventId: "e-start",
    turn_state: "running",
    turn_seq: 2,
  });
  assert.equal(registry.list()[0].turn_state, "running");
  assert.equal(registry.list()[0].turn_seq, 2);
  assert.equal(registry.controlSnapshot("sess-seq-1").turn_state, "running");
  assert.equal(registry.controlSnapshot("sess-seq-1").turn_seq, 2);

  // Stale heartbeat/update with older turn_seq=1 must NOT regress turn_state to idle.
  const afterStaleUpdate = registry.update("sess-seq-1", {
    status: "running",
    turnState: "idle",
    turnSeq: 1,
  });
  assert.equal(afterStaleUpdate.turn_state, "running");
  assert.equal(afterStaleUpdate.turn_seq, 2);

  // Stale event with older turn_seq=1 must NOT regress turn_state to idle.
  registry.appendEvent("sess-seq-1", {
    type: "agent.task.complete",
    eventId: "e-stale-end",
    turn_state: "idle",
    turn_seq: 1,
  });
  assert.equal(registry.list()[0].turn_state, "running");
  assert.equal(registry.list()[0].turn_seq, 2);

  // Newer heartbeat with turn_seq=3 heals missed completion immediately.
  const afterHealingHeartbeat = registry.update("sess-seq-1", {
    status: "running",
    turnState: "idle",
    turnSeq: 3,
  });
  assert.equal(afterHealingHeartbeat.turn_state, "idle");
  assert.equal(afterHealingHeartbeat.turn_seq, 3);
  assert.equal(registry.controlSnapshot("sess-seq-1").turn_seq, 3);

  // Unregister advances turn_seq so detached terminal state strictly dominates.
  registry.unregister("sess-seq-1", { status: "stopped" });
  assert.equal(registry.list()[0].turn_state, "idle");
  assert.equal(registry.list()[0].turn_seq, 4);
});

test("LocalAgentBridgeClient carries shared TurnStateTracker turnSeq on register, events, and heartbeat", async () => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  const endpoint = { baseUrl: "http://127.0.0.1:7437", token: "test" };
  globalThis.fetch = async (url, options) => {
    requests.push({ url, body: options.body ? JSON.parse(options.body) : null });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  const turnTracker = new TurnStateTracker();
  const client = new LocalAgentBridgeClient({
    stateDir: "/tmp/originrouter-turn-seq-bridge-test",
    sessionId: "sess-bridge-seq",
    endpointProvider: () => endpoint,
    turnTracker,
  });
  try {
    await client.start({ sessionId: "sess-bridge-seq", agent: "agy", nativeSessionId: "nat-1" });
    assert.equal(requests.at(-1).body.turnState, "idle");
    assert.equal(requests.at(-1).body.turnSeq, 1);

    const stamped = turnTracker.stampEvent({ type: "agent.task.started" });
    await client.sendEvent(stamped);
    assert.equal(requests.at(-1).body.event.turn_state, "running");
    assert.equal(requests.at(-1).body.event.turn_seq, 2);

    await client.heartbeat();
    assert.equal(requests.at(-1).body.turnState, "running");
    assert.equal(requests.at(-1).body.turnSeq, 2);
  } finally {
    await client.close();
    globalThis.fetch = originalFetch;
  }
});

test("bridgeReporter attaches authoritative turn_state and turn_seq to envelopes and heartbeats", async () => {
  const turnTracker = new TurnStateTracker();
  const started = turnTracker.stampEvent({ type: "agent.task.started" });
  const env = buildRuntimeEventEnvelope({
    sessionId: "sess-rep-1",
    agentType: "agy",
    eventType: "agent.event",
    event: started,
  });
  assert.equal(env.turn_state, "running");
  assert.equal(env.turn_seq, 2);

  const reported = [];
  const reporter = createRuntimeEventReporter({
    sessionId: "sess-rep-1",
    agentType: "agy",
    getTurnState: () => turnTracker.snapshot(),
    reportRuntimeEventFn: async (payload) => {
      reported.push(payload);
      return { ok: true };
    },
  });
  await reporter.report("agent.event", { event: started });
  assert.equal(reported.length, 1);
  assert.equal(reported[0].turn_state, "running");
  assert.equal(reported[0].turn_seq, 2);

  // Even if taskActive stayed true, a higher turn_seq is not suppressed.
  turnTracker.resetConversation(); // seq=3 idle
  const started2 = turnTracker.stampEvent({ type: "agent.task.started" }); // seq=4 running
  await reporter.report("agent.event", { event: started2 });
  assert.equal(reported.length, 2);
  assert.equal(reported[1].turn_seq, 4);

  const heartbeats = [];
  const stop = startAgentSessionHeartbeat({
    sessionId: "sess-rep-1",
    intervalMs: 5_000,
    getTurnState: () => turnTracker.snapshot(),
    reportHeartbeatFn: async (id, opts) => {
      heartbeats.push({ id, turnState: opts.turnState, turnSeq: opts.turnSeq });
      return { ok: true };
    },
  });
  stop();
  assert.ok(Array.isArray(heartbeats));
});

test("TurnStateTracker clears pending interactions when a turn aborts or errors without interaction result", () => {
  const tracker = new TurnStateTracker();
  tracker.stampEvent({ type: "agent.task.started" });
  const asked = tracker.stampEvent({
    type: "agent.interaction.requested",
    interactionId: "perm-1",
    kind: "permission",
  });
  assert.equal(asked.turn_state, "waiting_approval");
  assert.equal(asked.turn_seq, 3);

  // User presses Ctrl+C / aborts natively without an interaction.result frame.
  const aborted = tracker.stampEvent({ type: "agent.task.aborted" });
  assert.equal(aborted.turn_state, "idle");
  assert.equal(aborted.turn_seq, 4);
});

test("ExternalAgentRegistry adopts turn_seq on managed launch register and never invents turn_seq for legacy CLI", () => {
  const registry = new ExternalAgentRegistry({ now: () => 1_700_000_000_000 });
  // Managed launch starts with a launching placeholder (turn_seq: 0).
  const launching = registry.registerLaunching({
    sessionId: "sess-managed-1",
    agent: "agy",
    cwd: "/tmp/proj",
  });
  assert.equal(launching.turn_state, "starting");
  assert.equal(launching.turn_seq, 0);

  // Real CLI wrapper registers with authoritative turn_seq=2 (initial prompt running).
  const registered = registry.register({
    sessionId: "sess-managed-1",
    agent: "agy",
    cwd: "/tmp/proj",
    turnState: "running",
    turnSeq: 2,
  });
  assert.equal(registered.turn_state, "running");
  assert.equal(registered.turn_seq, 2);
  assert.equal(registry.controlSnapshot("sess-managed-1").turn_seq, 2);

  // Legacy unversioned CLI (no turn_seq) MUST stay at turn_seq=0 across events
  // and unregister so daemon restarts never break causal ordering in the App.
  const legacy = registry.register({
    sessionId: "sess-legacy-1",
    agent: "claude",
    cwd: "/tmp/proj",
  });
  assert.equal(legacy.turn_seq, 0);
  registry.appendEvent("sess-legacy-1", {
    type: "agent.task.started",
    eventId: "legacy-start",
  });
  assert.equal(registry.controlSnapshot("sess-legacy-1").turn_state, "running");
  assert.equal(registry.controlSnapshot("sess-legacy-1").turn_seq, 0);
  registry.unregister("sess-legacy-1", { status: "stopped" });
  assert.equal(registry.controlSnapshot("sess-legacy-1").turn_state, "idle");
  assert.equal(registry.controlSnapshot("sess-legacy-1").turn_seq, 0);
});
