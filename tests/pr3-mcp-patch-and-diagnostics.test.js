import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ExtensionService } from "../src/extensions/extensionService.js";
import { probeMcp } from "../src/extensions/mcpProber.js";

test("PR 3: envPatch / headersPatch apply differential updates without wiping untouched keys", async () => {
  const dir = mkdtempSync(join(tmpdir(), "or-pr3-mcp-"));
  const home = join(dir, "home");
  const stateDir = join(dir, "state");
  mkdirSync(home, { recursive: true });
  try {
    const svc = new ExtensionService({ stateDir, home, deviceId: "dev-1" });

    // Create MCP with 3 env keys
    const created = await svc.handle("mcp.upsert", {
      name: "github",
      scope: "user",
      targets: ["claude"],
      definition: {
        type: "stdio",
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-github"],
        env: { A: "1", B: "2", C: "3" },
      },
    });
    const row1 = created.mcp.find((m) => m.name === "github");
    assert.deepEqual(row1.envKeys.sort(), ["A", "B", "C"]);
    assert.equal(created.capabilities.mcpPatchCredentials, true);
    assert.equal(created.capabilities.mcpProbeDiagnostics, true);

    // Edit with envPatch: add D, remove B, leave A and C untouched
    const updated = await svc.handle("mcp.upsert", {
      name: "github",
      scope: "user",
      targets: ["claude"],
      revision: row1.revision,
      definition: {
        type: "stdio",
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-github"],
      },
      envPatch: {
        set: { D: "4" },
        remove: ["B"],
      },
    });
    const row2 = updated.mcp.find((m) => m.name === "github");
    assert.deepEqual(row2.envKeys.sort(), ["A", "C", "D"]);
    const disk = JSON.parse(readFileSync(join(home, ".claude.json"), "utf8"));
    assert.deepEqual(disk.mcpServers.github.env, { A: "1", C: "3", D: "4" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("PR 3: probeMcp returns structured diagnostic fields on failure and redacts secrets", async () => {
  const result = await probeMcp(
    {
      type: "stdio",
      command: "definitely-nonexistent-mcp-binary-xyz",
      args: [],
      env: { SECRET_TOKEN: "super-secret-value-123" },
    },
    { timeoutMs: 1500 },
  );
  assert.equal(result.ok, false);
  assert.equal(result.errorCode, "spawn_failed");
  assert.ok(typeof result.latencyMs === "number");
  assert.ok(result.errorDetail && result.errorDetail.length > 0);
  assert.ok(!String(result.errorDetail).includes("super-secret-value-123"));
});
