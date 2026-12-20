import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { ClaudeAdapter } from "../src/adapters/claudeAdapter.js";
import { agentGatewayMcpConfig, codexAgentGatewayConfigArgs } from "../src/mcp/agentGatewayConfig.js";

test("native Claude injects instructions and the brokered device MCP in its private settings", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "originrouter-native-injections-"));
  const initialHome = process.env.ORIGINROUTER_HOME;
  process.env.ORIGINROUTER_HOME = stateDir;
  t.after(() => {
    if (initialHome === undefined) delete process.env.ORIGINROUTER_HOME;
    else process.env.ORIGINROUTER_HOME = initialHome;
    rmSync(stateDir, { recursive: true, force: true });
  });
  const toolGroups = ["scheduled"];
  const gateway = agentGatewayMcpConfig("fixture", { stateDir, deviceTools: true, deviceToolGroups: toolGroups });
  for (const native of [false, true]) {
    const adapter = new ClaudeAdapter({
      args: native ? ["--system-prompt=Explicit", "--strict-mcp-config"] : ["--append-system-prompt", "User instructions"],
      hookServerFactory: async () => ({ port: 43218, stop() {} }),
    });
    try {
      adapter.setSettingsOverride({ permissions: { allow: ["Read(src/**)"] } });
      adapter.setInjections({ instructions: "OriginRouter instructions", deviceMcpConfig: gateway, toolGroups });
      await adapter.beforeStart({ sessionId: "fixture" });
      const { args } = adapter.buildLaunch();
      const settings = JSON.parse(readFileSync(args[args.indexOf("--settings") + 1], "utf8"));
      const allow = settings.permissions.allow;
      if (native) {
        assert.equal(args.includes("--append-system-prompt"), false);
        assert.equal(args.includes("--mcp-config"), false);
        assert.deepEqual(allow, ["Read(src/**)"]);
        assert.equal(adapter.supportsDeviceTools, false);
      } else {
        assert.equal(args[args.indexOf("--append-system-prompt") + 1], "User instructions\n\nOriginRouter instructions");
        const mcpPath = args[args.indexOf("--mcp-config") + 1];
        const mcp = JSON.parse(readFileSync(mcpPath, "utf8")).mcpServers.originrouter_device;
        assert.equal(mcp.command, process.execPath);
        assert.ok(mcp.args.includes("--device-tool-groups=scheduled"));
        if (process.platform !== "win32") assert.equal(statSync(mcpPath).mode & 0o777, 0o600);
        assert.deepEqual(allow, ["Read(src/**)", "mcp__originrouter_device__*"]);
        assert.equal(adapter.supportsDeviceTools, true);
        adapter.cleanup();
        assert.equal(existsSync(mcpPath), false);
      }
    } finally {
      if (!adapter.disposed) adapter.cleanup();
    }
  }
});

test("Codex device tool config pins approval to the broker and has no settings without enabled groups", () => {
  const settings = new Map(codexAgentGatewayConfigArgs("fixture", { deviceTools: true, deviceToolGroups: ["scheduled"] }));
  assert.equal(settings.get("mcp_servers.originrouter_device.default_tools_approval_mode"), '"approve"');
  assert.deepEqual(codexAgentGatewayConfigArgs("fixture", { deviceTools: true, deviceToolGroups: [] }), []);
});
