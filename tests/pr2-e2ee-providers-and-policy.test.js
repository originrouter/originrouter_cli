import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ExtensionService } from "../src/extensions/extensionService.js";
import { ProviderRelayService } from "../src/local/providerRelayService.js";
import { ExternalAgentRelayRouter } from "../src/daemon/externalAgentRelayRouter.js";

test("PR 2: remoteWritePolicy governs Tier 1/2 writes and policy.set requires trust", async () => {
  const dir = mkdtempSync(join(tmpdir(), "or-pr2-policy-"));
  const home = join(dir, "home");
  const stateDir = join(dir, "state");
  mkdirSync(join(home, ".claude"), { recursive: true });
  writeFileSync(join(home, ".claude", "CLAUDE.md"), "initial\n");
  try {
    let peerTrusted = false;
    const svc = new ExtensionService({
      stateDir,
      home,
      deviceId: "dev-cli",
      verifyTrustedPeer: () => peerTrusted,
    });

    // Default policy is e2ee_trusted
    const inv = await svc.handle("inventory", {}, { remote: true, sourceDeviceId: "app-1" });
    assert.equal(inv.remoteWritePolicy, "e2ee_trusted");
    assert.equal(inv.capabilities.remoteE2eeTier2, true);

    // Tier 1 remote rules.set works under e2ee_trusted
    const rule = await svc.handle("rules.get", { path: join(home, ".claude", "CLAUDE.md") }, { remote: true });
    const updated = await svc.handle("rules.set", {
      path: join(home, ".claude", "CLAUDE.md"),
      mtimeMs: rule.mtimeMs,
      content: "updated remotely\n",
    }, { remote: true, sourceDeviceId: "app-1" });
    assert.equal(updated.content, "updated remotely\n");

    // Tier 2 remote mcp.upsert works under e2ee_trusted and writes audit log
    const afterMcp = await svc.handle("mcp.upsert", {
      name: "fetch",
      scope: "user",
      targets: ["claude"],
      definition: { type: "stdio", command: "npx", args: ["-y", "@modelcontextprotocol/server-fetch"] },
    }, { remote: true, sourceDeviceId: "app-1" });
    assert.ok(afterMcp.mcp.some((m) => m.name === "fetch"));

    // Remote untrusted peer cannot change policy
    await assert.rejects(
      () => svc.handle("policy.set", { remoteWritePolicy: "verified_only" }, { remote: true, sourceDeviceId: "app-1" }),
      (err) => err.code === "verified_device_required",
    );

    // Direct call can switch policy to verified_only
    await svc.handle("policy.set", { remoteWritePolicy: "verified_only" }, { remote: false });
    await assert.rejects(
      () => svc.handle("mcp.upsert", {
        name: "memory",
        scope: "user",
        targets: ["claude"],
        definition: { type: "stdio", command: "npx", args: ["-y", "@modelcontextprotocol/server-memory"] },
      }, { remote: true, sourceDeviceId: "app-1" }),
      (err) => err.code === "verified_device_required",
    );

    // Once peer is trusted, Tier 2 succeeds
    peerTrusted = true;
    const afterTrusted = await svc.handle("mcp.upsert", {
      name: "memory",
      scope: "user",
      targets: ["claude"],
      definition: { type: "stdio", command: "npx", args: ["-y", "@modelcontextprotocol/server-memory"] },
    }, { remote: true, sourceDeviceId: "app-1" });
    assert.ok(afterTrusted.mcp.some((m) => m.name === "memory"));

    // direct_only rejects remote Tier 1 writes AND cannot be unlocked remotely even by a trusted peer (P1-2)
    await svc.handle("policy.set", { remoteWritePolicy: "direct_only" }, { remote: false });
    await assert.rejects(
      () => svc.handle("mcp.delete", { name: "memory", scope: "user", targets: ["claude"] }, { remote: true, sourceDeviceId: "app-1" }),
      (err) => err.code === "direct_required",
    );
    await assert.rejects(
      () => svc.handle("policy.set", { remoteWritePolicy: "e2ee_trusted" }, { remote: true, sourceDeviceId: "app-1" }),
      (err) => err.code === "direct_required",
    );

    // Audit log recorded events
    const auditText = readFileSync(join(stateDir, "extensions", "control-audit.jsonl"), "utf8");
    assert.match(auditText, /extensions\.mcp\.upsert/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("PR 2: ProviderRelayService strips apiKey on read, preserves pricing, and routes via E2EE", async () => {
  const dir = mkdtempSync(join(tmpdir(), "or-pr2-prov-"));
  const stateDir = join(dir, "state");
  let config = {
    providers: {
      "my-openai": {
        name: "my-openai",
        type: "proxy",
        engine: "litellm",
        litellmProvider: "openai",
        baseUrl: "https://api.openai.com/v1",
        apiKey: "sk-super-secret-value",
        models: [
          {
            id: "gpt-4o",
            enabled: true,
            remoteEnabled: false,
            pricing: { currency: "USD", input: 2.5, output: 10 },
          },
        ],
      },
    },
    routes: {},
  };

  try {
    const providerRelayService = new ProviderRelayService({
      stateDir,
      readConfigFn: () => structuredClone(config),
      writeConfigFn: (next) => { config = structuredClone(next); },
    });

    const replies = [];
    const router = new ExternalAgentRelayRouter({
      registry: {},
      relayClient: { send: async (type, body) => { replies.push({ type, body }); } },
      deviceId: "cli-1",
      stateDir,
    });
    router.providerRelayService = providerRelayService;

    // 1. list never returns plaintext apiKey, returns hasApiKey: true
    await router.handle({
      type: "local_control.providers.list",
      requestId: "req-1",
      __originrouterE2eeSessionId: "sess-1",
      __originrouterSourceDeviceId: "app-1",
    });
    assert.equal(replies.length, 1);
    assert.equal(replies[0].type, "local_control.providers.result");
    assert.equal(replies[0].body.ok, true);
    const listed = replies[0].body.data.providers[0];
    assert.equal(listed.hasApiKey, true);
    assert.equal(listed.apiKey, undefined);

    // 2. policy.save without pricing preserves existing model pricing & existing apiKey
    await router.handle({
      type: "local_control.providers.policy.save",
      requestId: "req-2",
      __originrouterE2eeSessionId: "sess-1",
      __originrouterSourceDeviceId: "app-1",
      name: "my-openai",
      existingName: "my-openai",
      litellmProvider: "openai",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "",
      models: [{ id: "gpt-4o", enabled: true, remoteEnabled: true }],
    });
    assert.equal(replies[1].body.ok, true);
    assert.equal(config.providers["my-openai"].apiKey, "sk-super-secret-value");
    assert.equal(config.providers["my-openai"].models[0].pricing.currency, "USD");
    assert.equal(config.providers["my-openai"].models[0].pricing.input, "2.5");
    assert.equal(config.providers["my-openai"].models[0].pricing.output, "10");
    assert.equal(replies[1].body.data.provider.apiKey, undefined);

    // 3. route_provider.save allows credential-free originrouter-cloud
    await router.handle({
      type: "local_control.providers.route_provider.save",
      requestId: "req-3",
      __originrouterE2eeSessionId: "sess-1",
      __originrouterSourceDeviceId: "app-1",
      provider: {
        name: "originrouter-cloud",
        type: "originrouter",
        model: "claude-sonnet-4",
        auth: { type: "oauth" },
      },
    });
    assert.equal(replies[2].body.ok, true);
    assert.ok(config.providers["originrouter-cloud"]);

    // 4. P0-1: providers.test with new apiKey enforces Tier 2 remoteWritePolicy
    const { writeRemoteWritePolicy } = await import("../src/extensions/remoteWritePolicy.js");
    writeRemoteWritePolicy(stateDir, "verified_only");
    await assert.rejects(
      () => providerRelayService.handle("test", {
        existingName: "my-openai",
        litellmProvider: "openai",
        apiKey: "sk-new-unverified-key",
        model: "gpt-4o",
      }, { remote: true, sourceDeviceId: "app-unverified" }),
      (err) => err.code === "verified_device_required",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
