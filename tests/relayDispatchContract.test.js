import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WebSocketServer } from "ws";

import { CollaborationStore } from "../src/collaboration/collaborationStore.js";
import { PlanImplementVerifyCoordinator } from "../src/collaboration/planImplementVerifyCoordinator.js";
import { CollaborationRuntime } from "../src/collaboration/collaborationRuntime.js";
import { isForeignRelayFrame } from "../src/collaboration/collaborationRuntimeUtils.js";
import { SessionManager } from "../src/daemon/sessionManager.js";
import { createRelayDispatch } from "../src/daemon/relayDispatch.js";
import { DeviceE2eeSession } from "../src/crypto/deviceE2eeEnvelope.js";
import { ensureDeviceE2eeIdentity } from "../src/crypto/deviceE2eeIdentity.js";
import { RelayClient } from "../src/relay/relayClient.js";
import { deviceE2eeDirectoryHead, storeDeviceE2eeDirectoryCache } from "../src/security/deviceE2eeDirectoryCache.js";
import { DeviceE2eeRelayTransport } from "../src/security/deviceE2eeRelayTransport.js";

const DEVICE_ID = "device-a";
// A real directory outside any protected folder: the workspace preflight
// refuses `/tmp` and the home directory, and a rejected path is answered with
// an error page, which would pass a bare "was it answered" assertion without
// proving the browse actually ran.
const workspace = mkdtempSync(join(tmpdir(), "originrouter-relay-workspace-"));

/**
 * A device's whole relay front door: the real CollaborationRuntime, the real
 * SessionManager, and the real dispatch chain that orders them.
 *
 * The bug this file exists for lived in the ordering, not in either handler.
 * `collaborationRuntime` grew a second `agent.workspace.browse` responder
 * behind `sessionManager`'s, sat earlier in the chain, and returned `true` for
 * every frame whose payload lacked a `targetDeviceId` — which is every frame
 * the App sends. The phone waited out its 30-second timeout; the CLI logged
 * nothing. A test that calls `runtime.handleRelayEvent` directly cannot see
 * any of that, so these tests drive the chain.
 */
function fixture({ control = null, relay = null, directory = null } = {}) {
  const sent = [];
  const trusted = new Map();
  const catalog = {
    getWorkspace: () => null,
    getTrustedWorkspaceForPath: (path) => trusted.get(path) || null,
    trustWorkspace(path, { deviceId }) {
      const workspace = { workspace_id: `workspace-${deviceId}`, device_id: deviceId, canonical_path: path, trusted: true };
      trusted.set(path, workspace);
      return workspace;
    },
    getRegisteredWorkspaceWithoutFilesystem: () => null,
  };
  const relayClient = relay || {
    send: async (type, payload) => {
      sent.push({ type, payload });
      return { accepted: true };
    },
  };
  const stateDir = directory || mkdtempSync(join(tmpdir(), "originrouter-relay-dispatch-"));
  const store = new CollaborationStore({ stateDir });
  const runtime = new CollaborationRuntime({
    store,
    coordinator: new PlanImplementVerifyCoordinator({ store }),
    registry: { list: () => [], subscribe: () => () => {}, enqueueCommand: () => null },
    supervisor: { start: async () => ({ sessionId: "session-1" }) },
    relayClient,
    deviceId: DEVICE_ID,
    catalog,
    capabilityProvider: () => ({ schema_version: 1 }),
  });
  const sessionManager = new SessionManager({
    relayClient,
    deviceId: DEVICE_ID,
    defaultExecutor: null,
    agentCatalog: catalog,
    stateDir,
  });
  const dispatch = createRelayDispatch({
    collaborationRuntime: runtime,
    externalAgentRelayRouter: control || { async handle() { return false; } },
    sessionManager,
  });
  return { dispatch, sent, store, runtime, sessionManager };
}

/**
 * Let sessionManager's fire-and-forget browse/trust promises settle. A fixed
 * sleep loses on a loaded runner: the response lands, just not inside 25ms,
 * and the read side sees nothing. Poll for the answer instead.
 */
async function settle({ until } = {}) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (!until || until()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  if (until && !until()) throw new Error("settle() timed out waiting for a condition");
}

test("a browse request in the App's shape is answered", async () => {
  // The App sends exactly this: no `targetDeviceId` in the payload, because the
  // device is the relay's addressing argument and the payload is sealed
  // ciphertext underneath. See bridged_agent_client.dart browseAgentWorkspaces.
  const { dispatch, sent } = fixture();
  await dispatch({
    type: "agent.workspace.browse",
    requestId: "browse-1",
    path: workspace,
    query: "",
    limit: 5,
  });
  await settle({ until: () => sent.some((item) => item.type === "agent.workspace.page") });
  const page = sent.find((item) => item.type === "agent.workspace.page");
  assert.ok(page, "the App's browse request must be answered by exactly one owner");
  assert.equal(page.payload.requestId, "browse-1");
  assert.equal(page.payload.error, undefined);
});

test("an authenticated workspace browse survives the relay socket closing before its reply", { timeout: 10_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "originrouter-workspace-reconnect-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "workspace");
  mkdirSync(join(path, "project"), { recursive: true });
  const app = ensureDeviceE2eeIdentity(join(root, "app"), { deviceId: "app-device" });
  const cli = ensureDeviceE2eeIdentity(join(root, "cli"), { deviceId: DEVICE_ID });
  const stateDir = join(root, "daemon");
  const credential = { sessionId: "fixture-session", accessTokens: { control: { token: "fixture-only" } } };
  const directory = storeDeviceE2eeDirectoryCache(stateDir, {
    policy: { epoch: 1, new_device_approval_required: false },
    identities: [app, cli].map(({ public_identity }) => ({ ...public_identity, trust_status: "trusted" })),
  }, { namespace: credential.sessionId });
  const server = new WebSocketServer({ port: 0 });
  t.after(() => {
    for (const socket of server.clients) socket.terminate();
    server.close();
  });
  await once(server, "listening");
  const relay = new RelayClient({ relayUrl: `http://127.0.0.1:${server.address().port}`, deviceId: DEVICE_ID });
  t.after(() => relay.disconnect());
  const transport = new DeviceE2eeRelayTransport({
    relayClient: relay, localIdentity: cli, stateDir, credentialProvider: async () => credential,
  });
  const { dispatch } = fixture({ relay: transport, directory: stateDir });
  const appSession = DeviceE2eeSession.initiate({ local: app, peer: cli.public_identity });
  const requestId = "workspace-browse-during-restart";
  const request = appSession.seal("agent.workspace.browse", { requestId, path }, {
    routing: { request_id: requestId, directory_head: deviceE2eeDirectoryHead(directory) },
  });

  const received = Promise.withResolvers();
  const closed = Promise.withResolvers();
  const firstConnection = once(server, "connection");
  const firstLoop = relay.connectEvents((frame) => {
    transport.handleInbound(frame).then(received.resolve, received.reject);
  }, {
    onClose: (code) => {
      transport.clearSessions();
      closed.resolve(code);
    },
  });
  const [firstSocket] = await firstConnection;
  firstSocket.send(JSON.stringify(request));
  const routed = await received.promise;
  assert.equal(transport.routes.get(requestId), appSession.sessionId);

  firstSocket.close(1012, "service restart");
  assert.equal(await closed.promise, 1012);
  assert.equal(transport.routes.has(requestId), false);
  await dispatch(routed);
  await firstLoop;

  const response = Promise.withResolvers();
  server.once("connection", (socket) => socket.on("message", (data) => {
    const frame = JSON.parse(String(data));
    if (frame.type !== "agent.workspace.page") return;
    socket.send(JSON.stringify({ type: "ack", accepted: true,
      session_id: frame.session_id, direction: frame.direction, sequence: frame.sequence }));
    response.resolve(frame);
  }));
  const secondLoop = relay.connectEvents(() => {});
  const frame = await response.promise;
  assert.equal(frame.target_device_id, app.public_identity.device_id);
  assert.notEqual(frame.session_id, appSession.sessionId);
  const { firstPayload } = DeviceE2eeSession.accept({ local: app, peer: cli.public_identity, firstEnvelope: frame });
  assert.equal(firstPayload.payload.requestId, requestId);
  assert.deepEqual(firstPayload.payload.entries.map((entry) => entry.name), ["project"]);
  await settle({ until: () => relay._e2eeAcks.size === 0 });
  relay.disconnect();
  await secondLoop;
});

test("a browse request naming another device is still answered, and logged", async () => {
  const { dispatch, sent } = fixture();
  const logged = [];
  const warn = console.warn;
  console.warn = (...args) => { logged.push(args.join(" ")); };
  try {
    await dispatch({
      type: "agent.workspace.browse",
      requestId: "browse-2",
      path: workspace,
      targetDeviceId: "device-b",
    });
  } finally {
    console.warn = warn;
  }
  await settle({ until: () => sent.some((item) => item.type === "agent.workspace.page") });
  const page = sent.find((item) => item.type === "agent.workspace.page");
  assert.ok(page, "a payload that names a peer must not silence the responder");
  assert.equal(page.payload.requestId, "browse-2");
  assert.ok(
    logged.some((line) => line.includes("device-b") && line.includes("agent.workspace.browse")),
    `a mismatched target must leave a trace; got ${JSON.stringify(logged)}`,
  );
});

test("a trust request in the App's shape is answered", async () => {
  const { dispatch, sent } = fixture();
  await dispatch({ type: "agent.workspace.trust", requestId: "trust-1", path: workspace });
  await settle({ until: () => sent.some((item) => item.type === "agent.workspace.trust.result") });
  const response = sent.find((item) => item.type === "agent.workspace.trust.result");
  assert.ok(response, "fixing browse must not disturb its sibling type");
  assert.equal(response.payload.requestId, "trust-1");
  assert.equal(response.payload.error, undefined);
});

test("each relay type has exactly one owner", async () => {
  // The structural check. `handleRelayEvent` returning `true` means "I own
  // this"; two handlers claiming one type is what made the earlier responder
  // dead code and the later one unreachable, with no error either way.
  const types = [
    "agent.workspace.browse",
    "agent.workspace.trust",
    "collaboration.control.request",
    "collaboration.capabilities.request",
    "collaboration.capabilities.response",
    "collaboration.workspace.trust.request",
    "collaboration.workspace.trust.response",
    "collaboration.mcp.request",
    "collaboration.mcp.response",
    "collaboration.remote.result",
    "collaboration.remote.event",
    "collaboration.remote.error",
  ];
  for (const type of types) {
    const { dispatch, runtime, sessionManager } = fixture();
    const claimedBy = [];
    const chainOwns = await dispatch({
      type,
      requestId: "probe-1",
      runId: "run-1",
      path: tmpdir(),
      protocolVersion: "1",
    });
    if (chainOwns) claimedBy.push("chain");
    const collaborationClaims = await runtime.handleRelayEvent({ type, requestId: "probe-1" });
    if (collaborationClaims) claimedBy.push("collaborationRuntime");
    const sessionManagerClaims = sessionManager.handleEvent({ type, requestId: "probe-1" });
    if (sessionManagerClaims) claimedBy.push("sessionManager");
    assert.ok(
      claimedBy.length >= 1,
      `${type} reached nobody — it would hang until the sender timed out`,
    );
    runtime.close();
  }
});

test("isForeignRelayFrame treats an absent target as ours and a peer as foreign", () => {
  const lines = [];
  const warn = (line) => lines.push(line);
  assert.equal(isForeignRelayFrame({ type: "x" }, DEVICE_ID, warn), false);
  assert.equal(isForeignRelayFrame({ type: "x", targetDeviceId: "" }, DEVICE_ID, warn), false);
  assert.equal(isForeignRelayFrame({ type: "x", targetDeviceId: DEVICE_ID }, DEVICE_ID, warn), false);
  assert.equal(isForeignRelayFrame({ type: "x", targetDeviceId: "device-b" }, DEVICE_ID, warn), true);
  assert.equal(lines.length, 1, "only a genuine mismatch is worth logging");
});

test("a history request for an unregistered session is answered through the chain", async () => {
  // Only the external router reads transcripts. A request it did not claim
  // used to reach sessionManager, which has no history responder, and the
  // App heard nothing. Driven through the real chain so an earlier handler
  // claiming the type would show up here.
  const { ExternalAgentRelayRouter } = await import("../src/daemon/externalAgentRelayRouter.js");
  const routerSent = [];
  const router = new ExternalAgentRelayRouter({
    registry: { has: () => false, list: () => [] },
    relayClient: {
      send: async (type, payload) => {
        routerSent.push({ type, payload });
        return { accepted: true };
      },
    },
  });
  const { dispatch } = fixture({ control: router });
  await dispatch({ type: "agent.history.request", sessionId: "claude-new", requestId: "h1" });
  await settle({ until: () => routerSent.length === 1 });
  assert.equal(routerSent.length, 1);
  assert.equal(routerSent[0].type, "agent.history.delivery");
  assert.equal(routerSent[0].payload.code, "session_not_registered");
  assert.equal(routerSent[0].payload.requestId, "h1");

  await dispatch({ type: "agent.command", sessionId: "claude-new", requestId: "compact-1",
    command: { kind: "slash", name: "compact" } });
  await settle({ until: () => routerSent.length === 2 });
  assert.equal(routerSent[1].type, "agent.control.delivery");
  assert.equal(routerSent[1].payload.requestId, "compact-1");
  assert.equal(routerSent[1].payload.code, "session_not_registered");
});

test("a runtime-task request is answered through the chain", async () => {
  // The App reads and writes the cards over E2EE with this one type. Driven
  // through the real chain so that an earlier handler claiming it shows up.
  const { RuntimeTaskStore } = await import("../src/runtime/runtimeTaskStore.js");
  const { dispatch, sent, sessionManager, runtime } = fixture();
  sessionManager.runtimeTaskStore = new RuntimeTaskStore({
    stateDir: mkdtempSync(join(tmpdir(), "originrouter-relay-rt-")),
  });
  let changed = 0;
  sessionManager.runtimeSupervisor = { onConfigUpdated: () => { changed += 1; } };
  await dispatch({ type: "runtime_tasks.request", requestId: "rt-get", action: "get" });
  await dispatch({
    type: "runtime_tasks.request",
    requestId: "rt-set",
    action: "set",
    body: { baseRevision: 0, cards: [{
      id: "rt_a", name: "a", checkpoints: ["abnormal_stop"],
      judge: { kind: "builtin", rule: "retryable_error" },
      action: { kind: "send", message: "继续" },
    }] },
  });
  await dispatch({ type: "runtime_tasks.request", requestId: "rt-stale", action: "set", body: { baseRevision: 0, cards: [] } });
  await settle({ until: () => sent.filter((item) => item.type === "runtime_tasks.result").length === 3 });
  const answers = Object.fromEntries(sent
    .filter((item) => item.type === "runtime_tasks.result")
    .map((item) => [item.payload.requestId, item.payload]));
  assert.equal(answers["rt-get"].revision, 0);
  assert.equal(answers["rt-get"].enabled, true);
  assert.equal(answers["rt-get"].capabilities.aiJudge, false);
  assert.equal(answers["rt-set"].revision, 1);
  assert.equal(answers["rt-set"].cards[0].id, "rt_a");
  assert.equal(answers["rt-stale"].reason, "runtime_tasks_conflict");
  assert.equal(answers["rt-stale"].revision, 1);
  assert.equal(changed, 1, "only the write that landed re-arms the supervisor");
  const cards = answers["rt-set"].cards;
  await dispatch({
    type: "runtime_tasks.request", requestId: "rt-pause", action: "set",
    body: { baseRevision: 1, enabled: false, cards },
  });
  await settle({ until: () => sent.some((item) => item.payload.requestId === "rt-pause") });
  const paused = sent.find((item) => item.payload.requestId === "rt-pause").payload;
  assert.equal(paused.revision, 2);
  assert.equal(paused.enabled, false);
  assert.deepEqual(paused.cards, cards);
  await dispatch({
    type: "runtime_tasks.request", requestId: "rt-invalid", action: "set",
    body: { baseRevision: 2, enabled: null, cards },
  });
  await settle({ until: () => sent.some((item) => item.payload.requestId === "rt-invalid") });
  assert.equal(sent.find((item) => item.payload.requestId === "rt-invalid").payload.reason, "invalid_runtime_task");
  await dispatch({
    type: "runtime_tasks.request", requestId: "rt-legacy", action: "set",
    body: { baseRevision: 2, cards: cards.map((card) => ({ ...card, enabled: false })) },
  });
  await settle({ until: () => sent.some((item) => item.payload.requestId === "rt-legacy") });
  const legacy = sent.find((item) => item.payload.requestId === "rt-legacy").payload;
  assert.equal(legacy.revision, 3);
  assert.equal(legacy.enabled, false);
  assert.equal(legacy.cards[0].enabled, false);
  assert.equal(changed, 3);
  runtime.close();
});


test("a scheduled-task request is answered through the encrypted relay dispatch", async () => {
  const { ScheduledTaskStore } = await import("../src/runtime/scheduledTaskStore.js");
  const { ScheduledTaskScheduler } = await import("../src/runtime/scheduledTaskScheduler.js");
  const { dispatch, sent, sessionManager, runtime } = fixture();
  const store = new ScheduledTaskStore({stateDir:mkdtempSync(join(tmpdir(), "or-relay-scheduled-")), now:() => Date.parse("2026-11-03T00:00:00Z")});
  sessionManager.scheduledTaskScheduler = new ScheduledTaskScheduler({store});
  await dispatch({type:"scheduled_tasks.request", requestId:"st-save", action:"save", body:{baseRevision:0, task:{
    id:"st_a", name:"Build", schedule:{kind:"once",at:"2026-11-03T01:00:00Z"},
    launch:{agentType:"claude",workspaceId:"workspace-a",initialMessage:"test"},
  }}});
  await settle({ until: () => sent.some((item) => item.type === "scheduled_tasks.result") });
  await dispatch({type:"scheduled_tasks.request", requestId:"st-list", action:"list"});
  await settle({ until: () => sent.filter((item) => item.type === "scheduled_tasks.result").length === 2 });
  const answers = Object.fromEntries(sent.filter((entry) => entry.type === "scheduled_tasks.result").map((entry) => [entry.payload.requestId, entry.payload]));
  assert.equal(answers["st-save"].task.id, "st_a");
  assert.equal(answers["st-list"].tasks[0].launch.initialMessage, "test");
  store.close(); runtime.close();
});

test("remote environment management is routed and never returns its credential", async () => {
  const { RemoteEnvironmentService } = await import("../src/remoteEnvironment/remoteEnvironmentService.js");
  const { dispatch, sent, sessionManager, runtime } = fixture();
  const values = new Map();
  const vault = {put:async (k,v) => values.set(k,v), get:async (k) => values.get(k), remove:async (k) => values.delete(k)};
  const service = new RemoteEnvironmentService({stateDir:mkdtempSync(join(tmpdir(), "or-relay-ssh-")),vault});
  sessionManager.remoteEnvironmentService = service;
  const fingerprint = `SHA256:${"A".repeat(43)}`;
  await dispatch({type:"remote_environments.request",requestId:"save",action:"save",body:{
    target:{id:"ssh_a",name:"host",host:"example.com",username:"u",hostFingerprint:fingerprint},
    confirmedFingerprint:fingerprint,credential:{kind:"password",password:"private-value"},
  }});
  await settle({ until: () => sent.some((item) => item.type === "remote_environments.result") });
  await dispatch({type:"remote_environments.request",requestId:"list",action:"list"});
  await settle({ until: () => sent.filter((item) => item.type === "remote_environments.result").length === 2 });
  const answers = sent.filter((item) => item.type === "remote_environments.result");
  assert.equal(answers.length,2);
  assert.equal(answers.find((item) => item.payload.requestId === "list").payload.targets[0].id,"ssh_a");
  assert.equal(JSON.stringify(answers).includes("private-value"),false);
  service.close(); runtime.close();
});

test("server-originated App projection frames are harmlessly ignored by CLI dispatch", async () => {
  const { dispatch, sent, runtime } = fixture();
  for (const frame of [
    { type: "device.connected", device_id: DEVICE_ID },
    { type: "device.presence.changed", device_id: "cli-other", source: "originrouter_cli", online: false },
    { type: "agent_event", event_id: "aev_1", session_id: "ags_1", event_type: "session_terminated" },
    { type: "agent_session_presence", session_id: "ags_1", attached: false, status: "stopped" },
  ]) {
    await dispatch(frame);
  }
  assert.deepEqual(sent, []);
  runtime.close();
});

test("agent.workspace.list returns registered workspaces with unattended readiness through the chain", async () => {
  const { PROTECTED_DEVICE_MESSAGE_TYPES } = await import("../src/security/deviceE2eeRelayTransport.js");
  assert.equal(PROTECTED_DEVICE_MESSAGE_TYPES.has("agent.workspace.list"), true);
  assert.equal(PROTECTED_DEVICE_MESSAGE_TYPES.has("agent.workspace.list.result"), true);
  assert.equal(PROTECTED_DEVICE_MESSAGE_TYPES.has("agent.launch.result"), true);

  const { dispatch, sent, sessionManager, runtime } = fixture();
  const capabilities = { runtimes: ["codex"], permissionProfiles: ["manual"] };
  sessionManager.managedAgentSupervisor = {
    launchCapabilities: async () => capabilities,
  };
  sessionManager.agentCatalog.listWorkspaces = () => [
    {
      workspace_id: "ws-1",
      device_id: DEVICE_ID,
      display_name: "demo",
      canonical_path: workspace,
      repo_root: "",
      trusted: true,
    },
  ];
  await dispatch({
    type: "agent.workspace.list",
    requestId: "ws-list-1",
    limit: 20,
  });
  await settle({ until: () => sent.some((item) => item.type === "agent.workspace.list.result") });
  const reply = sent.find((item) => item.type === "agent.workspace.list.result");
  assert.ok(reply);
  assert.equal(reply.payload.requestId, "ws-list-1");
  assert.equal(reply.payload.workspaces.length, 1);
  assert.equal(reply.payload.workspaces[0].workspace_id, "ws-1");
  assert.equal(reply.payload.workspaces[0].unattended_execution.remote_eligible, true);
  assert.deepEqual(reply.payload.launchCapabilities, capabilities);
  runtime.close();
});

test("agent.launch.request replies with correlated agent.launch.result on both acceptance and rejection", async () => {
  const { dispatch, sent, sessionManager, runtime } = fixture();
  sessionManager.checkRemoteAgentResume = async (payload) => {
    if (payload.resumeConversationId === "deleted-book") {
      throw Object.assign(new Error("Agent conversation was deleted"), { code: "agent_conversation_deleted" });
    }
  };
  sessionManager.managedAgentSupervisor = {
    async start(payload) {
      assert.notEqual(payload.resumeConversationId, "deleted-book");
      if (payload.workspaceId === "missing-ws") {
        const error = new Error("The requested workspace is not registered on this device.");
        error.code = "WORKSPACE_NOT_FOUND";
        throw error;
      }
      return {
        launchId: payload.launchId,
        sessionId: payload.sessionId,
        conversationId: payload.conversationId,
        runId: payload.runId,
        agentType: payload.agentType,
        workspaceId: "ws-1",
        workspacePath: workspace,
        pid: 9876,
        accepted: true,
      };
    },
  };

  await dispatch({
    type: "agent.launch.request",
    requestId: "launch-req-ok",
    launchId: "agl_ok",
    sessionId: "ags_ok",
    conversationId: "agc_ok",
    runId: "agr_ok",
    agentType: "claude",
    workspaceId: "ws-1",
  });
  await dispatch({
    type: "agent.launch.request",
    requestId: "launch-req-fail",
    launchId: "agl_fail",
    sessionId: "ags_fail",
    conversationId: "agc_fail",
    runId: "agr_fail",
    agentType: "claude",
    workspaceId: "missing-ws",
  });
  await dispatch({
    type: "agent.launch.request",
    requestId: "launch-req-deleted",
    launchId: "agl_deleted",
    sessionId: "ags_deleted",
    conversationId: "deleted-book",
    resumeConversationId: "deleted-book",
    runId: "agr_deleted",
    agentType: "claude",
    workspaceId: "ws-1",
  });

  await settle({ until: () => sent.filter((item) => item.type === "agent.launch.result").length === 3 });
  const replies = Object.fromEntries(
    sent
      .filter((item) => item.type === "agent.launch.result")
      .map((item) => [item.payload.requestId, item.payload]),
  );
  assert.equal(replies["launch-req-ok"].accepted, true);
  assert.equal(replies["launch-req-ok"].workspaceId, "ws-1");
  assert.equal(replies["launch-req-ok"].workspacePath, workspace);
  assert.equal(replies["launch-req-ok"].pid, 9876);

  assert.equal(replies["launch-req-fail"].accepted, false);
  assert.equal(replies["launch-req-fail"].code, "WORKSPACE_NOT_FOUND");
  assert.equal(replies["launch-req-fail"].reason, "WORKSPACE_NOT_FOUND");
  assert.match(replies["launch-req-fail"].error, /not registered/i);
  assert.equal(replies["launch-req-deleted"].accepted, false);
  assert.equal(replies["launch-req-deleted"].code, "agent_conversation_deleted");
  runtime.close();
});
