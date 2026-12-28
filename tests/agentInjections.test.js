import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configureAgyDeviceMcp } from "../src/adapters/agy/mcpSettings.js";
import { test } from "node:test";
import { AgentInjectionService, appendedInstructions, deviceToolGroups } from "../src/context/agentInjections.js";
import { agentGatewayMcpConfig, codexAgentGatewayConfigArgs } from "../src/mcp/agentGatewayConfig.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

test("device tool defaults are backward compatible and all-off has no process configuration", () => {
  assert.deepEqual(deviceToolGroups({}), ["remote_env", "scheduled", "drive"]);
  const options = { deviceTools: true, deviceToolGroups: [] };
  assert.equal(agentGatewayMcpConfig("session-a", options), null);
  assert.deepEqual(codexAgentGatewayConfigArgs("session-a", options), []);
  assert.ok(codexAgentGatewayConfigArgs("session-a").every(([key]) => !key.includes("originrouter_device")));
});

for (const [group, count, expectsInstructions] of [["remote_env", 7, true], ["scheduled", 5, false], ["drive", 7, true]]) {
  test(`${group} advertises only its tools in a real MCP process`, async () => {
    const options = agentGatewayMcpConfig("session-a", { deviceTools: true, deviceToolGroups: [group] });
    const transport = new StdioClientTransport(options);
    const client = new Client({ name: "test", version: "1.0.0" });
    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      assert.equal(tools.length, count);
      assert.ok(tools.every(({ name }) => name.startsWith(group + "_")));
      assert.equal(Boolean(client.getInstructions()), expectsInstructions);
    } finally {
      await client.close();
    }
  });
}

test("validates config, scopes instructions to the selected runtime, and applies the length cap", async () => {
  const sync = [];
  let config = { ignored: true };
  const service = new AgentInjectionService({
    read: () => config, write: (value) => { config = value; },
    syncAgy: async (options) => { sync.push(options.remove); },
  });
  await assert.rejects(service.set({}), { code: "invalid_injections" });
  await service.set({ deviceTools: { remoteEnv: false, scheduled: false, drive: false }, customInstructions: [
    { id: "a", title: "First", enabled: true, targets: ["claude"], content: "a".repeat(7999) },
    { id: "b", title: "Second", enabled: true, targets: ["claude", "codex"], content: "second" },
  ] });
  assert.deepEqual(deviceToolGroups(config), []);
  assert.equal(appendedInstructions("claude", config).length, 8000);
  assert.equal(appendedInstructions("codex", config), "second");
  assert.equal(appendedInstructions("agy", config), "");
  assert.deepEqual(sync, [true]);
  assert.equal(config.ignored, true);
});

test("Disabling AGY devices removes owned MCP entries and preserves a running session's forwarder", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "agy-device-injections-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const configDir = join(home, ".gemini", "config");
  await mkdir(configDir, { recursive: true });
  const forwarder = join(configDir, "originrouter", "agy-device-mcp-forwarder.cjs");
  const { path } = await configureAgyDeviceMcp({ home });
  const config = JSON.parse(await readFile(path, "utf8"));
  config.mcpServers.originrouter_device = config.mcpServers.originrouter_native_device;
  config.mcpServers.user = { command: "user-tool" };
  await writeFile(path, JSON.stringify(config));
  const script = await readFile(forwarder, "utf8");
  const service = new AgentInjectionService({
    read: () => ({}), write: () => {}, syncAgy: (options) => configureAgyDeviceMcp({ ...options, home }),
  });
  await service.set({ deviceTools: { remoteEnv: false, scheduled: false, drive: false }, customInstructions: [] });
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")).mcpServers, { user: { command: "user-tool" } });
  assert.equal(await readFile(forwarder, "utf8"), script);
  await configureAgyDeviceMcp({ home, remove: true, keepForwarder: false });
  await assert.rejects(readFile(forwarder), { code: "ENOENT" });
});
