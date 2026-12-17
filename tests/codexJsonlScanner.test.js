import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import test from "node:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mapCodexNotification } from "../src/adapters/codex/eventMapper.js";

import {
  CodexJsonlScanner,
  findCodexTranscript,
  mapCodexJsonLine,
  readCodexConversationHistory,
} from "../src/adapters/codex/jsonlScanner.js";

const lines = [
  {
    timestamp: "2026-07-16T23:59:59Z",
    type: "event_msg",
    payload: {
      type: "thread_settings_applied",
      thread_settings: {
        model: "gpt-5.5",
        model_provider_id: "originrouter",
        approval_policy: "on-request",
        reasoning_effort: "high",
        collaboration_mode: { mode: "default", settings: { developer_instructions: "do not forward" } },
        permission_profile: { type: "managed", file_system: { secret: "do not forward" } },
        cwd: "/repo",
      },
    },
  },
  { timestamp: "2026-07-17T00:00:00Z", type: "event_msg", payload: { type: "task_started", turn_id: "turn-1" } },
  { timestamp: "2026-07-17T00:00:01Z", type: "event_msg", payload: { type: "user_message", message: "hello" } },
  { timestamp: "2026-07-17T00:00:02Z", type: "event_msg", payload: { type: "agent_message", message: "hi" } },
  { timestamp: "2026-07-17T00:00:03Z", type: "response_item", payload: { type: "function_call", call_id: "call-1", name: "exec", arguments: { cmd: "pwd" } } },
  { timestamp: "2026-07-17T00:00:04Z", type: "response_item", payload: { type: "function_call_output", call_id: "call-1", output: "ok" } },
  { timestamp: "2026-07-17T00:00:05Z", type: "event_msg", payload: { type: "task_complete", turn_id: "turn-1" } },
  { timestamp: "2026-07-17T00:00:06Z", type: "event_msg", payload: { type: "context_compacted" } },
  { timestamp: "2026-07-17T00:00:07Z", type: "event_msg", payload: { type: "thread_rolled_back", num_turns: 2 } },
  { timestamp: "2026-07-17T00:00:08Z", type: "response_item", payload: { type: "reasoning", summary: [{ type: "summary_text", text: "Compared both routes" }], encrypted_content: "private" } },
  { timestamp: "2026-07-17T00:00:09Z", type: "response_item", payload: { type: "web_search_call", status: "completed", action: { type: "search", query: "OriginRouter docs" } } },
];

assert.deepEqual(
  lines.flatMap((line, index) => mapCodexJsonLine(JSON.stringify(line), index)).map((event) => event.type),
  [
    "agent.activity",
    "agent.task.started",
    "user.text",
    "agent.text",
    "agent.tool_call.start",
    "agent.tool_call.end",
    "agent.task.complete",
    "agent.activity",
    "agent.activity",
    "agent.thinking",
    "agent.tool_call.end",
  ],
);

const settingsEvent = mapCodexJsonLine(JSON.stringify(lines[0]), 0)[0];

test("Codex sleep rollout pairs the namespaced JSON call with one completed item", (t) => {
  const root = mkdtempSync(join(tmpdir(), "codex-sleep-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const id = "wait-1";
  const records = [
    { type: "response_item", payload: { type: "function_call", call_id: id,
      namespace: "clock", name: "sleep", arguments: '{"duration_ms":30000}' } },
    { type: "event_msg", payload: { type: "item_completed", turn_id: "turn-1",
      item: { type: "Extension", kind: "clock.sleep", id, durationMs: 30_000 } } },
    { type: "response_item", payload: { type: "function_call_output", call_id: id, output: "Sleep completed." } },
  ];
  for (const [index, source] of [records, [records[0], records[2], records[1]], [records[1]]].entries()) {
    const path = join(root, `${index}.jsonl`);
    writeFileSync(path, source.map(JSON.stringify).join("\n") + "\n");
    const events = readCodexConversationHistory(path).messages.map(message => message.event);
    const ends = events.filter(event => event.type === "agent.tool_call.end");
    assert.equal(ends.length, 1);
    assert.equal(ends[0].callId, id);
    assert.equal(ends[0].input.duration_ms, 30_000);
    if (source.length > 1) {
      assert.equal(events[0].tool, "clock.sleep");
      assert.equal(events[0].input.duration_ms, 30_000);
      assert.equal(ends[0].content, "Sleep completed.");
    }
  }
});

const compactRollout = join(mkdtempSync(join(tmpdir(), "codex-compaction-")), "session.jsonl");
const compactItem = { type: "ContextCompaction", id: "compact-1" };
writeFileSync(compactRollout, [
  { type: "compacted", payload: { replacement_history: ["private summary"] } },
  { type: "event_msg", payload: { type: "item_completed", turn_id: "turn-1", item: compactItem } },
  { type: "event_msg", payload: { type: "task_complete", turn_id: "turn-1" } },
].map(JSON.stringify).join("\n") + "\n");
const projectedCompactions = readCodexConversationHistory(compactRollout).messages
  .filter(message => message.event?.activity === "context_compacted");
const realTimeCompaction = mapCodexNotification("item/completed", {
  turnId: "turn-1", item: { ...compactItem, type: "contextCompaction" },
})[0];
assert.equal(projectedCompactions.length, 1);
assert.equal(projectedCompactions[0].messageId, realTimeCompaction.eventId);
assert.equal(projectedCompactions[0].event.operationId, realTimeCompaction.operationId);
assert.ok(!JSON.stringify(projectedCompactions).includes("private summary"));

test("a raw compaction at EOF is emitted once and a late item replaces it", (t) => {
  const root = mkdtempSync(join(tmpdir(), "codex-compaction-eof-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const turnId of [undefined, "turn-1"]) {
    const path = join(root, `${turnId}.jsonl`);
    let now = 0;
    const scanner = new CodexJsonlScanner({ cwd: root, startedAt: 0, now: () => now });
    scanner.transcriptPath = path;
    writeFileSync(path, JSON.stringify({ type: "compacted", payload: { turn_id: turnId } }) + "\n");
    assert.deepEqual(scanner.scan(), []);
    now = 1000;
    const [fallback] = scanner.scan();
    assert.equal(fallback.phase, "completed");
    assert.deepEqual(scanner.scan(), []);
    appendFileSync(path, JSON.stringify({ type: "event_msg", payload: {
      type: "item_completed", turn_id: "turn-1", item: compactItem,
    } }) + "\n");
    const [canonical] = scanner.scan();
    assert.equal(canonical.eventId, realTimeCompaction.eventId);
    assert.equal(canonical.replacesOperationId, fallback.operationId || fallback.eventId);
    assert.deepEqual(readCodexConversationHistory(path).messages.map(item => item.messageId), [canonical.eventId]);
  }
  const [legacy] = mapCodexNotification("thread/compacted", { turnId: "turn-1" });
  assert.equal(legacy.phase, "completed");
  assert.equal(legacy.operationId, "codex_compact_turn_turn-1");
});

test("Codex review items produce one event per phase with identical live and history IDs", (t) => {
  const root = mkdtempSync(join(tmpdir(), "codex-review-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "review.jsonl");
  const reviewItems = [
    { type: "enteredReviewMode", id: "review-start", review: "review the diff" },
    { type: "exitedReviewMode", id: "review-end", review: "one finding" },
  ];
  const turnId = "review-turn";
  const live = reviewItems.flatMap(item => ["item/started", "item/completed"]
    .flatMap(method => mapCodexNotification(method, { turnId, item })));
  writeFileSync(path, reviewItems.flatMap(item => ["item_started", "item_completed"].map(type => ({
    type: "event_msg", payload: { type, turn_id: turnId,
      item: { ...item, type: item.type[0].toUpperCase() + item.type.slice(1) } },
  }))).map(JSON.stringify).join("\n") + "\n");
  assert.deepEqual(live.map(event => event.type), ["review.started", "review.completed"]);
  assert.deepEqual(readCodexConversationHistory(path).messages.map(item => item.messageId), live.map(event => event.eventId));
});
for (const [itemType, expectedType] of [["UserMessage", "user.text"], ["AgentMessage", "agent.text"]]) {
  const events = mapCodexJsonLine(JSON.stringify({
    type: "event_msg", payload: { type: "item_completed", item: { type: itemType, content: [{ type: "text", text: "visible" }] } },
  }), 0);
  assert.deepEqual(events.map(({ type, text }) => [type, text]), [[expectedType, "visible"]]);
}
assert.deepEqual(mapCodexJsonLine(JSON.stringify({
  type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "internal environment" }] },
}), 0), []);
assert.equal(settingsEvent.activity, "settings_applied");
assert.equal(settingsEvent.metadata.model, "gpt-5.5");
assert.equal(settingsEvent.metadata.permission_profile, "managed");
assert.equal(JSON.stringify(settingsEvent).includes("developer_instructions"), false);
assert.equal(JSON.stringify(settingsEvent).includes("do not forward"), false);

const privateThinkingEvents = mapCodexJsonLine(JSON.stringify({
  timestamp: "2026-07-17T00:00:10Z",
  type: "event_msg",
  payload: {
    type: "agent_message",
    message: "<think>private chain of thought</think>\nVisible answer",
  },
}), 99);
assert.deepEqual(privateThinkingEvents.map((event) => event.type), [
  "agent.thinking",
  "agent.text",
]);
assert.equal(privateThinkingEvents[0].text, "");
assert.equal(privateThinkingEvents[1].text, "Visible answer");
assert.equal(JSON.stringify(privateThinkingEvents).includes("private chain of thought"), false);

const dir = mkdtempSync(join(tmpdir(), "originrouter-codex-jsonl-"));
const path = join(dir, "rollout.jsonl");
writeFileSync(path, lines.map(JSON.stringify).join("\n"));
const history = readCodexConversationHistory(path, { limit: 20 });
const historyText = history.messages.filter((item) => item.role !== "event");
assert.deepEqual(historyText.map((item) => `${item.role}:${item.text}`), [
  "user:hello",
  "assistant:hi",
]);
const nullCursorHistory = readCodexConversationHistory(path, {
  beforeCursor: null,
  limit: 20,
});
assert.deepEqual(
  nullCursorHistory.messages.map((item) => item.messageId),
  history.messages.map((item) => item.messageId),
  "a null cursor must load the latest history page",
);
assert.deepEqual(
  history.messages.filter((item) => item.role === "event").map((item) => item.event.type),
  [
    "agent.activity",
    "agent.task.started",
    "agent.tool_call.start",
    "agent.tool_call.end",
    "agent.task.complete",
    "agent.activity",
    "agent.activity",
    "agent.thinking",
    "agent.tool_call.end",
  ],
);
const liveAssistant = mapCodexJsonLine(JSON.stringify(lines[3]), 3)[0];
assert.equal(liveAssistant.eventId, historyText[1].messageId);

const scanner = new CodexJsonlScanner({ cwd: dir, startedAt: Date.parse("2026-07-16T00:00:00Z") });
scanner.transcriptPath = path;
assert.equal(scanner.scan().length, 11);
assert.equal(scanner.scan().length, 0);

const originalCodexHome = process.env.CODEX_HOME;
const codexHome = mkdtempSync(join(tmpdir(), "originrouter-codex-home-"));
process.env.CODEX_HOME = codexHome;
const now = new Date();
const sessionDir = join(
  codexHome,
  "sessions",
  String(now.getFullYear()),
  String(now.getMonth() + 1).padStart(2, "0"),
  String(now.getDate()).padStart(2, "0"),
);
mkdirSync(sessionDir, { recursive: true });
const managedPath = join(sessionDir, "managed.jsonl");
writeFileSync(managedPath, JSON.stringify({
  type: "session_meta",
  payload: {
    session_id: "managed-thread-1",
    cwd: "/managed/repo",
    originator: "originrouter-managed",
  },
}));
assert.equal(findCodexTranscript({
  cwd: "/managed/repo",
  startedAt: Date.now() - 5000,
  sessionId: "managed-thread-1",
  originators: null,
}), managedPath);
const execPath = join(sessionDir, "exec.jsonl");
writeFileSync(execPath, JSON.stringify({
  type: "session_meta",
  payload: {
    session_id: "exec-thread-1",
    cwd: "/exec/repo",
    originator: "codex_exec",
  },
}));
assert.equal(findCodexTranscript({
  cwd: "/exec/repo",
  startedAt: Date.now() - 5000,
}), execPath);
const childPath = join(sessionDir, "child.jsonl");
writeFileSync(childPath, JSON.stringify({
  type: "session_meta",
  payload: { id: "worker", session_id: "primary", cwd: "/still-starting", originator: "codex-tui",
    parent_thread_id: "primary", source: { subagent: { thread_spawn: { parent_thread_id: "primary" } } } },
}) + "\n");
const fallback = new CodexJsonlScanner({ cwd: "/still-starting", startedAt: Date.now() });
assert.deepEqual(fallback.scan(), []);
assert.equal(findCodexTranscript({ cwd: "/still-starting", startedAt: fallback.startedAt, sessionId: "primary" }), null);
assert.equal(findCodexTranscript({ cwd: "/still-starting", startedAt: fallback.startedAt, sessionId: "worker" }), childPath);
const primaryPath = join(sessionDir, "primary.jsonl");
writeFileSync(primaryPath, JSON.stringify({
  type: "session_meta", payload: { id: "primary", cwd: "/still-starting", originator: "codex-tui", source: "cli" },
}) + "\n");
assert.deepEqual(fallback.scan().map(event => event.sessionId), ["primary"]);
assert.equal(mapCodexJsonLine(JSON.stringify({ type: "session_meta",
  payload: { session_id: "primary", id: "fork", forked_from_id: "primary" } }))[0].sessionId, "fork");
if (originalCodexHome == null) delete process.env.CODEX_HOME;
else process.env.CODEX_HOME = originalCodexHome;

// Large tool outputs must be compacted on history pages and pages must obey
// the 96KB E2EE budget so dialogue turns fit alongside tool calls.
{
  const heavyPath = join(dir, "heavy-rollout.jsonl");
  const bigOut = "z".repeat(45_000);
  const heavyLines = [
    { timestamp: "2026-07-17T00:00:01Z", type: "event_msg", payload: { type: "user_message", message: "check files" } },
    { timestamp: "2026-07-17T00:00:02Z", type: "response_item", payload: { type: "function_call", call_id: "c1", name: "exec", arguments: { cmd: "cat a" } } },
    { timestamp: "2026-07-17T00:00:03Z", type: "response_item", payload: { type: "function_call_output", call_id: "c1", output: bigOut } },
    { timestamp: "2026-07-17T00:00:04Z", type: "response_item", payload: { type: "function_call", call_id: "c2", name: "exec", arguments: { cmd: "cat b" } } },
    { timestamp: "2026-07-17T00:00:05Z", type: "response_item", payload: { type: "function_call_output", call_id: "c2", output: [{ type: "input_text", text: bigOut }] } },
    { timestamp: "2026-07-17T00:00:06Z", type: "response_item", payload: { type: "function_call", call_id: "c3", name: "exec", arguments: { cmd: "cat c" } } },
    { timestamp: "2026-07-17T00:00:07Z", type: "response_item", payload: { type: "function_call_output", call_id: "c3", output: { stdout: bigOut } } },
    { timestamp: "2026-07-17T00:00:08Z", type: "event_msg", payload: { type: "agent_message", message: "all good" } },
  ];
  writeFileSync(heavyPath, heavyLines.map(JSON.stringify).join("\n"));
  const page = readCodexConversationHistory(heavyPath, { limit: 50 });
  const dialogue = page.messages.filter((m) => m.role !== "event").map((m) => m.text);
  assert.deepEqual(dialogue, ["check files", "all good"]);
  const toolEnds = page.messages.filter((m) => m.event?.type === "agent.tool_call.end");
  assert.equal(toolEnds.length, 3);
  assert.ok(typeof toolEnds[0].event.content === "string" && toolEnds[0].event.content.length <= 4096);
  assert.ok(Array.isArray(toolEnds[1].event.content) && toolEnds[1].event.content[0].text.length <= 4096);
  assert.ok(typeof toolEnds[2].event.content === "string" && toolEnds[2].event.content.length <= 4096);
  const encodedBytes = page.messages.reduce((sum, item) => sum + Buffer.byteLength(JSON.stringify(item), "utf8"), 0);
  assert.ok(encodedBytes <= 96 * 1024);

  // Many large prose messages still paginate under 96KB.
  const multiPagePath = join(dir, "multi-page.jsonl");
  const manyLines = Array.from({ length: 8 }, (_, idx) => ({
    timestamp: `2026-07-17T00:00:${String(idx).padStart(2, "0")}Z`,
    type: "event_msg",
    payload: { type: "agent_message", message: `${idx}:${"m".repeat(25_000)}` },
  }));
  writeFileSync(multiPagePath, manyLines.map(JSON.stringify).join("\n"));
  const firstPage = readCodexConversationHistory(multiPagePath, { limit: 50 });
  assert.equal(firstPage.hasMore, true);
  assert.ok(firstPage.nextCursor !== null);
  const firstPageBytes = firstPage.messages.reduce((sum, item) => sum + Buffer.byteLength(JSON.stringify(item), "utf8"), 0);
  assert.ok(firstPageBytes <= 96 * 1024);

  // Appending invalidates the (path, size, mtimeMs) parse cache.
  writeFileSync(
    heavyPath,
    [
      ...heavyLines,
      { timestamp: "2026-07-17T00:00:09Z", type: "event_msg", payload: { type: "user_message", message: "follow up" } },
    ].map(JSON.stringify).join("\n"),
  );
  const refreshed = readCodexConversationHistory(heavyPath, { limit: 50 });
  assert.equal(refreshed.messages.at(-1)?.text, "follow up");
}

console.log("codex jsonl scanner tests ok");
