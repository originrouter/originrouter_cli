import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { UsageLedger } from "../src/usage/usageLedger.js";
import { UsageIndexer } from "../src/usage/usageIndexer.js";
import { usageParsers } from "../src/usage/parsers/index.js";
import { clearProxySnapshot, saveProxySnapshot, summarizeProxyPayload } from "../src/context/proxyPayloadTap.js";
import { ExternalAgentRegistry } from "../src/local/externalAgentRegistry.js";

const timestamp = "2026-12-12T23:00:00Z";
const lines = (...rows) => rows.map((row) => JSON.stringify({ timestamp, ...row })).join("\n") + "\n";

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), "originrouter-usage-"));
  const ledger = new UsageLedger({ dbPath: join(home, "usage-ledger.sqlite3") });
  const parsers = usageParsers({ home, claudeHome: join(home, ".claude"), codexHome: join(home, ".codex"), codexSqliteHome: home });
  const indexer = new UsageIndexer({ ledger, parsers, timeZone: "Asia/Shanghai" });
  t.after(async () => { await indexer.close(); ledger.close(); await rm(home, { force: true, recursive: true }); });
  return { home, ledger, indexer, async write(path, content) {
    const file = join(home, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, content);
    return file;
  }};
}

function claude(id, output = 4) {
  return { type: "assistant", message: { id, model: "claude-opus", usage: {
    input_tokens: 1, cache_read_input_tokens: 10, cache_creation_input_tokens: 5, output_tokens: output,
    cache_creation: { ephemeral_5m_input_tokens: 2, ephemeral_1h_input_tokens: 3 },
    output_tokens_details: { thinking_tokens: 2 },
  }}};
}

test("only an attached, unindexed session with no transcript skips discovery", async (t) => {
  const { indexer, write } = await fixture(t);
  const registry = new ExternalAgentRegistry();
  indexer.registry = registry;
  registry.register({ sessionId: "empty", agent: "claude", startedAt: timestamp });
  let discoveries = 0;
  const discover = indexer.discover.bind(indexer);
  indexer.discover = () => {
    discoveries++;
    return discover();
  };
  const empty = await indexer.sessionUsage("empty");
  assert.equal(discoveries, 0);
  assert.equal(empty.createdAt, timestamp);
  assert.equal(empty.indexing, false);
  assert.equal(empty.totals.totalTokens, 0);

  const locator = await write(".claude/projects/a/restored.jsonl", lines(claude("restored")));
  indexer.catalog = {
    getConversation: (id) => id === "restored" ? { transcript_locator: locator } : null,
  };
  registry.register({ sessionId: "restored", agent: "claude" });
  assert.ok((await indexer.sessionUsage("restored")).totals.totalTokens > 0);
  assert.equal(discoveries, 1);

  await write(".claude/projects/a/discovered.jsonl", lines(claude("discovered")));
  await indexer.discover();
  registry.register({ sessionId: "discovered", agent: "claude" });
  assert.ok((await indexer.sessionUsage("discovered")).totals.totalTokens > 0);
  assert.equal(discoveries, 2);

  await write(".claude/projects/a/detached.jsonl", lines(claude("detached")));
  registry.register({ sessionId: "detached", agent: "claude" });
  registry.unregister("detached");
  assert.ok((await indexer.sessionUsage("detached")).totals.totalTokens > 0);
  assert.equal(discoveries, 3);
});

test("Claude replaces assistant blocks and rolls up descendants exactly once", async (t) => {
  const { ledger, indexer, write } = await fixture(t);
  await write(".claude/projects/a/main.jsonl", lines(
    claude("same", 1), claude("same"),
    { type: "assistant", message: { id: "s", model: "<synthetic>", usage: {} }},
    { type: "system", subtype: "compact_boundary" },
  ));
  await write(".claude/projects/a/main/subagents/agent-child.jsonl", lines(claude("same")));
  await write(".claude/projects/a/agent-child/subagents/agent-grandchild.jsonl", lines(claude("same")));
  await indexer.scan();
  const result = await indexer.sessionUsage("main");
  assert.equal(result.primary.totalTokens, 20);
  assert.equal(result.totals.totalTokens, 60);
  assert.equal(result.totals.reasoningTokens, 6);
  assert.deepEqual([result.totals.cacheWrite5mTokens, result.totals.cacheWrite1hTokens], [6, 9]);
  assert.equal(result.subagents.count, 2);
  assert.equal(result.compactionCount, 1);
  assert.deepEqual(result.context, { usedTokens: 16, windowTokens: null,
    lastInput: { uncachedInputTokens: 1, cacheReadTokens: 10, cacheWriteTokens: 5 } });
  assert.equal(ledger.records({ from: "2026-12-13", to: "2026-12-13" }).length, 3);
});

test("Claude counts sidechain usage without changing the main context", async (t) => {
  const { indexer, write } = await fixture(t);
  await write(".claude/projects/a/main.jsonl", lines(claude("main"), {
    type: "assistant", isSidechain: true,
    message: { id: "side", model: "claude-haiku", usage: { input_tokens: 60, output_tokens: 4 } },
  }));
  const result = await indexer.sessionUsage("main", "claude");
  assert.equal(result.totals.totalTokens, 84);
  assert.equal(result.latestRawModel, "claude-opus");
  assert.deepEqual(result.context, { usedTokens: 16, windowTokens: null,
    lastInput: { uncachedInputTokens: 1, cacheReadTokens: 10, cacheWriteTokens: 5 } });
});

test("an existing 15-column ledger migrates and keeps its session data", async (t) => {
  const { home, ledger, indexer, write } = await fixture(t);
  const path = await write(".claude/projects/a/main.jsonl", lines(claude("main")));
  await indexer.scan();
  for (const column of ["last_uncached_input_tokens", "last_cache_read_tokens", "last_cache_write_tokens"]) {
    ledger.db.exec(`ALTER TABLE session_meta DROP COLUMN ${column}`);
  }
  ledger.db.prepare("UPDATE indexed_files SET parser_version = 1").run();
  assert.equal(ledger.db.pragma("table_info(session_meta)").length, 15);

  const dbPath = join(home, "usage-ledger.sqlite3");
  const migrated = new UsageLedger({ dbPath });
  const reopened = new UsageLedger({ dbPath });
  t.after(() => { migrated.close(); reopened.close(); });
  assert.equal(reopened.db.pragma("table_info(session_meta)").length, 18);
  const prior = migrated.sessionUsage({ agent: "claude", nativeSessionId: "main", sessionId: "main" });
  assert.equal(prior.totals.totalTokens, 20);
  assert.equal(prior.context.lastInput, null);
  const rebuilt = await indexer.sessionUsage("main", "claude");
  assert.equal(ledger.file(path).parser_version, 2);
  assert.deepEqual(rebuilt.totals, prior.totals);
  assert.deepEqual(rebuilt.context.lastInput, { uncachedInputTokens: 1, cacheReadTokens: 10, cacheWriteTokens: 5 });
});

function rawUsage(input, cache, output, reasoning = 0) {
  return { input_tokens: input, cached_input_tokens: cache, output_tokens: output,
    reasoning_output_tokens: reasoning, total_tokens: input + output };
}
function codex(total, last) {
  return { type: "event_msg", payload: { type: "token_count", info: {
    total_token_usage: total, last_token_usage: last, model_context_window: 475000,
  }}};
}

test("proxy overflow and explicit null never resurrect the indexed window", async (t) => {
  const { indexer, write } = await fixture(t);
  const id = "routed";
  t.after(() => clearProxySnapshot(id));
  const usage = rawUsage(500000, 8, 2);
  await write(".codex/sessions/routed.jsonl", lines(codex(usage, usage)));
  assert.equal((await indexer.sessionUsage(id, "codex")).context.windowTokens, 475000);
  saveProxySnapshot(id, summarizeProxyPayload("/v1/responses", { input: [] }));
  const result = await indexer.sessionUsage(id, "codex");
  assert.equal(result.context.windowTokens, null);
  assert.equal(result.context.windowUnreliable, true);

  clearProxySnapshot(id);
  indexer.registry = { sessions: new Map([[id, { attached: true, agent: "codex",
    usage: { contextUsedTokens: 20, contextWindowTokens: null } }]]) };
  assert.equal((await indexer.sessionUsage(id, "codex")).context.windowTokens, null);
});

test("Codex persists cumulative parser state through append, duplicate and reset", async (t) => {
  const { ledger, indexer, write } = await fixture(t);
  const first = rawUsage(100, 80, 5, 1);
  const second = rawUsage(160, 105, 9, 6);
  const path = await write(".codex/sessions/2026/12/13/main.jsonl", lines(
    { type: "session_meta", payload: { id: "main" }},
    { type: "turn_context", payload: { model: "gpt-5" }},
    codex(first, first),
  ));
  await indexer.scan();
  const oldOffset = ledger.file(path).byte_offset;
  const serialized = lines(codex(first, first), codex(second, rawUsage(60, 25, 4)),
    codex(rawUsage(19, 15, 3), rawUsage(10, 8, 2)));
  await appendFile(path, serialized.slice(0, -6));
  const partial = await indexer.sessionUsage("main");
  assert.equal(partial.totals.totalTokens, 169);
  assert.equal(ledger.file(path).byte_offset, oldOffset + serialized.lastIndexOf("\n", serialized.length - 2) + 1);
  await appendFile(path, serialized.slice(-6));
  const result = await indexer.sessionUsage("main");
  assert.equal(result.latestModel, "gpt-5");
  assert.equal(result.totals.uncachedInputTokens, 57);
  assert.equal(result.totals.cacheReadTokens, 113);
  assert.equal(result.totals.reasoningTokens, 5);
  assert.equal(result.totals.totalTokens, 181);
  assert.deepEqual(result.context, { usedTokens: 10, windowTokens: 475000,
    lastInput: { uncachedInputTokens: 2, cacheReadTokens: 8, cacheWriteTokens: 0 } });
  await writeFile(path, lines(codex(first, first)));
  assert.equal((await indexer.sessionUsage("main")).totals.totalTokens, 105);
  await writeFile(path, lines(codex(rawUsage(200, 80, 5, 1), first)));
  assert.equal((await indexer.sessionUsage("main")).totals.totalTokens, 205);
});

test("AGY replaces terminal steps and retains real canceled and failed usage", async (t) => {
  const { indexer, write } = await fixture(t);
  const planner = (step_index, status, input_tokens) => ({
    type: "PLANNER_RESPONSE", model: "gemini-pro-orchestrator-neon-XHIGH",
    step_index, status, input_tokens, cache_read_tokens: 2, output_tokens: 1,
  });
  await write(".gemini/antigravity-ide/brain/main/.system_generated/logs/transcript.jsonl", lines(
    planner(1, "DONE", 1), planner(2, "CANCELED", 20), planner(2, "RUNNING", 999),
    planner(3, "ERROR", 5), planner(3, "DONE", 10), planner(4, "PENDING", 100),
    { step_index: 5, type: "CHECKPOINT", source: "SYSTEM", content: "# Resuming from a compaction" },
  ));
  await indexer.scan();
  const result = await indexer.sessionUsage("main");
  assert.equal(result.totals.uncachedInputTokens, 31);
  assert.equal(result.totals.totalTokens, 40);
  assert.equal(result.latestModel, "gemini-4-neon");
  assert.equal(result.latestRawModel, "gemini-pro-orchestrator-neon-XHIGH");
  assert.equal(result.compactionCount, 1);
  assert.deepEqual(result.context, { usedTokens: 12, windowTokens: null,
    lastInput: { uncachedInputTokens: 10, cacheReadTokens: 2, cacheWriteTokens: 0 } });
});

test("session usage replies only within the requesting encrypted device session", async () => {
  const { ExternalAgentRelayRouter } = await import("../src/daemon/externalAgentRelayRouter.js");
  const { PROTECTED_DEVICE_MESSAGE_TYPES } = await import("../src/security/deviceE2eeRelayTransport.js");
  const sent = [];
  const router = new ExternalAgentRelayRouter({
    registry: {},
    relayClient: { send: (...args) => sent.push(args) },
    usageIndexer: { sessionUsage: (sessionId) => ({ sessionId, schemaVersion: 1, workspacePath: "/private/test" }) },
  });
  const request = { type: "agent.usage.session.request", sessionId: "main", requestId: "r1" };
  assert.equal(await router.handle(request), true);
  assert.equal(sent.length, 0);
  await router.handle({ ...request, __originrouterE2eeSessionId: "pairwise", __originrouterSourceDeviceId: "phone" });
  assert.deepEqual(sent, [[
    "agent.usage.session.result",
    { sessionId: "main", schemaVersion: 1, workspacePath: "/private/test", requestId: "r1", targetDeviceId: "phone" },
    { replySessionId: "pairwise" },
  ]]);
  assert(PROTECTED_DEVICE_MESSAGE_TYPES.has(request.type));
  assert(PROTECTED_DEVICE_MESSAGE_TYPES.has(sent[0][0]));
});

test("device ranges, origin filtering, Shanghai midnight and yesterday streak", async (t) => {
  const { ledger, indexer, write } = await fixture(t);
  indexer.now = () => new Date("2026-12-14T03:00:00Z");
  indexer.deviceId = () => "cli-device";
  indexer.catalog = { conversationIdForNativeSession: (agent, id) => id === "main" ? "known" : "" };
  await write(".claude/projects/a/main.jsonl", lines(
    { ...claude("first"), timestamp: "2026-12-12T15:59:59Z", cwd: "/project" },
    { ...claude("second"), timestamp: "2026-12-12T16:00:00Z", cwd: "/project" },
  ));
  await write(".claude/projects/a/main/subagents/child.jsonl", lines(claude("third", 20)));
  await write(".codex/sessions/native.jsonl", lines(codex(rawUsage(100, 80, 5), rawUsage(100, 80, 5))));
  await indexer.scan();
  for (const days of [7, 30, 90, 365]) {
    const data = indexer.deviceUsage({ days });
    assert.equal(data.daily.length, days);
    assert.equal(data.summary.activeDays, 2);
    assert.equal(data.summary.currentStreakDays, 2);
    assert.equal(data.summary.longestStreakDays, 2);
    assert.equal(data.summary.sessionCount, 3);
    assert.equal(data.summary.totals.totalTokens, 181);
    assert.deepEqual(data.daily.slice(-3).map((day) => [day.date, day.totalTokens]), [
      ["2026-12-12", 20], ["2026-12-13", 161], ["2026-12-14", 0],
    ]);
  }
  const claudeOnly = indexer.deviceUsage({ days: 7, agent: "claude" });
  assert.equal(claudeOnly.summary.totals.totalTokens, 76);
  assert.equal(claudeOnly.byWorkspace[0].displayName, "project");
  assert.equal(indexer.deviceUsage({ origin: "originrouter" }).summary.totals.totalTokens, 40);
  assert.equal(indexer.deviceUsage({ origin: "native" }).summary.totals.totalTokens, 141);
  assert.throws(() => indexer.deviceUsage({ days: 31 }), /invalid_usage_filter/);
  assert.equal(ledger.records({ from: "2026-12-12", to: "2026-12-13" }).length, 4);
});

test("daily upload is whitelisted, throttled, replaces removed dates, and handles old servers", async (t) => {
  const { ledger, indexer, write } = await fixture(t);
  const { UsageDailySync } = await import("../src/usage/usageDailySync.js");
  let now = new Date("2026-12-13T10:00:00Z");
  const uploads = [];
  let status = 200;
  let errorCode = null;
  const sync = new UsageDailySync({ ledger, timeZone: "Asia/Shanghai", now: () => now,
    report: async (body) => { uploads.push(body); return { ok: status === 200, status, ...(errorCode ? { errorCode } : {}) }; },
  });
  t.after(() => sync.close());
  const path = await write(".claude/projects/a/main.jsonl", lines({
    ...claude("record"), cwd: "/private/project", customTitle: "private title",
  }));
  await indexer.scan();
  assert.equal(await sync.flush(), false);
  sync.didIndex();
  assert.equal(await sync.flush(), true);
  assert.equal(uploads[0].replace_dates.length, 365);
  assert.deepEqual(uploads[0].days[0], {
    date_key: "2026-12-13", agent_type: "claude", model: "claude-opus",
    uncached_input_tokens: 1, cache_read_tokens: 10, cache_write_tokens: 5,
    output_tokens: 4, reasoning_tokens: 2, total_tokens: 20, session_count: 1,
  });
  await appendFile(path, lines(
    { ...claude("added"), message: { ...claude("added").message, model: "/private/workspace" } },
    { ...claude("routed"), message: { ...claude("routed").message, model: "anthropic/claude-opus-4-6" } },
  ));
  await indexer.scan();
  now = new Date(now.getTime() + 59_000);
  assert.equal(await sync.flush(), false);
  now = new Date(now.getTime() + 1000);
  assert.equal(await sync.flush(), true);
  assert.deepEqual(uploads[1].replace_dates, ["2026-12-13"]);
  assert.deepEqual(uploads[1].days.map((row) => row.model), ["anthropic/claude-opus-4-6", "claude-opus", "unknown"]);
  now = new Date(now.getTime() + 60_000);
  assert.equal(await sync.flush(), false);
  await rm(path);
  await indexer.scan();
  assert.equal(await sync.flush(), true);
  assert.deepEqual(uploads[2].days, []);
  assert.deepEqual(uploads[2].replace_dates, ["2026-12-13"]);
  // Transient device_not_found 404 must not trigger the 30-minute old-server backoff.
  now = new Date(now.getTime() + 60_000);
  status = 404;
  errorCode = "device_not_found";
  await write(".claude/projects/a/main.jsonl", lines(claude("new")));
  await indexer.scan();
  assert.equal(await sync.flush(), false);
  assert.equal(uploads.length, 4);
  status = 200;
  errorCode = null;
  now = new Date(now.getTime() + 60_000);
  assert.equal(await sync.flush(), true);
  assert.equal(uploads.length, 5);
  // Route-missing 404 backs off for 30 minutes and recovers once the server upgrades.
  now = new Date(now.getTime() + 60_000);
  status = 404;
  await appendFile(path, lines(claude("after-upgrade")));
  await indexer.scan();
  assert.equal(await sync.flush(), false);
  assert.equal(uploads.length, 6);
  now = new Date(now.getTime() + 60_000);
  assert.equal(await sync.flush(), false);
  assert.equal(uploads.length, 6);
  status = 200;
  now = new Date(now.getTime() + 30 * 60_000);
  assert.equal(await sync.flush(), true);
  assert.equal(uploads.length, 7);
});
