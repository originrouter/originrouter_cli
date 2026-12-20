import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";

import { TurnStateTracker } from "../src/local/turnStateTracker.js";
import { ExternalAgentRegistry } from "../src/local/externalAgentRegistry.js";
import {
  buildRuntimeEventEnvelope,
  createRuntimeEventReporter,
} from "../src/agent/bridgeReporter.js";
import { AgyAdapter } from "../src/adapters/agyAdapter.js";
import { AgyAcpAdapter } from "../src/adapters/agyAcpAdapter.js";
import { readAgyConversationRunState } from "../src/adapters/agy/conversationLog.js";
import { ClaudeAdapter } from "../src/adapters/claudeAdapter.js";
import { CodexAuthoritativeThreadTracker } from "../src/adapters/codex/turnState.js";

function createAgySummaryDb(home, rows = []) {
  const dir = join(home, ".gemini", "antigravity-cli");
  mkdirSync(dir, { recursive: true });
  const db = new Database(join(dir, "conversation_summaries.db"));
  db.exec(`
    CREATE TABLE IF NOT EXISTS conversation_summaries (
      conversation_id text PRIMARY KEY,
      title text NOT NULL DEFAULT "",
      status text NOT NULL DEFAULT "",
      parent_conversation_id text NOT NULL DEFAULT "",
      nesting_depth integer NOT NULL DEFAULT 0,
      not_fully_idle numeric NOT NULL DEFAULT false,
      last_modified_time datetime NOT NULL DEFAULT ""
    );
  `);
  const insert = db.prepare(`
    INSERT OR REPLACE INTO conversation_summaries
      (conversation_id, title, status, parent_conversation_id, nesting_depth, not_fully_idle, last_modified_time)
    VALUES (@id, @title, @status, @parent, @depth, @notFullyIdle, @modifiedAt)
  `);
  for (const row of rows) {
    insert.run({
      id: row.id,
      title: row.title || "",
      status: row.status || "",
      parent: row.parent || "",
      depth: row.depth || 0,
      notFullyIdle: row.notFullyIdle ? 1 : 0,
      modifiedAt: row.modifiedAt || new Date().toISOString().replace("T", " "),
    });
  }
  db.close();
}

test("TurnStateTracker supports level-driven agent.turn.state and preserves non-final completions", () => {
  const tracker = new TurnStateTracker();
  assert.deepEqual(tracker.snapshot(), { turnState: "idle", turnSeq: 1 });

  // Authoritative running transition from native state machine.
  const running = tracker.stampEvent({
    type: "agent.turn.state",
    provider: "agy",
    state: "running",
    source: "agy_db",
  });
  assert.equal(running.turn_state, "running");
  assert.equal(running.turn_seq, 2);

  // Non-final completion (fullyIdle: false) must NOT drop turn state to idle.
  const nonFinal = tracker.stampEvent({
    type: "agent.task.complete",
    provider: "agy",
    fullyIdle: false,
  });
  assert.equal(nonFinal.turn_state, "running");
  assert.equal(nonFinal.turn_seq, 2);

  // Pending interaction still dominates authoritative running/idle until resolved.
  const asked = tracker.stampEvent({
    type: "agent.interaction.requested",
    interactionId: "perm-1",
    kind: "permission",
  });
  assert.equal(asked.turn_state, "waiting_approval");
  assert.equal(asked.turn_seq, 3);

  const authWhilePending = tracker.stampEvent({
    type: "agent.turn.state",
    provider: "agy",
    state: "running",
    source: "agy_db",
  });
  assert.equal(authWhilePending.turn_state, "waiting_approval");
  assert.equal(authWhilePending.turn_seq, 3);

  const resolved = tracker.stampEvent({
    type: "agent.interaction.result",
    interactionId: "perm-1",
    status: "applied",
  });
  assert.equal(resolved.turn_state, "running");
  assert.equal(resolved.turn_seq, 4);

  // Authoritative idle cleanly closes the turn.
  const idle = tracker.stampEvent({
    type: "agent.turn.state",
    provider: "agy",
    state: "idle",
    source: "agy_db_reconcile",
  });
  assert.equal(idle.turn_state, "idle");
  assert.equal(idle.turn_seq, 5);
});

test("bridgeProjections and bridgeReporter project agent.turn.state to status and suppress non-final task_result_ready", async () => {
  const tracker = new TurnStateTracker();
  const reported = [];
  const reporter = createRuntimeEventReporter({
    sessionId: "sess-auth-1",
    agentType: "agy",
    getTurnState: () => tracker.snapshot(),
    reportRuntimeEventFn: async (payload) => {
      reported.push(payload);
      return { ok: true };
    },
  });

  const started = tracker.stampEvent({ type: "agent.task.started", provider: "agy" });
  await reporter.report("agent.event", { event: started });
  assert.equal(reported.length, 1);
  assert.equal(reported[0].event_type, "agent.task.started");

  // Non-final completion while subagents are running must not emit task_result_ready.
  const paused = tracker.stampEvent({
    type: "agent.task.complete",
    provider: "agy",
    fullyIdle: false,
  });
  await reporter.report("agent.event", { event: paused });
  assert.equal(reported.length, 1);

  // Authoritative state sync projects to valid server `status` event carrying turn_state/turn_seq.
  const authIdle = tracker.stampEvent({
    type: "agent.turn.state",
    provider: "agy",
    state: "idle",
    source: "agy_db_reconcile",
  });
  const env = buildRuntimeEventEnvelope({
    sessionId: "sess-auth-1",
    agentType: "agy",
    eventType: "agent.event",
    event: authIdle,
  });
  assert.equal(env.event_type, "status");
  assert.equal(env.turn_state, "idle");
  assert.equal(env.turn_seq, authIdle.turn_seq);

  // Registry adopts authoritative agent.turn.state seamlessly.
  const registry = new ExternalAgentRegistry();
  registry.register({ sessionId: "sess-auth-1", agent: "agy", turnState: "idle", turnSeq: 1 });
  registry.appendEvent("sess-auth-1", started);
  assert.equal(registry.controlSnapshot("sess-auth-1").turn_state, "running");
  registry.appendEvent("sess-auth-1", paused);
  assert.equal(registry.controlSnapshot("sess-auth-1").turn_state, "running");
  registry.appendEvent("sess-auth-1", authIdle);
  assert.equal(registry.controlSnapshot("sess-auth-1").turn_state, "idle");
});

test("AgyAdapter stays running across Stop(fullyIdle: false), screen editor redraws, and subagent wakeups", () => {
  const home = mkdtempSync(join(tmpdir(), "agy-auth-state-"));
  const nowStr = new Date().toISOString().replace("T", " ");
  createAgySummaryDb(home, [
    { id: "main-conv", status: "CASCADE_RUN_STATUS_RUNNING", notFullyIdle: true, modifiedAt: nowStr },
  ]);
  const adapter = new AgyAdapter({ args: ["--conversation", "main-conv"], cwd: home, home });
  const tracker = new TurnStateTracker();
  const applyAll = (events) => events.map((e) => tracker.stampEvent(e));
  try {
    // 1. Turn starts.
    adapter.onHook({ conversationId: "main-conv", hookEventName: "PreInvocation" });
    applyAll(adapter.scanStructuredEvents());
    assert.equal(tracker.turnState, "running");

    // 2. Main agent delegates to subagent and pauses: AGY sends Stop with fullyIdle: false (or omitted by proto3).
    adapter.onHook({ conversationId: "main-conv", hookEventName: "Stop", fullyIdle: false });
    const afterPause = adapter.scanStructuredEvents();
    applyAll(afterPause);
    assert.equal(afterPause.some((e) => e.type === "agent.task.complete"), false);
    assert.equal(adapter.busy, false);
    assert.equal(adapter.fullyIdle, false);
    assert.equal(tracker.turnState, "running");

    // 3. TUI editor redraws `? for shortcuts` while waiting on subagent — must NOT emit agent.ready.
    adapter.observeScreen("● Waiting for subagents...\n>\n────────────\n? for shortcuts");
    const afterScreen = adapter.scanStructuredEvents();
    applyAll(afterScreen);
    assert.equal(afterScreen.some((e) => e.type === "agent.ready"), false);
    assert.equal(tracker.turnState, "running");

    // 4. Subagent wakes up main agent: PreInvocation arrives and runs cleanly.
    adapter.onHook({ conversationId: "main-conv", hookEventName: "PreInvocation" });
    applyAll(adapter.scanStructuredEvents());
    assert.equal(adapter.busy, true);
    assert.equal(tracker.turnState, "running");

    // 5. Final Stop(fullyIdle: true) closes cleanly; stale DB snapshot right after Stop must not resurrect running.
    adapter.onHook({ conversationId: "main-conv", hookEventName: "Stop", fullyIdle: true });
    const afterDone = adapter.scanStructuredEvents();
    applyAll(afterDone);
    assert.equal(afterDone.some((e) => e.type === "agent.task.complete"), true);
    assert.equal(tracker.turnState, "idle");

    // Immediate next scan before DB commits IDLE must stay idle.
    const immediateRescan = adapter.scanStructuredEvents();
    applyAll(immediateRescan);
    assert.equal(tracker.turnState, "idle");
  } finally {
    adapter.cleanup();
    rmSync(home, { recursive: true, force: true });
  }
});

test("AgyAdapter replays first-turn PreInvocation race on bind and reconciles stuck background work via DB", () => {
  const home = mkdtempSync(join(tmpdir(), "agy-auth-db-"));
  const adapter = new AgyAdapter({ args: [], cwd: home, home });
  const tracker = new TurnStateTracker();
  const focus = [];
  adapter.conversationLog = { read: () => focus.splice(0) };
  try {
    // First PreInvocation arrives BEFORE conversation_summaries.db or log binds nativeSessionId.
    adapter.onHook({ conversationId: "fresh-conv", hookEventName: "PreInvocation", modelName: "gemini-pro" });
    assert.equal(adapter.nativeSessionId, null);

    // DB and log now announce fresh-conv.
    const t0 = Date.now();
    createAgySummaryDb(home, [
      { id: "fresh-conv", status: "CASCADE_RUN_STATUS_RUNNING", notFullyIdle: true, modifiedAt: new Date(t0).toISOString().replace("T", " ") },
    ]);
    focus.push("fresh-conv");
    const boundEvents = adapter.scanStructuredEvents();
    for (const e of boundEvents) tracker.stampEvent(e);
    assert.equal(adapter.nativeSessionId, "fresh-conv");
    assert.equal(boundEvents.some((e) => e.type === "agent.task.started"), true);
    assert.equal(tracker.turnState, "running");

    // Main pauses for background work (Stop with proto3-omitted fullyIdle).
    adapter.onHook({ conversationId: "fresh-conv", hookEventName: "Stop" });
    for (const e of adapter.scanStructuredEvents()) tracker.stampEvent(e);
    assert.equal(tracker.turnState, "running");

    // Background task is externally killed without triggering a final Stop(fullyIdle: true):
    // AGY's DB flips to CASCADE_RUN_STATUS_IDLE & not_fully_idle=0.
    const tIdle = Date.now() + 500;
    createAgySummaryDb(home, [
      { id: "fresh-conv", status: "CASCADE_RUN_STATUS_IDLE", notFullyIdle: false, modifiedAt: new Date(tIdle).toISOString().replace("T", " ") },
    ]);
    assert.equal(readAgyConversationRunState("fresh-conv", join(home, ".gemini", "antigravity-cli")).active, false);

    // First reconcile arms debounce; after 1500ms settles cleanly to idle.
    adapter.reconcileNativeRunState(tIdle + 100);
    assert.equal(tracker.turnState, "running");
    adapter.reconcileNativeRunState(tIdle + 1700);
    for (const e of adapter.pendingEvents.splice(0)) tracker.stampEvent(e);
    assert.equal(tracker.turnState, "idle");
    assert.equal(adapter.fullyIdle, true);
  } finally {
    adapter.cleanup();
    rmSync(home, { recursive: true, force: true });
  }
});

test("ClaudeAdapter uses authoritative session.state, honors Stop.background_tasks, and accepts wakeup turn.start", async () => {
  let callbacks;
  const adapter = new ClaudeAdapter({
    hookServerFactory: async (cbs) => {
      callbacks = cbs;
      return { port: 12345, stop() {} };
    },
  });
  adapter.turnPlugin = "/tmp/fake-turn-plugin";
  const tracker = new TurnStateTracker();
  const drain = () => adapter.scanStructuredEvents().map((e) => tracker.stampEvent(e));
  try {
    await adapter.beforeStart({ sessionId: "claude-auth-1" });
    callbacks.onSessionStart("claude-native-1", { cwd: "/tmp" });
    drain();
    assert.equal(tracker.turnState, "idle");

    // 1. User prompt starts turn; Claude delegates to a background agent and fires Stop with background_tasks.
    callbacks.onHookEvent({ hook_event_name: "UserPromptSubmit", prompt: "research" });
    callbacks.onHookEvent({ hook_event_name: "OriginRouterSessionState", status: "busy" });
    drain();
    assert.equal(tracker.turnState, "running");

    callbacks.onHookEvent({
      hook_event_name: "Stop",
      background_tasks: [{ id: "bg-agent-1", type: "agent" }],
    });
    const afterBgStop = drain();
    assert.equal(afterBgStop.some((e) => e.type === "agent.task.complete"), false);
    assert.equal(tracker.turnState, "running");

    // 2. Claude engine transitions to idle once background agent finishes.
    callbacks.onHookEvent({ hook_event_name: "OriginRouterSessionState", status: "idle" });
    drain();
    assert.equal(tracker.turnState, "idle");

    // 3. Later background wakeup triggers OriginRouterTurn start WITHOUT UserPromptSubmit — must NOT be dropped.
    callbacks.onHookEvent({ hook_event_name: "OriginRouterTurn", turnId: "wake-turn-1", phase: "start" });
    const afterWake = drain();
    assert.equal(afterWake.some((e) => e.type === "agent.task.started"), true);
    assert.equal(tracker.turnState, "running");

    callbacks.onHookEvent({ hook_event_name: "OriginRouterTurn", turnId: "wake-turn-1", phase: "answer" });
    const afterWakeDone = drain();
    assert.equal(afterWakeDone.some((e) => e.type === "agent.task.complete"), true);
    assert.equal(tracker.turnState, "idle");
  } finally {
    adapter.cleanup();
  }
});

test("CodexAuthoritativeThreadTracker tracks root and spawned subagent threads while ignoring side thread", () => {
  const tracker = new CodexAuthoritativeThreadTracker();
  tracker.reset("root-thread");

  // Root thread becomes active, then waits on approval.
  let res = tracker.observeStatus("root-thread", { type: "active", activeFlags: [] });
  assert.equal(res.changed, true);
  assert.equal(res.state, "running");

  res = tracker.observeStatus("root-thread", { type: "active", activeFlags: ["waitingOnApproval"] });
  assert.equal(res.changed, true);
  assert.equal(res.state, "waiting_approval");

  // Child subagent starts running; root thread finishes its foreground turn and goes idle.
  res = tracker.observeStatus("child-1", { type: "active", activeFlags: [] });
  assert.equal(res.hasActiveChildren, true);

  res = tracker.observeStatus("root-thread", { type: "idle" });
  assert.equal(res.state, "running");
  assert.equal(res.hasActiveChildren, true);

  // Side thread activity is completely ignored.
  res = tracker.observeStatus("side-thread", { type: "active", activeFlags: [] }, { ignoreThreadIds: ["side-thread"] });
  assert.equal(res.changed, false);

  // Child subagent finishes -> entire session cleanly converges to idle.
  res = tracker.observeStatus("child-1", { type: "idle" });
  assert.equal(res.changed, true);
  assert.equal(res.state, "idle");
  assert.equal(res.hasActiveChildren, false);
});

test("Red-team Catch #1 & #8: AGY empty-status DB row never falsely kills a running Turn 1 or screen redraw", () => {
  const home = mkdtempSync(join(tmpdir(), "agy-empty-status-"));
  const nowStr = new Date().toISOString().replace("T", " ");
  // Real AGY writes status="" on newly created rows before first status commit.
  createAgySummaryDb(home, [
    { id: "new-conv", status: "", notFullyIdle: false, modifiedAt: nowStr },
  ]);
  const dbState = readAgyConversationRunState("new-conv", join(home, ".gemini", "antigravity-cli"));
  assert.equal(dbState.active, false);
  assert.equal(dbState.confirmedIdle, false);

  const adapter = new AgyAdapter({ args: ["--conversation", "new-conv"], cwd: home, home });
  const tracker = new TurnStateTracker();
  try {
    adapter.onHook({ conversationId: "new-conv", hookEventName: "PreInvocation" });
    for (const e of adapter.scanStructuredEvents()) tracker.stampEvent(e);
    assert.equal(tracker.turnState, "running");

    // Reconcile past the 1500ms debounce while DB status is still "" — MUST NOT drop to idle!
    const t0 = Date.now() + 500;
    adapter.reconcileNativeRunState(t0);
    adapter.reconcileNativeRunState(t0 + 2500);
    for (const e of adapter.pendingEvents.splice(0)) tracker.stampEvent(e);
    assert.equal(tracker.turnState, "running");
    assert.equal(adapter.busy, true);

    // Fresh screen redraw to `? for shortcuts` while DB status is still "" within 5s must NOT emit agent.ready.
    adapter.state = "unknown";
    adapter.observeScreen(">\n────────────\n? for shortcuts");
    const afterScreen = adapter.pendingEvents.splice(0);
    assert.equal(afterScreen.some((e) => e.type === "agent.ready"), false);
    assert.equal(adapter.busy, true);
  } finally {
    adapter.cleanup();
    rmSync(home, { recursive: true, force: true });
  }
});

test("Red-team Catch #2 & #8: AGY Stop(hasError, fullyIdle:false), PreToolUse recovery, onInterrupt fullyIdle, renameWhenIdle", async () => {
  const home = mkdtempSync(join(tmpdir(), "agy-error-interrupt-"));
  const adapter = new AgyAdapter({ args: ["--conversation", "err-conv"], cwd: home, home });
  const tracker = new TurnStateTracker();
  try {
    // A foreground error leaves the overall turn active while workers remain.
    // The next foreground invocation still needs its own start event.
    adapter.onHook({ conversationId: "err-conv", hookEventName: "PreInvocation" });
    for (const e of adapter.scanStructuredEvents()) tracker.stampEvent(e);
    assert.equal(tracker.turnState, "running");

    adapter.onHook({ conversationId: "err-conv", hookEventName: "Stop", fullyIdle: false, error: "quota" });
    const afterErr = adapter.scanStructuredEvents();
    for (const e of afterErr) tracker.stampEvent(e);
    assert.equal(afterErr.find((e) => e.type === "agent.task.failed")?.backgroundActive, true);
    assert.equal(tracker.turnState, "running");
    assert.equal(adapter.authoritativeTurnState, "running");

    // Next turn PreInvocation MUST emit agent.task.started and flip back to running!
    adapter.onHook({ conversationId: "err-conv", hookEventName: "PreInvocation" });
    const nextTurn = adapter.scanStructuredEvents();
    for (const e of nextTurn) tracker.stampEvent(e);
    assert.equal(nextTurn.some((e) => e.type === "agent.task.started"), true);
    assert.equal(tracker.turnState, "running");

    // 2. User interrupts while busy: fullyIdle MUST be restored to true (not wedged false).
    adapter.onInterrupt();
    for (const e of adapter.scanStructuredEvents()) tracker.stampEvent(e);
    assert.equal(tracker.turnState, "idle");
    assert.equal(adapter.fullyIdle, true);

    // 3. renameWhenIdle refuses while !fullyIdle.
    adapter.state = "idle";
    adapter.ready = true;
    adapter.busy = false;
    adapter.fullyIdle = false;
    adapter.executor = { submitMessage: async () => true };
    assert.equal(await adapter.renameWhenIdle("err-conv", "My Title"), false);

    // 4. PreToolUse without PreInvocation still arms DB reconciliation to idle.
    const t0 = Date.now();
    adapter.everInvoked = false;
    adapter.lastHookStartedAt = 0;
    adapter.authoritativeTurnState = "idle";
    adapter.onHook({ conversationId: "err-conv", hookEventName: "PreToolUse", stepIdx: 1, toolCall: { name: "read_file", args: {} } });
    assert.equal(adapter.everInvoked, true);
    assert.equal(adapter.authoritativeTurnState, "running");
    createAgySummaryDb(home, [
      { id: "err-conv", status: "CASCADE_RUN_STATUS_IDLE", notFullyIdle: false, modifiedAt: new Date(t0 + 2000).toISOString().replace("T", " ") },
    ]);
    adapter.reconcileNativeRunState(t0 + 2100);
    adapter.reconcileNativeRunState(t0 + 4000);
    assert.equal(adapter.authoritativeTurnState, "idle");
  } finally {
    adapter.cleanup();
    rmSync(home, { recursive: true, force: true });
  }
});

test("Red-team Catch #7: AgyAcpAdapter resume ignores stale historical crashed DB row", () => {
  const home = mkdtempSync(join(tmpdir(), "agy-acp-stale-db-"));
  const twoDaysAgo = new Date(Date.now() - 48 * 3600 * 1000).toISOString().replace("T", " ");
  createAgySummaryDb(home, [
    { id: "crashed-conv", status: "CASCADE_RUN_STATUS_RUNNING", notFullyIdle: true, modifiedAt: twoDaysAgo },
  ]);
  const adapter = new AgyAcpAdapter({ args: ["--conversation", "crashed-conv"], cwd: home, home });
  adapter.nativeSessionId = "crashed-conv";
  try {
    assert.equal(adapter.state, "idle");
    const events = adapter.scanStructuredEvents();
    assert.equal(events.some((e) => e.type === "agent.turn.state" && e.state === "running"), false);
    assert.equal(adapter.authoritativeTurnState, "idle");
  } finally {
    adapter.cleanup();
    rmSync(home, { recursive: true, force: true });
  }
});

test("Red-team Catch #3, #5, #9 & #10: ExternalAgentRegistry preserves waiting states, bridgeReporter keeps task_result_ready after turn.state(idle), and non-final completion projects safely", async () => {
  // Catch #3: ExternalAgentRegistry preserves authoritative waiting_approval/waiting_input with 0 pendingInteractions.
  const registry = new ExternalAgentRegistry();
  const tracker = new TurnStateTracker();
  registry.register({ sessionId: "sess-wait-1", agent: "claude", turnState: "idle", turnSeq: 1 });
  const waiting = tracker.stampEvent({
    type: "agent.turn.state",
    provider: "claude",
    state: "waiting_approval",
    source: "claude_session_state",
  });
  registry.appendEvent("sess-wait-1", waiting);
  assert.equal(registry.controlSnapshot("sess-wait-1").turn_state, "waiting_approval");
  assert.equal(registry.list()[0].turn_state, "waiting_approval");

  // Catch #9: Non-final task completion does NOT flatten waiting_approval to running.
  const nonFinalWhileWaiting = tracker.stampEvent({
    type: "agent.task.complete",
    provider: "codex",
    fullyIdle: false,
  });
  assert.equal(nonFinalWhileWaiting.turn_state, "waiting_approval");

  // Catch #10: Non-final agent.task.complete projects to cloud `status` (Running), not `agent.task.complete` (Ready).
  const nonFinalEnv = buildRuntimeEventEnvelope({
    sessionId: "sess-wait-1",
    agentType: "codex",
    eventType: "agent.event",
    event: {
      type: "agent.task.complete",
      provider: "codex",
      fullyIdle: false,
      backgroundActive: true,
      turn_state: "running",
      turn_seq: 4,
    },
  });
  assert.equal(nonFinalEnv.event_type, "status");
  assert.equal(nonFinalEnv.current_step, "Running");

  // Catch #5: agent.turn.state("idle") immediately before agent.task.complete must NOT drop task_result_ready!
  const reported = [];
  const t2 = new TurnStateTracker();
  const reporter = createRuntimeEventReporter({
    sessionId: "sess-race-1",
    agentType: "claude",
    getTurnState: () => t2.snapshot(),
    reportRuntimeEventFn: async (payload) => {
      reported.push(payload);
      return { ok: true };
    },
  });
  await reporter.report("agent.event", { event: t2.stampEvent({ type: "agent.task.started", provider: "claude" }) });
  await reporter.report("agent.event", { event: t2.stampEvent({ type: "agent.turn.state", provider: "claude", state: "idle", source: "claude_session_state" }) });
  await reporter.report("agent.event", { event: t2.stampEvent({ type: "agent.task.complete", provider: "claude" }) });
  assert.equal(reported.some((p) => p.event_type === "task_result_ready"), true);
});

test("Red-team Catch #4 & #11: ClaudeAdapter ignores background shells, respects session.state(idle), and resets state on JSONL abort", async () => {
  let callbacks;
  const adapter = new ClaudeAdapter({
    hookServerFactory: async (cbs) => {
      callbacks = cbs;
      return { port: 12346, stop() {} };
    },
  });
  adapter.turnPlugin = "/tmp/fake-turn-plugin";
  const tracker = new TurnStateTracker();
  const drain = () => adapter.scanStructuredEvents().map((e) => tracker.stampEvent(e));
  try {
    await adapter.beforeStart({ sessionId: "claude-shell-1" });
    callbacks.onSessionStart("claude-native-2", { cwd: "/tmp" });
    drain();

    // 1. Background dev server (`shell` / `monitor`) alone in Stop.background_tasks MUST allow idle.
    callbacks.onHookEvent({ hook_event_name: "UserPromptSubmit", prompt: "start dev server" });
    callbacks.onHookEvent({ hook_event_name: "OriginRouterSessionState", status: "busy" });
    drain();
    assert.equal(tracker.turnState, "running");

    callbacks.onHookEvent({
      hook_event_name: "Stop",
      background_tasks: [{ id: "shell-1", type: "shell" }, { id: "mon-1", type: "monitor" }],
    });
    const afterShellStop = drain();
    assert.equal(afterShellStop.some((e) => e.type === "agent.task.complete"), true);
    assert.equal(tracker.turnState, "idle");

    // 2. If session.state already reported idle before Stop arrived, Stop must NOT resurrect running.
    callbacks.onHookEvent({ hook_event_name: "UserPromptSubmit", prompt: "task 2" });
    callbacks.onHookEvent({ hook_event_name: "OriginRouterSessionState", status: "busy" });
    drain();
    callbacks.onHookEvent({ hook_event_name: "OriginRouterSessionState", status: "idle" });
    drain();
    assert.equal(tracker.turnState, "idle");
    callbacks.onHookEvent({
      hook_event_name: "Stop",
      background_tasks: [{ id: "stale-sub", type: "subagent" }],
    });
    drain();
    assert.equal(tracker.turnState, "idle");

    // 3. Catch #11: JSONL agent.task.aborted resets authoritativeTurnState so next session.state("busy") is NOT dropped.
    callbacks.onHookEvent({ hook_event_name: "UserPromptSubmit", prompt: "task 3" });
    drain();
    assert.equal(adapter.authoritativeTurnState, "running");
    adapter.scanner = {
      scan: () => [{ type: "agent.task.aborted", provider: "claude", createdAt: new Date(Date.now() + 1000).toISOString() }],
    };
    drain();
    assert.equal(adapter.authoritativeTurnState, "idle");
    assert.equal(tracker.turnState, "idle");

    adapter.scanner = { scan: () => [] };
    callbacks.onHookEvent({ hook_event_name: "OriginRouterSessionState", status: "busy" });
    const afterReopen = drain();
    assert.equal(afterReopen.some((e) => e.type === "agent.task.started"), true);
    assert.equal(tracker.turnState, "running");
  } finally {
    adapter.cleanup();
  }
});
