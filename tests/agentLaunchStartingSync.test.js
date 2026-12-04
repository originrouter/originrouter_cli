import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  ExternalAgentRegistry,
  hasRenderableHistoryMessages,
} from "../src/local/externalAgentRegistry.js";
import { ExternalAgentRelayRouter } from "../src/daemon/externalAgentRelayRouter.js";
import { ManagedAgentSupervisor } from "../src/daemon/managedAgentSupervisor.js";
import { AgentCatalog } from "../src/persistence/agentCatalog.js";
import { buildRuntimeEventEnvelope } from "../src/agent/bridgeReporter.js";

test("registerLaunching pre-registers starting session, seeds initial user.text, and deduplicates on child register", () => {
  const registry = new ExternalAgentRegistry({ now: () => 1_700_000_000_000 });
  const projected = registry.registerLaunching({
    sessionId: "sess-launch-1",
    conversationId: "conv-launch-1",
    agent: "claude",
    runtime: "claude",
    title: "claude session",
    deviceId: "dev-1",
    deviceName: "MacBook",
    cwd: "/tmp/repo",
    pid: 4321,
    initialMessage: "帮我检查这个仓库",
    isResume: false,
  });

  assert.equal(projected.status, "starting");
  assert.equal(projected.turn_state, "starting");
  assert.equal(projected.current_step, "Starting");
  assert.equal(projected.attached, true);

  // Immediately queryable via sessionSync (relay) and listEventsAfter (local).
  const sync = registry.sessionSync("sess-launch-1");
  assert.equal(sync.events.length, 1);
  assert.equal(sync.events[0].eventId, "local-message-launch:sess-launch-1");
  assert.equal(sync.events[0].type, "user.text");
  assert.equal(sync.events[0].text, "帮我检查这个仓库");

  const history = registry.history("sess-launch-1");
  assert.equal(history.transcriptPending, true);

  // Real child process registers -> upgrades to running without dropping events or resetting stream.
  const promoted = registry.register({
    sessionId: "sess-launch-1",
    conversationId: "conv-launch-1",
    agent: "claude",
    runtime: "claude",
    title: "claude session",
    deviceId: "dev-1",
    deviceName: "MacBook",
    cwd: "/tmp/repo",
    pid: 4321,
  });
  assert.equal(promoted.status, "running");
  assert.equal(promoted.turn_state, "idle");
  assert.equal(promoted.current_step, "Running locally");

  const syncAfterPromote = registry.sessionSync("sess-launch-1");
  assert.equal(syncAfterPromote.syncStreamId, sync.syncStreamId);
  assert.equal(syncAfterPromote.events.length, 1);

  // Child emits the same launch user.text eventId -> deduplicated cleanly.
  registry.appendEvent("sess-launch-1", {
    eventId: "local-message-launch:sess-launch-1",
    type: "user.text",
    provider: "claude",
    text: "帮我检查这个仓库",
  });
  assert.equal(registry.sessionSync("sess-launch-1").events.length, 1);

  // Late registerLaunching must never downgrade an already-running session.
  const late = registry.registerLaunching({
    sessionId: "sess-launch-1",
    agent: "claude",
    initialMessage: "duplicate",
  });
  assert.equal(late.status, "running");
});

test("registerLaunching on resume does not seed optimistic user.text", () => {
  const registry = new ExternalAgentRegistry({ now: () => 1_700_000_000_000 });
  registry.registerLaunching({
    sessionId: "sess-resume-1",
    conversationId: "conv-resume-1",
    agent: "codex",
    nativeSessionId: "native-thread-1",
    initialMessage: "continue please",
    isResume: true,
  });
  const sync = registry.sessionSync("sess-resume-1");
  assert.equal(sync.events.length, 0);
});

test("history() keeps transcriptPending true when Codex JSONL only has non-renderable task_started", () => {
  assert.equal(hasRenderableHistoryMessages([]), false);
  assert.equal(
    hasRenderableHistoryMessages([
      { role: "event", event: { type: "agent.task.started" } },
      { role: "event", event: { type: "agent.usage", totalTokens: 0 } },
    ]),
    false,
  );
  assert.equal(
    hasRenderableHistoryMessages([
      { role: "event", event: { type: "agent.task.started" } },
      { role: "user", text: "hi" },
    ]),
    true,
  );
  assert.equal(
    hasRenderableHistoryMessages([
      { role: "event", event: { type: "agent.tool_call.start", tool: "Read" } },
    ]),
    true,
  );

  const dir = mkdtempSync(join(tmpdir(), "or-codex-pending-"));
  try {
    const transcriptPath = join(dir, "rollout.jsonl");
    writeFileSync(
      transcriptPath,
      `${JSON.stringify({
        timestamp: "2026-12-01T00:00:00Z",
        type: "event_msg",
        payload: { type: "task_started", turn_id: "turn-1" },
      })}\n`,
    );
    const registry = new ExternalAgentRegistry({ now: () => 1_700_000_000_000 });
    registry.register({
      sessionId: "sess-codex-1",
      agent: "codex",
      transcriptPath,
    });
    const first = registry.history("sess-codex-1", { limit: 40 });
    assert.ok(first.messages.length >= 1, "codex task_started was parsed");
    assert.equal(first.transcriptPending, true);

    // Once real dialogue lands in the JSONL, transcriptPending clears.
    writeFileSync(
      transcriptPath,
      `${JSON.stringify({
        timestamp: "2026-12-01T00:00:00Z",
        type: "event_msg",
        payload: { type: "task_started", turn_id: "turn-1" },
      })}\n${JSON.stringify({
        timestamp: "2026-12-01T00:00:01Z",
        type: "event_msg",
        payload: { type: "user_message", message: "hello codex" },
      })}\n`,
    );
    const second = registry.history("sess-codex-1", { limit: 40 });
    assert.ok(
      second.messages.some((msg) => msg.role === "user" && msg.text === "hello codex"),
      "codex user message was parsed",
    );
    assert.equal(second.transcriptPending, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("relay subscribe immediately succeeds for pre-registered launching session without session_not_registered", async () => {
  const registry = new ExternalAgentRegistry({ now: () => 1_700_000_000_000 });
  registry.registerLaunching({
    sessionId: "sess-relay-1",
    agent: "claude",
    initialMessage: "first prompt",
  });
  const sent = [];
  const router = new ExternalAgentRelayRouter({
    registry,
    relayClient: {
      send: async (type, payload) => {
        sent.push({ type, payload });
      },
    },
  });
  await router.handle({
    type: "agent.control.subscribe",
    syncVersion: 1,
    sessionId: "sess-relay-1",
    sessionIds: ["sess-relay-1"],
    requestId: "req-1",
  });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, "agent.interactions.snapshot");
  assert.equal(sent[0].payload.events.length, 1);
  assert.equal(sent[0].payload.events[0].text, "first prompt");
});

test("ManagedAgentSupervisor pre-registers starting session, reports session_starting, and cleans up on early exit", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "or-sup-start-"));
  try {
    const catalog = new AgentCatalog({ stateDir });
    catalog.upsertSession({
      sessionId: "seed-sup-session",
      agent: "claude",
      deviceId: "dev-1",
      cwd: stateDir,
      workspaceTrusted: true,
      status: "completed",
    });
    const workspace = catalog.listWorkspaces()[0];
    const registry = new ExternalAgentRegistry({ now: () => 1_700_000_000_000, catalog });
    const reported = [];
    let spawnedChild = null;
    const supervisor = new ManagedAgentSupervisor({
      catalog,
      deviceId: "dev-1",
      deviceName: "MacBook",
      relayUrl: "https://relay.example",
      registry,
      reportLaunchingFn: (info) => {
        reported.push(info);
      },
      spawnFn: () => {
        const child = new EventEmitter();
        child.pid = 9999;
        child.unref = () => {};
        spawnedChild = child;
        queueMicrotask(() => child.emit("spawn"));
        return child;
      },
    });
    const launch = await supervisor.start({
      launchId: "launch-sup-1",
      sessionId: "sess-sup-1",
      conversationId: "conv-sup-1",
      runId: "run-sup-1",
      agentType: "claude",
      workspaceId: workspace.workspace_id,
      initialMessage: "audit this repo",
      permissionProfile: "manual",
    });

    assert.equal(launch.accepted, true);
    assert.equal(registry.has(launch.sessionId), true);
    assert.equal(registry.sessionFacts(launch.sessionId).status, "starting");
    assert.equal(registry.sessionSync(launch.sessionId).events[0].text, "audit this repo");
    assert.equal(reported.length, 1);
    assert.equal(reported[0].sessionId, launch.sessionId);

    // Child crashes before ever calling register() -> registry cleanly detaches it.
    spawnedChild.emit("exit", 1, null);
    assert.equal(registry.sessionFacts(launch.sessionId).status, "failed");
    assert.equal(registry.sessionFacts(launch.sessionId).attached, false);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("buildRuntimeEventEnvelope projects session.starting to session_starting", () => {
  const env = buildRuntimeEventEnvelope({
    sessionId: "sess-1",
    agentType: "claude",
    title: "claude session",
    deviceName: "MacBook",
    eventType: "session.starting",
    sequence: 0,
    clientEventId: "launch_starting:sess-1",
  });
  assert.equal(env.event_type, "session_starting");
  assert.equal(env.status, "starting");
  assert.equal(env.current_step, "Starting");
});
