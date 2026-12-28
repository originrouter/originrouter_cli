import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  DEFAULT_CLAUDE_AUTO_COMPACT_WINDOW,
  MAX_CLAUDE_AUTO_COMPACT_WINDOW,
  MIN_CLAUDE_AUTO_COMPACT_WINDOW,
  claudeRuntimeFromConfig,
  claudeRuntimeSnapshotFromConfig,
  parseClaudeAutoCompactWindow,
  resetClaudeRuntime,
  setClaudeRuntime,
} from "../src/runtime/agentClaudeRuntime.js";
import {
  normalizeModelContextWindow,
  normalizeProviderModelEntries,
  remoteShareModelEntries,
} from "../src/config/providerModels.js";
import {
  fetchCodingModelCatalogue,
  loadCodingModelCatalogueWithCache,
  readCodingModelCatalogueCache,
} from "../src/runtime/codingModelCatalogue.js";
import {
  knownContextWindow,
  readerContextWindow,
  resolveModelContextWindow,
} from "../src/runtime/modelEffortCatalog.js";
import {
  buildClaudeSettingsOverride,
  resolveClaudeContextEnv,
} from "../src/config/claudeConfig.js";
import {
  withClaudeRuntimeSettings,
} from "../src/adapters/claude/hookSettings.js";
import { createClaudeRuntimeSettingsOverride } from "../src/runtime/claudeSdkSession.js";
import {
  buildCodexCatalogPayload,
  buildRoutedCodexCatalog,
  codexModelInfo,
} from "../src/runtime/codexModelCatalog.js";
import { buildCodexModelProviderConfigArgs } from "../src/adapters/codex/appServerClient.js";
import {
  CodexAdapter,
  codexArgsDefineConfigKey,
  extractCodexCliModelArg,
} from "../src/adapters/codexAdapter.js";
import { mergePreservedModelMetadata } from "../src/local/providerRelayService.js";
import { handleRemoteShareStatusPayload } from "../src/local/localApiRemoteShare.js";
import { buildSessionContextManifest } from "../src/context/sessionContextManifest.js";
import { saveProxySnapshot, summarizeProxyPayload } from "../src/context/proxyPayloadTap.js";
import { AgentCatalog } from "../src/persistence/agentCatalog.js";
import { setSessionModel } from "../src/proxy/sessionModels.js";
import { resolveInitialLocalSessionModel } from "../src/local/localAgentSession.js";
import { makeOAuthCredential } from "./support/oauthCredential.js";

test("agentClaudeRuntime parses, validates, sets, and resets autoCompactWindow", () => {
  assert.equal(claudeRuntimeFromConfig({}).autoCompactWindow, DEFAULT_CLAUDE_AUTO_COMPACT_WINDOW);
  assert.deepEqual(claudeRuntimeSnapshotFromConfig({}), {
    configured: true,
    auto_compact_window: 400_000,
    default_auto_compact_window: 400_000,
    min_auto_compact_window: MIN_CLAUDE_AUTO_COMPACT_WINDOW,
    max_auto_compact_window: MAX_CLAUDE_AUTO_COMPACT_WINDOW,
  });

  assert.equal(parseClaudeAutoCompactWindow(400_000), 400_000);
  assert.equal(parseClaudeAutoCompactWindow("400k"), 400_000);
  assert.equal(parseClaudeAutoCompactWindow("1M"), 1_000_000);
  assert.equal(parseClaudeAutoCompactWindow("786,432"), 786_432);
  assert.equal(parseClaudeAutoCompactWindow(null), 400_000);
  assert.equal(parseClaudeAutoCompactWindow("default"), 400_000);

  for (const invalid of [50_000, "50k", "2m", 0, -1, 400_000.5, "abc", true, false]) {
    assert.throws(
      () => parseClaudeAutoCompactWindow(invalid),
      (err) => err.code === "INVALID_CLAUDE_RUNTIME",
      `expected rejection for ${String(invalid)}`,
    );
  }

  const updated = setClaudeRuntime({}, { auto_compact_window: "800K" });
  assert.equal(updated.agent.claude.autoCompactWindow, 800_000);
  assert.equal(claudeRuntimeFromConfig(updated).autoCompactWindow, 800_000);

  const reset = resetClaudeRuntime(updated);
  assert.equal(reset.agent.claude.autoCompactWindow, 400_000);
});

test("providerModels validates contextWindow and propagates through remoteShareModelEntries", () => {
  assert.equal(normalizeModelContextWindow(128_000), 128_000);
  assert.equal(normalizeModelContextWindow("1.05M"), 1_050_000);
  assert.equal(normalizeModelContextWindow("128k"), 128_000);
  assert.equal(normalizeModelContextWindow(null), null);
  assert.equal(normalizeModelContextWindow(""), null);
  assert.throws(() => normalizeModelContextWindow(2048, { strict: true }));
  assert.throws(() => normalizeModelContextWindow(20_000_000, { strict: true }));
  assert.throws(() => normalizeModelContextWindow(true, { strict: true }));
  assert.equal(normalizeModelContextWindow(2048, { strict: false }), null);

  const entries = normalizeProviderModelEntries([
    { id: "model-a", enabled: true, remoteEnabled: true, effortLevels: ["low", "high"], contextWindow: "512K" },
    { id: "model-b", enabled: true, remoteEnabled: true, contextWindow: null },
  ]);
  assert.equal(entries[0].contextWindow, 512_000);
  assert.equal("contextWindow" in entries[1], false);

  const shared = remoteShareModelEntries({
    name: "home-gpu",
    type: "proxy",
    engine: "litellm",
    models: entries,
  });
  assert.equal(shared[0].contextWindow, 512_000);
  assert.deepEqual(shared[0].effortLevels, ["low", "high"]);
  assert.equal("contextWindow" in shared[1], false);
});

test("codingModelCatalogue parses context_window and caches with stale fallback", async () => {
  const dir = mkdtempSync(join(tmpdir(), "or-cat-cache-"));
  try {
    let calls = 0;
    const fetchOk = async () => {
      calls += 1;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: [{
            id: "deepseek-v4.1-flash",
            extra_properties: {
              origin_name: "DeepSeek",
              context_window: 1_000_000,
              max_tokens: 65536,
              reasoning: { enabled: true, effort_levels: ["low", "high"] },
            },
          }],
        }),
      };
    };

    const direct = await fetchCodingModelCatalogue({
      stateDir: dir,
      env: { ORIGINROUTER_CODING_BASE_URL: "https://coding.example" },
      ensureFreshAccessTokenFn: async () => makeOAuthCredential(),
      fetchFn: fetchOk,
    });
    assert.equal(direct[0].contextWindow, 1_000_000);
    assert.equal(direct[0].maxOutputTokens, 65536);

    calls = 0;
    let fakeNow = 1_700_000_000_000;
    const first = await loadCodingModelCatalogueWithCache({
      stateDir: dir,
      env: { ORIGINROUTER_CODING_BASE_URL: "https://coding.example" },
      ensureFreshAccessTokenFn: async () => makeOAuthCredential(),
      fetchFn: fetchOk,
      useCache: true,
      now: () => fakeNow,
    });
    assert.equal(calls, 1);
    assert.equal(first[0].contextWindow, 1_000_000);
    assert.ok(readCodingModelCatalogueCache(dir));

    // Within TTL: serves from cache without calling fetchFn
    fakeNow += 60_000;
    const second = await loadCodingModelCatalogueWithCache({
      stateDir: dir,
      env: { ORIGINROUTER_CODING_BASE_URL: "https://coding.example" },
      ensureFreshAccessTokenFn: async () => makeOAuthCredential(),
      fetchFn: async () => { throw new Error("should not hit network within TTL"); },
      useCache: true,
      now: () => fakeNow,
    });
    assert.equal(second[0].contextWindow, 1_000_000);

    // Past TTL and offline: falls back to stale cache
    fakeNow += 20 * 60_000;
    const stale = await loadCodingModelCatalogueWithCache({
      stateDir: dir,
      env: { ORIGINROUTER_CODING_BASE_URL: "https://coding.example" },
      ensureFreshAccessTokenFn: async () => makeOAuthCredential(),
      fetchFn: async () => { throw new Error("network down"); },
      useCache: true,
      now: () => fakeNow,
    });
    assert.equal(stale[0].contextWindow, 1_000_000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveModelContextWindow follows reader > catalogue > known > null", () => {
  const config = {
    providers: {
      local: {
        name: "local",
        type: "proxy",
        models: [
          { id: "deepseek-v4.1-flash", enabled: true, contextWindow: 256_000 },
          { id: "custom-small", enabled: true, contextWindow: 64_000 },
        ],
      },
    },
  };
  assert.equal(readerContextWindow(config, "local/custom-small"), 64_000);
  assert.equal(
    resolveModelContextWindow({
      config,
      modelId: "deepseek-v4.1-flash",
      providerName: "local",
      catalogue: [{ id: "deepseek-v4.1-flash", contextWindow: 1_000_000 }],
    }),
    256_000,
  );
  assert.equal(
    resolveModelContextWindow({
      config: {},
      modelId: "new-cloud-model",
      catalogue: [{ id: "new-cloud-model", contextWindow: 750_000 }],
    }),
    750_000,
  );
  assert.equal(knownContextWindow("deepseek-v4.1-flash"), 1_000_000);
  assert.equal(knownContextWindow("GLM-4.5-Air"), 128_000);
  assert.equal(resolveModelContextWindow({ config: {}, modelId: "totally-unknown-model" }), null);
});

test("resolveClaudeContextEnv and settings override handle routing, clamping, native-config, and hot-swap atomicity", () => {
  // 1M model + default 400K auto-compact
  const env1m = resolveClaudeContextEnv({
    config: {},
    providerResult: {
      source: "originrouter-coding",
      routes: { main: { provider: "originrouter-cloud", model: "deepseek-v4.1-flash" } },
      env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:1234/coding", ANTHROPIC_MODEL: "originrouter-claude-model" },
    },
  });
  assert.deepEqual(env1m, {
    CLAUDE_CODE_MAX_CONTEXT_TOKENS: "1000000",
    CLAUDE_CODE_AUTO_COMPACT_WINDOW: "400000",
  });

  // 128K model + default 400K auto-compact -> clamped to 128K
  const env128k = resolveClaudeContextEnv({
    config: {},
    providerResult: {
      source: "originrouter-coding",
      routes: { main: { provider: "originrouter-cloud", model: "GLM-4.5-Air" } },
    },
  });
  assert.deepEqual(env128k, {
    CLAUDE_CODE_MAX_CONTEXT_TOKENS: "128000",
    CLAUDE_CODE_AUTO_COMPACT_WINDOW: "128000",
  });

  // Session model overrides routes.claude.main
  const envSessionOverride = resolveClaudeContextEnv({
    config: {},
    providerResult: {
      source: "originrouter-coding",
      routes: { main: { provider: "originrouter-cloud", model: "deepseek-v4.1-flash" } },
    },
    sessionModel: { provider: "originrouter-cloud", model: "GLM-4.5-Air" },
  });
  assert.deepEqual(envSessionOverride, {
    CLAUDE_CODE_MAX_CONTEXT_TOKENS: "128000",
    CLAUDE_CODE_AUTO_COMPACT_WINDOW: "128000",
  });

  // Native-config omits CLAUDE_CODE_MAX_CONTEXT_TOKENS but keeps CLAUDE_CODE_AUTO_COMPACT_WINDOW
  const envNative = resolveClaudeContextEnv({
    config: { agent: { claude: { autoCompactWindow: 600_000 } } },
    providerResult: { source: "native-config" },
  });
  assert.deepEqual(envNative, {
    CLAUDE_CODE_AUTO_COMPACT_WINDOW: "600000",
  });
  assert.equal(buildClaudeSettingsOverride({ source: "native-config" }), null);

  // withClaudeRuntimeSettings writes strings only
  const merged = withClaudeRuntimeSettings({ env: { ANTHROPIC_MODEL: "x" } }, env1m);
  assert.equal(typeof merged.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, "string");
  assert.equal(typeof merged.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, "string");

  // createClaudeRuntimeSettingsOverride preserves base transport env across hot-swap updates
  const providerResult = {
    source: "originrouter-coding",
    env: {
      ANTHROPIC_BASE_URL: "http://127.0.0.1:9999/coding",
      ANTHROPIC_AUTH_TOKEN: "or_local_secret",
      ANTHROPIC_MODEL: "originrouter-claude-model",
    },
  };
  const override = createClaudeRuntimeSettingsOverride(providerResult, { contextEnv: env1m });
  try {
    const initialJson = JSON.parse(readFileSync(override.path, "utf8"));
    assert.equal(initialJson.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, "1000000");
    assert.equal(initialJson.env.ANTHROPIC_BASE_URL, "http://127.0.0.1:9999/coding");

    const updatedEnv = override.updateContextEnv(env128k);
    assert.equal(updatedEnv.CLAUDE_CODE_MAX_CONTEXT_TOKENS, "128000");
    assert.equal(updatedEnv.CLAUDE_CODE_AUTO_COMPACT_WINDOW, "128000");
    assert.equal(updatedEnv.ANTHROPIC_BASE_URL, "http://127.0.0.1:9999/coding");
    assert.equal(updatedEnv.ANTHROPIC_AUTH_TOKEN, "or_local_secret");
    assert.equal(updatedEnv.CLAUDE_CODE_USE_BEDROCK, "");

    const diskJson = JSON.parse(readFileSync(override.path, "utf8"));
    assert.equal(diskJson.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, "128000");
    assert.equal(diskJson.env.ANTHROPIC_BASE_URL, "http://127.0.0.1:9999/coding");
    if (process.platform !== "win32") {
      assert.equal(statSync(override.path).mode & 0o777, 0o600);
    }
  } finally {
    override.cleanup();
  }
});

test("Codex catalog emits context_window and appServerClient emits bare integer -c model_context_window", () => {
  const info = codexModelInfo({ id: "originrouter-codex-model" }, ["low", "high"], {
    contextWindow: 1_000_000,
  });
  assert.equal(info.context_window, 1_000_000);
  assert.equal("auto_compact_token_limit" in info, false);

  const routed = buildRoutedCodexCatalog(
    {
      providers: {
        custom: {
          name: "custom",
          type: "proxy",
          models: [{ id: "my-coder", enabled: true, contextWindow: 128_000 }],
        },
      },
    },
    { provider: "custom", model: "my-coder" },
  );
  assert.equal(routed.models[0].context_window, 128_000);

  const fromUpstream = buildCodexCatalogPayload({
    upstreamModels: [{ id: "gpt-6.3-astra", extra_properties: { context_window: 1_050_000 } }],
    aliasEntries: [{ slug: "originrouter-codex-model", resolveModel: () => "gpt-6.3-astra" }],
  });
  assert.equal(fromUpstream.models[0].context_window, 1_050_000);

  const args = buildCodexModelProviderConfigArgs({
    id: "originrouter_proxy",
    baseUrl: "http://127.0.0.1:40123/v1",
    contextWindow: 1_000_000,
  });
  const ctxIndex = args.indexOf("model_context_window=1000000");
  assert.ok(ctxIndex > 0 && args[ctxIndex - 1] === "-c");

  // Respects user explicit -c model_context_window=...
  assert.equal(extractCodexCliModelArg(["--model", "my-prov/foo"]), "my-prov/foo");
  assert.equal(extractCodexCliModelArg(["-m=bar"]), "bar");
  assert.equal(codexArgsDefineConfigKey(["-c", "model_context_window=65536"], "model_context_window"), true);
  assert.equal(codexArgsDefineConfigKey(["--config=model_context_window=65536"], "model_context_window"), true);

  const adapter = new CodexAdapter({ args: ["-c", "model_context_window=65536"] });
  adapter.setModelProvider({
    id: "originrouter_proxy",
    baseUrl: "http://127.0.0.1:40123/v1",
    contextWindow: 1_000_000,
  });
  const launch = adapter.buildLaunch();
  assert.equal(launch.args.includes("model_context_window=1000000"), false);
  assert.equal(launch.args.includes("model_context_window=65536"), true);
});

test("providerRelayService preserves omitted metadata and honors explicit clears; remoteShare preserves all fields", async () => {
  const existing = {
    name: "local-proxy",
    type: "proxy",
    models: [
      {
        id: "m1",
        enabled: true,
        remoteEnabled: true,
        pricing: { enabled: true, currency: "USD", unit: "per_million_tokens", input: "1", output: "2" },
        effortLevels: ["low", "high"],
        contextWindow: 512_000,
      },
    ],
  };

  // String entry preserves pricing, effortLevels, contextWindow
  const fromStrings = mergePreservedModelMetadata(existing, ["m1"]);
  assert.equal(fromStrings[0].contextWindow, 512_000);
  assert.deepEqual(fromStrings[0].effortLevels, ["low", "high"]);
  assert.equal(fromStrings[0].pricing.input, "1");

  // Legacy client omitting keys preserves them
  const fromLegacyObj = mergePreservedModelMetadata(existing, [{ id: "m1", enabled: true, remoteEnabled: false }]);
  assert.equal(fromLegacyObj[0].contextWindow, 512_000);
  assert.deepEqual(fromLegacyObj[0].effortLevels, ["low", "high"]);
  assert.equal(fromLegacyObj[0].pricing.input, "1");

  // Explicit null / empty clears them
  const cleared = mergePreservedModelMetadata(existing, [
    { id: "m1", enabled: true, remoteEnabled: false, contextWindow: null, effortLevels: [] },
  ]);
  assert.equal(cleared[0].contextWindow, null);
  assert.deepEqual(cleared[0].effortLevels, []);
  assert.equal(cleared[0].pricing.input, "1");

  // handleRemoteShareStatusPayload keeps effortLevels & contextWindow
  const statusPayload = await handleRemoteShareStatusPayload(
    { getRemoteShareProxyStatus: async () => ({ state: "running", currentProviders: ["local-proxy"] }) },
    {
      config: {
        providers: {
          "local-proxy": {
            ...existing,
            engine: "litellm",
          },
        },
        remoteShare: { enabled: true, providers: ["local-proxy"] },
      },
    },
  );
  assert.equal(statusPayload.catalog[0].contextWindow, 512_000);
  assert.deepEqual(statusPayload.catalog[0].effortLevels, ["low", "high"]);
});

test("sessionContextManifest uses physical contextWindowTokens to prevent false windowUnreliable", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "or-ctx-manifest-"));
  try {
    saveProxySnapshot(
      "sess-1m",
      summarizeProxyPayload("/coding/v1/messages", {
        model: "deepseek-v4.1-flash",
        messages: [{ role: "user", content: "hi" }],
      }),
    );

    const fakeRegistry = {
      require: () => ({
        sessionId: "sess-1m",
        agent: "claude",
        cwd: stateDir,
        managed: true,
        usage: { contextWindowTokens: 1_000_000 },
        contextUsage: {
          available: true,
          totalTokens: 410_000,
          maxTokens: 400_000,
          autoCompactThreshold: 367_000,
        },
      }),
    };

    const manifest = await buildSessionContextManifest(fakeRegistry, "sess-1m", {
      stateDir,
      scanner: async () => ({ mcpServers: [], rules: [], skills: [], hooks: [] }),
    });
    assert.equal(manifest.contextUsage.windowUnreliable, undefined);
    assert.equal(manifest.contextUsage.maxTokens, 400_000);

    // Truly exceeding physical 1M window still flags windowUnreliable
    const overflowRegistry = {
      require: () => ({
        sessionId: "sess-1m",
        agent: "claude",
        cwd: stateDir,
        managed: true,
        usage: { contextWindowTokens: 1_000_000 },
        contextUsage: {
          available: true,
          totalTokens: 1_050_000,
          maxTokens: 400_000,
        },
      }),
    };
    const overflowManifest = await buildSessionContextManifest(overflowRegistry, "sess-1m", {
      stateDir,
      scanner: async () => ({ mcpServers: [], rules: [], skills: [], hooks: [] }),
    });
    assert.equal(overflowManifest.contextUsage.windowUnreliable, true);
    assert.equal(overflowManifest.contextUsage.maxTokens, null);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("TUI --resume restores prior sessionModel before computing context window limits", () => {
  const stateDir = mkdtempSync(join(tmpdir(), "or-tui-resume-ctx-"));
  try {
    const catalog = new AgentCatalog({ stateDir });
    try {
      catalog.upsertSession({
        sessionId: "claude-prior-session",
        conversationId: "conv-resume-1",
        nativeSessionId: "native-claude-resume-1",
        agent: "claude",
        cwd: stateDir,
        startedAt: "2026-12-28T10:00:00.000Z",
      });
    } finally {
      catalog.close();
    }

    // Prior session ran on 128K GLM-4.5-Air, while device route moved to 1M deepseek-v4.1-flash.
    setSessionModel(stateDir, "claude-prior-session", {
      agent: "claude",
      provider: "originrouter-cloud",
      model: "GLM-4.5-Air",
    });

    const localConfig = {
      providers: {
        "originrouter-cloud": {
          name: "originrouter-cloud",
          type: "originrouter",
          auth: { type: "oauth" },
        },
      },
      routes: {
        claude: {
          main: { provider: "originrouter-cloud", model: "deepseek-v4.1-flash" },
        },
      },
    };
    const providerResult = {
      source: "originrouter-coding",
      provider: localConfig.providers["originrouter-cloud"],
      routes: localConfig.routes.claude,
    };

    const resumedSessionModel = resolveInitialLocalSessionModel({
      agent: "claude",
      useNativeConfig: false,
      stateDir,
      accountStateDir: stateDir,
      sessionId: "claude-new-resumed-session",
      requestedResumeId: "native-claude-resume-1",
      localConfig,
      providerResult,
    });

    assert.deepEqual(resumedSessionModel, {
      provider: "originrouter-cloud",
      model: "GLM-4.5-Air",
    });

    const contextEnv = resolveClaudeContextEnv({
      config: localConfig,
      providerResult,
      sessionModel: resumedSessionModel,
    });
    assert.deepEqual(contextEnv, {
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: "128000",
      CLAUDE_CODE_AUTO_COMPACT_WINDOW: "128000",
    });

    // Codex explicit --model with providerName resolves matching provider's contextWindow.
    const multiProviderConfig = {
      providers: {
        provA: {
          name: "provA",
          type: "proxy",
          models: [{ id: "shared-coder", enabled: true, contextWindow: 64_000 }],
        },
        provB: {
          name: "provB",
          type: "proxy",
          models: [{ id: "shared-coder", enabled: true, contextWindow: 256_000 }],
        },
      },
    };
    assert.equal(
      resolveModelContextWindow({
        config: multiProviderConfig,
        modelId: "shared-coder",
        providerName: "provB",
      }),
      256_000,
    );
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});
