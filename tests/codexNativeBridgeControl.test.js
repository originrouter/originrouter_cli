import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { WebSocket } from "ws";

import {
  clampCodexBridgePermission,
  codexBridgeArgs,
  startCodexNativeBridge,
} from "../src/adapters/codex/nativeBridge.js";
import { CodexAdapter } from "../src/adapters/codexAdapter.js";
import { handleRemoteEvent } from "../src/local/agentSessionPrimitives.js";
import { resolveWithAutonomy } from "../src/runtime/agentAutonomyPolicy.js";
import { protectedApprovalPolicy } from "../src/runtime/approvalPolicy.js";
import { PendingInteractionRegistry } from "../src/runtime/pendingInteractionRegistry.js";

test("launch and RPC permissions are pinned and deprecated explicit approval policies fail fast", () => {
  const cwd = process.cwd();
  const args = codexBridgeArgs(["-m", "originrouter-codex-model", "-s", "read-only", "-a", "never"], cwd);
  assert.ok(args.config.includes('model="originrouter-codex-model"'));
  assert.ok(args.config.includes('approvals_reviewer="user"'));
  assert.ok(args.config.includes('approval_policy="on-request"'));
  assert.ok(args.config.includes('sandbox_mode="read-only"'));
  assert.equal(args.tui.includes("-s"), false);
  assert.ok(codexBridgeArgs(["-s", "danger-full-access"], cwd).config.includes('sandbox_mode="workspace-write"'));
  assert.equal(codexBridgeArgs(["--no-daemon"], cwd), null);
  for (const flags of [["-a", "untrusted"], ["--ask-for-approval=untrusted"], ["-c", 'approval_policy="untrusted"']]) {
    assert.throws(() => codexBridgeArgs(flags, cwd), {
      code: "CODEX_APPROVAL_POLICY_UNSUPPORTED",
      exitCode: 64,
    });
  }
  for (const method of ["thread/start", "thread/resume", "thread/fork", "turn/start", "thread/settings/update"]) {
    const request = {
      approvalPolicy: "untrusted",
      approvalsReviewer: "auto_review",
      sandbox: "danger-full-access",
      sandboxPolicy: { type: "dangerFullAccess" },
    };
    const actual = clampCodexBridgePermission(method, request);
    assert.equal(actual.approvalPolicy, "on-request");
    assert.equal(actual.approvalsReviewer, "user");
    if (method.startsWith("thread/") && method !== "thread/settings/update") {
      assert.equal(actual.sandbox, "workspace-write");
      assert.equal(clampCodexBridgePermission(method, { sandbox: "read-only" }).sandbox, "read-only");
    } else {
      assert.deepEqual(actual.sandboxPolicy, {
        type: "workspaceWrite", writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false,
      });
      const strict = { type: "readOnly", networkAccess: false };
      assert.equal(clampCodexBridgePermission(method, { sandboxPolicy: strict }).sandboxPolicy, strict);
    }
  }
});

async function eventually(find) {
  const deadline = Date.now() + 2500;
  while (Date.now() < deadline) {
    const value = find();
    if (value) return value;
    await delay(5);
  }
  assert.fail("Expected bridge frame was not observed");
}

test("native bridge brokers auto and manual approvals, scopes cancellation, and confirms settings", async (t) => {
  const cwd = process.cwd();
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.kill = () => child.stdout.end();
  const childFrames = [];
  const terminalFrames = [];
  const cards = [];
  const results = [];
  const auto = [];
  let args;
  let profile = "manual";
  let aiWaiter = null;
  let lastSettings;
  const send = (frame) => child.stdout.write(JSON.stringify(frame) + "\n");
  const interactions = new PendingInteractionRegistry({
    onRequested: (card) => { cards.push(card); },
    onResult: (result) => { results.push(result); },
  });
  const bridge = await startCodexNativeBridge({
    launch: { command: "codex", args: ["--model", "originrouter-codex-model"] },
    cwd, env: {}, sessionId: "fixture", interactions,
    probe: async () => ({ ok: true, output: "--remote-auth-token-env" }),
    spawnServer: (_command, argv) => { args = argv; return child; },
    appendedDeveloperInstructions: "OriginRouter instructions",
    extraServerConfigArgs: ["-c", 'mcp_servers.originrouter_device.default_tools_approval_mode="approve"'],
    onSettingsUpdated: (settings) => { lastSettings = settings; },
    onAutoResolved: (_request, resolution) => { auto.push(resolution); },
    resolveInteraction: (request, { signal, onManualFallback }) => resolveWithAutonomy({
      profile, request, signal, workspaceRoot: cwd,
      approvalPolicy: profile === "custom" ? protectedApprovalPolicy() : null,
      requestInteraction: onManualFallback,
      aiReviewer: {
        review: () => new Promise((resolve) => { aiWaiter = { signal, resolve }; }),
      },
    }),
  });
  const reader = createInterface({ input: child.stdin });
  reader.on("line", (line) => {
    const frame = JSON.parse(line);
    childFrames.push(frame);
    if (frame.method === "thread/start") {
      send({ id: frame.id, result: { thread: { id: "main" }, model: frame.params.model, reasoningEffort: "high" } });
    }
    if (frame.method === "thread/settings/update") {
      send({ id: frame.id, result: {} });
      const { mode, settings } = frame.params.collaborationMode;
      send({ method: "thread/settings/updated", params: {
        threadId: frame.params.threadId,
        threadSettings: { collaborationMode: {
          mode, settings: { ...settings, reasoning_effort: settings.reasoning_effort ?? "medium" },
        } },
      } });
    }
  });
  const socket = new WebSocket(bridge.launch.args[1], {
    headers: { authorization: `Bearer ${bridge.launch.env.ORIGINROUTER_CODEX_TUI_TOKEN}` },
  });
  t.after(() => { bridge.close(); reader.close(); });
  socket.on("message", (raw) => terminalFrames.push(JSON.parse(raw)));
  await once(socket, "open");
  bridge.onRegistered();
  const terminalSend = (frame) => socket.send(JSON.stringify(frame));
  const terminalReply = (id, decision) => terminalSend({ id, result: { decision } });
  const requestApproval = (id, threadId = "main", turnId = "one") => send({
    id, method: "item/commandExecution/requestApproval",
    params: { threadId, turnId, cwd, command: "git status" },
  });
  const resolveNative = (id) => send({ method: "serverRequest/resolved", params: { requestId: id, threadId: "main" } });
  terminalSend({ id: "thread", method: "thread/start", params: { model: "originrouter-codex-model", developerInstructions: "TUI instructions" } });
  await eventually(() => terminalFrames.find((frame) => frame.id === "thread"));
  assert.equal(childFrames[0].params.developerInstructions, "TUI instructions\n\nOriginRouter instructions");
  assert.ok(args.includes('mcp_servers.originrouter_device.default_tools_approval_mode="approve"'));
  for (const [id, existing] of [
    ["resume-new", "TUI instructions"],
    ["resume-already-injected", "TUI instructions\n\nOriginRouter instructions"],
  ]) {
    terminalSend({ id, method: "thread/resume", params: { threadId: "main", developerInstructions: existing } });
    const resumed = await eventually(() => childFrames.find(frame => frame.id === id));
    assert.equal(resumed.params.developerInstructions, "TUI instructions\n\nOriginRouter instructions");
  }

  for (const [index, mode] of ["guarded", "unrestricted", "custom"].entries()) {
    profile = mode;
    const id = index + 20;
    requestApproval(id);
    const response = await eventually(() => childFrames.find((frame) => frame.id === id));
    assert.equal(response.result.decision, "accept");
    resolveNative(id);
  }
  await eventually(() => auto.length === 3);
  assert.equal(cards.length, 0);
  assert.equal(terminalFrames.some((frame) => frame.method === "item/commandExecution/requestApproval"), false);

  profile = "ai_review";
  requestApproval(31);
  const firstReview = await eventually(() => aiWaiter);
  assert.equal(bridge.hasPendingInputOutsideTurn("one"), false);
  assert.equal(bridge.hasPendingInputOutsideTurn("another-turn"), true);
  send({ method: "turn/completed", params: { threadId: "side", turn: { id: "one" } } });
  await delay(25);
  assert.equal(firstReview.signal.aborted, false);
  send({ method: "turn/completed", params: { threadId: "main", turn: { id: "one" } } });
  await eventually(() => firstReview.signal.aborted);
  firstReview.resolve({ decision: "escalate" });
  await delay(25);
  assert.equal(terminalFrames.some((frame) => frame.id === 31), false);
  assert.equal(cards.length, 0);

  aiWaiter = null;
  requestApproval(32);
  const secondReview = await eventually(() => aiWaiter);
  resolveNative(32);
  await eventually(() => secondReview.signal.aborted);
  secondReview.resolve({ decision: "allow", confidence: 1, risk: "low" });
  await delay(25);
  assert.equal(childFrames.some((frame) => frame.id === 32), false);

  aiWaiter = null;
  requestApproval(33, "main", null);
  const unscopedReview = await eventually(() => aiWaiter);
  send({ method: "turn/completed", params: { threadId: "side", turn: { id: "one" } } });
  await delay(25);
  assert.equal(unscopedReview.signal.aborted, false);
  send({ method: "turn/completed", params: { threadId: "main", turn: { id: "two" } } });
  await eventually(() => unscopedReview.signal.aborted);
  unscopedReview.resolve({ decision: "escalate" });
  await delay(25);
  assert.equal(terminalFrames.some((frame) => frame.id === 33), false);

  profile = "manual";
  requestApproval(41);
  await eventually(() => terminalFrames.find((frame) => frame.id === 41));
  const firstCard = await eventually(() => cards[0]);
  terminalReply(41, "decline");
  await eventually(() => childFrames.find((frame) => frame.id === 41));
  resolveNative(41);
  assert.equal((await eventually(() => results.find((result) => result.interactionId === firstCard.interactionId))).status, "canceled");
  interactions.resolve({ interactionId: firstCard.interactionId, action: "allow" });
  terminalReply(41, "accept");
  await delay(25);
  assert.equal(childFrames.filter((frame) => frame.id === 41).length, 1);

  requestApproval(42);
  await eventually(() => terminalFrames.find((frame) => frame.id === 42));
  const secondCard = await eventually(() => cards[1]);
  interactions.resolve({ interactionId: secondCard.interactionId, action: "allow" });
  const winner = await eventually(() => childFrames.find((frame) => frame.id === 42));
  assert.equal(winner.result.decision, "accept");
  terminalReply(42, "decline");
  resolveNative(42);
  assert.equal((await eventually(() => results.find((result) => result.interactionId === secondCard.interactionId))).status, "applied");
  assert.equal(childFrames.filter((frame) => frame.id === 42).length, 1);

  const adapter = new CodexAdapter();
  adapter.nativeBridge = bridge;
  adapter.nativeThread = { id: "main" };
  adapter.setModelContext({ model: "gpt-5.4" });
  assert.equal(await adapter.setMode({ mode: "plan" }), true);
  assert.equal(await adapter.setEffort({ effort: "xhigh" }), true);
  assert.equal(lastSettings.mode, "plan");
  assert.equal(lastSettings.effort, "xhigh");
  assert.equal(lastSettings.model, "originrouter-codex-model");
  await adapter.changeSettings({ effort: null });
  assert.equal(lastSettings.effort, "medium");
  assert.equal(lastSettings.mode, "plan");
});

test("settings observed before registration are queued for the first structured drain", () => {
  const adapter = new CodexAdapter();
  adapter.nativeBridge = {};
  const delivered = [];
  let ready = false;
  adapter.sendControlStatus = (event) => {
    if (!ready) return false;
    delivered.push(event);
    return true;
  };
  const announced = adapter.modeStatusEvent();
  adapter.publishControlStatus(announced);
  assert.deepEqual(delivered, []);
  ready = true;
  assert.deepEqual(adapter.scanStructuredEvents(), [announced]);
  const updated = adapter.effortStatusEvent();
  adapter.publishControlStatus(updated);
  assert.deepEqual(delivered, [updated]);
  assert.deepEqual(adapter.scanStructuredEvents(), []);
});

test("missing mode support returns a correlated refusal instead of a successful no-op", async () => {
  let refused = null;
  const packet = { sessionId: "fixture", type: "agent.mode.set", requestId: "r1" };
  assert.equal(handleRemoteEvent(packet, { sessionId: "fixture" }), false);
  assert.equal(await handleRemoteEvent(packet, {
    sessionId: "fixture",
    rejectUnsupportedMode: (value) => { refused = value.requestId; return false; },
  }), false);
  assert.equal(refused, "r1");
});
