import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createTurnRewindHookObserver } from "../src/rewind/turnRewindHooks.js";
import { createRewindTurnTracker, countTranscriptTurns } from "../src/rewind/turnTracker.js";
import { FileHistoryStore, isAllowedConversationFile } from "../src/rewind/fileHistoryStore.js";
import { resolveSessionConversationFile } from "../src/rewind/conversationFileResolver.js";
import { prepareCodexFileChangeApproval } from "../src/runtime/codexAppServerPrimitives.js";
import { ExternalAgentRelayRouter } from "../src/daemon/externalAgentRelayRouter.js";
import { startLocalApi } from "../src/local/localApi.js";
import { ensureApiToken } from "../src/persistence/authToken.js";

test("Codex approval sends the file changes and before phase to the rewind observer", async () => {
  const changes = [{ path: "lib/edited.js", kind: "update" }];
  const calls = [];
  const rewindObserver = { onCodexFileChange: (...args) => calls.push(args) };
  const params = { sessionId: "s", turnId: "t", fileChanges: changes };
  assert.equal(await prepareCodexFileChangeApproval(params, { rewindObserver }), null);
  assert.deepEqual(calls, [[changes, { phase: "before" }]]);
});

test("Codex hooks unwrap legacy changes and capture relative paths within the workspace", (t) => {
  const root = mkdtempSync(join(tmpdir(), "or-rewind-codex-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, "repo");
  mkdirSync(join(workspace, "lib"), { recursive: true });
  const filePath = join(workspace, "lib", "edited.js");
  writeFileSync(filePath, "before\n");
  const store = new FileHistoryStore({ stateDir: join(root, "state") });
  const observer = createTurnRewindHookObserver({
    fileHistoryStore: store,
    sessionId: "s",
    workspace,
    engine: "codex",
    turnIdProvider: () => "t",
  });
  observer.onCodexFileChange({
    sessionId: "s",
    turnId: "t",
    workspace,
    fileChanges: [{ path: "lib/edited.js" }],
  }, { phase: "before" });
  writeFileSync(filePath, "after\n");
  observer.onCodexFileChange({ "lib/edited.js": { kind: "update" } }, { phase: "after" });
  const preview = store.previewRewind({ sessionId: "s", targetTurnId: "t" });
  assert.deepEqual(preview.files.map((file) => file.path), [realpathSync(filePath)]);
  assert.equal(preview.files[0].externalConflict, false);
  writeFileSync(filePath, "external edit\n");
  assert.equal(store.previewRewind({ sessionId: "s", targetTurnId: "t" }).files[0].externalConflict, true);
});

test("turnRewindHooks accepts the legacy store alias and dynamic turn fields", () => {
  const root = mkdtempSync(join(tmpdir(), "or-rewind-wiring-"));
  try {
    const stateDir = join(root, "state");
    const workspace = join(root, "repo");
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, "app.js"), "v1\n");
    const store = new FileHistoryStore({ stateDir });
    const tracker = createRewindTurnTracker();
    tracker.beginTurn({ messageId: "msg-1" });
    const observer = createTurnRewindHookObserver({
      store, // legacy alias must not silently become a no-op
      sessionId: () => "sess-1",
      engine: "claude",
      workspace: () => workspace,
      turnIdProvider: () => tracker.currentTurnId(),
      turnIndexProvider: () => tracker.currentTurnIndex(),
      messageIdProvider: () => tracker.currentMessageId(),
    });
    observer.onPreToolUse({
      tool_name: "Edit",
      tool_input: { file_path: join(workspace, "app.js") },
    });
    writeFileSync(join(workspace, "app.js"), "v2\n");
    observer.onPostToolUse({
      tool_name: "Edit",
      tool_input: { file_path: join(workspace, "app.js") },
    });
    const status = store.getStatus("sess-1");
    assert.equal(status.turns.length, 1);
    assert.equal(status.turns[0].turnId, "msg-1");
    assert.equal(status.turns[0].turnIndex, 0);
    assert.equal(status.turns[0].messageId, "msg-1");
    assert.equal(status.turns[0].fileCount, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("rewind turn tracker increments per turn and binds message ids", () => {
  const tracker = createRewindTurnTracker({ initialIndex: 2 });
  tracker.beginTurn({ messageId: "a" });
  assert.equal(tracker.currentTurnIndex(), 2);
  assert.equal(tracker.currentTurnId(), "a");
  assert.equal(tracker.currentMessageId(), "a");
  tracker.endTurn();
  tracker.beginTurn({ turnId: "native-1", messageId: "b" });
  assert.equal(tracker.currentTurnIndex(), 3);
  assert.equal(tracker.currentTurnId(), "native-1");
  assert.equal(tracker.currentMessageId(), "b");
});

test("previewRewind reports supportsChatRewind false when transcript cannot be resolved", () => {
  const root = mkdtempSync(join(tmpdir(), "or-rewind-chat-"));
  try {
    const store = new FileHistoryStore({ stateDir: join(root, "state") });
    const workspace = join(root, "repo");
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, "a.txt"), "a\n");
    store.captureBeforeWrite({ sessionId: "s", turnId: "t0", turnIndex: 0, filePath: join(workspace, "a.txt"), workspace, engine: "claude" });
    const missing = store.previewRewind({ sessionId: "s", targetTurnId: "t0", workspace, conversationFile: "" });
    assert.equal(missing.supportsChatRewind, false);
    const unknown = store.previewRewind({ sessionId: "s", targetTurnId: "t0", workspace });
    assert.equal(unknown.supportsChatRewind, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("resolveSessionConversationFile only returns whitelisted transcript paths", () => {
  const root = mkdtempSync(join(tmpdir(), "or-rewind-resolve-"));
  try {
    const outside = join(root, "outside.jsonl");
    writeFileSync(outside, "{}\n");
    assert.equal(isAllowedConversationFile(outside), true, "tmpdir is an allowed root in tests");
    const ctx = {
      externalAgentRegistry: {
        transcriptPathForSession: () => outside,
      },
    };
    assert.equal(resolveSessionConversationFile(ctx, "s1"), outside);
    const blank = { externalAgentRegistry: { transcriptPathForSession: () => "" } };
    assert.equal(resolveSessionConversationFile(blank, "s1"), "");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("local and relayed rewind and redo abort when the live session fails to stop", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "or-rewind-stop-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sessionId = "s1";
  const transcriptPath = join(root, "session.jsonl");
  const transcript = [
    { type: "user", uuid: "u1", message: { role: "user", content: "edit" } },
    { type: "assistant", uuid: "a1", parentUuid: "u1", message: { role: "assistant", content: "done" } },
  ].map((event) => JSON.stringify(event) + "\n").join("");
  writeFileSync(transcriptPath, transcript);
  const fileHistoryStore = new FileHistoryStore({ stateDir: root });
  const filePath = join(root, "app.js");
  writeFileSync(filePath, "before\n");
  fileHistoryStore.captureBeforeWrite({
    sessionId, turnId: "t1", turnIndex: 0, filePath, workspace: root, engine: "claude",
  });
  writeFileSync(filePath, "after\n");
  fileHistoryStore.recordAfterWrite({ sessionId, turnId: "t1", filePath });

  const stopAttempts = [];
  const registry = {
    has: (id) => id === sessionId,
    transcriptPathForSession: () => transcriptPath,
    sessionFacts: () => ({ agent: "claude" }),
    async stopSession(id) {
      stopAttempts.push(id);
      throw Object.assign(new Error("Live session did not stop"), {
        statusCode: 409, code: "rewind_session_stop_timeout",
      });
    },
  };
  const token = ensureApiToken(root);
  const apiTokenPath = join(root, "api.token");
  writeFileSync(apiTokenPath, token, { mode: 0o600 });
  const api = await startLocalApi({
    stateDir: root,
    bindAddress: "127.0.0.1",
    sessionManager: {},
    fileHistoryStore,
    externalAgentRegistry: registry,
  }, { port: 0, apiTokenPath });
  t.after(() => api.close());
  const replies = [];
  const router = new ExternalAgentRelayRouter({
    registry,
    relayClient: { send: async (type, body) => replies.push({ type, body }) },
  });
  router.fileHistoryStore = fileHistoryStore;

  async function expectStopTimeout(op, input) {
    const response = await fetch(`http://127.0.0.1:${api.port}/agent/local/sessions/${sessionId}/rewind/${op}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(input),
    });
    assert.equal(response.status, 409);
    assert.equal((await response.json()).reason, "rewind_session_stop_timeout");
    const type = `agent.rewind.${op}`;
    await router.handle({
      type, requestId: op, sessionId, ...input,
      __originrouterE2eeSessionId: "pair-1",
      __originrouterSourceDeviceId: "phone",
    });
    const { type: replyType, body } = replies.at(-1);
    assert.equal(replyType, `${type}.result`);
    assert.equal(body.ok, false);
    assert.equal(body.statusCode, 409);
    assert.equal(body.reason, "rewind_session_stop_timeout");
  }

  const rewind = { targetTurnId: "t1", mode: "code_and_chat" };
  await expectStopTimeout("execute", rewind);
  assert.equal(readFileSync(transcriptPath, "utf8"), transcript);
  assert.equal(readFileSync(filePath, "utf8"), "after\n");
  assert.deepEqual(fileHistoryStore.getStatus(sessionId).redoAnchors, []);

  const { anchorId } = await fileHistoryStore.executeRewind({
    sessionId, ...rewind, conversationFile: transcriptPath,
  });
  const rewoundTranscript = readFileSync(transcriptPath, "utf8");
  assert.notEqual(rewoundTranscript, transcript);
  await expectStopTimeout("redo", { anchorId });
  assert.equal(readFileSync(transcriptPath, "utf8"), rewoundTranscript);
  assert.equal(readFileSync(filePath, "utf8"), "before\n");
  assert.equal(fileHistoryStore.getStatus(sessionId).redoAnchors[0].anchorId, anchorId);
  assert.deepEqual(stopAttempts, [sessionId, sessionId, sessionId, sessionId]);
});

test("countTranscriptTurns counts completed turns in claude and codex transcripts", () => {
  const root = mkdtempSync(join(tmpdir(), "or-rewind-count-"));
  try {
    const claude = join(root, "c.jsonl");
    writeFileSync(claude, [
      { type: "user" },
      { type: "system", subtype: "turn_duration" },
      { type: "user" },
      { type: "system", subtype: "turn_duration" },
    ].map((r) => JSON.stringify(r)).join("\n"));
    assert.equal(countTranscriptTurns("claude", claude), 2);
    const codex = join(root, "x.jsonl");
    writeFileSync(codex, [
      { type: "event_msg", payload: { type: "task_complete" } },
    ].map((r) => JSON.stringify(r)).join("\n"));
    assert.equal(countTranscriptTurns("codex", codex), 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
