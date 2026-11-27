import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  claudeTranscriptPathForSession,
  readClaudeConversationHistory,
} from "../src/runtime/claudeConversationHistory.js";
import { mapClaudeJsonLine } from "../src/adapters/claude/jsonlScanner.js";

const dir = mkdtempSync(join(tmpdir(), "originrouter-history-"));
const transcript = join(dir, "session.jsonl");
const rows = [
  { type: "user", uuid: "u1", timestamp: "2026-07-17T00:00:00Z", message: { content: "one" } },
  { type: "assistant", uuid: "a1", timestamp: "2026-07-17T00:00:01Z", message: { content: [{ type: "text", text: "two" }] } },
  { type: "assistant", uuid: "tool", message: { content: [{ type: "tool_use", name: "Read" }] } },
  { type: "user", uuid: "u2", timestamp: "2026-07-17T00:00:02Z", message: { content: [{ type: "text", text: "three" }] } },
  { type: "assistant", uuid: "a2", timestamp: "2026-07-17T00:00:03Z", message: { content: [{ type: "text", text: "four" }] } },
  { type: "system", subtype: "local_command_output", uuid: "cmd1", timestamp: "2026-07-17T00:00:04Z", content: "usage: 42%" },
];
writeFileSync(transcript, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);

const latest = readClaudeConversationHistory(transcript, { limit: 2 });
assert.deepEqual(latest.messages.map((item) => item.text), ["four", "usage: 42%"]);
assert.equal(latest.nextCursor, "4");
assert.equal(latest.hasMore, true);

const older = readClaudeConversationHistory(transcript, {
  beforeCursor: latest.nextCursor,
  limit: 3,
});
assert.deepEqual(older.messages.map((item) => item.text), ["two", undefined, "three"]);
assert.equal(older.messages[1].event.type, "agent.tool_call.start");
assert.equal(older.messages[1].event.tool, "Read");
assert.equal(older.nextCursor, "1");
assert.equal(older.hasMore, true);
assert.ok(older.messages.every((item) => !Object.hasOwn(item, "transcriptPath")));

const oldest = readClaudeConversationHistory(transcript, {
  beforeCursor: older.nextCursor,
  limit: 3,
});
assert.deepEqual(oldest.messages.map((item) => item.text), ["one"]);
assert.equal(oldest.nextCursor, null);
assert.equal(oldest.hasMore, false);

const live = mapClaudeJsonLine(JSON.stringify(rows[0]));
assert.equal(live[0].eventId, oldest.messages[0].messageId);
assert.equal(live[0].createdAt, oldest.messages[0].createdAt);

const originalConfigDir = process.env.CLAUDE_CONFIG_DIR;
process.env.CLAUDE_CONFIG_DIR = "/tmp/claude-history-test";
assert.equal(
  claudeTranscriptPathForSession("/Users/test/My Project", "session-123"),
  "/tmp/claude-history-test/projects/-Users-test-My-Project/session-123.jsonl",
);
if (originalConfigDir == null) delete process.env.CLAUDE_CONFIG_DIR;
else process.env.CLAUDE_CONFIG_DIR = originalConfigDir;

// The parsed timeline is cached against the file it was built from. A second
// read of an unchanged transcript must return the same page, and a transcript
// that has grown must be re-parsed — a stale cache would hand the App a
// conversation missing everything the Agent wrote since the first page.
{
  const cachedPath = join(dir, "cached.jsonl");
  writeFileSync(cachedPath, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
  const first = readClaudeConversationHistory(cachedPath, { limit: 2 });
  const second = readClaudeConversationHistory(cachedPath, { limit: 2 });
  assert.deepEqual(second.messages.map((item) => item.text), first.messages.map((item) => item.text));
  assert.equal(second.nextCursor, first.nextCursor);

  // Paging back must stay consistent with the cached parse, not a re-parse.
  const back = readClaudeConversationHistory(cachedPath, {
    beforeCursor: first.nextCursor,
    limit: 2,
  });
  assert.equal(back.hasMore, true);

  // Appending moves both size and mtime, so the cache must miss and the new
  // message must be visible in the next page.
  const grown = [...rows, {
    type: "assistant",
    uuid: "a3",
    timestamp: "2026-07-17T00:00:05Z",
    message: { content: [{ type: "text", text: "five" }] },
  }];
  writeFileSync(cachedPath, `${grown.map((row) => JSON.stringify(row)).join("\n")}\n`);
  const afterGrow = readClaudeConversationHistory(cachedPath, { limit: 1 });
  assert.deepEqual(afterGrow.messages.map((item) => item.text), ["five"]);
}

// Large tool_result outputs must be compacted on history pages so dialogue
// turns are not crowded out of the 96KB first page.
{
  const toolHeavyPath = join(dir, "tool-heavy.jsonl");
  const bigStr = "a".repeat(30_000);
  const bigBlocks = Array.from({ length: 10 }, () => ({ type: "text", text: "b".repeat(8_000) }));
  const heavyRows = [
    { type: "user", uuid: "hu1", timestamp: "2026-07-17T00:00:00Z", message: { content: "inspect repo" } },
    {
      type: "assistant",
      uuid: "ha1",
      timestamp: "2026-07-17T00:00:01Z",
      message: {
        content: [
          { type: "text", text: "Checking files" },
          { type: "tool_use", id: "t1", name: "Read", input: { file_path: "/a" } },
          { type: "tool_use", id: "t2", name: "Read", input: { file_path: "/b" } },
          { type: "tool_use", id: "t3", name: "Read", input: { file_path: "/c" } },
        ],
      },
    },
    {
      type: "user",
      uuid: "hu2",
      timestamp: "2026-07-17T00:00:02Z",
      message: {
        content: [
          { type: "tool_result", tool_use_id: "t1", content: bigStr },
          { type: "tool_result", tool_use_id: "t2", content: bigStr },
          { type: "tool_result", tool_use_id: "t3", content: bigBlocks },
        ],
      },
    },
    {
      type: "assistant",
      uuid: "ha2",
      timestamp: "2026-07-17T00:00:03Z",
      message: { content: [{ type: "text", text: "Done checking" }] },
    },
  ];
  writeFileSync(toolHeavyPath, `${heavyRows.map((row) => JSON.stringify(row)).join("\n")}\n`);
  const page = readClaudeConversationHistory(toolHeavyPath, { limit: 50 });
  const dialogue = page.messages.filter((m) => m.role !== "event").map((m) => m.text);
  assert.deepEqual(dialogue, ["inspect repo", "Checking files", "Done checking"]);
  const toolEnds = page.messages.filter((m) => m.event?.type === "agent.tool_call.end");
  assert.equal(toolEnds.length, 3);
  assert.ok(typeof toolEnds[0].event.content === "string" && toolEnds[0].event.content.length <= 4096);
  const blockChars = toolEnds[2].event.content.reduce((sum, part) => sum + (part.text?.length || 0), 0);
  assert.ok(blockChars <= 4096);
  const encodedBytes = page.messages.reduce((sum, item) => sum + Buffer.byteLength(JSON.stringify(item), "utf8"), 0);
  assert.ok(encodedBytes <= 96 * 1024);
}

console.log("claude conversation history tests ok");
