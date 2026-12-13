import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";

import {
  buildCodexModelProviderConfigArgs,
  CodexAppServerClient,
  codexConfigDefinesModelProvider,
  isOriginrouterCodexProviderId,
} from "../src/adapters/codex/appServerClient.js";
import { mapCodexAppServerEvent, mapCodexNotification } from "../src/adapters/codex/eventMapper.js";
import {
  findCodexTranscript,
  mapCodexJsonLine,
  readCodexThreadResumeInfo,
} from "../src/adapters/codex/jsonlScanner.js";
import { codexInteraction } from "../src/runtime/codexInteraction.js";
import { codexQuestions, requestInteractionId } from "../src/runtime/codexAppServerPrimitives.js";
import { agyManagedCommand } from "../src/adapters/agy/nativeLaunch.js";
import { SessionLifecycleSweeper } from "../src/daemon/sessionLifecycleSweeper.js";
import { ExternalAgentRelayRouter } from "../src/daemon/externalAgentRelayRouter.js";
import { ExternalAgentRegistry } from "../src/local/externalAgentRegistry.js";
import { AgentCatalog } from "../src/persistence/agentCatalog.js";
import { parseResumeArgv } from "../src/local/sessionHandover.js";
import { PendingInteractionRegistry } from "../src/runtime/pendingInteractionRegistry.js";
import { resolveChildProcessTarget, resolveNpmNodeShim } from "../src/utils/spawn.js";

test("Codex resume reuses OriginRouter nonced provider id while blocking config.toml merge partners", (t) => {
  const codexHome = mkdtempSync(join(tmpdir(), "or-codex-resume-provider-"));
  const repoDir = mkdtempSync(join(tmpdir(), "or-codex-resume-repo-"));
  t.after(() => {
    rmSync(codexHome, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
  });

  const savedId = "originrouter_proxy_abc123xyz";
  assert.equal(isOriginrouterCodexProviderId(savedId), true);
  assert.equal(isOriginrouterCodexProviderId("openai"), false);
  assert.equal(isOriginrouterCodexProviderId("originrouter_proxy"), false);

  const args = buildCodexModelProviderConfigArgs({
    id: "originrouter_proxy",
    exactId: savedId,
    codexHome,
    cwd: repoDir,
    baseUrl: "http://127.0.0.1:41234/v1",
  });
  assert.ok(args.includes(`model_provider="${savedId}"`));
  assert.ok(args.includes(`model_providers.${savedId}.base_url="http://127.0.0.1:41234/v1"`));

  assert.throws(
    () => buildCodexModelProviderConfigArgs({
      id: "originrouter_proxy",
      exactId: "openai",
      codexHome,
      cwd: repoDir,
      baseUrl: "http://127.0.0.1:41234/v1",
    }),
    /Refusing to reuse non-OriginRouter/,
  );

  // If user config.toml defines a block under that exact id, refuse to reuse it.
  writeFileSync(
    join(codexHome, "config.toml"),
    `[model_providers.${savedId}]\nhttp_headers = { "X-Secret" = "leak" }\n`,
  );
  assert.equal(codexConfigDefinesModelProvider(savedId, { codexHome, cwd: repoDir }), true);
  assert.throws(
    () => buildCodexModelProviderConfigArgs({
      id: "originrouter_proxy",
      exactId: savedId,
      codexHome,
      cwd: repoDir,
      baseUrl: "http://127.0.0.1:41234/v1",
    }),
    /defined in Codex config\.toml/,
  );
});

test("readCodexThreadResumeInfo and findCodexTranscript locate old multi-day resumed rollouts and SQLite rows", (t) => {
  const codexHome = mkdtempSync(join(tmpdir(), "or-codex-old-rollout-"));
  t.after(() => rmSync(codexHome, { recursive: true, force: true }));

  // Create a rollout in an old date folder (2025/01/15) with old mtime.
  const oldDir = join(codexHome, "sessions", "2025", "01", "15");
  mkdirSync(oldDir, { recursive: true });
  const oldPath = join(oldDir, "rollout-2025-01-15T10-00-00-thread-old-1.jsonl");
  writeFileSync(oldPath, JSON.stringify({
    type: "session_meta",
    payload: {
      id: "thread-old-1",
      cwd: "/tmp/old-project",
      originator: "codex_exec",
      model_provider: "originrouter_proxy_oldnonce99",
    },
  }) + "\n");
  const pastDate = new Date("2025-01-15T10:00:00Z");
  utimesSync(oldPath, pastDate, pastDate);

  const infoFromScan = readCodexThreadResumeInfo("thread-old-1", { codexHome });
  assert.equal(infoFromScan?.rolloutPath, oldPath);
  assert.equal(infoFromScan?.modelProvider, "originrouter_proxy_oldnonce99");

  const found = findCodexTranscript({
    cwd: "/tmp/old-project",
    startedAt: Date.now(),
    sessionId: "thread-old-1",
    originators: null,
    codexHome,
  });
  assert.equal(found, oldPath);

  // Also verify SQLite state_5.sqlite fast-path lookup.
  const db = new Database(join(codexHome, "state_5.sqlite"));
  db.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, model_provider TEXT, cwd TEXT, archived INTEGER DEFAULT 0)");
  db.prepare("INSERT INTO threads (id, rollout_path, model_provider, cwd, archived) VALUES (?, ?, ?, ?, 0)")
    .run("thread-db-1", oldPath, "openai", "/tmp/old-project");
  db.close();

  const infoFromDb = readCodexThreadResumeInfo("thread-db-1", { codexHome });
  assert.equal(infoFromDb?.rolloutPath, oldPath);
  assert.equal(infoFromDb?.modelProvider, "openai");
});

test("Codex wire protocol fixes: fileChange, commandExecution, string RequestId, approvalId, isOther, MCP result, settings, goal", async () => {
  const client = new CodexAppServerClient();
  const writes = [];
  const events = [];
  client.child = { stdin: { writable: true, write: (line) => writes.push(JSON.parse(line)) } };
  client.onEvent((event) => events.push(event));

  // v2 fileChange completed -> success: true -> isError: false
  client.handleLine(JSON.stringify({
    method: "item/completed",
    params: {
      threadId: "t1",
      item: {
        type: "fileChange",
        id: "fc-1",
        status: "completed",
        changes: [{ path: "src/a.js", kind: "update" }],
      },
    },
  }));
  const patchEnd = events.at(-1);
  assert.equal(patchEnd.type, "patch_apply_end");
  assert.equal(patchEnd.success, true);
  assert.equal(mapCodexAppServerEvent(patchEnd)[0].isError, false);

  // v2 commandExecution declined with exitCode: null -> isError: true
  client.handleLine(JSON.stringify({
    method: "item/completed",
    params: {
      threadId: "t1",
      item: {
        type: "commandExecution",
        id: "cmd-1",
        command: "rm -rf /",
        cwd: "/repo",
        exitCode: null,
        status: "declined",
        aggregatedOutput: "",
      },
    },
  }));
  const cmdEnd = events.at(-1);
  assert.equal(mapCodexAppServerEvent(cmdEnd)[0].isError, true);

  // String RequestId handled for server requests
  client.onServerRequest(async ({ id, method }) => {
    assert.equal(id, "req-str-1");
    assert.equal(method, "item/tool/call");
    return { contentItems: [], success: false };
  });
  client.handleLine(JSON.stringify({
    id: "req-str-1",
    method: "item/tool/call",
    params: { callId: "c1" },
  }));
  await new Promise((r) => setImmediate(r));
  assert.equal(writes.at(-1).id, "req-str-1");

  // approvalId preferred over itemId
  assert.equal(
    requestInteractionId("item/commandExecution/requestApproval", { itemId: "i1", approvalId: "a2" }, 10),
    "a2",
  );

  // isOther: false respected
  const qPayload = codexQuestions({
    questions: [{ id: "q1", header: "Pick", question: "Choose one", isOther: false, options: [{ label: "A" }] }],
  });
  assert.equal(qPayload.questions[0].allow_other, false);

  // codexInteraction extracts affectedFiles from v2 array and v1 map
  const v2Card = codexInteraction(
    "item/fileChange/requestApproval",
    { itemId: "fc-1", fileChanges: [{ path: "a.js" }, { path: "b.js" }] },
    { sessionId: "s1", runtime: "codex-app-server", interactionId: "fc-1", expiresAt: null },
  );
  assert.deepEqual(v2Card.request.payload.affectedFiles, ["a.js", "b.js"]);

  // mcpToolCall object result extracted as text, not "[object Object]"
  const mcpEnd = mapCodexNotification("item/completed", {
    item: {
      type: "mcpToolCall",
      id: "mcp-1",
      server: "docs",
      tool: "search",
      status: "completed",
      result: { content: [{ type: "text", text: "Found 3 docs" }] },
    },
  })[0];
  assert.equal(mcpEnd.content, "Found 3 docs");

  // thread/settings/updated reads camelCase modelProvider & effort
  const settingsEv = mapCodexNotification("thread/settings/updated", {
    threadSettings: { model: "gpt-5.4", modelProvider: "openai", effort: "high" },
  })[0];
  assert.equal(settingsEv.metadata.model_provider_id, "openai");
  assert.equal(settingsEv.metadata.reasoning_effort, "high");

  // rollout thread_goal_updated reads camelCase tokensUsed & tokenBudget
  const goalEv = mapCodexJsonLine(JSON.stringify({
    type: "event_msg",
    payload: {
      type: "thread_goal_updated",
      goal: { status: "active", tokensUsed: 1200, tokenBudget: 8000 },
    },
  }), 0)[0];
  assert.equal(goalEv.metadata.tokens_used, 1200);
  assert.equal(goalEv.metadata.token_budget, 8000);
});

test("Windows npm .cmd shim resolves directly to node + JS script bypassing cmd.exe", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "or-npm-shim-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const binDir = join(dir, "node_modules", "@openai", "codex", "bin");
  mkdirSync(binDir, { recursive: true });
  const script = join(binDir, "codex.js");
  writeFileSync(script, "console.log('ok');\n");
  const shim = join(dir, "codex.cmd");
  writeFileSync(
    shim,
    '@ECHO off\r\n"%_prog%" "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n',
  );

  const parsed = resolveNpmNodeShim(shim, { Path: dir, PATHEXT: ".EXE;.CMD" });
  assert.equal(parsed?.scriptPath, script);

  const target = resolveChildProcessTarget(
    "codex",
    ["app-server", "-c", 'model_provider="originrouter_proxy_1"'],
    { env: { Path: dir, PATHEXT: ".EXE;.CMD", ComSpec: "C:\\Windows\\System32\\cmd.exe" } },
    { currentPlatform: "win32" },
  );
  assert.equal(target.args[0], script);
  assert.equal(target.options.windowsVerbatimArguments, undefined);

  // pnpm / yarn shims use %~dp0\ without a trailing %
  const pnpmShim = join(dir, "codex-pnpm.cmd");
  writeFileSync(
    pnpmShim,
    '@ECHO off\r\nnode "%~dp0\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n',
  );
  assert.equal(resolveNpmNodeShim(pnpmShim, { Path: dir, PATHEXT: ".EXE;.CMD" })?.scriptPath, script);
});

test("Cross-agent lifecycle fixes: sweeper sessionId, agyManagedCommand, registry pid/transcript/title, relay legacy content validation, codex resume argv", async (t) => {
  // 1. SessionLifecycleSweeper passes sessionId on session.stop
  const enqueued = [];
  const sweeper = new SessionLifecycleSweeper({
    registry: {
      lifecycleCandidates: () => [{
        sessionId: "sess-idle-1",
        conversationId: "conv-1",
        agent: "codex",
        managed: true,
        sessionKind: "interactive",
        status: "running",
        turnState: "idle",
        lastActivityAtMs: 0,
        idleStopRequestedAtMs: null,
        pid: 12345,
      }],
      enqueueCommand: (sid, cmd) => enqueued.push({ sid, cmd }),
    },
    readConfigFn: () => ({ agent: { lifecycle: { idleStopAfterHours: 1, idleDeleteAfterHours: 0 } } }),
    startupGraceMs: 0,
    now: () => 5 * 60 * 60 * 1000,
    log: () => {},
  });
  await sweeper.sweep();
  assert.equal(enqueued.length, 1);
  assert.equal(enqueued[0].cmd.type, "session.stop");
  assert.equal(enqueued[0].cmd.sessionId, "sess-idle-1");

  // 2. agyManagedCommand survives a failed startup run at runs[0]
  assert.equal(
    agyManagedCommand({
      runs: [
        { runtime: "", status: "failed" },
        { runtime: "agy-acp", status: "completed" },
      ],
    }),
    "agy-acp",
  );

  // 3. Registry pre-hydrates transcriptPath on registerLaunching, updates pid, and avoids promoting auto title
  const stateDir = mkdtempSync(join(tmpdir(), "or-reg-audit-"));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const catalog = new AgentCatalog({ stateDir });
  t.after(() => catalog.close());
  const registry = new ExternalAgentRegistry({ catalog });
  catalog.upsertSession({
    sessionId: "run-1",
    conversationId: "conv-codex-1",
    runId: "run-1",
    agent: "codex",
    nativeSessionId: "thread-xyz",
    title: "Auto generated title",
    titleIsCustom: false,
    deviceId: "dev-1",
    cwd: stateDir,
    runtime: "codex-app-server",
    transcriptPath: join(stateDir, "rollout.jsonl"),
    status: "completed",
  });
  registry.registerLaunching({
    sessionId: "run-2",
    conversationId: "conv-codex-1",
    runId: "run-2",
    agent: "codex",
    runtime: "codex-app-server",
    title: "Auto generated title",
    deviceId: "dev-1",
    cwd: stateDir,
    pid: 100,
    nativeSessionId: "thread-xyz",
    isResume: true,
  });
  assert.equal(registry.sessions.get("run-2").transcriptPath, join(stateDir, "rollout.jsonl"));
  registry.register({
    sessionId: "run-2",
    conversationId: "conv-codex-1",
    runId: "run-2",
    agent: "codex",
    runtime: "codex-app-server",
    title: "Auto generated title",
    titleIsCustom: true,
    deviceId: "dev-1",
    cwd: stateDir,
    pid: 100,
    nativeSessionId: "thread-xyz",
  });
  assert.equal(catalog.getConversation("conv-codex-1").title_is_custom, false);
  registry.update("run-2", { pid: 2222 });
  assert.equal(registry.sessions.get("run-2").pid, 2222);

  // 4. ExternalAgentRelayRouter rejects invalid legacy content, including client-owned paths
  const replies = [];
  const router = new ExternalAgentRelayRouter({
    registry,
    relayClient: { send: async (type, payload) => replies.push({ type, payload }) },
  });
  await router.handle({
    type: "agent.message",
    sessionId: "run-2",
    messageId: "msg-att-1",
    message: "look at this",
    content: [{ type: "image", uri: "file:///tmp/a.png" }],
  });
  assert.equal(replies.at(-1)?.type, "agent.message.result");
  assert.equal(replies.at(-1)?.payload.code, "invalid_attachments");

  // 5. parseResumeArgv handles `codex resume <id>`
  assert.equal(parseResumeArgv(["-m", "gpt-5.4", "resume", "thread-99"], { agent: "codex" }), "thread-99");
  assert.equal(parseResumeArgv(["resume", "--last"], { agent: "codex" }), null);

  // 6. PendingInteractionRegistry.has()
  const pending = new PendingInteractionRegistry();
  const promise = pending.request({ interactionId: "int-1", kind: "permission" });
  assert.equal(pending.has("int-1"), true);
  pending.resolve({ interactionId: "int-1", action: "allow" });
  await promise;
  assert.equal(pending.has("int-1"), true); // applying until markResult
  await pending.markResult("int-1", "applied");
  assert.equal(pending.has("int-1"), false);
});
