import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createTurnRewindHookObserver } from "../src/rewind/turnRewindHooks.js";
import { createRewindTurnTracker, countTranscriptTurns } from "../src/rewind/turnTracker.js";
import { FileHistoryStore, isAllowedConversationFile } from "../src/rewind/fileHistoryStore.js";
import { resolveSessionConversationFile } from "../src/rewind/conversationFileResolver.js";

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
