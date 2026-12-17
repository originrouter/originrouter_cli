import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, symlink, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { buildSessionContextManifest } from "../src/context/sessionContextManifest.js";
import { getProxySnapshot, saveProxySnapshot, summarizeProxyPayload } from "../src/context/proxyPayloadTap.js";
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
