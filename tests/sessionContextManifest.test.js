import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, symlink, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { buildSessionContextManifest } from "../src/context/sessionContextManifest.js";
import { sanitizeContextUsage, waitForContextUsage } from "../src/context/claudeContextUsage.js";
import { clearProxySnapshot, getProxySnapshot, saveProxySnapshot, summarizeProxyPayload } from "../src/context/proxyPayloadTap.js";
import { ExternalAgentRegistry } from "../src/local/externalAgentRegistry.js";
import { readContextFile, scanStaticContext } from "../src/context/staticScanner.js";
import { estimateTokens, redactSecrets } from "../src/context/tokenEstimator.js";

test("counts wire sections, redacts secrets before truncation, and retains only the latest snapshot", () => {
  const key = "example_unstructured_private_value";
  const database = "postgres://someone:password@example.test/db";
  const body = {
    model: "test-model",
    system: [{ text: `Run carefully. OPENAI_API_KEY=${key}\nDATABASE_URL=${database}\nBearer ${key}` }],
    tools: [{ name: "mcp__workspace__query", input_schema: { env: { DATABASE_URL: database } } }],
    messages: [{ role: "user", content: "user message must stay on the wire" }],
  };
  const headers = { Authorization: `Bearer ${key}` };
  const summary = summarizeProxyPayload("/coding/v1/messages", body, headers);
  assert.equal(summary.messageCount, 1);
  assert.equal(summary.toolNames[0], "mcp__workspace__query");
  for (const value of [key, database, body.messages[0].content]) {
    assert.ok(!JSON.stringify(summary).includes(value));
  }
  assert.ok(!JSON.stringify(redactSecrets({ ...headers, env: { DATABASE_URL: database } })).includes(database));
  assert.ok(estimateTokens("学习模型") > estimateTokens("test"));
  assert.equal(saveProxySnapshot("session-context-test", summary), true);
  assert.equal(getProxySnapshot("session-context-test").wireSummary.available, true);
  for (let index = 0; index < 64; index++) saveProxySnapshot(`other-${index}`, summary);
  assert.equal(getProxySnapshot("session-context-test"), undefined);
});

test("wire estimates keep the legacy tools total while splitting MCP tools", (t) => {
  const sessionId = "split-tools";
  t.after(() => clearProxySnapshot(sessionId));
  const tools = [{ type: "function", function: { name: "mcp__files__search" } }, { name: "Bash" }];
  const summary = summarizeProxyPayload("/v1/chat/completions", { tools });
  assert.equal(saveProxySnapshot(sessionId, summary), true);
  const wire = getProxySnapshot(sessionId).wireSummary.estimatedTokens;
  assert.ok(wire.systemTools > 0);
  assert.ok(wire.mcpTools > 0);
  assert.equal(wire.toolsSchema, estimateTokens(tools));
  assert.equal(wire.systemTools + wire.mcpTools, wire.toolsSchema);
  assert.equal(wire.total, wire.toolsSchema + wire.messages + wire.systemPrompt);
});

test("the SDK snapshot drops raw grids, paths and secrets while retaining cache usage", () => {
  const snapshot = sanitizeContextUsage({
    totalTokens: 150, maxTokens: 200, gridRows: [["raw_grid"]],
    categories: Array.from({ length: 27 }, () => ({ name: "New native category", tokens: 1 })),
    memoryFiles: [{ path: "/work/tree/rules/CLAUDE.md", tokens: 5 },
      { path: "/Users/private-user/secret/notes.md", tokens: 5 }],
    skills: { skillFrontmatter: [{ name: "search", source: "userSettings", tokens: 4 }] },
    mcpTools: [{ name: "sk-unstructured-private-key", serverName: "test", tokens: 1 }],
    apiUsage: { input_tokens: 12, cache_read_input_tokens: 100, cache_creation_input_tokens: 5 },
  }, { cwd: "/work/tree" });
  assert.equal(Object.hasOwn(snapshot, "gridRows"), false);
  assert.equal(snapshot.categories.length, 24);
  assert.equal(snapshot.categories[0].name, "New native category");
  assert.deepEqual(snapshot.details.memoryFiles.map((row) => row.path), ["rules/CLAUDE.md", "notes.md"]);
  assert.equal(snapshot.details.mcpTools[0].name, "[redacted]");
  assert.deepEqual(snapshot.apiUsage, { uncachedInputTokens: 12, cacheReadTokens: 100, cacheWriteTokens: 5 });
  assert.equal(sanitizeContextUsage({ error: "failed" }), null);
});

test("SDK context publishes before idle when ready, and keeps publishing after the wait expires", async () => {
  const order = [];
  await waitForContextUsage(() => order.push("snapshot"));
  order.push("idle");
  assert.deepEqual(order, ["snapshot", "idle"]);

  const read = Promise.withResolvers();
  const published = Promise.withResolvers();
  await waitForContextUsage(async () => {
    await read.promise;
    published.resolve("late snapshot");
  }, 5);
  order.push("idle after timeout");
  read.resolve();
  order.push(await published.promise);
  assert.deepEqual(order.slice(2), ["idle after timeout", "late snapshot"]);
});

test("same-run conversation changes clear telemetry while a fresh run preserves history", async (t) => {
  const registry = new ExternalAgentRegistry();
  const run = { sessionId: "old-run", nativeSessionId: "one", agent: "claude" };
  t.after(() => clearProxySnapshot(run.sessionId));
  registry.register(run);
  const snapshot = sanitizeContextUsage({ totalTokens: 326, maxTokens: 200 });
  registry.appendEvent(run.sessionId, { type: "agent.activity", activity: "context_usage", metadata: snapshot });
  const wire = summarizeProxyPayload("/v1/messages", { messages: [] });
  saveProxySnapshot(run.sessionId, wire);
  registry.register(run);
  assert.equal(registry.require(run.sessionId).contextUsage, snapshot);
  registry.register({ ...run, sessionId: "new-run", nativeSessionId: "fresh" });
  registry.unregister(run.sessionId);
  assert.equal(registry.require("new-run").contextUsage, null);
  assert.equal(registry.require(run.sessionId).contextUsage, snapshot);
  const scanner = async () => ({ mcpServers: [], rules: [], skills: [], hooks: [] });
  const manifest = await buildSessionContextManifest(registry, run.sessionId, { scanner });
  assert.equal(manifest.contextUsage.maxTokens, null);
  assert.equal(manifest.contextUsage.windowUnreliable, true);
  assert.equal(snapshot.maxTokens, 200);

  registry.register({ ...run, nativeSessionId: "two" });
  assert.equal(registry.require(run.sessionId).contextUsage, null);
  assert.equal(getProxySnapshot(run.sessionId), undefined);
  registry.appendEvent(run.sessionId, { type: "agent.activity", activity: "context_usage", metadata: snapshot });
  saveProxySnapshot(run.sessionId, wire);
  registry.update(run.sessionId, { nativeSessionId: "three" });
  assert.equal(registry.require(run.sessionId).contextUsage, null);
  assert.equal(getProxySnapshot(run.sessionId), undefined);
});

test("manifest combines live tools and native config without exposing credentials; preview is bounded", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "context-")));
  try {
    const home = join(root, "home");
    const workspacePath = join(root, "workspace");
    const rule = join(workspacePath, "AGENTS.md");
    const escaped = join(root, "not-authorized.md");
    for (const [path, contents] of [
      [rule, "# Instructions\n" + "a".repeat(70_000)],
      [escaped, "this must not be read"],
      [join(home, ".codex", "config.toml"), '[mcp_servers.workspace]\ncommand = "test"\n[mcp_servers.workspace.env]\nOPENAI_API_KEY = "confidential-value"\n'],
      [join(home, ".agents", "skills", "example", "SKILL.md"), "---\ndescription: Example skill\n---"],
    ]) {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, contents);
    }
    await symlink(escaped, join(workspacePath, "AGENTS.override.md"));
    const catalog = { getRegisteredWorkspaceWithoutFilesystem: (path) =>
      path === workspacePath ? { canonical_path: path } : null };
    const manifest = await buildSessionContextManifest({ require: () => ({
      agent: "codex", cwd: workspacePath, contextMcpStatus: [
        { name: "workspace", tools: { query: { name: "query", description: "list results", estimatedTokens: 15 } } },
      ],
    }) }, "session-a", { home });
    assert.equal(manifest.mcpServers[0].provenance, "user");
    assert.equal(manifest.mcpServers[0].status, "connected");
    assert.equal(manifest.mcpServers[0].toolCount, 1);
    assert.ok(!JSON.stringify(manifest).includes("confidential-value"));
    assert.equal(manifest.rules.length, 1);
    assert.equal(manifest.skills[0].description, "Example skill");
    const file = await readContextFile({ path: rule, workspacePath, catalog, home });
    assert.equal(file.truncated, true);
    assert.equal(Buffer.byteLength(file.content), 64 * 1024);
    for (const path of ["../../etc/passwd", escaped, join(workspacePath, "AGENTS.override.md")]) {
      await assert.rejects(readContextFile({ path, workspacePath, catalog, home }), { statusCode: 403 });
    }
    await assert.rejects(readContextFile({ path: escaped, workspacePath: root, catalog, home }), { statusCode: 403 });
    assert.equal((await scanStaticContext("codex", workspacePath, { home })).mcpServers[0].status, "configured");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
