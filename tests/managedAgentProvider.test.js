import assert from "node:assert/strict";
import test from "node:test";
import { buildAgentProviderEnv } from "../src/config/claudeConfig.js";
import { managedLaunchProviderAgents, prepareManagedLaunchProvider } from "../src/config/managedAgentProvider.js";
import { getAllRoutes, hashRoutes } from "../src/config/routes.js";
import { makeOAuthCredential } from "./support/oauthCredential.js";

const config = {
  providers: {
    device: {
      name: "device",
      type: "proxy",
      engine: "litellm",
      litellmProvider: "deepseek",
      models: [{ id: "device-model", enabled: true }],
    },
    cloud: { name: "cloud", type: "originrouter", model: "cloud-model" },
    peer: { name: "peer", type: "remote", target: "proxy", deviceId: "other-cli", model: "peer-model" },
  },
  routes: {
    claude: { main: { provider: "cloud", model: "cloud-model" } },
    codex: { main: { provider: "device", model: "device-model" } },
  },
};

const proxy = {
  state: "running", mode: "route", port: 40123,
  routesHash: hashRoutes(getAllRoutes(config)),
  modelAliases: ["device/device-model"],
};

test("Codex can start on a cloud provider without changing the device route", async () => {
  const planned = prepareManagedLaunchProvider(config, "codex", "cloud", "", proxy);
  const result = await buildAgentProviderEnv("codex", planned.config, {
    readCodingAuthForRuntime: () => makeOAuthCredential(),
  });
  assert.equal(result.source, "originrouter-coding");
  assert.equal(result.provider.name, "cloud");
  assert.equal(result.routes.main.model, "cloud-model");
  assert.equal(config.routes.codex.main.provider, "device");
});

test("Claude can start on an existing proxy profile while its saved route is cloud", async () => {
  const planned = prepareManagedLaunchProvider(config, "claude", "device", "", proxy);
  const result = await buildAgentProviderEnv("claude", planned.config, {
    proxyStatus: () => proxy,
    proxyAlias: planned.proxyAlias,
    proxyRoutesHash: planned.proxyRoutesHash,
  });
  assert.equal(result.source, "routes");
  assert.equal(result.env.ANTHROPIC_MODEL, "device/device-model");
  assert.equal(result.env.ANTHROPIC_DEFAULT_HAIKU_MODEL, "device/device-model");
  assert.equal(config.routes.claude.main.provider, "cloud");
});

test("invalid selection, stale proxy, and unsupported runtime do not fall through", () => {
  for (const [agent, provider, model, status] of [
    ["codex", "missing", "", proxy],
    ["claude", "device", "cloud/cloud-model", proxy],
    ["codex", "device", "", { ...proxy, modelAliases: [] }],
    ["agy", "cloud", "", proxy],
    ["claude", "peer", "", proxy],
  ]) {
    assert.throws(
      () => prepareManagedLaunchProvider(config, agent, provider, model, status),
      { code: "LAUNCH_PROVIDER_UNAVAILABLE" },
    );
  }
  assert.deepEqual(managedLaunchProviderAgents(config.providers.peer), ["codex"]);
  const planned = prepareManagedLaunchProvider(config, "codex", "peer", "", proxy);
  assert.equal(planned.config.routes.codex.main.provider, "peer");
});
