import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_IDLE_DELETE_AFTER_HOURS,
  DEFAULT_IDLE_STOP_AFTER_HOURS,
  agentSessionLifecycleFromConfig,
  agentSessionLifecycleSnapshotFromConfig,
  formatLifecycleDuration,
  parseLifecycleDurationHours,
  resetAgentSessionLifecycle,
  setAgentSessionLifecycle,
} from "../src/runtime/agentSessionLifecycle.js";
import { AgentCatalog } from "../src/persistence/agentCatalog.js";
import { ExternalAgentRegistry } from "../src/local/externalAgentRegistry.js";
import { SessionLifecycleSweeper } from "../src/daemon/sessionLifecycleSweeper.js";
import { SessionManager } from "../src/daemon/sessionManager.js";
import { startLocalApi } from "../src/local/localApi.js";
import { ensureApiToken } from "../src/persistence/authToken.js";
import { buildRuntimeEventEnvelope } from "../src/agent/bridgeReporter.js";

const BIN_PATH = fileURLToPath(new URL("../bin/originrouter.js", import.meta.url));
const HOUR_MS = 60 * 60 * 1000;

function withTempStateDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "or-lifecycle-test-"));
  const prevHome = process.env.ORIGINROUTER_HOME;
  process.env.ORIGINROUTER_HOME = dir;
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      if (prevHome === undefined) delete process.env.ORIGINROUTER_HOME;
      else process.env.ORIGINROUTER_HOME = prevHome;
      rmSync(dir, { recursive: true, force: true });
    });
}

test("agentSessionLifecycle defaults, duration parsing, validation, and reset", () => {
  const defaults = agentSessionLifecycleFromConfig({});
  assert.equal(defaults.idleStopAfterHours, DEFAULT_IDLE_STOP_AFTER_HOURS);
  assert.equal(defaults.idleDeleteAfterHours, DEFAULT_IDLE_DELETE_AFTER_HOURS);
  assert.deepEqual(agentSessionLifecycleSnapshotFromConfig({}), {
    configured: true,
    idle_stop_after_hours: 72,
    idle_delete_after_hours: 0,
  });

  assert.equal(parseLifecycleDurationHours("12h"), 12);
  assert.equal(parseLifecycleDurationHours("3d"), 72);
  assert.equal(parseLifecycleDurationHours("2w"), 336);
  assert.equal(parseLifecycleDurationHours("never"), 0);
  assert.equal(parseLifecycleDurationHours("off"), 0);
  assert.equal(parseLifecycleDurationHours(0), 0);
  assert.equal(formatLifecycleDuration(0), "never");
  assert.equal(formatLifecycleDuration(12), "12h");
  assert.equal(formatLifecycleDuration(72), "3d");

  assert.throws(() => parseLifecycleDurationHours("-1"), { code: "INVALID_SESSION_LIFECYCLE" });
  assert.throws(() => parseLifecycleDurationHours("99999h"), { code: "INVALID_SESSION_LIFECYCLE" });
  assert.throws(() => parseLifecycleDurationHours("abc"), { code: "INVALID_SESSION_LIFECYCLE" });

  const cfg1 = setAgentSessionLifecycle({}, { idleStopAfterHours: "1d" });
  assert.deepEqual(agentSessionLifecycleFromConfig(cfg1), {
    idleStopAfterHours: 24,
    idleDeleteAfterHours: 0,
  });

  const cfg2 = setAgentSessionLifecycle(cfg1, { idleDeleteAfterHours: "14d" });
  assert.deepEqual(agentSessionLifecycleFromConfig(cfg2), {
    idleStopAfterHours: 24,
    idleDeleteAfterHours: 336,
  });

  // Delete before stop must be rejected
  assert.throws(
    () => setAgentSessionLifecycle({}, { idleStopAfterHours: "7d", idleDeleteAfterHours: "3d" }),
    { code: "SESSION_LIFECYCLE_DELETE_BEFORE_STOP" },
  );

  // Stop disabled (0) with delete enabled is allowed (only deletes stopped sessions)
  const cfg3 = setAgentSessionLifecycle({}, { idleStopAfterHours: "never", idleDeleteAfterHours: "30d" });
  assert.deepEqual(agentSessionLifecycleFromConfig(cfg3), {
    idleStopAfterHours: 0,
    idleDeleteAfterHours: 720,
  });

  const reset = resetAgentSessionLifecycle(cfg3);
  assert.deepEqual(agentSessionLifecycleFromConfig(reset), {
    idleStopAfterHours: 72,
    idleDeleteAfterHours: 0,
  });
});

test("CLI command `originrouter agent lifecycle` works completely offline", async () => {
  await withTempStateDir((dir) => {
    const run = (args) =>
      execFileSync(process.execPath, [BIN_PATH, ...args], {
        env: { ...process.env, ORIGINROUTER_HOME: dir },
        encoding: "utf8",
      });

    const initial = JSON.parse(run(["agent", "lifecycle", "show", "--json"]));
    assert.deepEqual(initial, {
      configured: true,
      idle_stop_after_hours: 72,
      idle_delete_after_hours: 0,
    });

    const updated = JSON.parse(
      run(["agent", "lifecycle", "set", "--stop-after", "12h", "--delete-after", "14d", "--json"]),
    );
    assert.deepEqual(updated, {
      configured: true,
      idle_stop_after_hours: 12,
      idle_delete_after_hours: 336,
    });

    const reset = JSON.parse(run(["agent", "lifecycle", "reset", "--json"]));
    assert.deepEqual(reset, {
      configured: true,
      idle_stop_after_hours: 72,
      idle_delete_after_hours: 0,
    });
  });
});

test("ExternalAgentRegistry separates real activity from heartbeats and preserves last_activity_at on idle stop", async () => {
  await withTempStateDir((dir) => {
    let clock = Date.parse("2026-08-01T00:00:00.000Z");
    const now = () => clock;
    const catalog = new AgentCatalog({ stateDir: dir, now: () => new Date(clock) });
    const registry = new ExternalAgentRegistry({ now, catalog });

    try {
      registry.register({
        sessionId: "sess_managed_1",
        conversationId: "conv_managed_1",
        agent: "claude",
        startedBy: "app-remote",
        pid: 42001,
        cwd: dir,
      });

      const initialActivity = catalog.getConversation("conv_managed_1").last_activity_at;
      assert.equal(initialActivity, "2026-08-01T00:00:00.000Z");

      // Advance 2 hours; heartbeats, command polls, telemetry, and wrapper reconnects must NOT advance lastActivityAtMs.
      clock += 2 * HOUR_MS;
      registry.heartbeat("sess_managed_1");
      registry.commandsAfter("sess_managed_1", 0);
      registry.appendEvent("sess_managed_1", { type: "agent.usage", inputTokens: 10 });
      registry.appendEvent("sess_managed_1", { type: "agent.activity", activity: "hook" });
      registry.register({
        sessionId: "sess_managed_1",
        conversationId: "conv_managed_1",
        agent: "claude",
        startedBy: "app-remote",
        pid: 42001,
        cwd: dir,
      });

      let [candidate] = registry.lifecycleCandidates();
      assert.equal(candidate.lastActivityAtMs, Date.parse("2026-08-01T00:00:00.000Z"));

      // Real agent output DOES refresh lastActivityAtMs.
      clock += HOUR_MS;
      registry.appendEvent("sess_managed_1", { type: "agent.text", text: "Done." });
      [candidate] = registry.lifecycleCandidates();
      assert.equal(candidate.lastActivityAtMs, Date.parse("2026-08-01T03:00:00.000Z"));

      // Enqueue idle_timeout stop 72h later, then wrapper unregisters itself.
      clock += 72 * HOUR_MS;
      registry.enqueueCommand("sess_managed_1", { type: "session.stop", reason: "idle_timeout" });
      const beforeStop = catalog.getConversation("conv_managed_1").last_activity_at;
      registry.unregister("sess_managed_1", { status: "stopped" });
      const afterStop = catalog.getConversation("conv_managed_1").last_activity_at;
      assert.equal(afterStop, beforeStop, "idle stop must not bump conversation last_activity_at");
    } finally {
      catalog.close();
    }
  });
});

test("SessionLifecycleSweeper enforces auto-stop rules, exemptions, grace periods, fallback kill, and auto-delete", async () => {
  await withTempStateDir(async (dir) => {
    let clock = Date.parse("2026-08-01T00:00:00.000Z");
    const now = () => clock;
    const catalog = new AgentCatalog({ stateDir: dir, now: () => new Date(clock) });
    const registry = new ExternalAgentRegistry({ now, catalog });

    const signals = [];
    const alivePids = new Set([51001, 51002, 51003, 51004, 51005, 51006]);
    let forceStoppedIds = [];
    let cloudDeleteSyncCalls = 0;

    let policyConfig = {
      agent: {
        lifecycle: {
          idleStopAfterHours: 72,
          idleDeleteAfterHours: 168,
        },
      },
    };
    const runtimeTaskStore = {
      recoveryFor: (id) => (id === "sess_supervised" ? { pending: true, counts: {} } : null),
    };

    try {
      // 1. Managed idle session (SHOULD auto-stop)
      registry.register({
        sessionId: "sess_idle_managed",
        conversationId: "conv_idle_managed",
        agent: "claude",
        startedBy: "app-remote",
        pid: 51001,
        cwd: dir,
      });
      // 2. Managed waiting_approval session (SHOULD auto-stop after 72h unanswered)
      registry.register({
        sessionId: "sess_waiting_approval",
        conversationId: "conv_waiting_approval",
        agent: "codex",
        startedBy: "app-remote",
        pid: 51002,
        cwd: dir,
      });
      registry.appendEvent("sess_waiting_approval", {
        type: "agent.interaction.requested",
        interactionId: "int_1",
        kind: "permission",
      });
      // 3. Managed running turn session (MUST NOT auto-stop)
      registry.register({
        sessionId: "sess_running_turn",
        conversationId: "conv_running_turn",
        agent: "claude",
        startedBy: "app-remote",
        pid: 51003,
        cwd: dir,
      });
      registry.appendEvent("sess_running_turn", { type: "agent.task.started" });
      // 4. Local terminal TUI session (MUST NOT auto-stop)
      registry.register({
        sessionId: "sess_local_tui",
        conversationId: "conv_local_tui",
        agent: "agy",
        startedBy: "",
        pid: 51004,
        cwd: dir,
      });
      // 5. Collaboration session (MUST NOT auto-stop or auto-delete)
      registry.register({
        sessionId: "acr_collab_1",
        conversationId: "acr_collab_1",
        agent: "claude",
        startedBy: "collaboration-runtime",
        pid: 51005,
        cwd: dir,
      });
      // 6. Session with pending runtime supervisor recovery (MUST NOT auto-stop)
      registry.register({
        sessionId: "sess_supervised",
        conversationId: "conv_supervised",
        agent: "claude",
        startedBy: "app-remote",
        pid: 51006,
        cwd: dir,
      });
      // 7. Old stopped local TUI session (SHOULD auto-delete after 168h)
      registry.register({
        sessionId: "sess_old_stopped",
        conversationId: "conv_old_stopped",
        agent: "codex",
        startedBy: "",
        pid: 51007,
        cwd: dir,
      });
      registry.unregister("sess_old_stopped", { status: "stopped" });

      const sweeper = new SessionLifecycleSweeper({
        registry,
        catalog,
        runtimeTaskStore,
        readConfigFn: () => policyConfig,
        onConversationsDeleted: () => {
          cloudDeleteSyncCalls += 1;
        },
        onSessionForceStopped: (c) => {
          forceStoppedIds.push(c.sessionId);
        },
        now,
        intervalMs: 5 * 60_000,
        startupGraceMs: 2 * 60_000,
        clockJumpThresholdMs: 2 * 60_000,
        stopGraceMs: 15_000,
        forceKillGraceMs: 60_000,
        signalPidFn: (pid, sig) => {
          signals.push([pid, sig]);
          if (sig === "SIGKILL") alivePids.delete(pid);
          return true;
        },
        isPidAliveFn: (pid) => alivePids.has(pid),
        log: () => {},
      });

      // Within startup grace -> skipped
      clock += 30_000;
      assert.equal((await sweeper.sweep()).skipped, "startup_grace");

      // Simulate sleep jump (73 hours elapsed in one tick) -> wake grace triggers!
      clock += 73 * HOUR_MS;
      assert.equal((await sweeper.sweep()).skipped, "wake_grace");

      // Advance past wake grace (3 minutes)
      clock += 3 * 60_000;
      const firstPass = await sweeper.sweep();
      assert.equal(firstPass.skipped, null);
      assert.equal(firstPass.stopRequested, 2);
      assert.equal(firstPass.forceStopped, 0);
      assert.equal(firstPass.deleted, 0);

      // Verify exactly sess_idle_managed & sess_waiting_approval got session.stop
      const stopCmds1 = registry.commandsAfter("sess_idle_managed", 0).commands;
      const stopCmds2 = registry.commandsAfter("sess_waiting_approval", 0).commands;
      assert.equal(stopCmds1.at(-1)?.type, "session.stop");
      assert.equal(stopCmds1.at(-1)?.reason, "idle_timeout");
      assert.equal(stopCmds2.at(-1)?.type, "session.stop");
      assert.equal(registry.commandsAfter("sess_running_turn", 0).commands.length, 0);
      assert.equal(registry.commandsAfter("sess_local_tui", 0).commands.length, 0);
      assert.equal(registry.commandsAfter("acr_collab_1", 0).commands.length, 0);
      assert.equal(registry.commandsAfter("sess_supervised", 0).commands.length, 0);

      // Suppose sess_idle_managed exits gracefully, while sess_waiting_approval is hung!
      registry.unregister("sess_idle_managed", { status: "stopped" });
      assert.equal(
        catalog.getConversation("conv_idle_managed").last_activity_at,
        "2026-08-01T00:00:00.000Z",
      );

      // 20s later -> SIGTERM sent to hung sess_waiting_approval (pid 51002)
      clock += 20_000;
      await sweeper.sweep();
      assert.deepEqual(signals, [[51002, "SIGTERM"]]);

      // 50s later (total 70s > forceKillGraceMs) -> SIGKILL + force unregister
      clock += 50_000;
      const killPass = await sweeper.sweep();
      assert.equal(killPass.forceStopped, 1);
      assert.deepEqual(signals, [
        [51002, "SIGTERM"],
        [51002, "SIGKILL"],
      ]);
      assert.deepEqual(forceStoppedIds, ["sess_waiting_approval"]);
      assert.equal(
        catalog.getConversation("conv_waiting_approval").last_activity_at,
        "2026-08-01T00:00:00.000Z",
      );

      // Now advance past 168h (7d) total to test auto-delete of stopped conversations
      clock += 100 * HOUR_MS;
      // Wake grace on big clock jump
      assert.equal((await sweeper.sweep()).skipped, "wake_grace");
      clock += 3 * 60_000;
      const deletePass = await sweeper.sweep();
      assert.equal(deletePass.deleted, 3); // conv_idle_managed, conv_waiting_approval, conv_old_stopped
      assert.equal(cloudDeleteSyncCalls, 1);
      assert.equal(catalog.getConversation("conv_idle_managed"), null);
      assert.equal(catalog.getConversation("conv_waiting_approval"), null);
      assert.equal(catalog.getConversation("conv_old_stopped"), null);
      // Active & collaboration conversations remain untouched
      assert.ok(catalog.getConversation("conv_running_turn"));
      assert.ok(catalog.getConversation("conv_local_tui"));
      assert.ok(catalog.getConversation("acr_collab_1"));
    } finally {
      catalog.close();
    }
  });
});

test("Local API `/agent/lifecycle`, `/local/status`, and SessionManager relay persist session lifecycle", async () => {
  await withTempStateDir(async (dir) => {
    const token = ensureApiToken(dir);
    const tokenPath = join(dir, "api-token");
    let localControlChanged = 0;
    const sessionManager = new SessionManager({
      relayClient: { send: async () => {} },
      deviceId: "dev_lifecycle_1",
      defaultExecutor: "pty",
      stateDir: dir,
      onLocalControlChanged: async () => {
        localControlChanged += 1;
      },
    });
    const ctx = {
      pid: process.pid,
      version: "0.0.0-test",
      deviceId: "dev_lifecycle_1",
      deviceName: "Test Mac",
      startedAt: new Date().toISOString(),
      relayUrl: "http://127.0.0.1:8787",
      relayConnected: () => false,
      getProxyStatus: async () => ({ state: "stopped" }),
      getRemoteShareProxyStatus: async () => ({ state: "stopped" }),
      sessionManager,
      stateDir: dir,
    };
    const api = await startLocalApi(ctx, { port: 0, apiTokenPath: tokenPath });
    try {
      const headers = {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      };
      const base = `http://127.0.0.1:${api.port}`;

      const statusRes = await fetch(`${base}/local/status`, { headers });
      assert.equal(statusRes.status, 200);
      const statusBody = await statusRes.json();
      assert.deepEqual(statusBody.sessionLifecycle, {
        configured: true,
        idle_stop_after_hours: 72,
        idle_delete_after_hours: 0,
      });

      // Invalid delete < stop returns 400
      const badRes = await fetch(`${base}/agent/lifecycle`, {
        method: "PUT",
        headers,
        body: JSON.stringify({ idle_stop_after_hours: 72, idle_delete_after_hours: 24 }),
      });
      assert.equal(badRes.status, 400);

      // Valid update via Local API
      const putRes = await fetch(`${base}/agent/lifecycle`, {
        method: "PUT",
        headers,
        body: JSON.stringify({ idle_stop_after_hours: 24, idle_delete_after_hours: 336 }),
      });
      assert.equal(putRes.status, 200);
      const putBody = await putRes.json();
      assert.deepEqual(putBody.lifecycle, {
        configured: true,
        idle_stop_after_hours: 24,
        idle_delete_after_hours: 336,
      });
      assert.equal(localControlChanged, 1);

      // Valid update via SessionManager relay command
      const relayResult = await sessionManager.handleLocalControlEvent({
        type: "local_control.session_lifecycle.set",
        idle_stop_after_hours: 48,
        idle_delete_after_hours: 0,
      });
      assert.equal(relayResult.persisted, true);
      assert.deepEqual(relayResult.sessionLifecycle, {
        configured: true,
        idle_stop_after_hours: 48,
        idle_delete_after_hours: 0,
      });
      assert.equal(localControlChanged, 2);

      const getRes = await fetch(`${base}/agent/lifecycle`, { headers });
      assert.equal(getRes.status, 200);
      const getBody = await getRes.json();
      assert.deepEqual(getBody.lifecycle, {
        configured: true,
        idle_stop_after_hours: 48,
        idle_delete_after_hours: 0,
      });
    } finally {
      await api.close();
    }
  });
});

test("Full wrapper idle-stop shutdown sequence (interaction cancel + session.exited + unregister/expireStale) preserves last_activity_at", async () => {
  await withTempStateDir((dir) => {
    let clock = Date.parse("2026-08-01T00:00:00.000Z");
    const now = () => clock;
    const catalog = new AgentCatalog({ stateDir: dir, now: () => new Date(clock) });
    const registry = new ExternalAgentRegistry({ now, catalog });

    try {
      registry.register({
        sessionId: "sess_wrapper_stop",
        conversationId: "conv_wrapper_stop",
        agent: "claude",
        startedBy: "app-remote",
        pid: 61001,
        cwd: dir,
      });
      registry.appendEvent("sess_wrapper_stop", {
        type: "agent.interaction.requested",
        interactionId: "int_stop_1",
        kind: "permission",
      });
      const expectedLastActivity = catalog.getConversation("conv_wrapper_stop").last_activity_at;

      // 72h later: sweeper enqueues idle_timeout stop, wrapper runs full shutdown sequence
      clock += 72 * HOUR_MS;
      registry.enqueueCommand("sess_wrapper_stop", {
        type: "session.stop",
        reason: "idle_timeout",
      });
      registry.appendEvent("sess_wrapper_stop", {
        type: "agent.interaction.canceled",
        interactionId: "int_stop_1",
        reason: "session_stopped",
      });
      registry.appendEvent("sess_wrapper_stop", {
        type: "session.exited",
        code: 0,
        signal: "SIGTERM",
        reason: "idle_timeout",
        preserveActivityAt: true,
      });
      registry.unregister("sess_wrapper_stop", { status: "stopped" });
      assert.equal(
        catalog.getConversation("conv_wrapper_stop").last_activity_at,
        expectedLastActivity,
      );

      // Also verify expireStale preserves last_activity_at when idle stop was requested
      registry.register({
        sessionId: "sess_expire_after_idle_stop",
        conversationId: "conv_expire_after_idle_stop",
        agent: "codex",
        startedBy: "app-remote",
        pid: 61002,
        cwd: dir,
      });
      const expectedExpireActivity = catalog.getConversation("conv_expire_after_idle_stop").last_activity_at;
      clock += 72 * HOUR_MS;
      registry.enqueueCommand("sess_expire_after_idle_stop", {
        type: "session.stop",
        reason: "idle_timeout",
      });
      clock += 120_000; // exceed 90s STALE_AFTER_MS
      registry.expireStale();
      assert.equal(
        catalog.getConversation("conv_expire_after_idle_stop").last_activity_at,
        expectedExpireActivity,
      );

      // Verify daemon force-stop envelope maps cleanly to session_stopped + preserve_activity_at
      const envelope = buildRuntimeEventEnvelope({
        sessionId: "sess_force_1",
        agentType: "agy",
        eventType: "session.exited",
        event: {
          code: 0,
          signal: "SIGTERM",
          reason: "idle_timeout",
          preserveActivityAt: true,
        },
      });
      assert.ok(envelope);
      assert.equal(envelope.event_type, "session_terminated");
      assert.equal(envelope.status, "stopped");
      assert.equal(envelope.preserve_activity_at, true);
    } finally {
      catalog.close();
    }
  });
});

test("ExternalAgentRegistry rehydrate restores SQLite last_activity_at and survives wrapper reconnect", async () => {
  await withTempStateDir((dir) => {
    let clock = Date.parse("2026-08-01T00:00:00.000Z");
    const catalog = new AgentCatalog({ stateDir: dir, now: () => new Date(clock) });
    try {
      const reg1 = new ExternalAgentRegistry({ now: () => clock, catalog });
      reg1.register({
        sessionId: "sess_rehydrate_1",
        conversationId: "conv_rehydrate_1",
        agent: "claude",
        startedBy: "app-remote",
        pid: 62001,
        cwd: dir,
      });

      // Daemon restarts 48 hours later and wrapper reconnects
      clock += 48 * HOUR_MS;
      const reg2 = new ExternalAgentRegistry({ now: () => clock, catalog });
      reg2.register({
        sessionId: "sess_rehydrate_1",
        conversationId: "conv_rehydrate_1",
        agent: "claude",
        startedBy: "app-remote",
        pid: 62001,
        cwd: dir,
      });
      const [candidate] = reg2.lifecycleCandidates();
      assert.equal(candidate.managed, true);
      assert.equal(candidate.lastActivityAtMs, Date.parse("2026-08-01T00:00:00.000Z"));
    } finally {
      catalog.close();
    }
  });
});

test("Hardening: idle_timeout projection, re-register after stop, and 24h post-stop delete grace", async () => {
  await withTempStateDir(async (dir) => {
    let clock = Date.parse("2026-09-01T00:00:00.000Z");
    const catalog = new AgentCatalog({ stateDir: dir, now: () => new Date(clock) });
    const registry = new ExternalAgentRegistry({ now: () => clock, catalog });
    try {
      // 1. idle_timeout with signal=null still projects as stopped (never completed)
      const gracefulEnv = buildRuntimeEventEnvelope({
        sessionId: "sess_idle_null_sig",
        agentType: "claude",
        eventType: "session.exited",
        event: { code: 0, signal: null, reason: "idle_timeout", preserveActivityAt: true },
      });
      assert.equal(gracefulEnv.status, "stopped");
      assert.equal(gracefulEnv.current_step, "Stopped");
      assert.equal(gracefulEnv.summary, "Agent session stopped due to inactivity");
      assert.equal(gracefulEnv.detail, "reason=idle_timeout");
      assert.equal(gracefulEnv.preserve_activity_at, true);

      // 2. Re-registering a previously stopped sessionId resets lastActivityAtMs to now
      registry.register({
        sessionId: "sess_reuse_id",
        conversationId: "conv_reuse_id",
        agent: "claude",
        startedBy: "app-remote",
        pid: 63001,
        cwd: dir,
      });
      registry.enqueueCommand("sess_reuse_id", { type: "session.stop", reason: "idle_timeout" });
      registry.unregister("sess_reuse_id", { status: "stopped", preserveActivityAt: true });
      clock += 48 * HOUR_MS;
      registry.register({
        sessionId: "sess_reuse_id",
        conversationId: "conv_reuse_id",
        agent: "claude",
        startedBy: "app-remote",
        pid: 63002,
        cwd: dir,
      });
      const reused = registry.lifecycleCandidates().find((c) => c.sessionId === "sess_reuse_id");
      assert.equal(reused.lastActivityAtMs, clock);
      assert.equal(reused.idleStopRequestedAtMs, null);
      registry.unregister("sess_reuse_id", { status: "stopped" });

      // 3. Even when autoStop == autoDelete (72h / 72h), a just-stopped session gets 24h post-stop grace
      registry.register({
        sessionId: "sess_equal_policy",
        conversationId: "conv_equal_policy",
        agent: "codex",
        startedBy: "app-remote",
        pid: 63003,
        cwd: dir,
      });
      const sweeper = new SessionLifecycleSweeper({
        registry,
        catalog,
        now: () => clock,
        readConfigFn: () => ({
          agent: { lifecycle: { idleStopAfterHours: 72, idleDeleteAfterHours: 72 } },
        }),
        signalPidFn: () => true,
        isPidAliveFn: () => false,
        log: () => {},
      });
      clock += 73 * HOUR_MS;
      await sweeper.sweep({ bypassGrace: true }); // sends session.stop
      clock += 70_000;
      const forceRes = await sweeper.sweep({ bypassGrace: true });
      assert.equal(forceRes.forceStopped, 1);
      assert.equal(forceRes.deleted, 0);
      assert.ok(catalog.getConversation("conv_equal_policy"), "must survive same sweep");

      // Still protected 23h after stop
      clock += 23 * HOUR_MS;
      const beforeGrace = await sweeper.sweep({ bypassGrace: true });
      assert.equal(beforeGrace.deleted, 0);
      assert.ok(catalog.getConversation("conv_equal_policy"), "must survive during 24h post-stop grace");

      // Eligible once >24h have passed since stop
      clock += 2 * HOUR_MS;
      const afterGrace = await sweeper.sweep({ bypassGrace: true });
      assert.equal(afterGrace.deleted, 1);
      assert.equal(catalog.getConversation("conv_equal_policy"), null);
    } finally {
      catalog.close();
    }
  });
});
