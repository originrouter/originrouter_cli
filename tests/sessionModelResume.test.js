import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { AgentCatalog } from "../src/persistence/agentCatalog.js";
import {
  findPriorConversationSessionModel,
  getSessionModel,
  resolvePricingTarget,
  seedSessionModelFromDeviceRoute,
  setSessionModel,
  validatePriorSessionModel,
} from "../src/proxy/sessionModels.js";
import { resolveHandoverTarget } from "../src/local/sessionHandover.js";
import { applyConfiguredPricing } from "../src/collaboration/configuredPricing.js";

test("the latest stored model can be inherited by either conversation identity and a disabled model falls back", (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "originrouter-model-resume-"));
  const catalog = new AgentCatalog({ stateDir });
  t.after(() => {
    catalog.close();
    rmSync(stateDir, { recursive: true, force: true });
  });
  const route = { provider: "local", model: "device-default" };
  const provider = {
    type: "proxy", engine: "litellm", litellmProvider: "openai",
    models: [
      { id: "device-default", enabled: true, pricing: { input: 1, output: 2 } },
      { id: "hot-selected", enabled: true, pricing: { input: 3, output: 8 } },
    ],
  };
  const config = { providers: { local: provider }, routes: { claude: { main: route } } };
  const transport = { source: "routes", routes: config.routes.claude };
  const conversationId = "conversation-fixture";
  for (const [index, sessionId] of ["old", "selected", "ended-recently"].entries()) {
    catalog.upsertSession({
      sessionId, conversationId, nativeSessionId: "native-fixture", agent: "claude",
      cwd: stateDir, startedAt: `2026-12-20T17:00:0${index}.000Z`,
    });
  }
  setSessionModel(stateDir, "old", { agent: "claude", ...route });
  setSessionModel(stateDir, "selected", { agent: "claude", provider: "local", model: "hot-selected" });
  const prior = { provider: "local", model: "hot-selected" };
  assert.deepEqual(findPriorConversationSessionModel(stateDir, catalog, { agent: "claude", conversationId }), prior);
  assert.deepEqual(findPriorConversationSessionModel(stateDir, catalog, {
    agent: "claude", nativeSessionId: "native-fixture",
  }), prior);
  assert.equal(findPriorConversationSessionModel(stateDir, catalog, { agent: "codex", conversationId }), null);
  assert.deepEqual(validatePriorSessionModel(config, prior, transport), prior);
  assert.equal(resolvePricingTarget(config, prior, { provider, model: route.model }).model, prior.model);
  const usage = { type: "agent.usage", tokenUsage: { outputTokens: 100 } };
  const price = (entry) => applyConfiguredPricing(usage, {
    source: "routes", ...resolvePricingTarget(config, entry, { provider, model: route.model }),
  }).amountMicros;
  assert.equal(price(null), 200);
  assert.equal(price(prior), 800);

  const disabled = { ...config, providers: { local: { ...provider, models: [provider.models[0]] } } };
  assert.equal(validatePriorSessionModel(disabled, prior, transport), null);
  assert.deepEqual(seedSessionModelFromDeviceRoute(disabled, stateDir, "fresh", {
    agent: "claude", providerResult: transport,
  }), route);
  assert.equal(getSessionModel(stateDir, "fresh").model, "device-default");
});

test("handover classifies branch, switch and clear before the replacement wrapper starts", () => {
  const current = {
    fromNativeSessionId: "previous", toNativeSessionId: "new", transcriptPathFor: () => "fixture.jsonl", transcriptSize: () => 1,
  };
  const branch = resolveHandoverTarget({ ...current, source: "branch" });
  const picked = resolveHandoverTarget({ ...current, source: "resume" });
  const clear = resolveHandoverTarget({ ...current, source: "clear" });
  assert.equal(branch.reason, "branch");
  assert.equal(picked.reason, "switch");
  assert.equal(clear.reason, "clear");
  assert.equal(clear.resumeNativeSessionId, null);
});
