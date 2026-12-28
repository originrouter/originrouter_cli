import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { ExtensionService } from "../src/extensions/extensionService.js";
import { patchCodexMcp } from "../src/extensions/codexAdapter.js";
import { probeMcp } from "../src/extensions/mcpProber.js";
import { parse } from "smol-toml";

test("Codex target edits preserve the remainder of config.toml and comments", () => {
  const before = "# Device setup\n[model_providers.custom]\nbase_url = \"https://example.org\"\n# Local note\n";
  const original = before + '[mcp_servers.example]\ncommand = "node" # Keep me\nargs = ["tool"]\n[mcp_servers.example.env]\nTOKEN = "hidden"\n';
  const disabled = patchCodexMcp(original, "example", { ...parse(original).mcp_servers.example, enabled: false });
  assert.ok(disabled.startsWith(before));
  assert.ok(disabled.includes('# Keep me'));
  assert.equal(parse(disabled).mcp_servers.example.enabled, false);
  const restored = patchCodexMcp(disabled, "example", { ...parse(disabled).mcp_servers.example, enabled: true });
  assert.deepEqual(JSON.parse(JSON.stringify(parse(restored).mcp_servers.example)), { command: "node", args: ["tool"], enabled: true, env: { TOKEN: "hidden" } });
});

test("Codex rewrites preserve comments and ignore markers inside TOML strings", () => {
  const original = [
    '[mcp_servers.example] # header comment',
    'command = "before # private-value" # command comment',
    'args = ["argument # argument-value", \'literal # literal-value\']',
    'description = """',
    'enabled = false # multiline-value',
    '[model_providers.fake]',
    '""" # multiline end comment',
    'enabled = true # toggle comment',
    '[model_providers.real] # unrelated comment',
    'name = "Keep this unchanged"',
    '',
  ].join("\r\n");
  const current = parse(original).mcp_servers.example;
  const disabled = patchCodexMcp(original, "example", { ...current, enabled: false });
  assert.equal(parse(disabled).mcp_servers.example.enabled, false);
  assert.equal(parse(disabled).mcp_servers.example.description, current.description);
  assert.ok(disabled.includes("enabled = false # toggle comment"));

  for (const replacement of [null, { command: "after" }]) {
    const rewritten = patchCodexMcp(original, "example", replacement);
    assert.equal(parse(rewritten).mcp_servers?.example?.command, replacement?.command);
    for (const comment of ["header comment", "command comment", "multiline end comment", "toggle comment"]) {
      assert.ok(rewritten.includes(`# ${comment}\r\n`));
    }
    for (const value of ["private-value", "argument-value", "literal-value", "multiline-value", "model_providers.fake"]) {
      assert.ok(!rewritten.includes(value));
    }
    assert.ok(rewritten.endsWith('[model_providers.real] # unrelated comment\r\nname = "Keep this unchanged"\r\n'));
  }
});

test("native soft disable preserves secrets, supports cross-Harness sync, and masks preview values", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "extension-mcp-")));
  try {
    const home = join(root, "home");
    const claude = join(home, ".claude.json");
    const original = { command: "node", args: ["server.mjs"], env: {
      DATABASE_URL: "postgres://test:secret@localhost/db", OPENAI_API_KEY: "never-return-this",
    } };
    await mkdir(dirname(claude), { recursive: true });
    await writeFile(claude, JSON.stringify({ sibling: true, mcpServers: { sample: original } }));
    const service = new ExtensionService({ home, stateDir: join(root, "state") });
    const execute = (action, values, opts) => service.handle(action, { name: "sample", ...values }, opts);
    let { mcp } = await execute("inventory");
    assert.equal(mcp[0].targets.claude, "enabled");
    assert.ok(!JSON.stringify(mcp).includes("never-return-this"));
    ({ mcp } = await execute("mcp.target", { harness: "claude", enabled: false, revision: mcp[0].revision }));
    assert.equal(mcp[0].targets.claude, "disabled");
    assert.deepEqual(JSON.parse(await readFile(claude, "utf8")), { sibling: true, mcpServers: {} });
    ({ mcp } = await execute("mcp.target", { harness: "codex", enabled: true, revision: mcp[0].revision }, { remote: true }));
    assert.equal(mcp[0].targets.codex, "enabled");
    assert.deepEqual({ ...parse(await readFile(join(home, ".codex", "config.toml"), "utf8")).mcp_servers.sample.env }, original.env);
    await execute("mcp.target", { harness: "claude", enabled: true, revision: mcp[0].revision });
    assert.deepEqual(JSON.parse(await readFile(claude, "utf8")).mcpServers.sample, original);
    await service.handle("policy.set", { remoteWritePolicy: "direct_only" }, { remote: false });
    await assert.rejects(execute("mcp.upsert", { targets: ["claude"], definition: original }, { remote: true }),
      { code: "direct_required" });
    await service.handle("policy.set", { remoteWritePolicy: "e2ee_trusted" }, { remote: false });
    await assert.rejects(service.handle("mcp.delete", { name: "originrouter_device", targets: ["claude"] }), { statusCode: 403 });
    await assert.rejects(execute("mcp.target", { harness: "codex", enabled: false, revision: "stale" }), { statusCode: 409 });
    assert.ok(await readFile(`${claude}.bak`, "utf8"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an unsupported Codex table edit rolls back a partially applied multi-target change", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "extension-mcp-rollback-")));
  try {
    const claude = join(home, ".claude.json");
    const codex = join(home, ".codex", "config.toml");
    const original = JSON.stringify({ mcpServers: { example: { command: "previous" } } });
    await mkdir(dirname(codex), { recursive: true });
    await writeFile(claude, original);
    await writeFile(codex, '[mcp_servers]\nexample = { command = "codex-existing" }\n');
    const service = new ExtensionService({ home, stateDir: join(home, ".originrouter") });
    const inventory = await service.handle("inventory");
    await assert.rejects(service.handle("mcp.upsert", {
      name: "example", targets: ["claude", "codex"], revision: inventory.mcp[0].revision,
      definition: { command: "replacement" },
    }), { code: "codex_mcp_complex_toml" });
    assert.equal(await readFile(claude, "utf8"), original);
    assert.equal(await readFile(`${claude}.bak`, "utf8"), original);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("probe times out and closes stdio without exposing a child error", async () => {
  const result = await probeMcp({ command: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"] }, { timeoutMs: 100 });
  assert.equal(result.error, "probe_timeout");
  assert.ok(result.latencyMs < 500);
});
