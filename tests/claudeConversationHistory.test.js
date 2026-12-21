import assert from "node:assert/strict";
import fs, { appendFileSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import test from "node:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  claudeTranscriptPathForSession,
  readClaudeConversationHistory,
} from "../src/runtime/claudeConversationHistory.js";
import { ClaudeJsonlScanner, mapClaudeJsonLine } from "../src/adapters/claude/jsonlScanner.js";
import { mapClaudeSdkMessage } from "../src/runtime/claudeSdkEvents.js";

const dir = mkdtempSync(join(tmpdir(), "originrouter-history-"));
const transcript = join(dir, "session.jsonl");

test("the live scanner handles split UTF-8, complete unframed records, truncation, and rotation", (t) => {
  const root = mkdtempSync(join(tmpdir(), "claude-byte-scan-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "session.jsonl");
  const record = (text) => JSON.stringify({ type: "user", message: { content: text } });
  const scanner = new ClaudeJsonlScanner({ transcriptPath: path });
  const texts = () => scanner.scan().map(event => event.text);
  const chinese = Buffer.from(record("中文😀"));
  const split = chinese.indexOf(Buffer.from("中")) + 1;
  writeFileSync(path, chinese.subarray(0, split));
  assert.deepEqual(texts(), []);
  appendFileSync(path, chinese.subarray(split));
  assert.deepEqual(texts(), ["中文😀"]);
  const read = t.mock.method(fs, "readSync");
  const readFile = t.mock.method(fs, "readFileSync");
  syncBuiltinESMExports();
  try {
    assert.deepEqual(texts(), []);
    assert.equal(read.mock.callCount(), 0);
    assert.equal(readFile.mock.callCount(), 0);
  } finally {
    read.mock.restore();
    readFile.mock.restore();
    syncBuiltinESMExports();
  }
  appendFileSync(path, `\r\n${record("second")}\n`);
  assert.deepEqual(texts(), ["second"]);
  writeFileSync(path, `${record("truncated")}\n`);
  assert.deepEqual(texts(), ["truncated"]);
  renameSync(path, `${path}.old`);
  writeFileSync(path, `${record("rotated transcript with a larger first record")}\n`);
  assert.deepEqual(texts(), ["rotated transcript with a larger first record"]);
});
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

const compactTranscript = join(dir, "compaction.jsonl");
const compact = {
  type: "system", subtype: "compact_boundary", uuid: "compact-uuid",
  timestamp: "2026-07-17T00:00:05Z",
  compactMetadata: { trigger: "manual", preTokens: 10000, postTokens: 1000 },
};
writeFileSync(compactTranscript, JSON.stringify(compact) + "\n");
const historyCompact = readClaudeConversationHistory(compactTranscript).messages[0];
const sdkCompact = mapClaudeSdkMessage({ ...compact, compact_metadata: { trigger: "manual" } })[0];
assert.equal(historyCompact.messageId, sdkCompact.eventId);
assert.equal(mapClaudeJsonLine(JSON.stringify(compact))[0].eventId, sdkCompact.eventId);
assert.equal(historyCompact.event.phase, "completed");
assert.equal(historyCompact.event.commandName, "compact");

test("native Claude command output is correlated by parent UUID in both live scans and history", (t) => {
  const root = mkdtempSync(join(tmpdir(), "claude-native-command-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "session.jsonl");
  const scanner = new ClaudeJsonlScanner({ transcriptPath: path });
  const user = (uuid, parentUuid, content) => ({ type: "user", uuid, parentUuid, message: { content } });
  const command = (name, args = "") => `<command-name>/${name}</command-name>\n<command-message>${name}</command-message>\n<command-args>${args}</command-args>`;
  const output = (text) => `<local-command-stdout>${text}</local-command-stdout>`;
  writeFileSync(path, [
    user("caveat", null, "<local-command-caveat>internal instruction</local-command-caveat>"),
    user("orphan", null, output("orphan text")),
    user("status", null, command("status", "detail")),
  ].map(JSON.stringify).join("\n") + "\n");
  const live = scanner.scan();
  appendFileSync(path, [
    user("output", "status", output("workspace status")),
    user("more", "output", output("additional detail")),
    user("compact", "more", command("compact")),
    user("compact-out", "compact", output("\x1b[32mCompacted\x1b[0m (ctrl+o to see full summary)")),
    compact,
    user("failed-compact", "compact-out", command("compact")),
    user("failed-compact-out", "failed-compact", output("Error: could not compact")),
  ].map(JSON.stringify).join("\n") + "\n");
  live.push(...scanner.scan());
  assert.deepEqual(live.map(event => [event.type, event.commandName, event.commandOutput, event.text]), [
    ["user.text", "status", undefined, "/status detail"],
    ["agent.text", "status", true, "workspace status"],
    ["agent.text", "status", true, "additional detail"],
    ["agent.activity", "compact", undefined, undefined],
    ["agent.text", "compact", true, "Error: could not compact"],
  ]);
  assert.deepEqual(readClaudeConversationHistory(path).messages.map(item => item.messageId), live.map(event => event.eventId));
});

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
