import {
  completeManagedUpdateOnDaemonStart, performInProcessManagedRestartRollback, performInProcessManagedRestartUpdate,
} from "../src/update/coordinator.js";
// Stage 3 local API smoke. Spawns startLocalApi() in-process on an ephemeral
// port and exercises every route with real HTTP requests. Uses a hand-crafted
// SessionManager-shaped fake with spy executor/adapter so we can assert that
// write paths route through sessionManager.handleEvent() and NOT through any
// relay.

import assert from "node:assert/strict";
import { existsSync, statSync, mkdirSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "../src/daemon/sessionManager.js";
import { managedLayout, readActiveManagedVersion, writeActiveManagedState } from "../src/update/managedSlots.js";
import { acquireUpdateLock, isUpdateLockActive, readUpdateState, writeUpdateState } from "../src/update/state.js";
import { startLocalApi, projectSession } from "../src/local/localApi.js";
import { RuntimeTaskStore } from "../src/runtime/runtimeTaskStore.js";
import { addProvider, setCurrentProvider } from "../src/config/providers.js";
import { setRoute } from "../src/config/routes.js";
import { readConfig, writeConfig } from "../src/persistence/state.js";
import { ensureApiToken } from "../src/persistence/authToken.js";
import { LocalAuditStore } from "../src/persistence/localAuditStore.js";
import { AgentCatalog } from "../src/persistence/agentCatalog.js";
import { ProxyRequestStore } from "../src/persistence/proxyRequestStore.js";
import { saveApprovalPolicy } from "../src/runtime/approvalPolicyStore.js";
import { ExternalAgentRegistry } from "../src/local/externalAgentRegistry.js";
import { LocalAgentBridgeClient } from "../src/local/localAgentBridgeClient.js";
import { ExternalAgentRelayRouter } from "../src/daemon/externalAgentRelayRouter.js";
import { PendingInteractionRegistry } from "../src/runtime/pendingInteractionRegistry.js";
import { startClaudeHookServer } from "../src/adapters/claude/hookServer.js";

// Version comes from package.json so this test never needs a bump on release.
const CLI_VERSION = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
).version;

const home = mkdtempSync(join(tmpdir(), "originrouter-localapi-test-"));
process.env.ORIGINROUTER_HOME = home;

// Stage 6: ensure a token is on disk before booting the API. The auth gate
// refuses all writes when the file is missing (503 auth-not-initialized).
const TOKEN = ensureApiToken(home);
const AUTH = { Authorization: `Bearer ${TOKEN}` };

let serverHandle;
let agentCatalog;
let proxyRequestStore;
try {
  // ---------- Seed a config + spy sessionManager ----------

  let config = {};
  config = addProvider(config, {
    name: "minimax",
    type: "litellm",
    litellmProvider: "anthropic",
    baseUrl: "https://api.minimax.example/v1",
    apiKey: "sk-minimax-1234567890",
    models: [{ id: "MiniMax-M3", enabled: true, remoteEnabled: true }],
    smallFastModel: "MiniMax-M2.7",
  });
  config = addProvider(config, {
    name: "deepseek",
    type: "litellm",
    litellmProvider: "custom_openai",
    baseUrl: "https://api.deepseek.com/v1",
    apiKey: "sk-ds-1234567890",
    models: [{ id: "deepseek-chat", enabled: true, remoteEnabled: true }],
  });
  writeConfig(config);

  const spiedExecutor = {
    writeCalls: [],
    interruptCalls: 0,
    write(data) { this.writeCalls.push(data); },
    interrupt() { this.interruptCalls += 1; },
  };
  const spiedAdapter = {
    resolvePermissionCalls: [],
    resolvePermission(payload) { this.resolvePermissionCalls.push(payload); },
  };
  const sessionId = "test-session-1";
  let proxyStatus = {
    state: "not-installed",
    port: null,
    version: null,
    pid: null,
    currentProvider: null,
    mode: null,
    routesHash: null,
    aliases: null,
    note: "LiteLLM proxy control lands in Stage 4.",
  };
  const proxyRestartCalls = [];
  const proxyStartCalls = [];
  const remoteShareStartCalls = [];
  const modelProbeCalls = [];
  let remoteShareStatus = {
    state: "stopped",
    port: null,
    currentProviders: [],
    mode: "share",
  };
  const updateRoot = join(home, "managed-update-test");
  const layout = managedLayout(updateRoot);
  const previous = "0.7.0";
  mkdirSync(join(layout.slotPackageRoot(previous), "bin"), { recursive: true });
  writeFileSync(layout.slotPackageJsonPath(previous), JSON.stringify({ version: previous }));
  writeFileSync(layout.slotEntryPath(previous), "");
  writeActiveManagedState(updateRoot, { version: CLI_VERSION, previous_version: previous });
  let activeWork = true;
  let checkFailed = false;
  const launchedUpdates = [];
  const updateRelayResults = [];
  const updatesManager = new SessionManager({
    stateDir: home,
    relayClient: { send: async (...args) => updateRelayResults.push(args) },
    updatesInstallContextFn: () => ({ method: "managed", managed_root: updateRoot, command: "npm", writable: true }),
    updatesInspectActivityFn: async () => ({
      active: activeWork,
      reason: activeWork ? "active_managed_agent" : null,
      details: { managed_agents: activeWork ? [{}] : [], sessions: [], collaborations: [] },
    }),
    updatesCheckFn: async () => {
      if (checkFailed) throw new Error("registry unavailable");
      writeUpdateState(home, { latest_version: "9.1.0", latest_channel: readConfig().updates?.channel ?? "stable" });
    },
    updatesSpawnFn: (args) => { launchedUpdates.push(args); return { pid: process.pid }; },
  });
  const fakeSessionManager = {
    updatesStatus: updatesManager.updatesStatus.bind(updatesManager),
    updatesStatusWithActivity: updatesManager.updatesStatusWithActivity.bind(updatesManager),
    setUpdatesConfig: updatesManager.setUpdatesConfig.bind(updatesManager),
    runUpdatesAction: updatesManager.runUpdatesAction.bind(updatesManager),
    compatibility: {
      engine_version: "2.0.0",
      source: "builtin",
      bundle_id: "originrouter-builtin-compatibility",
      revision: 2,
      automatic_updates: true,
      patches: [],
      can_rollback: false,
      update_available: false,
      last_operation: null,
    },
    compatibilityStatus() { return this.compatibility; },
    async runCompatibilityAction(action, operationId) {
      this.compatibility = {
        ...this.compatibility,
        last_checked_at: "2026-07-31T00:00:00.000Z",
        last_operation: {
          id: operationId,
          action,
          state: "succeeded",
          message: "Compatibility patches are current.",
        },
      };
      return { ok: true, compatibility: this.compatibility };
    },
    async setCompatibilityPatchEnabled(patchId, enabled, operationId) {
      this.compatibility = {
        ...this.compatibility,
        patches: this.compatibility.patches.map((patch) => (
          patch.id === patchId ? { ...patch, enabled } : patch
        )),
        last_operation: {
          id: operationId,
          action: enabled ? "patch_enable" : "patch_disable",
          state: "succeeded",
          message: "",
        },
      };
      return { ok: true, compatibility: this.compatibility };
    },
    sessions: new Map([
      [sessionId, {
        id: sessionId,
        sessionId,
        agent: "claude",
        command: "claude",
        args: [],
        status: "running",
        cwd: "/tmp/proj",
        pid: 12345,
        executorKind: "pty",
        startedAt: new Date().toISOString(),
        executor: spiedExecutor,
        adapter: spiedAdapter,
        // Internal-only fields that MUST NOT leak:
        scanTimer: 12345, // sentinel — projectSession must strip this
        cleanedUp: false,
        _privateStuff: "secret",
      }],
    ]),
    handleEventCalls: [],
    // Mimic SessionManager.handleEvent()'s dispatch to executor/adapter so we
    // can assert the local API correctly walks the control path. The real
    // SessionManager does the same dispatch; this is a one-method copy.
    handleEvent(payload) {
      this.handleEventCalls.push(payload);
      const session = this.sessions.get(payload.sessionId);
      if (!session) return;
      if (payload.type === "terminal.input") session.executor.write(payload.data || "");
      else if (payload.type === "terminal.interrupt") session.executor.interrupt();
      else if (payload.type === "agent.permission.resolve") session.adapter.resolvePermission(payload);
    },
  };

  // ---------- Boot the server ----------

  let relayConnected = false;
  const liveCtx = {
    sessionManager: fakeSessionManager,
    configProvider: () => readConfig(),
    getProxyStatus: async () => proxyStatus,
    startProxy: async (args) => {
      proxyStartCalls.push(args);
      return { ok: true, state: "running", port: args.port, pid: 7786, mode: args.mode };
    },
    restartProxy: async (args) => {
      proxyRestartCalls.push(args);
      return { ok: true, state: "running", port: args.port, pid: 7788, mode: args.mode };
    },
    getRemoteShareProxyStatus: async () => remoteShareStatus,
    startRemoteShareProxy: async (args) => {
      remoteShareStartCalls.push(args);
      remoteShareStatus = {
        state: "running",
        port: args.port,
        currentProviders: args.providerNames,
        mode: "share",
      };
      return { ok: true, ...remoteShareStatus };
    },
    stopRemoteShareProxy: async () => ({ ok: true, state: "stopped" }),
    restartRemoteShareProxy: async (args) => ({ ok: true, ...args, state: "running" }),
    discoverProviderModels: async (provider) => ({
      models: [
        { id: `${provider.litellmProvider}-chat`, label: "Chat" },
        { id: `${provider.litellmProvider}-reasoner`, label: "Reasoner" },
      ],
      source: "https://models.example/v1/models",
      fetchedAt: "2026-07-25T00:00:00.000Z",
    }),
    probeProviderModel: async (provider, model) => {
      modelProbeCalls.push({ provider, model });
      if (model === "unavailable-model") throw new Error("model is unavailable");
      return { model, verified: true };
    },
    startedAt: new Date(Date.now() - 5000).toISOString(), // 5s uptime
    pid: 99999,
    version: "test-0.1.0",
    relayUrl: "https://app-server.easytransnote.com",
    deviceId: "local-dev",
    relayConnected: () => relayConnected,
  };
  agentCatalog = new AgentCatalog({ stateDir: home });
  liveCtx.agentCatalog = agentCatalog;
  proxyRequestStore = new ProxyRequestStore({
    stateDir: home,
    now: () => new Date("2026-07-26T12:00:00.000Z"),
  });
  for (let index = 0; index < 7; index += 1) {
    proxyRequestStore.record({
      requestId: `local-api-request-${index}`,
      routeName: index % 2 === 0 ? "claude.main" : "codex.main",
      model: index === 3 ? "searchable-model" : `model-${index}`,
      status: index % 3 === 0 ? "failed" : "success",
      createdAt: `2026-07-26T10:00:0${index}.000Z`,
    });
  }
  liveCtx.proxyRequestStore = proxyRequestStore;
  liveCtx.externalAgentRegistry = new ExternalAgentRegistry({ catalog: agentCatalog });
  liveCtx.runtimeTaskStore = new RuntimeTaskStore({ stateDir: home });
  const { ScheduledTaskStore } = await import("../src/runtime/scheduledTaskStore.js");
  const { ScheduledTaskScheduler } = await import("../src/runtime/scheduledTaskScheduler.js");
  const scheduledTaskStore = new ScheduledTaskStore({stateDir:home, now:() => Date.parse("2026-11-03T00:00:00Z")});
  liveCtx.scheduledTaskScheduler = new ScheduledTaskScheduler({store:scheduledTaskStore});
  const { RemoteEnvironmentService } = await import("../src/remoteEnvironment/remoteEnvironmentService.js");
  const sshSecrets = new Map();
  const sshService = new RemoteEnvironmentService({stateDir:home, vault:{
    put:async (key,value) => sshSecrets.set(key,value), get:async (key) => sshSecrets.get(key), remove:async (key) => sshSecrets.delete(key),
  }});
  liveCtx.remoteEnvironmentService = sshService;
  let runtimeTaskCardsChanged = 0;
  liveCtx.runtimeSupervisor = { onConfigUpdated: () => { runtimeTaskCardsChanged += 1; } };
  serverHandle = await startLocalApi(liveCtx, { port: 0 });
  // The server's liveCtx reads `ctx.localApiPort` lazily; we patch the bound
  // port onto the SAME ctx object we passed in.
  liveCtx.localApiPort = serverHandle.port;

  const base = `http://127.0.0.1:${serverHandle.port}`;

  // Stage 6+: pass `noAuth: true` on a request to skip the Authorization
  // header. Loopback and LAN requests now share the same deny-by-default gate;
  // E2EE bootstrap endpoints perform their own challenge authentication.
  async function getJson(path, { noAuth = false } = {}) {
    const headers = noAuth ? {} : { ...AUTH };
    const r = await fetch(`${base}${path}`, { headers });
    return { status: r.status, body: await r.json() };
  }
  async function postJson(path, body, { noAuth = false } = {}) {
    const r = await fetch(`${base}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(noAuth ? {} : AUTH) },
      body: JSON.stringify(body),
    });
    return { status: r.status, body: await r.json() };
  }
  async function putJson(path, body, { noAuth = false } = {}) {
    const r = await fetch(`${base}${path}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", ...(noAuth ? {} : AUTH) },
      body: JSON.stringify(body),
    });
    return { status: r.status, body: await r.json() };
  }
  async function deleteJson(path, { noAuth = false } = {}) {
    const r = await fetch(`${base}${path}`, {
      method: "DELETE",
      headers: noAuth ? {} : { ...AUTH },
    });
    return { status: r.status, body: await r.json() };
  }

  // ---------- Runtime tasks ----------
  {
    assert.equal((await getJson("/runtime-tasks", { noAuth: true })).status, 401);
    const initial = await getJson("/runtime-tasks");
    assert.equal(initial.status, 200);
    assert.equal(initial.body.revision, 0);
    assert.deepEqual(initial.body.cards, []);
    assert.equal(initial.body.enabled, true);
    const card = {
      id: "rt_local", name: "异常自动继续", checkpoints: ["abnormal_stop"],
      judge: { kind: "builtin", rule: "retryable_error" },
      action: { kind: "send", message: "继续" },
    };
    const saved = await putJson("/runtime-tasks", { baseRevision: 0, cards: [card] });
    assert.equal(saved.status, 200);
    assert.equal(saved.body.revision, 1);
    assert.equal(runtimeTaskCardsChanged, 1);
    const stale = await putJson("/runtime-tasks", { baseRevision: 0, cards: [] });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.reason, "runtime_tasks_conflict");
    const invalid = await putJson("/runtime-tasks", { baseRevision: 1, cards: [{ ...card, checkpoints: ["idle"] }] });
    assert.equal(invalid.status, 400);
    assert.equal(runtimeTaskCardsChanged, 1, "refused writes do not re-arm the supervisor");
    const paused = await putJson("/runtime-tasks", {
      baseRevision: saved.body.revision, enabled: false, cards: saved.body.cards,
    });
    assert.equal(paused.status, 200);
    assert.equal(paused.body.revision, 2);
    assert.equal(paused.body.enabled, false);
    assert.deepEqual(paused.body.cards, saved.body.cards);
    for (const enabled of ["false", 0, null]) {
      const rejected = await putJson("/runtime-tasks", {
        baseRevision: 2, enabled, cards: paused.body.cards,
      });
      assert.equal(rejected.status, 400);
      assert.equal(rejected.body.reason, "invalid_runtime_task");
    }
    const legacyWrite = await putJson("/runtime-tasks", {
      baseRevision: 2, cards: paused.body.cards.map((card) => ({ ...card, enabled: false })),
    });
    assert.equal(legacyWrite.body.revision, 3);
    assert.equal(legacyWrite.body.enabled, false);
    assert.equal(legacyWrite.body.cards[0].enabled, false);
    assert.equal((await getJson("/runtime-tasks")).body.enabled, false);
    const persisted = new RuntimeTaskStore({ stateDir: home }).snapshot();
    assert.equal(persisted.enabled, false);
    assert.equal(persisted.revision, legacyWrite.body.revision);
    assert.deepEqual(persisted.cards, legacyWrite.body.cards);
    assert.equal(runtimeTaskCardsChanged, 3);
    const log = await getJson("/runtime-tasks/log?limit=5");
    assert.equal(log.status, 200);
    assert.deepEqual(log.body.entries, []);
    assert.equal((await putJson("/runtime-tasks/log", {})).status, 405);
  }

  // Scheduled tasks use the same authenticated local control boundary.
  {
    assert.equal((await postJson("/scheduled-tasks", {action:"list"}, {noAuth:true})).status, 401);
    const task = {id:"st_local",name:"Scheduled",schedule:{kind:"once",at:"2026-11-03T01:00:00Z"},
      launch:{agentType:"claude",workspaceId:"workspace-a",initialMessage:"test",permissionProfile:"manual"}};
    const saved = await postJson("/scheduled-tasks", {action:"save",body:{baseRevision:0,task}});
    assert.equal(saved.status, 200);
    assert.equal(saved.body.task.revision, 1);
    const list = await postJson("/scheduled-tasks", {action:"list"});
    assert.equal(list.body.tasks[0].id, "st_local");
    const stale = await postJson("/scheduled-tasks", {action:"save",body:{baseRevision:0,task}});
    assert.equal(stale.status, 409);
    assert.equal(stale.body.reason, "scheduled_task_conflict");
    scheduledTaskStore.close();
  }

  {
    const fingerprint = `SHA256:${"A".repeat(43)}`;
    const target = {id:"ssh_local",name:"Host",host:"example.test",username:"alice",hostFingerprint:fingerprint};
    assert.equal((await postJson("/remote-environments", {action:"list"}, {noAuth:true})).status, 401);
    const saved = await postJson("/remote-environments", {action:"save",body:{target,confirmedFingerprint:fingerprint,
      credential:{kind:"password",password:"local-api-secret"}}});
    assert.equal(saved.status,200);
    assert.equal(saved.body.target.id,"ssh_local");
    const list = await postJson("/remote-environments", {action:"list"});
    assert.equal(list.body.targets[0].id,"ssh_local");
    assert.equal(JSON.stringify(list.body).includes("local-api-secret"),false);
    const lan = Object.values(networkInterfaces()).flat().find((item) => item?.family === "IPv4" && !item.internal)?.address;
    if (lan && serverHandle.bindAddress === "0.0.0.0") {
      const response = await fetch(`http://${lan}:${serverHandle.port}/remote-environments`, {
        method:"POST", headers:{...AUTH,"Content-Type":"application/json"}, body:JSON.stringify({action:"list"}),
      });
      assert.equal(response.status,403);
      assert.equal((await response.json()).reason,"remote_env_e2ee_required");
      const authzResp = await fetch(`http://${lan}:${serverHandle.port}/agent/catalog/workspaces/authorize`, {
        method:"POST", headers:{...AUTH,"Content-Type":"application/json"}, body:JSON.stringify({path:home}),
      });
      assert.equal(authzResp.status,403);
      assert.equal((await authzResp.json()).reason,"workspace_authorization_loopback_required");
    }
    sshService.close();
  }

  // ============================================================
  // Read endpoints
  // ============================================================

  // ---------- CLI-only Collaboration Coordinator ----------
  {
    const created = await postJson("/collaboration/local/runs", {
      objective: "Plan, implement, and verify export support.",
      agents: {
        lead: {
          runtime: "codex",
          device_id: "local-dev",
          responsibilities: ["research", "review_plan", "verify_result"],
        },
        worker: {
          runtime: "claude",
          device_id: "local-dev",
          responsibilities: ["propose_plan", "implement", "rework"],
        },
      },
    });
    assert.equal(created.status, 200);
    assert.equal(created.body.run.state, "created");
    const runId = created.body.run.run_id;
    const started = await postJson(`/collaboration/local/runs/${runId}/start`, {});
    assert.equal(started.body.run.state, "researching");
    const planning = await postJson(`/collaboration/local/runs/${runId}/begin-planning`, {});
    assert.equal(planning.body.run.state, "planning");
    const detail = await getJson(`/collaboration/local/runs/${runId}`);
    assert.equal(detail.body.run.agents.worker.runtime, "claude");
  }

  // ---------- GET /local/status ----------
  {
    const { status, body } = await getJson("/local/status");
    assert.equal(status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.daemon.port, serverHandle.port, "daemon.port should be the bound port");
    assert.equal(body.daemon.pid, 99999);
    assert.equal(body.daemon.deviceId, "local-dev");
    assert.equal(body.daemon.version, "test-0.1.0");
    assert.equal(body.daemon.bindAddress, "0.0.0.0");
    assert.equal(body.daemon.authMode, "bearer");
    assert.equal(body.daemon.lanEnabled, true);
    // The bind is the wildcard, the URL a local client dials is not. This
    // handler used to format `baseUrl` straight from the bind address, which
    // was invisible while the default was loopback and reported
    // `http://0.0.0.0:<port>` the moment it was not.
    assert.equal(body.daemon.baseUrl, `http://127.0.0.1:${serverHandle.port}`);
    assert.ok(body.daemon.uptimeSeconds >= 4, "uptime should reflect the seeded 5s start");
    assert.equal(body.relay.url, "https://app-server.easytransnote.com");
    assert.equal(body.relay.connected, false);
    assert.equal(body.proxy.state, "not-installed");
    assert.equal(body.proxy.port, null);
    assert.match(body.proxy.note, /LiteLLM/);
    assert.deepEqual(body.remoteShare.catalog, []);
    assert.equal(body.compatibility.revision, 2);
    assert.equal(body.compatibility.automatic_updates, true);
    assert.equal(body.updates.current_version, CLI_VERSION);
    assert.equal(body.updates.mode, "manual");
  }

  // ---------- CLI update status ----------
  {
    const { status, body } = await getJson("/updates/status");
    assert.equal(status, 200);
    assert.equal(body.current_version, CLI_VERSION);
    assert.equal(body.mode, "manual");
    assert.equal(body.active_blockers.managed_agents, 1);
    assert.equal((await putJson("/updates/config", { channel: "nightly" })).status, 400);
    assert.equal((await putJson("/updates/config", { mode: "manual" }, { noAuth: true })).status, 401);
    const configured = await putJson("/updates/config", { mode: "prompt", channel: "beta" });
    assert.equal(configured.status, 200);
    assert.deepEqual(readConfig().updates, { mode: "manual", channel: "beta" });
    const checked = await postJson("/updates/check", { operation_id: "check-update-test" });
    assert.equal(checked.status, 200);
    assert.equal(checked.body.updates.latest_version, "9.1.0");
    assert.equal(checked.body.updates.last_operation.state, "succeeded");
    const staging = acquireUpdateLock(home, { phase: "staging", targetVersion: "9.1.0" });
    try {
      const checkedWhileStaging = await postJson("/updates/check", {});
      assert.equal(checkedWhileStaging.status, 200);
      assert.equal(checkedWhileStaging.body.updates.state, "staging");
      assert.equal(checkedWhileStaging.body.updates.latest_version, "9.1.0");
    } finally {
      staging.release();
    }
    checkFailed = true;
    const failedCheck = await postJson("/updates/check", {});
    assert.equal(failedCheck.status, 409);
    assert.equal(failedCheck.body.updates.last_operation.state, "failed");
    checkFailed = false;

    for (const action of ["install", "rollback"]) {
      const blocked = await postJson(`/updates/${action}`, { force: false });
      assert.equal(blocked.status, 409);
      assert.equal(blocked.body.reason, "active_work_present");
      assert.equal(blocked.body.active_blockers.managed_agents, 1);
      const accepted = await postJson(`/updates/${action}`, { force: true, operation_id: `test-${action}` });
      assert.equal(accepted.status, 202);
      assert.equal(accepted.body.accepted, true);
      assert.equal(accepted.body.operation_id, `test-${action}`);
      assert.deepEqual(launchedUpdates.at(-1), [`__run-remote-${action}`, "--force", "--operation-id", `test-${action}`]);
      assert.equal(readUpdateState(home).last_operation.state, "running");
      const duplicate = await postJson(`/updates/${action}`, { force: true, operation_id: `test-${action}` });
      assert.equal(duplicate.status, 202);
      writeUpdateState(home, { last_operation: null });
    }
    assert.equal(launchedUpdates.length, 2);
    const relayResult = await updatesManager.handleLocalControlEventWithResult({
      type: "local_control.updates.install", operation_id: "relay-install",
    });
    assert.equal(relayResult.reason, "active_work_present");
    assert.equal(updateRelayResults.at(-1)[1].http_status, 409);
    activeWork = false;
    assert.equal((await updatesManager.handleLocalControlEventWithResult({
      type: "local_control.updates.rollback", operation_id: "relay-rollback",
    })).http_status, 202);
    assert.equal(updateRelayResults.at(-1)[1].accepted, true);
    writeUpdateState(home, { last_operation: null });
    await putJson("/updates/config", { channel: "stable" });
  }

  {
    const next = "9.1.0";
    for (const version of [CLI_VERSION, next]) {
      mkdirSync(join(layout.slotPackageRoot(version), "bin"), { recursive: true });
      writeFileSync(layout.slotPackageJsonPath(version), JSON.stringify({ version }));
      writeFileSync(layout.slotEntryPath(version), "");
    }
    writeUpdateState(home, {
      installed_version: CLI_VERSION,
      last_operation: { id: "pre-switch", action: "install", state: "running" },
    });
    assert.equal(await completeManagedUpdateOnDaemonStart({ stateDir: home }), false);
    assert.equal(readUpdateState(home).last_operation.state, "running");
    writeUpdateState(home, { last_operation: null });
    const pendingPath = join(home, "update-pending-reopen.json");
    const stopped = { stopped_agents: [{ session_id: "agent-1", reopenable: true }] };
    const stoppedGate = Promise.withResolvers();
    const restartGate = Promise.withResolvers();
    const startRecovery = [];
    let supervised = true;
    let restartCalls = 0;
    updatesManager.requestDaemonRestartForUpdate = () => {
      restartCalls++;
      restartGate.resolve({ unlocked: !isUpdateLockActive(home), active: readActiveManagedVersion(updateRoot) });
    };
    updatesManager.updatesSpawnFn = () => assert.fail("managed daemon should not spawn an updater");
    updatesManager.updatesManagedInstallFn = (options) => performInProcessManagedRestartUpdate({
      ...options,
      isSupervisedDaemonProcessFn: () => supervised,
      inspectActivityFn: async () => ({ active: true, reason: "active_managed_agent" }),
      forceStopActivityFn: () => stoppedGate.promise,
      smokeTestFn: () => ({ ok: true }),
      integrityCheckFn: () => ({ ok: true }),
      spawnFn: () => assert.fail("a verified slot should be reused without spawning an installer"),
    });
    const accepted = await postJson("/updates/install", { force: true, operation_id: "in-process-install" });
    assert.equal(accepted.status, 202);
    assert.equal(accepted.body.updates.last_operation.state, "running");
    assert.equal(readActiveManagedVersion(updateRoot), CLI_VERSION);
    assert.equal(restartCalls, 0);
    stoppedGate.resolve(stopped);
    const handoff = await Promise.race([
      restartGate.promise,
      new Promise((_, reject) => setTimeout(() => reject(new Error("Managed restart did not occur")), 1_000).unref()),
    ]);
    assert.deepEqual(handoff, { unlocked: true, active: next });
    const pending = JSON.parse(readFileSync(pendingPath, "utf8"));
    assert.equal(pending.operation_id, "in-process-install");
    assert.equal(pending.target_version, next);
    assert.deepEqual(pending.stopped, stopped);
    if (process.platform !== "win32") assert.equal(statSync(pendingPath).mode & 0o777, 0o600);
    assert.equal(readUpdateState(home).last_operation.state, "running");
    assert.equal(await completeManagedUpdateOnDaemonStart({
      stateDir: home, runningVersion: next,
      reopenActivityFn: async (details) => startRecovery.push(details),
    }), true);
    assert.equal(readUpdateState(home).last_operation.state, "succeeded");
    assert.equal(existsSync(pendingPath), false);
    assert.deepEqual(startRecovery, [{ stateDir: home, stopped, expectNewDaemon: false }]);
    assert.equal(await completeManagedUpdateOnDaemonStart({
      stateDir: home, runningVersion: next, reopenActivityFn: () => assert.fail("handoff was already consumed"),
    }), false);

    const rollbackDone = Promise.withResolvers();
    supervised = false;
    updatesManager.updatesManagedRollbackFn = async (options) => {
      try {
        rollbackDone.resolve(await performInProcessManagedRestartRollback({
          ...options, currentVersion: next, isSupervisedDaemonProcessFn: () => supervised,
        }));
      } catch (error) {
        rollbackDone.reject(error);
        throw error;
      }
    };
    const rollback = await postJson("/updates/rollback", { operation_id: "foreground-rollback" });
    assert.equal(rollback.status, 202);
    assert.equal((await rollbackDone.promise).rolled_back, true);
    assert.equal(restartCalls, 1);
    assert.equal(readActiveManagedVersion(updateRoot), CLI_VERSION);
    const result = readUpdateState(home);
    assert.equal(result.restart_required, true);
    assert.equal(result.last_operation.state, "succeeded");
    assert.match(result.last_operation.message, /Restart the manually started daemon/);
  }

  // Update status can be read before a session manager is attached.
  {
    const standalone = await startLocalApi({ stateDir: home }, { port: 0 });
    try {
      const endpoint = `http://127.0.0.1:${standalone.port}`;
      const status = await fetch(`${endpoint}/updates/status`, { headers: AUTH });
      assert.equal(status.status, 200);
      await status.json();
      for (const [method, action] of [["PUT", "config"], ["POST", "check"], ["POST", "install"], ["POST", "rollback"]]) {
        const response = await fetch(`${endpoint}/updates/${action}`, { method, headers: AUTH });
        assert.equal(response.status, 503);
        assert.equal((await response.json()).error, "update control unavailable");
      }
    } finally {
      await standalone.close();
    }
  }

  // ---------- Compatibility status and synchronous local action ----------
  {
    const current = await getJson("/compatibility");
    assert.equal(current.status, 200);
    assert.equal(current.body.compatibility.bundle_id, "originrouter-builtin-compatibility");
    const updated = await postJson("/compatibility/check", { operation_id: "compat-local-test" });
    assert.equal(updated.status, 200);
    assert.equal(updated.body.compatibility.last_operation.id, "compat-local-test");
    assert.equal(updated.body.compatibility.last_operation.state, "succeeded");
    fakeSessionManager.compatibility.patches = [{
      id: "responses.non-openai.agent-compatibility",
      enabled: true,
    }];
    const toggled = await fetch(
      `${base}/compatibility/patches/responses.non-openai.agent-compatibility`,
      {
        method: "PATCH",
        headers: { ...AUTH, "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: false, operation_id: "compat-toggle-test" }),
      },
    );
    const toggledBody = await toggled.json();
    assert.equal(toggled.status, 200);
    assert.equal(toggledBody.compatibility.patches[0].enabled, false);
    assert.equal(toggledBody.compatibility.last_operation.id, "compat-toggle-test");
  }

  // ---------- POST /remote-share/start ----------
  {
    const { status, body } = await postJson("/remote-share/start", {
      providers: ["minimax", "deepseek"],
      port: 40124,
      e2eePolicy: "required",
    });
    assert.equal(status, 200);
    assert.equal(body.ok, true);
    assert.deepEqual(remoteShareStartCalls.at(-1), {
      providerNames: ["minimax", "deepseek"],
      port: 40124,
    });
    assert.deepEqual(body.catalog.map((item) => item.provider), [
      "minimax/MiniMax-M3",
      "deepseek/deepseek-chat",
    ]);
    assert.equal(body.e2eePolicy, "required");
  }

  // ---------- GET /remote-share/status ----------
  {
    const { status, body } = await getJson("/remote-share/status");
    assert.equal(status, 200);
    assert.equal(body.state, "running");
    assert.equal(body.enabled, true);
    assert.deepEqual(body.providers, ["minimax", "deepseek"]);
    assert.deepEqual(body.catalog.map((item) => item.provider), [
      "minimax/MiniMax-M3",
      "deepseek/deepseek-chat",
    ]);
    assert.equal(body.e2eePolicy, "required");
    const { ok, ...sharedStatus } = body;
    assert.equal(ok, true);
    const localStatus = await getJson("/local/status");
    assert.equal(localStatus.status, 200);
    assert.deepEqual(localStatus.body.remoteShare, sharedStatus);
  }

  // ---------- POST /proxy/restart ----------
  {
    const start = await postJson("/proxy/start", { port: 43123 });
    assert.equal(start.status, 200);
    assert.equal(start.body.ok, true);
    assert.deepEqual(proxyStartCalls.at(-1), { mode: "route", port: 43123 });

    proxyStatus = {
      state: "running",
      port: 43123,
      version: "1.83.0",
      pid: 7787,
      currentProvider: null,
      mode: "route",
      routesHash: "abc",
      aliases: null,
    };
    const { status, body } = await postJson("/proxy/restart", {});
    assert.equal(status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.port, 43123);
    assert.deepEqual(proxyRestartCalls.at(-1), { mode: "route", port: 43123 });
    proxyStatus = {
      state: "not-installed",
      port: null,
      version: null,
      pid: null,
      currentProvider: null,
      mode: null,
      routesHash: null,
      aliases: null,
      note: "LiteLLM proxy control lands in Stage 4.",
    };
  }

  // ---------- GET /providers ----------
  {
    const { status, body } = await getJson("/providers");
    assert.equal(status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.providers.length, 2);
    const names = body.providers.map((p) => p.name).sort();
    assert.deepEqual(names, ["deepseek", "minimax"]);
    // apiKey is masked — never raw.
    for (const p of body.providers) {
      assert.ok(!p.apiKey.includes("1234567890"), `apiKey for ${p.name} should be masked`);
    }
  }

  // ---------- Approval Policy capabilities, simulation, and rollback ----------
  {
    const capabilities = await getJson("/approval-policies/capabilities");
    assert.equal(capabilities.status, 200);
    assert.deepEqual(capabilities.body.capabilities.versions, [1, 2]);
    assert.equal(capabilities.body.capabilities.latest_version, 2);
    assert.match(capabilities.body.capabilities.registry_hash, /^[a-f0-9]{64}$/);

    const policy = {
      version: 2,
      id: "api-policy",
      defaults: { unmatched: "ask", parse_error: "ask", unknown: "ask" },
      rules: [{ id: "allow-read", effect: "allow", actions: ["fs.read"] }],
    };
    const validation = await postJson("/approval-policies/validate", { policy });
    assert.equal(validation.status, 200);
    assert.equal(validation.body.valid, true);
    const simulation = await postJson("/approval-policies/simulate", {
      policy,
      workspace: home,
      request: {
        kind: "permission",
        provider: "claude",
        runtime: "claude-sdk",
        source: "hook",
        payload: { tool: "Read", tool_input: { file_path: "README.md" } },
        containsSecret: false,
      },
    });
    assert.equal(simulation.status, 200);
    assert.equal(simulation.body.effect, "allow");

    const first = saveApprovalPolicy(policy, { stateDir: home });
    const second = saveApprovalPolicy({
      ...policy,
      rules: [{ id: "deny-read", effect: "deny", actions: ["fs.read"] }],
    }, { stateDir: home, expectedRevision: first.revision });
    const revisions = await getJson("/approval-policies/api-policy/revisions");
    assert.equal(revisions.status, 200);
    assert.ok(revisions.body.revisions.some((item) => item.revision === first.revision));
    const rollback = await postJson("/approval-policies/api-policy/rollback", {
      revision: first.revision,
      expected_revision: second.revision,
    });
    assert.equal(rollback.status, 200);
    assert.equal(rollback.body.policy.revision, first.revision);
  }

  // ---------- GET /providers/:name ----------
  {
    const { status, body } = await getJson("/providers/minimax");
    assert.equal(status, 200);
    assert.equal(body.provider.name, "minimax");
    // Stage 9.0: persisted type is "proxy", engine is "litellm". The
    // API projects the legacy "litellm" wire type for backward compat
    // with existing API consumers.
    assert.equal(body.provider.type, "proxy");
    assert.equal(body.provider.engine, "litellm");
    assert.equal(body.provider.litellmProvider, "anthropic");
  }
  {
    const { status, body } = await getJson("/providers/ghost");
    assert.equal(status, 404);
    assert.equal(body.ok, false);
    assert.match(body.error, /unknown provider 'ghost'/);
  }
  {
    // Format-illegal names fall through to 404 (not 400). showProvider is the
    // single source of truth for "exists vs not".
    const { status, body } = await getJson("/providers/has%2Fslash");
    assert.equal(status, 404);
  }

  // ---------- POST /providers/use ----------
  {
    // Provider Use writes the primary slot only. The four auxiliary families
    // stay unset, which is exactly "inherit the primary model".
    const { status, body } = await postJson("/providers/use", { name: "minimax", agent: "claude" });
    assert.equal(status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.setProvider, "minimax");
    assert.equal(body.setAgent, "claude");
    assert.equal(body.routes.claude.main.provider, "minimax");
    assert.equal(body.routes.claude.main.model,    "MiniMax-M3");
    for (const slot of ["opus", "sonnet", "haiku", "fable"]) {
      assert.equal(body.routes.claude[slot], null, slot);
    }
    // The response carries proxy state (no proxy in this fixture).
    assert.equal(body.proxy.state, "not-installed");
  }
  {
    // Switching Provider rewrites the primary slot.
    const { status, body } = await postJson("/providers/use", { name: "deepseek", agent: "claude" });
    assert.equal(status, 200);
    assert.equal(body.routes.claude.main.provider, "deepseek");
    for (const slot of ["opus", "sonnet", "haiku", "fable"]) {
      assert.equal(body.routes.claude[slot], null, slot);
    }
  }

  // ---------- PUT /routes/claude is atomic and enforces one Provider ----------
  {
    const valid = await putJson("/routes/claude", {
      main: { provider: "deepseek", model: "deepseek-chat" },
      opus: { provider: "deepseek", model: "deepseek-chat" },
      sonnet: null,
      haiku: null,
      fable: null,
    });
    assert.equal(valid.status, 200);
    assert.equal(valid.body.routes.claude.main.provider, "deepseek");
    assert.equal(valid.body.routes.claude.opus.provider, "deepseek");
    assert.equal(valid.body.routes.claude.sonnet, null);

    const mixed = await putJson("/routes/claude", {
      main: { provider: "deepseek", model: "deepseek-chat" },
      opus: { provider: "minimax", model: "MiniMax-M3" },
    });
    assert.equal(mixed.status, 400);
    assert.match(mixed.body.error, /must use the same provider/);

    // `small` is no longer a Claude slot: an un-upgraded client must get a
    // diagnosable error rather than a silent no-op.
    const legacySmall = await putJson("/routes/claude", {
      main: { provider: "deepseek", model: "deepseek-chat" },
      small: { provider: "deepseek", model: "deepseek-chat" },
    });
    assert.equal(legacySmall.status, 400);
    assert.match(legacySmall.body.error, /unknown route slot 'small'/);

    const inherited = await putJson("/routes/claude", {
      main: null,
      sonnet: null,
      haiku: null,
      opus: null,
      fable: null,
    });
    assert.equal(inherited.status, 200);
    assert.equal(inherited.body.routes.claude.main, null);
    assert.equal(inherited.body.routes.claude.haiku, null);
  }
  {
    // Stage 7.8+: Claude "current" markers in the browser must be derived
    // from routes.claude, not the legacy currentProvider.claude field.
    const restored = await putJson("/routes/claude", {
      main: { provider: "deepseek", model: "deepseek-chat" },
      opus: { provider: "deepseek", model: "deepseek-chat" },
    });
    assert.equal(restored.status, 200);
    writeConfig(setCurrentProvider(readConfig(), "claude", "minimax"));
    const { status, body } = await getJson("/providers");
    assert.equal(status, 200);
    const byName = Object.fromEntries(body.providers.map((p) => [p.name, p]));
    assert.equal(byName.deepseek.current.claude, "deepseek");
    assert.equal(byName.minimax.current.claude, null);
  }
  {
    // Missing agent -> 400
    const { status, body } = await postJson("/providers/use", { name: "minimax" });
    assert.equal(status, 400);
    assert.match(body.error, /agent must be/);
  }
  {
    // Bad agent value -> 400
    const { status, body } = await postJson("/providers/use", { name: "minimax", agent: "cursor" });
    assert.equal(status, 400);
  }
  {
    const { status, body } = await getJson("/routes", { noAuth: true });
    assert.equal(status, 401);
    assert.equal(body.ok, false);
  }
  {
    const { status, body } = await getJson("/routes");
    assert.equal(status, 200);
    assert.equal(body.routes.claude.main.provider, "deepseek");
  }
  {
    // Unknown provider -> 404
    const { status, body } = await postJson("/providers/use", { name: "ghost", agent: "claude" });
    assert.equal(status, 404);
  }
  {
    // Stage 8.0: codex is route-mode only. POST /providers/use { agent: "codex" }
    // writes routes.codex.main and projects it under routes.codex.
    const { status, body } = await postJson("/providers/use", { name: "deepseek", agent: "codex" });
    assert.equal(status, 200);
    assert.equal(body.routes.codex.main.provider, "deepseek");
    assert.equal(body.routes.codex.main.model, "deepseek-chat");
    assert.equal(body.setAgent, "codex");
  }
  {
    // GET /routes response shape: nested per-agent routes and aliases.
    const { status, body } = await getJson("/routes");
    assert.equal(status, 200);
    assert.equal(body.routes.claude.main.provider, "deepseek");
    assert.equal(body.routes.codex.main.provider, "deepseek");
    assert.equal(body.aliases.main, undefined);
    assert.equal(body.aliases.opus, undefined);
    assert.equal(body.aliases.codex.main, "originrouter-codex-model");
    assert.equal(body.aliases.claude.main, "originrouter-claude-model");
  }
  {
    // GET /routes/codex shows only the Codex slot.
    const { status, body } = await getJson("/routes/codex");
    assert.equal(status, 200);
    assert.equal(body.agent, "codex");
    assert.equal(body.routes.main.provider, "deepseek");
    // Codex has exactly one slot; the response shape is { main }.
    assert.equal(body.routes.small, undefined);
    assert.equal(body.routes.opus, undefined);
  }
  {
    // POST /routes/codex/main works.
    const { status, body } = await postJson("/routes/codex/main",
      { provider: "deepseek", model: "deepseek-chat" });
    assert.equal(status, 200);
    assert.equal(body.routes.codex.main.provider, "deepseek");
  }
  {
    // POST /routes/codex/small is a hard error.
    const { status, body } = await postJson("/routes/codex/small",
      { provider: "deepseek", model: "x" });
    assert.equal(status, 400);
    assert.match(body.error || "", /unknown route slot 'small' for agent 'codex'/);
  }
  {
    // DELETE /routes/codex/main works.
    const r = await fetch(`${base}/routes/codex/main`, {
      method: "DELETE", headers: AUTH,
    });
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.equal(body.routes.codex.main, null, "codex main cleared");
  }
  {
    // Re-set for the delete-cleanup test below.
    const { status } = await postJson("/routes/codex/main",
      { provider: "deepseek", model: "deepseek-chat" });
    assert.equal(status, 200);
  }

  // ============================================================
  // Stage 5: provider CRUD
  // ============================================================

  // ---------- POST /providers (add) ----------
  {
    // Success: response has masked apiKey; the raw key is persisted to disk.
    // Stage 7.6: type=litellm, litellmProvider=anthropic. The legacy
    // type=anthropic is rejected on add.
    const { status, body } = await postJson("/providers", {
      name: "newhire",
      type: "litellm",
      litellmProvider: "anthropic",
      baseUrl: "https://api.newhire.example/v1",
      apiKey: "sk-newhire-1234567890",
      model: "newhire-model",
    });
    assert.equal(status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.provider.name, "newhire");
    assert.ok(!body.provider.apiKey.includes("1234567890"), "apiKey must be masked in response");
    assert.match(body.provider.apiKey, /sk-n/);
    const cfg = readConfig();
    assert.equal(cfg.providers.newhire.apiKey, "sk-newhire-1234567890", "raw key must persist on disk");
    // Stage 9.0: persisted on disk is type=proxy, engine=litellm.
    assert.equal(cfg.providers.newhire.type, "proxy");
    assert.equal(cfg.providers.newhire.engine, "litellm");
    assert.equal(cfg.providers.newhire.litellmProvider, "anthropic");
  }
  {
    // Duplicate name -> 409 (validation runs before duplicate check in
    // the addProvider path; here we use a valid type=litellm).
    const { status, body } = await postJson("/providers", {
      name: "newhire", type: "litellm", litellmProvider: "anthropic",
      baseUrl: "https://x", apiKey: "sk-x", model: "m",
    });
    assert.equal(status, 409);
    assert.match(body.error, /already exists/);
  }
  {
    // Stage 7.6: missing type defaults to "litellm". The error then is
    // "litellm requires litellmProvider" (no litellmProvider on the body).
    const { status, body } = await postJson("/providers", {
      name: "noname", baseUrl: "https://x", apiKey: "sk-x", model: "m",
    });
    assert.equal(status, 400);
    assert.match(body.error, /requires litellmProvider/);
  }
  {
    // Invalid type -> 400.
    const { status, body } = await postJson("/providers", {
      name: "badtype", type: "gpt",
      baseUrl: "https://x", apiKey: "sk-x", model: "m",
    });
    assert.equal(status, 400);
    assert.match(body.error, /invalid type/);
  }
  {
    // Stage 7.7: apiKey is runtimeRequired (not required) so save now
    // succeeds; doctor warns about runtime need.
    const { status, body } = await postJson("/providers", {
      name: "nokey", type: "litellm", litellmProvider: "anthropic",
      baseUrl: "https://x", model: "m",
    });
    assert.equal(status, 200, `unexpected: ${JSON.stringify(body)}`);
    assert.ok(body.provider, "expected provider in response");
  }
  {
    // openai-compatible on add is rejected outright (Stage 7 migration).
    const { status, body } = await postJson("/providers", {
      name: "ocbad", type: "openai-compatible", baseUrl: "https://x",
      apiKey: "sk-x", model: "m",
    });
    assert.equal(status, 400);
    assert.match(body.error, /openai-compatible.*no longer supported/);
  }
  {
    // Stage 7.6: litellm/anthropic accepts any baseUrl shape; the
    // legacy direct anthropic validation no longer applies. The baseUrl
    // is opaque to OriginRouter (LiteLLM validates it).
    const { status, body } = await postJson("/providers", {
      name: "badurl", type: "litellm", litellmProvider: "anthropic",
      baseUrl: "not-a-url", apiKey: "sk-x", model: "m",
    });
    assert.equal(status, 200);
    assert.equal(body.provider.baseUrl, "not-a-url");
  }

  // ---------- PUT /providers/:name (update) ----------
  {
    // Successful update of baseUrl + model, no apiKey in body -> existing key preserved.
    // Stage 7.6: type=litellm/litellmProvider=anthropic.
    const { status, body } = await putJson("/providers/minimax", {
      type: "litellm",
      litellmProvider: "anthropic",
      baseUrl: "https://api.minimax.example/v2",
      model: "MiniMax-M3.1",
    });
    assert.equal(status, 200);
    assert.equal(body.provider.baseUrl, "https://api.minimax.example/v2");
    assert.equal(body.provider.model, null);
    assert.equal(body.provider.models[0].id, "MiniMax-M3.1");
    const cfg = readConfig();
    assert.equal(cfg.providers.minimax.apiKey, "sk-minimax-1234567890", "absent apiKey must keep current");
    assert.equal(cfg.providers.minimax.baseUrl, "https://api.minimax.example/v2");
  }
  {
    // Empty-string apiKey -> keep current (Stage 5 rule).
    const { status } = await putJson("/providers/minimax", {
      type: "litellm", litellmProvider: "anthropic",
      baseUrl: "https://x", model: "m", apiKey: "",
    });
    assert.equal(status, 200);
    const cfg = readConfig();
    assert.equal(cfg.providers.minimax.apiKey, "sk-minimax-1234567890", "empty apiKey must keep current");
  }
  {
    // Non-empty apiKey -> rotated on disk.
    const { status } = await putJson("/providers/minimax", {
      type: "litellm", litellmProvider: "anthropic",
      baseUrl: "https://x", model: "m", apiKey: "sk-rotated-9999",
    });
    assert.equal(status, 200);
    const cfg = readConfig();
    assert.equal(cfg.providers.minimax.apiKey, "sk-rotated-9999", "non-empty apiKey must update");
  }
  {
    // Unknown name -> 404.
    const { status, body } = await putJson("/providers/ghost", {
      type: "anthropic", baseUrl: "https://x", model: "m",
    });
    assert.equal(status, 404);
    assert.match(body.error, /unknown provider 'ghost'/);
  }
  {
    // Stage 9.0: PUT with explicit type=anthropic is accepted as an
    // alias and normalized to proxy(engine=litellm, litellmProvider=anthropic).
    // The persisted record carries the canonical shape; the API response
    // is the projected record.
    const { status, body } = await putJson("/providers/minimax", {
      type: "anthropic", baseUrl: "https://x", model: "m-anthropic",
    });
    assert.equal(status, 200, `update failed: ${JSON.stringify(body)}`);
    assert.equal(body.provider.type, "proxy");
    assert.equal(body.provider.engine, "litellm");
    assert.equal(body.provider.litellmProvider, "anthropic");
    const cfg = readConfig();
    assert.equal(cfg.providers.minimax.type, "proxy");
    assert.equal(cfg.providers.minimax.engine, "litellm");
    assert.equal(cfg.providers.minimax.model, undefined);
    assert.equal(cfg.providers.minimax.models[0].id, "m-anthropic");
  }
  {
    // apiKey wrong type (number) -> 400 (with type=litellm).
    const { status, body } = await putJson("/providers/minimax", {
      type: "litellm", litellmProvider: "anthropic",
      baseUrl: "https://x", model: "m", apiKey: 12345,
    });
    assert.equal(status, 400);
    assert.match(body.error, /must be a string/);
  }

  // ---------- DELETE /providers/:name ----------
  {
    // Successful remove.
    const { status, body } = await deleteJson("/providers/deepseek");
    assert.equal(status, 200);
    assert.equal(body.removed, "deepseek");
    const cfg = readConfig();
    assert.equal(cfg.providers.deepseek, undefined);
  }
  {
    // Already gone -> 404.
    const { status, body } = await deleteJson("/providers/deepseek");
    assert.equal(status, 404);
    assert.match(body.error, /unknown provider 'deepseek'/);
  }
  {
    // Restore deepseek for any later tests in this file that may need it.
    // (Future-proofing: if test order ever depends on it.)
    const restored = addProvider(readConfig(), {
      name: "deepseek",
      type: "litellm",
      litellmProvider: "custom_openai",
      baseUrl: "https://api.deepseek.com/v1",
      apiKey: "sk-ds-1234567890",
      model: "deepseek-chat",
    });
    writeConfig(restored);
  }

  // ---------- DELETE /providers/:name clears routes (Stage 7.8) ----------
  {
    // Seed two providers and route both Claude aliases at one Provider.
    let cfg = readConfig();
    cfg = addProvider(cfg, {
      name: "routed-main",
      type: "litellm",
      litellmProvider: "deepseek",
      apiKey: "sk-rm",
      model: "deepseek-chat",
    });
    cfg = addProvider(cfg, {
      name: "routed-fast",
      type: "litellm",
      litellmProvider: "deepseek",
      apiKey: "sk-rf",
      model: "deepseek-mini",
    });
    cfg = setRoute(cfg, "claude", "main",  { provider: "routed-main", model: "deepseek-chat" });
    cfg = setRoute(cfg, "claude", "haiku", { provider: "routed-main", model: "deepseek-chat" });
    writeConfig(cfg);

    // Remove an unrelated Provider: the grouped Claude profile is untouched.
    const r1 = await deleteJson("/providers/routed-fast");
    assert.equal(r1.status, 200);
    assert.equal(r1.body.removed, "routed-fast");
    assert.equal(r1.body.routes.claude.main.provider,  "routed-main");
    assert.equal(r1.body.routes.claude.haiku.provider, "routed-main");
    assert.equal(r1.body.proxy && r1.body.proxy.state, "not-installed");
    const cfg1 = readConfig();
    assert.equal(cfg1.routes.claude.main.provider, "routed-main");
    assert.equal(cfg1.routes.claude.haiku.provider, "routed-main");
    assert.equal(cfg1.providers["routed-fast"], undefined);

    // Removing the selected Provider clears the whole Claude profile.
    const r2 = await deleteJson("/providers/routed-main");
    assert.equal(r2.status, 200);
    assert.equal(r2.body.routes.claude.main,  null);
    assert.equal(r2.body.routes.claude.haiku, null);
    const cfg2 = readConfig();
    assert.equal(cfg2.routes, undefined, "all route slots cleared → routes object removed");
    assert.equal(cfg2.providers["routed-main"], undefined);
  }
  {
    // Routes pointing at an unrelated provider are NOT touched.
    let cfg = readConfig();
    cfg = addProvider(cfg, {
      name: "preserved-prov",
      type: "litellm",
      litellmProvider: "deepseek",
      apiKey: "sk-pp",
      model: "deepseek-chat",
    });
    cfg = addProvider(cfg, {
      name: "to-delete",
      type: "litellm",
      litellmProvider: "deepseek",
      apiKey: "sk-td",
      model: "deepseek-chat",
    });
    cfg = setRoute(cfg, "claude", "main", { provider: "preserved-prov", model: "deepseek-chat" });
    writeConfig(cfg);
    const r = await deleteJson("/providers/to-delete");
    assert.equal(r.status, 200);
    const cfg2 = readConfig();
    assert.equal(cfg2.routes.claude.main.provider, "preserved-prov", "unrelated route preserved");
    assert.equal(cfg2.providers["to-delete"], undefined);
  }

  // ============================================================
  // Stage 6: auth gate + new endpoints
  // ============================================================

  // ---------- GET /local/auth/challenge (public) ----------
  {
    const { status, body } = await getJson("/local/auth/challenge");
    assert.equal(status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.authRequired, true);
    assert.ok(body.tokenFile.endsWith("local-api.token"), `tokenFile = ${body.tokenFile}`);
  }
  {
    // Browser Origin header is rejected on bootstrap/E2EE endpoints.
    for (const [method, endpoint] of [
      ["GET", "/local/auth/challenge"],
      ["GET", "/local/e2ee/challenge"],
      ["POST", "/local/e2ee/session"],
      ["POST", "/local/e2ee/messages"],
    ]) {
      const response = await fetch(`${base}${endpoint}`, {
        method,
        headers: { Origin: "https://evil.example" },
      });
      assert.equal(response.status, 403, `${method} ${endpoint}`);
      assert.equal((await response.json()).reason, "browser_origin_rejected");
    }
  }

  // ---------- Loopback write without token is rejected ----------
  {
    const { status, body } = await postJson("/providers/use", { name: "minimax", agent: "claude" }, { noAuth: true });
    assert.equal(status, 401);
    assert.equal(body.ok, false);
  }

  // ---------- /proxy/logs also requires authentication on loopback ----------
  {
    const r = await fetch(`${base}/proxy/logs?tail=10`);
    assert.equal(r.status, 401);
  }
  {
    // Without a logPath recorded, authenticated request also returns 404.
    const { status, body } = await getJson("/proxy/logs?tail=10");
    assert.equal(status, 404);
  }
  {
    // Bad tail -> 400.
    const { status, body } = await getJson("/proxy/logs?tail=0");
    assert.equal(status, 400);
  }

  // ---------- GET /proxy/requests uses stable cursor pagination ----------
  {
    const first = await getJson("/proxy/requests?limit=3");
    assert.equal(first.status, 200);
    assert.equal(first.body.requests.length, 3);
    assert.equal(first.body.has_more, true);
    assert.ok(first.body.next_cursor);
    assert.deepEqual(
      first.body.requests.map((request) => request.request_id),
      ["local-api-request-6", "local-api-request-5", "local-api-request-4"],
    );
    const second = await getJson(
      `/proxy/requests?limit=3&cursor=${encodeURIComponent(first.body.next_cursor)}`,
    );
    assert.equal(second.status, 200);
    assert.deepEqual(
      second.body.requests.map((request) => request.request_id),
      ["local-api-request-3", "local-api-request-2", "local-api-request-1"],
    );
    const failed = await getJson("/proxy/requests?status=failed&limit=20");
    assert.ok(failed.body.requests.every((request) => request.status === "failed"));
    const searched = await getJson("/proxy/requests?q=searchable-model");
    assert.deepEqual(
      searched.body.requests.map((request) => request.request_id),
      ["local-api-request-3"],
    );
    assert.equal((await getJson("/proxy/requests?limit=0")).status, 400);
    assert.equal((await getJson("/proxy/requests?status=running")).status, 400);
    assert.equal((await getJson("/proxy/requests?cursor=invalid")).status, 400);
  }

  // ---------- GET /proxy/status ----------
  {
    const { status, body } = await getJson("/proxy/status");
    assert.equal(status, 200);
    assert.equal(body.state, "not-installed");
  }

  // ---------- GET /sessions (empty) ----------
  {
    const { status, body } = await getJson("/sessions");
    assert.equal(status, 200);
    assert.equal(body.sessions.length, 1);
    const s = body.sessions[0];
    // Whitelist: only safe fields.
    assert.equal(s.sessionId, sessionId);
    assert.equal(s.agent, "claude");
    assert.equal(s.command, "claude");
    assert.equal(s.status, "running");
    assert.equal(s.cwd, "/tmp/proj");
    assert.equal(s.pid, 12345);
    assert.equal(s.executor, "pty");
    // Internal fields MUST NOT leak.
    assert.equal(s.adapter, undefined, "adapter instance must not be in JSON");
    assert.equal(s.executor_instance, undefined, "executor instance must not be in JSON");
    assert.equal(s.scanTimer, undefined, "scanTimer handle must not be in JSON");
    assert.equal(s.cleanedUp, undefined, "internal cleanedUp flag must not be in JSON");
    assert.equal(s._privateStuff, undefined, "underscore-prefixed fields must not leak");
  }

  // ============================================================
  // Write endpoints (control paths) — the critical assertions.
  // These MUST route through sessionManager.handleEvent(), NOT relayClient.send().
  // ============================================================

  // Reset the spies.
  fakeSessionManager.handleEventCalls.length = 0;
  spiedExecutor.writeCalls.length = 0;
  spiedExecutor.interruptCalls = 0;
  spiedAdapter.resolvePermissionCalls.length = 0;

  // ---------- POST /sessions/:id/input ----------
  {
    const { status, body } = await postJson(`/sessions/${sessionId}/input`, { data: "ls\r" });
    assert.equal(status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.action, "input");
    // The handle was called with the right payload.
    assert.equal(fakeSessionManager.handleEventCalls.length, 1);
    assert.deepEqual(fakeSessionManager.handleEventCalls[0], {
      type: "terminal.input", sessionId, data: "ls\r",
    });
    // And executor.write was actually invoked via the SessionManager's existing path.
    assert.deepEqual(spiedExecutor.writeCalls, ["ls\r"]);
  }

  // ---------- POST /sessions/:id/interrupt ----------
  {
    const { status, body } = await postJson(`/sessions/${sessionId}/interrupt`, {});
    assert.equal(status, 200);
    assert.equal(body.action, "interrupt");
    assert.deepEqual(fakeSessionManager.handleEventCalls[1], {
      type: "terminal.interrupt", sessionId,
    });
    assert.equal(spiedExecutor.interruptCalls, 1);
  }

  // ---------- POST /sessions/:id/permission ----------
  {
    const { status, body } = await postJson(`/sessions/${sessionId}/permission`, {
      callId: "perm_abc", decision: "approved",
    });
    assert.equal(status, 200);
    assert.equal(body.action, "permission");
    assert.deepEqual(fakeSessionManager.handleEventCalls[2], {
      type: "agent.permission.resolve",
      sessionId,
      callId: "perm_abc",
      decision: "approved",
      data: undefined,
    });
    assert.equal(spiedAdapter.resolvePermissionCalls.length, 1);
    assert.equal(spiedAdapter.resolvePermissionCalls[0].callId, "perm_abc");
    assert.equal(spiedAdapter.resolvePermissionCalls[0].decision, "approved");
  }

  // ---------- Bad input payloads ----------
  {
    const { status, body } = await postJson(`/sessions/${sessionId}/input`, {});
    assert.equal(status, 400);
    assert.match(body.error, /body\.data must be a string/);
  }
  {
    const { status, body } = await postJson(`/sessions/${sessionId}/permission`, { decision: "approved" });
    assert.equal(status, 400);
    assert.match(body.error, /body\.callId is required/);
  }
  {
    const { status, body } = await postJson(`/sessions/${sessionId}/permission`, { callId: "x" });
    assert.equal(status, 400);
    assert.match(body.error, /body\.decision is required/);
  }

  // ---------- Unknown session id -> 404, handleEvent NOT called ----------
  {
    fakeSessionManager.handleEventCalls.length = 0;
    const { status, body } = await postJson(`/sessions/nope/input`, { data: "x" });
    assert.equal(status, 404);
    assert.equal(fakeSessionManager.handleEventCalls.length, 0, "handleEvent must NOT be called for unknown session");
  }

  // ============================================================
  // CORS preflight + bind safety
  // ============================================================

  {
    const r = await fetch(`${base}/providers`, { method: "OPTIONS" });
    assert.equal(r.status, 204);
    assert.equal(r.headers.get("access-control-allow-origin"), "*");
    assert.equal(
      r.headers.get("access-control-allow-methods"),
      "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    );
    assert.equal(r.headers.get("access-control-allow-headers"), "Content-Type, Authorization");
  }

  // Bind safety: a caller who *names* a non-loopback address must also consent
  // to it, and is refused BEFORE anything tries to listen.
  //
  // The shipped default is a LAN bind, but that default is consented to as a
  // pair — see `startLocalApi`. Naming an address is a decision, and a
  // decision to expose this API past this machine has to be explicit. So the
  // gate still fires here even though a bare `startLocalApi(ctx)` now boots on
  // `0.0.0.0`: the ctx below chooses the address, and choosing it without
  // consenting is the case being guarded.
  let bindError = null;
  try {
    await startLocalApi({
      sessionManager: fakeSessionManager,
      bindAddress: "0.0.0.0",
    }, { port: 0 });
  } catch (err) {
    bindError = err;
  }
  assert.ok(bindError, "startLocalApi with bindAddress='0.0.0.0' should throw");
  assert.match(bindError.message, /requires --allow-lan/);

  let lanHandle = null;
  try {
    lanHandle = await startLocalApi({
      sessionManager: fakeSessionManager,
      bindAddress: "0.0.0.0",
      allowLanControl: true,
    }, { port: 0 });
    assert.equal(lanHandle.bindAddress, "0.0.0.0");
  } finally {
    if (lanHandle) await lanHandle.close();
  }

  // Same for any non-loopback address.
  for (const bad of ["192.168.1.1", "10.0.0.1", "8.8.8.8"]) {
    let err2 = null;
    try { await startLocalApi({ sessionManager: fakeSessionManager, bindAddress: bad }, { port: 0 }); }
    catch (e) { err2 = e; }
    assert.ok(err2, `${bad} should be rejected`);
  }

  // ============================================================
  // projectSession helper
  // ============================================================

  {
    const projected = projectSession({
      id: "x", sessionId: "x", agent: "claude", command: "claude", args: ["--foo"],
      status: "running", cwd: "/x", pid: 1, executorKind: "pty",
      startedAt: "2026-06-17T00:00:00Z",
      adapter: { resolvePermission: () => {} },
      scanTimer: 12345,
      cleanedUp: false,
    });
    assert.deepEqual(projected, {
      sessionId: "x",
      agent: "claude",
      command: "claude",
      args: ["--foo"],
      status: "running",
      cwd: "/x",
      pid: 1,
      executor: "pty",
      startedAt: "2026-06-17T00:00:00Z",
    });
  }

  // ============================================================
  // Stage 7: catalog endpoint + new field validation
  // ============================================================

  // ---------- GET /catalog/litellm-providers is public ----------
  {
    // Reach without an Authorization header (noAuth = true bypasses injection).
    const { status, body } = await getJson("/catalog/litellm-providers", { noAuth: true });
    assert.equal(status, 200);
    assert.ok(Array.isArray(body.providers) && body.providers.length >= 5);
    const ids = body.providers.map((p) => p.id);
    assert.ok(ids.includes("deepseek"));
    assert.ok(ids.includes("bedrock"));
    assert.ok(ids.includes("qwen-via-dashscope"));
    // Each entry has the basic shape.
    const first = body.providers[0];
    assert.ok(first.id && first.label && first.prefix && Array.isArray(first.fields));
  }
  {
    const { status, body } = await postJson("/catalog/litellm-models", {
      existingName: "deepseek",
      litellmProvider: "deepseek",
    });
    assert.equal(status, 200);
    assert.deepEqual(body.models.map((model) => model.id), [
      "deepseek-chat",
      "deepseek-reasoner",
    ]);
    assert.equal(body.source, "https://models.example/v1/models");
  }

  {
    const { status, body } = await postJson("/catalog/litellm-model-test", {
      existingName: "deepseek",
      model: "deepseek-chat",
      baseUrl: "https://probe.example.test/v1",
    });
    assert.equal(status, 200);
    assert.equal(body.verified, true);
    assert.equal(body.model, "deepseek-chat");
    assert.equal(modelProbeCalls.at(-1).provider.name, "deepseek");
    assert.equal(modelProbeCalls.at(-1).provider.baseUrl, "https://probe.example.test/v1");
    assert.equal(modelProbeCalls.at(-1).model, "deepseek-chat");
    const failed = await postJson("/catalog/litellm-model-test", {
      existingName: "deepseek",
      model: "unavailable-model",
    });
    assert.equal(failed.status, 422);
    assert.equal(failed.body.error, "model is unavailable");
  }

  // ---------- POST /providers with type=litellm + litellmProvider=bedrock ----------
  {
    const { status, body } = await postJson("/providers", {
      name: "br-test",
      type: "litellm",
      litellmProvider: "bedrock",
      awsRegion: "us-east-1",
      model: "anthropic.claude-3-5-sonnet-20241022-v2:0",
    });
    assert.equal(status, 200);
    assert.equal(body.provider.litellmProvider, "bedrock");
    assert.equal(body.provider.awsRegion, "us-east-1");
  }
  {
    // Stage 7.7: awsRegion is runtimeRequired only — save succeeds. Doctor
    // warns about runtime need; proxy-start surfaces hint when LiteLLM
    // refuses to boot.
    const { status, body } = await postJson("/providers", {
      name: "br-noregion",
      type: "litellm",
      litellmProvider: "bedrock",
      model: "x",
    });
    assert.equal(status, 200, `unexpected: ${JSON.stringify(body)}`);
  }
  {
    // Unknown litellmProvider -> 400.
    const { status, body } = await postJson("/providers", {
      name: "ghost",
      type: "litellm",
      litellmProvider: "ghost",
      apiKey: "k",
      model: "m",
    });
    assert.equal(status, 400);
    assert.match(body.error, /not a known LiteLLM adapter/);
  }

  // ---------- POST /providers with type=openai-compatible -> 400 ----------
  {
    const { status, body } = await postJson("/providers", {
      name: "legacy-add",
      type: "openai-compatible",
      baseUrl: "https://x",
      apiKey: "k",
      model: "m",
    });
    assert.equal(status, 400);
    assert.match(body.error, /no longer supported/);
  }

  // ---------- PUT on legacy record auto-normalizes ----------
  {
    // Hand-edit disk to legacy shape.
    const cfg = readConfig();
    cfg.providers.deepseek = {
      name: "deepseek",
      type: "openai-compatible",
      baseUrl: "https://api.deepseek.com/v1",
      apiKey: "sk-ds-1234567890",
      model: "deepseek-chat",
    };
    writeConfig(cfg);
    // PUT with no `type` field — auto-normalize.
    const { status, body } = await putJson("/providers/deepseek", {
      baseUrl: "https://api.deepseek.com/v2",
    });
    assert.equal(status, 200);
    // Stage 9.0: API response carries the canonical projected shape.
    assert.equal(body.provider.type, "proxy");
    assert.equal(body.provider.engine, "litellm");
    assert.equal(body.provider.litellmProvider, "custom_openai");
    assert.equal(body.provider.baseUrl, "https://api.deepseek.com/v2");
    // Disk shape now migrated.
    const reread = readConfig();
    assert.equal(reread.providers.deepseek.type, "proxy");
    assert.equal(reread.providers.deepseek.engine, "litellm");
    assert.equal(reread.providers.deepseek.litellmProvider, "custom_openai");
  }
  {
    // PUT with explicit type=openai-compatible rejects.
    const { status, body } = await putJson("/providers/deepseek", {
      type: "openai-compatible",
    });
    assert.equal(status, 400);
    assert.match(body.error, /no longer supported/);
  }

  // ---------- PUT smallFastModel on litellm -> inert legacy metadata ----------
  {
    // Reset deepseek to a fresh litellm record.
    writeConfig(addProvider(readConfig(), {
      name: "ds-fresh",
      type: "litellm",
      litellmProvider: "deepseek",
      apiKey: "sk-ds",
      model: "deepseek-chat",
    }));
    const { status, body } = await putJson("/providers/ds-fresh", {
      smallFastModel: "fast",
    });
    assert.equal(status, 200);
    // The field is still accepted (and returned) so upgrading does not 500 on
    // an existing record, but it no longer seeds any route: `provider use`
    // only writes the primary slot now.
    assert.equal(body.provider.smallFastModel, "fast");
    assert.equal(body.warnings.length, 0);
  }

  // ---------- GET /providers/:name masks new secret fields ----------
  {
    const { status, body } = await postJson("/providers", {
      name: "aws-secret",
      type: "litellm",
      litellmProvider: "bedrock",
      awsRegion: "us-east-1",
      awsSecretAccessKey: "very-long-secret-1234567890",
      awsSessionToken: "session-token-abcdef",
      model: "anthropic.claude-3-5-sonnet-20241022-v2:0",
    });
    assert.equal(status, 200);
    // The response in POST is `provider` (showProvider) which uses maskSecret.
    assert.notEqual(body.provider.awsSecretAccessKey, "very-long-secret-1234567890");
    assert.notEqual(body.provider.awsSessionToken, "session-token-abcdef");
  }

  // ---------- Local-first external Agent session bridge ----------
  {
    const initial = await getJson("/agent/local/settings/detail");
    assert.equal(initial.status, 200);
    assert.equal(initial.body.profile, "concise");

    const updated = await putJson("/agent/local/settings/detail", {
      profile: "standard",
    });
    assert.equal(updated.status, 200);
    assert.equal(updated.body.profile, "standard");
    assert.equal(readConfig().agent.detailProfile, "standard");

    const rejected = await putJson("/agent/local/settings/detail", {
      profile: "raw-terminal",
    });
    assert.equal(rejected.status, 400);
  }

  // ---------- Local-first external Agent session bridge ----------
  {
    const transcriptPath = join(home, "claude-session.jsonl");
    writeFileSync(transcriptPath, [
      JSON.stringify({
        type: "user",
        uuid: "local-u1",
        timestamp: "2026-07-17T00:00:00Z",
        message: { content: "hello from terminal" },
      }),
      JSON.stringify({
        type: "assistant",
        uuid: "local-a1",
        timestamp: "2026-07-17T00:00:01Z",
        message: { content: [{ type: "text", text: "hello from Claude" }] },
      }),
    ].join("\n"));
    const registered = await postJson("/agent/local/sessions/register", {
      sessionId: "external-claude-1",
      agent: "claude",
      title: "Claude local session",
      deviceId: "local-dev",
      cwd: home,
      transcriptPath,
    });
    assert.equal(registered.status, 200);
    assert.equal(registered.body.session.session_id, "external-claude-1");

    const catalogStatus = await getJson("/agent/catalog/status");
    assert.equal(catalogStatus.status, 200);
    assert.equal(catalogStatus.body.catalog.conversations, 1);
    const catalogList = await getJson("/agent/catalog/conversations?search=Claude");
    assert.equal(catalogList.status, 200);
    assert.equal(catalogList.body.conversations.length, 1);
    assert.equal(
      catalogList.body.conversations[0].conversation_id,
      "external-claude-1",
    );
    assert.equal(catalogList.body.conversations[0].transcript_available, true);
    const catalogDetail = await getJson(
      "/agent/catalog/conversations/external-claude-1",
    );
    assert.equal(catalogDetail.status, 200);
    assert.equal(catalogDetail.body.conversation.runs.length, 1);
    const catalogWorkspaces = await getJson("/agent/catalog/workspaces");
    assert.equal(catalogWorkspaces.status, 200);
    assert.equal(catalogWorkspaces.body.workspaces.length, 1);
    assert.equal(
      catalogWorkspaces.body.workspaces[0].unattended_execution.remote_eligible,
      true,
    );

    const sessions = await getJson("/agent/local/sessions");
    assert.equal(sessions.body.sessions.length, 1);
    assert.equal(sessions.body.sessions[0].control_path, "local");
    assert.ok(!JSON.stringify(sessions.body).includes(transcriptPath));
    const initialSnapshot = await getJson("/agent/local/sessions/external-claude-1/snapshot");
    assert.equal(initialSnapshot.status, 200);
    assert.deepEqual(initialSnapshot.body.interactions, []);

    const history = await getJson("/agent/local/sessions/external-claude-1/history?limit=50");
    assert.deepEqual(history.body.messages.map((item) => item.text), [
      "hello from terminal",
      "hello from Claude",
    ]);

    const pageRoute = "/agent/local/sessions/external-claude-1/history?historyVersion=2";
    const v2 = (await getJson(pageRoute)).body;
    assert.equal(v2.historyVersion, 2);
    for (const params of ["&after=&aroundIndex=", "&after=%20&aroundIndex=%20"]) {
      const empty = await getJson(pageRoute + params);
      assert.equal(empty.status, 200);
      assert.deepEqual(empty.body, v2);
    }
    const message = v2.messages[1];
    const range = new URLSearchParams({ bodyMessageId: message.messageId, bodyOffset: "0" });
    const chunk = (await getJson(pageRoute + "&" + range)).body.bodyChunk;
    assert.equal(Buffer.from(chunk.data, "base64").toString(), message.text);
    assert.equal(chunk.messageId, message.messageId);
    const outline = (await getJson(pageRoute + "&outline=true&outlineOffset=0&outlineLimit=1")).body;
    assert.equal(outline.outline.totalTurns, 1);
    assert.equal(outline.outline.items[0].preview, "hello from terminal");
    const anchor = new URLSearchParams({
      aroundMessageId: outline.outline.items[0].messageId, aroundIndex: "0", limit: "1",
    });
    const anchored = (await getJson(pageRoute + "&" + anchor)).body;
    assert.equal(anchored.anchorFound, true);
    assert.equal(anchored.hasNewer, true);
    const newer = (await getJson(pageRoute + "&after=" + anchored.afterCursor)).body;
    assert.equal(newer.hasNewer, false);
    assert.deepEqual(newer.messages, [message]);

    const localAudit = new LocalAuditStore({ stateDir: home });
    localAudit.appendEvent(
      { sessionId: "external-claude-1", cwd: home, agent: "claude" },
      {
        type: "agent.interaction.requested",
        interactionId: "audit-approval-1",
        kind: "permission",
        title: "Run migration?",
        payload: {
          tool: "Bash",
          command: "mysql -e \"ALTER TABLE users ADD COLUMN flag INT\"",
          cwd: home,
        },
      },
    );
    localAudit.appendEvent(
      { sessionId: "external-claude-1", cwd: home, agent: "claude" },
      {
        type: "agent.interaction.result",
        interactionId: "audit-approval-1",
        status: "applied",
        action: "allow",
        decisionSource: "app_local",
      },
    );
    const audit = await getJson(
      "/agent/local/sessions/external-claude-1/audit?category=approval&limit=20",
    );
    assert.equal(audit.status, 200);
    assert.equal(audit.body.records.length, 1);
    assert.equal(audit.body.records[0].outcome, "allowed");
    assert.equal(audit.body.records[0].decisionSource, "app_local");

    const inquiry = await postJson(
      "/agent/local/sessions/external-claude-1/inquiries/approval/query",
      {
        protocol_version: "1",
        query_id: "inq_localapi0001",
        query: "Who approved this request?",
      },
    );
    assert.equal(inquiry.status, 200);
    assert.equal(inquiry.body.evidence_bundle.domain, "approval");
    assert.equal(inquiry.body.evidence_bundle.evidence.length, 1);
    assert.equal(
      inquiry.body.evidence_bundle.evidence[0].source_type,
      "approval_decision",
    );
    assert.equal(inquiry.body.evidence_bundle.policy.allow_actions, false);

    const sent = await postJson("/agent/local/sessions/external-claude-1/message", {
      message: "continue",
    });
    assert.equal(sent.body.accepted, true);
    assert.match(sent.body.request_id, /^local_command_/);
    const commands = await getJson("/agent/local/sessions/external-claude-1/commands?after=0");
    assert.equal(commands.body.commands[0].message, "continue");

    const interaction = await postJson("/agent/local/sessions/external-claude-1/interaction", {
      interactionId: "interaction-local-1",
      responseId: "response-local-1",
      action: "allow",
      response: { remember_for_session: true },
    });
    assert.equal(interaction.body.accepted, true);
    const mode = await postJson("/agent/local/sessions/external-claude-1/mode", {
      mode: "plan",
      requestId: "mode-local-1",
    });
    assert.equal(mode.body.accepted, true);
    // The reasoning level travels the same road as the model: the daemon
    // only checks the shape, and the runtime answers with its own status.
    const effort = await postJson("/agent/local/sessions/external-claude-1/effort", {
      effort: "high",
      requestId: "effort-local-1",
    });
    assert.equal(effort.body.accepted, true);
    const autonomy = await postJson("/agent/local/sessions/external-claude-1/autonomy", {
      profile: "custom",
      allowedScopes: ["workspace_edits", "workspace_commands"],
      requestId: "autonomy-local-1",
    });
    assert.equal(autonomy.body.accepted, true);
    const controlCommands = await getJson("/agent/local/sessions/external-claude-1/commands?after=1");
    assert.deepEqual(controlCommands.body.commands.map((item) => item.type), [
      "agent.interaction.resolve",
      "agent.mode.set",
      "agent.effort.set",
      "agent.autonomy.set",
    ]);
    assert.equal(
      controlCommands.body.commands.find((item) => item.type === "agent.effort.set").effort,
      "high",
    );
    assert.deepEqual(controlCommands.body.commands.at(-1).allowedScopes, [
      "workspace_edits",
      "workspace_commands",
    ]);

    const stopped = await postJson("/agent/local/sessions/external-claude-1/stop", {});
    assert.equal(stopped.body.accepted, true);
    const stopCommand = await getJson("/agent/local/sessions/external-claude-1/commands?after=5");
    assert.equal(stopCommand.body.commands[0].type, "session.stop");

    const compact = await postJson("/agent/local/sessions/external-claude-1/command", {
      requestId: "compact-from-app",
      command: { kind: "slash", name: "compact" },
    });
    assert.equal(compact.body.request_id, "compact-from-app");
    const queuedCompact = await getJson("/agent/local/sessions/external-claude-1/commands?after=6");
    assert.equal(queuedCompact.body.commands[0].requestId, "compact-from-app");
    assert.equal(queuedCompact.body.commands[0].command.name, "compact");

    const transient = [];
    const stopListening = liveCtx.externalAgentRegistry.subscribe((entry) => {
      if (entry.type === "observation") transient.push(entry);
    });
    const childrenRequest = { sessionId: "external-claude-1", operation: "read" };
    assert.equal((await postJson("/agent/local/subagents", childrenRequest, { noAuth: true })).status, 401);
    const children = await postJson("/agent/local/subagents", childrenRequest);
    assert.equal(children.status, 200);
    assert.ok(Array.isArray(children.body.agents));
    assert.equal((await postJson("/agent/local/subagents", { ...childrenRequest, childId: "foreign" })).status, 400);
    const beforeObservation = liveCtx.externalAgentRegistry.eventsAfter(0).events.length;
    const observed = await postJson("/agent/local/sessions/external-claude-1/observation", {
      turnId: "turn-1", text: "private streamed sample", sequence: 42,
    });
    stopListening();
    assert.equal(observed.status, 200);
    assert.equal(transient.length, 1);
    assert.equal(transient[0].payload.text, "private streamed sample");
    assert.equal(transient[0].payload.sequence, 42);
    assert.equal(liveCtx.externalAgentRegistry.eventsAfter(0).events.length, beforeObservation);
    const invalidObservation = await postJson("/agent/local/sessions/external-claude-1/observation", {
      turnId: "turn-1", text: "x".repeat(4097),
    });
    assert.equal(invalidObservation.status, 400);

    await postJson("/agent/local/sessions/external-claude-1/events", {
      event: { type: "agent.text", text: "live reply" },
    });
    const events = await getJson("/agent/local/events?after=0");
    assert.ok(events.body.events.some((event) => event.text === "live reply"));

    // Real HTTP PermissionRequest hook -> daemon queue -> live wrapper ->
    // structured Claude hook response. No actual tool or user session runs.
    for (const controlPath of ["direct", "bridge"]) {
      let receivedRequest;
      let finishRequest;
      const requestSeen = new Promise((resolve) => { receivedRequest = resolve; });
      const runtime = new PendingInteractionRegistry({
        onRequested: (request) => liveCtx.externalAgentRegistry.appendEvent("external-claude-1", {
          ...request, type: "agent.interaction.requested",
        }),
        onResult: (result) => liveCtx.externalAgentRegistry.appendEvent("external-claude-1", {
          ...result, type: "agent.interaction.result",
        }),
      });
      const hook = await startClaudeHookServer({
        onPermissionRequest: (callId) => {
          finishRequest = runtime.request({ interactionId: callId, kind: "permission" })
            .then(async () => {
              assert.equal(hook.resolvePermission({ callId, decision: "approved" }), true);
              await runtime.markResult(callId, "applied");
            });
          receivedRequest(callId);
        },
      });
      try {
        const interactionId = `native-tool-${controlPath}`;
        const nativeResponse = fetch(`http://127.0.0.1:${hook.port}/hook/permission-request`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ tool_use_id: interactionId, tool_name: "Bash", tool_input: { command: "echo test" } }),
          signal: AbortSignal.timeout(5000),
        });
        assert.equal(await requestSeen, interactionId);
        // Subscribe only after the request: mirrors returning from Settings.
        const sentSnapshots = [];
        const router = new ExternalAgentRelayRouter({
          registry: liveCtx.externalAgentRegistry,
          relayClient: { send: async (_type, payload) => sentSnapshots.push(payload) },
        });
        await router.handle({ type: "agent.interactions.snapshot.request", sessionIds: ["external-claude-1"] });
        assert.equal(sentSnapshots[0].interactions[0].interactionId, interactionId);
        const command = { type: "agent.interaction.resolve", sessionId: "external-claude-1", interactionId,
          responseId: `response-${controlPath}`, action: "allow", response: {} };
        if (controlPath === "direct") {
          assert.equal((await postJson("/agent/local/sessions/external-claude-1/interaction", command)).body.accepted, true);
        } else {
          assert.equal(await router.handle(command), true);
        }
        const wrapper = new LocalAgentBridgeClient({ stateDir: home, sessionId: "external-claude-1",
          onCommand: (queued) => { if (queued.interactionId === interactionId) runtime.resolve(queued); } });
        wrapper.endpoint = { baseUrl: base, token: TOKEN };
        await wrapper.pollCommands();
        await finishRequest;
        assert.equal((await (await nativeResponse).json()).hookSpecificOutput.decision.behavior, "allow");
        const resolvedSnapshot = await getJson("/agent/local/sessions/external-claude-1/snapshot");
        assert.deepEqual(resolvedSnapshot.body.interactions, []);
        await router.handle({ type: "agent.interactions.snapshot.request", sessionIds: ["external-claude-1"] });
        assert.deepEqual(sentSnapshots.at(-1).interactions, []);
      } finally {
        hook.stop();
        await runtime.cancelAll();
      }
    }
  }

  // Collaboration workers remain available to their runtime, but never to
  // ordinary Agent event feeds or controls, including a stale/deep-linked id.
  {
    agentCatalog.upsertSession({
      sessionId: "worker-session-alias", conversationId: "worker-private-conversation",
      runId: "worker-private-run", agent: "claude", sessionKind: "collaboration",
      status: "completed",
    });
    for (const id of ["worker-session-alias", "worker-private-conversation"]) {
      const response = await getJson(`/agent/catalog/conversations/${id}`);
      assert.equal(response.status, 404, `worker must remain hidden through ${id}`);
      const rename = await putJson(`/agent/catalog/conversations/${id}/rename`, { title: "no" });
      assert.equal(rename.status, 409);
      const archive = await postJson(`/agent/catalog/conversations/${id}/archive`, {});
      assert.equal(archive.status, 409);
    }
    const sessionId = "explicit-local-isolation";
    const sessionPath = `/agent/local/sessions/${sessionId}`;
    const registered = await postJson("/agent/local/sessions/register", {
      sessionId,
      agent: "claude",
      sessionKind: "collaboration",
    });
    assert.equal(registered.status, 200);
    const published = await postJson(`${sessionPath}/events`, {
      event: {
        type: "agent.interaction.requested",
        interactionId: "collab-approval",
        kind: "permission",
      },
    });
    assert.equal(published.status, 200);
    const sessions = await getJson("/agent/local/sessions");
    assert.ok(!sessions.body.sessions.some((item) => item.session_id === sessionId));
    const events = await getJson("/agent/local/events?after=0");
    assert.ok(!events.body.events.some((item) => item.sessionId === sessionId));
    const hiddenDetail = await getJson(
      `/agent/catalog/conversations/${sessionId}`,
    );
    assert.equal(hiddenDetail.status, 404);
    const hiddenRename = await putJson(
      `/agent/catalog/conversations/${sessionId}/rename`,
      { title: "must remain in collaboration" },
    );
    assert.equal(hiddenRename.status, 409);
    assert.equal(hiddenRename.body.reason, "collaboration_session_only");
    const hiddenArchive = await postJson(
      `/agent/catalog/conversations/${sessionId}/archive`,
      {},
    );
    assert.equal(hiddenArchive.status, 409);
    assert.equal(hiddenArchive.body.reason, "collaboration_session_only");
    for (const action of ["message", "interrupt", "stop", "interaction", "mode", "autonomy"]) {
      const result = await postJson(`${sessionPath}/${action}`, {
        message: "must not reach worker",
        interactionId: "collab-approval",
        action: "allow",
        mode: "default",
        profile: "manual",
      });
      assert.equal(result.status, 409, action);
      assert.equal(result.body.reason, "collaboration_session_only", action);
    }
    for (const action of ["history", "audit", "inquiries/approval/query", "inquiries/change/query"]) {
      const result = action.startsWith("inquiries/")
        ? await postJson(`${sessionPath}/${action}`, { query: "show activity" })
        : await getJson(`${sessionPath}/${action}`);
      assert.equal(result.status, 409, action);
    }
    const commands = await getJson(`${sessionPath}/commands?after=0`);
    assert.equal(commands.status, 200);
    assert.deepEqual(commands.body.commands, []);
    assert.equal((await postJson(`${sessionPath}/update`, {})).status, 200);
    assert.equal((await postJson(`${sessionPath}/unregister`, {})).status, 200);
    for (const suffix of ["?archived=true", "?view=history&page_size=100&auto_archive_days=0"]) {
      const history = await getJson(`/agent/catalog/conversations${suffix}`);
      assert.equal(history.status, 200);
      assert.ok(!history.body.conversations.some((item) => item.conversation_id === sessionId),
        "completed workers must not leak into ordinary history");
    }
  }

  // Lookup is not limited to the first page of the catalog, including when
  // the App addresses the run by its session ID.
  agentCatalog.upsertSession({
    sessionId: "lookup-old-session", conversationId: "lookup-old-conversation",
    runId: "lookup-old-run", agent: "claude", title: "Old work", status: "completed",
    startedAt: "2020-01-01T00:00:00Z", nativeSessionId: "native-old",
  });
  for (let i = 0; i < 205; i++) {
    agentCatalog.upsertSession({
      sessionId: `lookup-new-session-${i}`, conversationId: `lookup-new-${i}`,
      runId: `lookup-new-run-${i}`, agent: "claude", status: "completed",
      startedAt: "2026-01-01T00:00:00Z",
    });
  }
  for (const id of ["lookup-old-session", "lookup-old-conversation"]) {
    const response = await getJson(`/agent/catalog/conversations/${id}`);
    assert.equal(response.status, 200);
    assert.equal(response.body.conversation.conversation_id, "lookup-old-conversation");
    assert.equal(response.body.conversation.native_session_id, "native-old");
  }

  // Catalog history and paginated views also fill missing native titles even
  // before /agent/local/sessions is requested.
  {
    const transcriptDir = join(home, "late-claude-transcripts");
    mkdirSync(transcriptDir, { recursive: true });
    const lateTranscript = join(transcriptDir, "late-claude.jsonl");
    writeFileSync(lateTranscript, JSON.stringify({ type: "ai-title", aiTitle: "History native title" }));
    agentCatalog.nextTitleProbeAt = 0;
    agentCatalog.upsertSession({
      sessionId: "history-late-session",
      conversationId: "history-late-conv",
      runId: "history-late-run",
      agent: "claude",
      nativeSessionId: "native-history-late",
      status: "completed",
      startedAt: "2026-11-26T00:00:00Z",
      transcriptPath: lateTranscript,
    });
    const listResp = await getJson("/agent/catalog/conversations");
    assert.equal(listResp.status, 200);
    const listMatch = listResp.body.conversations.find((c) => c.conversation_id === "history-late-conv");
    assert.equal(listMatch?.title, "History native title");
    const pageResp = await getJson("/agent/catalog/conversations?view=history&page_size=50&auto_archive_days=0");
    assert.equal(pageResp.status, 200);
    const pageMatch = pageResp.body.conversations.find((c) => c.conversation_id === "history-late-conv");
    assert.equal(pageMatch?.title, "History native title");
  }

  console.log("local api smoke ok");
} finally {
  if (serverHandle) await serverHandle.close();
  if (agentCatalog) agentCatalog.close();
  if (proxyRequestStore) proxyRequestStore.close();
  rmSync(home, { recursive: true, force: true });
}
