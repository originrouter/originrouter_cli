import {
  addProvider,
  applyProviderUpdate,
  removeProvider,
  setClaudeRouteFromProvider,
  showProvider,
} from "../config/providers.js";
import {
  ROUTE_AGENTS,
  ROUTE_DEFS,
  clearRoute,
  getAllRoutes,
} from "../config/routes.js";
import { normalizeProviderModels } from "../config/providerModels.js";
import { LITELLM_PROVIDERS } from "../proxy/litellmCatalog.js";
import { discoverProviderModels } from "../proxy/modelDiscovery.js";
import { probeProviderModel } from "../proxy/modelProbe.js";
import { readConfig, writeConfig } from "../persistence/state.js";
import {
  handleProvidersList,
  syncRemoteShareProviderSelection,
} from "./localApiProviders.js";
import { projectRoutesForApi } from "./localApiProjections.js";
import { saveRoutesAndMaybeRestartProxy } from "./localApiRoutes.js";
import {
  appendControlAudit,
  assertRemoteWriteAllowed,
} from "../extensions/remoteWritePolicy.js";

function relayError(code, message) {
  return Object.assign(new Error(message || code), { code, statusCode: 400 });
}

/**
 * Strip plaintext credentials from a provider projection before returning over
 * E2EE relay while preserving `hasApiKey` and per-model `pricing`.
 */
export function sanitizeProviderForRelay(provider) {
  if (!provider || typeof provider !== "object") return provider;
  const hasApiKey = Boolean(
    (typeof provider.apiKey === "string" && provider.apiKey.trim())
    || (typeof provider.authToken === "string" && provider.authToken.trim())
    || provider.hasApiKey === true,
  );
  const { apiKey: _k, authToken: _t, ...rest } = provider;
  return {
    ...rest,
    hasApiKey,
  };
}

/**
 * Preserve per-model metadata (`pricing`, `effortLevels`, `contextWindow`) from
 * existing provider config whenever an incoming model list omits those fields
 * (e.g. string entries or legacy clients). Explicit values — including
 * `contextWindow: null` or `effortLevels: []` — are respected so users can
 * intentionally clear overrides.
 */
export function mergePreservedModelMetadata(existingProvider, incomingModels) {
  if (!Array.isArray(incomingModels)) return incomingModels;
  const preservedById = new Map();
  const recordEntry = (entry, overwrite = false) => {
    if (!entry || typeof entry !== "object" || !entry.id) return;
    const prev = preservedById.get(entry.id) || {};
    const next = { ...prev };
    if (entry.pricing && (overwrite || !next.pricing)) {
      next.pricing = entry.pricing;
    }
    if (Array.isArray(entry.effortLevels) && entry.effortLevels.length > 0 && (overwrite || !next.effortLevels)) {
      next.effortLevels = entry.effortLevels;
    }
    const ctx = entry.contextWindow !== undefined ? entry.contextWindow : entry.context_window;
    if (ctx != null && (overwrite || next.contextWindow == null)) {
      next.contextWindow = ctx;
    }
    if (next.pricing || next.effortLevels || next.contextWindow != null) {
      preservedById.set(entry.id, next);
    }
  };
  // Inspect raw models first so a legacy top-level `model` field never
  // shadows per-model metadata stored in `existingProvider.models`.
  if (Array.isArray(existingProvider?.models)) {
    for (const entry of existingProvider.models) recordEntry(entry, false);
  }
  const normalized = normalizeProviderModels(existingProvider || {}, { strict: false });
  const existingModels = Array.isArray(normalized?.models) ? normalized.models : [];
  for (const entry of existingModels) recordEntry(entry, false);

  return incomingModels.map((item) => {
    if (typeof item === "string") {
      const existing = preservedById.get(item);
      if (existing) {
        return {
          id: item,
          enabled: true,
          remoteEnabled: false,
          ...(existing.pricing ? { pricing: existing.pricing } : {}),
          ...(existing.effortLevels ? { effortLevels: existing.effortLevels } : {}),
          ...(existing.contextWindow != null ? { contextWindow: existing.contextWindow } : {}),
        };
      }
      return item;
    }
    if (item && typeof item === "object" && item.id) {
      const existing = preservedById.get(item.id);
      if (!existing) return item;
      const merged = { ...item };
      const hasPricingKey = Object.prototype.hasOwnProperty.call(item, "pricing") && item.pricing !== undefined;
      const hasEffortKey = Object.prototype.hasOwnProperty.call(item, "effortLevels") && item.effortLevels !== undefined;
      const hasContextKey = (
        Object.prototype.hasOwnProperty.call(item, "contextWindow") && item.contextWindow !== undefined
      ) || (
        Object.prototype.hasOwnProperty.call(item, "context_window") && item.context_window !== undefined
      );
      if (!hasPricingKey && existing.pricing) merged.pricing = existing.pricing;
      if (!hasEffortKey && existing.effortLevels) merged.effortLevels = existing.effortLevels;
      if (!hasContextKey && existing.contextWindow != null) merged.contextWindow = existing.contextWindow;
      return merged;
    }
    return item;
  });
}

export const mergePreservedModelPricing = mergePreservedModelMetadata;

const PROVIDER_PATCH_KEYS = [
  "type",
  "engine",
  "litellmProvider",
  "baseUrl",
  "apiKey",
  "authToken",
  "auth",
  "model",
  "models",
  "smallFastModel",
  "deviceId",
  "target",
  "launchAgents",
];

function buildProviderPayload(input, { name, mergedModels, hasNewKey, forUpdate }) {
  const payload = {};
  for (const key of PROVIDER_PATCH_KEYS) {
    if (input[key] !== undefined) payload[key] = input[key];
  }
  if (!forUpdate && name) payload.name = name;
  if (mergedModels !== undefined) payload.models = mergedModels;
  if (!hasNewKey) {
    delete payload.apiKey;
  } else if (typeof input.apiKey === "string") {
    payload.apiKey = input.apiKey.trim();
  }
  return payload;
}

const ROUTE_ONLY_PROVIDER_TYPES = new Set([
  "originrouter",
  "remote",
]);

export class ProviderRelayService {
  constructor({
    stateDir,
    localApiCtx,
    verifyTrustedPeer = null,
    readConfigFn = readConfig,
    writeConfigFn = writeConfig,
    discoverFn = null,
    probeFn = null,
  } = {}) {
    this.stateDir = stateDir;
    this.localApiCtx = localApiCtx;
    this.verifyTrustedPeer = verifyTrustedPeer;
    this.readConfig = readConfigFn;
    this.writeConfig = writeConfigFn;
    this.discoverFn = discoverFn;
    this.probeFn = probeFn;
  }

  _ctx() {
    return {
      ...(this.localApiCtx || {}),
      configProvider: () => this.readConfig(),
    };
  }

  async handle(action, input = {}, { remote = true, sourceDeviceId = "" } = {}) {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw relayError("invalid_provider_request", "Invalid provider request");
    }

    if (action === "list") {
      const providers = handleProvidersList(this._ctx()).map(sanitizeProviderForRelay);
      return { providers };
    }

    if (action === "catalog") {
      return { providers: LITELLM_PROVIDERS };
    }

    if (action === "save") {
      const name = typeof input.name === "string" ? input.name.trim() : "";
      const existingName = typeof input.existingName === "string"
        ? input.existingName.trim()
        : "";
      const hasNewKey = typeof input.apiKey === "string" && input.apiKey.trim().length > 0;
      const tier = 2;
      await assertRemoteWriteAllowed({
        stateDir: this.stateDir,
        tier,
        remote,
        sourceDeviceId,
        verifyTrustedPeer: this.verifyTrustedPeer,
        action: "providers.save",
        target: existingName || name || null,
      });

      const config = this.readConfig();
      const targetName = existingName || name;
      const existing = targetName ? config.providers?.[targetName] : null;
      const mergedModels = mergePreservedModelMetadata(existing, input.models);

      let next;
      try {
        if (existing) {
          const patch = buildProviderPayload(input, {
            name,
            mergedModels,
            hasNewKey,
            forUpdate: true,
          });
          next = applyProviderUpdate(config, targetName, patch);
        } else {
          const created = buildProviderPayload(input, {
            name,
            mergedModels,
            hasNewKey,
            forUpdate: false,
          });
          next = addProvider(config, {
            type: "proxy",
            engine: "litellm",
            ...created,
          });
        }
      } catch (err) {
        appendControlAudit(this.stateDir, {
          action: "providers.save",
          tier,
          remote,
          sourceDeviceId,
          target: targetName,
          outcome: "error",
          reason: err?.message || "save_failed",
        });
        throw relayError("provider_save_failed", err?.message || "Failed to save provider");
      }

      const savedName = existing ? targetName : name;
      next = syncRemoteShareProviderSelection(next, savedName);
      this.writeConfig(next);
      appendControlAudit(this.stateDir, {
        action: "providers.save",
        tier,
        remote,
        sourceDeviceId,
        target: savedName,
        outcome: "ok",
      });
      return { provider: sanitizeProviderForRelay(showProvider(next, savedName)) };
    }

    if (action === "policy.save") {
      const name = typeof input.name === "string" ? input.name.trim() : "";
      const existingName = typeof input.existingName === "string"
        ? input.existingName.trim()
        : "";
      const hasNewKey = typeof input.apiKey === "string" && input.apiKey.trim().length > 0;
      const tier = hasNewKey ? 2 : 1;
      await assertRemoteWriteAllowed({
        stateDir: this.stateDir,
        tier,
        remote,
        sourceDeviceId,
        verifyTrustedPeer: this.verifyTrustedPeer,
        action: "providers.policy.save",
        target: existingName || name || null,
      });

      const config = this.readConfig();
      const targetName = existingName || name;
      const existing = targetName ? config.providers?.[targetName] : null;
      const mergedModels = mergePreservedModelMetadata(existing, input.models);

      let next;
      try {
        if (existing) {
          const patch = buildProviderPayload(input, {
            name,
            mergedModels,
            hasNewKey,
            forUpdate: true,
          });
          next = applyProviderUpdate(config, targetName, patch);
        } else {
          const created = buildProviderPayload(input, {
            name,
            mergedModels,
            hasNewKey,
            forUpdate: false,
          });
          next = addProvider(config, {
            type: "proxy",
            engine: "litellm",
            ...created,
          });
        }
      } catch (err) {
        throw relayError("provider_policy_save_failed", err?.message || "Failed to save model policy");
      }
      const savedName = existing ? targetName : name;
      next = syncRemoteShareProviderSelection(next, savedName);
      this.writeConfig(next);
      appendControlAudit(this.stateDir, {
        action: "providers.policy.save",
        tier,
        remote,
        sourceDeviceId,
        target: savedName,
        outcome: "ok",
      });
      return { provider: sanitizeProviderForRelay(showProvider(next, savedName)) };
    }

    if (action === "discover") {
      const hasNewKey = typeof input.apiKey === "string" && input.apiKey.trim().length > 0;
      if (hasNewKey) {
        await assertRemoteWriteAllowed({
          stateDir: this.stateDir,
          tier: 2,
          remote,
          sourceDeviceId,
          verifyTrustedPeer: this.verifyTrustedPeer,
          action: "providers.discover",
          target: input.existingName || input.litellmProvider || null,
        });
      }
      const existingName = typeof input.existingName === "string" ? input.existingName.trim() : "";
      const config = this.readConfig();
      const existing = existingName ? config.providers?.[existingName] : null;
      if (existingName && !existing) {
        throw relayError("provider_not_found", `unknown provider '${existingName}'`);
      }
      const draft = { ...(existing || {}) };
      for (const key of ["litellmProvider", "baseUrl", "apiKey", "authToken"]) {
        const value = input[key];
        if (typeof value === "string" && value.trim()) draft[key] = value.trim();
      }
      const discover = this.discoverFn || this.localApiCtx?.discoverProviderModels || discoverProviderModels;
      return await discover(draft);
    }

    if (action === "test") {
      const existingName = typeof input.existingName === "string" ? input.existingName.trim() : "";
      const hasNewKey = (typeof input.apiKey === "string" && input.apiKey.trim().length > 0)
        || (typeof input.authToken === "string" && input.authToken.trim().length > 0);
      const hasCustomEndpoint = !existingName
        || (typeof input.baseUrl === "string" && input.baseUrl.trim().length > 0);
      const tier = hasNewKey || !existingName ? 2 : 1;
      await assertRemoteWriteAllowed({
        stateDir: this.stateDir,
        tier,
        remote,
        sourceDeviceId,
        verifyTrustedPeer: this.verifyTrustedPeer,
        action: "providers.test",
        target: existingName || input.litellmProvider || null,
      });
      const config = this.readConfig();
      const existing = existingName ? config.providers?.[existingName] : null;
      if (existingName && !existing) {
        throw relayError("provider_not_found", `unknown provider '${existingName}'`);
      }
      const draft = { ...(existing || {}) };
      for (const key of ["litellmProvider", "baseUrl", "apiKey", "authToken"]) {
        const value = input[key];
        if (typeof value === "string" && value.trim()) draft[key] = value.trim();
      }
      const probe = this.probeFn || this.localApiCtx?.probeProviderModel || probeProviderModel;
      const result = await probe(draft, input.model);
      if (tier >= 2 || hasCustomEndpoint) {
        appendControlAudit(this.stateDir, {
          action: "providers.test",
          tier,
          remote,
          sourceDeviceId,
          target: existingName || input.litellmProvider || null,
          outcome: "ok",
        });
      }
      return result;
    }

    if (action === "delete") {
      const name = typeof input.name === "string" ? input.name.trim() : "";
      if (!name) throw relayError("invalid_provider_request", "name is required");
      await assertRemoteWriteAllowed({
        stateDir: this.stateDir,
        tier: 1,
        remote,
        sourceDeviceId,
        verifyTrustedPeer: this.verifyTrustedPeer,
        action: "providers.delete",
        target: name,
      });

      const config = this.readConfig();
      let next;
      try {
        next = removeProvider(config, name);
      } catch (err) {
        throw relayError("provider_not_found", err?.message || `unknown provider '${name}'`);
      }
      const prevAll = getAllRoutes(config);
      const clearedSlots = [];
      for (const agent of ROUTE_AGENTS) {
        for (const slot of ROUTE_DEFS[agent].slots) {
          if (prevAll[agent][slot]?.provider === name) {
            next = clearRoute(next, agent, slot);
            clearedSlots.push(`${agent}.${slot}`);
          }
        }
      }
      next = syncRemoteShareProviderSelection(next, name);
      if (this.localApiCtx?.getProxyStatus) {
        const result = await saveRoutesAndMaybeRestartProxy(this._ctx(), next, config);
        if (!result.ok) throw relayError("provider_delete_failed", result.error);
        const projected = {};
        for (const agent of ROUTE_AGENTS) {
          projected[agent] = projectRoutesForApi(result.routes[agent], agent, result.config);
        }
        appendControlAudit(this.stateDir, {
          action: "providers.delete",
          tier: 1,
          remote,
          sourceDeviceId,
          target: name,
          outcome: "ok",
        });
        return { removed: name, clearedSlots, routes: projected, proxy: result.proxy };
      }
      this.writeConfig(next);
      appendControlAudit(this.stateDir, {
        action: "providers.delete",
        tier: 1,
        remote,
        sourceDeviceId,
        target: name,
        outcome: "ok",
      });
      return { removed: name, clearedSlots };
    }

    if (action === "use_claude_main") {
      const name = typeof input.name === "string" ? input.name.trim() : "";
      if (!name) throw relayError("invalid_provider_request", "name is required");
      await assertRemoteWriteAllowed({
        stateDir: this.stateDir,
        tier: 1,
        remote,
        sourceDeviceId,
        verifyTrustedPeer: this.verifyTrustedPeer,
        action: "providers.use_claude_main",
        target: name,
      });
      const config = this.readConfig();
      if (!config.providers?.[name]) {
        throw relayError("provider_not_found", `unknown provider '${name}'`);
      }
      const routeUpdate = setClaudeRouteFromProvider(config, name);
      if (this.localApiCtx?.getProxyStatus) {
        const result = await saveRoutesAndMaybeRestartProxy(this._ctx(), routeUpdate.next, config);
        if (!result.ok) throw relayError("provider_use_failed", result.error);
        return {
          setProvider: name,
          setAgent: "claude",
          routes: { claude: projectRoutesForApi(result.routes.claude, "claude", result.config) },
          proxy: result.proxy,
        };
      }
      this.writeConfig(routeUpdate.next);
      return { setProvider: name, setAgent: "claude" };
    }

    if (action === "route_provider.save") {
      const provider = input.provider && typeof input.provider === "object"
        ? input.provider
        : input;
      const name = typeof provider.name === "string" ? provider.name.trim() : "";
      const type = typeof provider.type === "string" ? provider.type.trim() : "";
      if (!name || !ROUTE_ONLY_PROVIDER_TYPES.has(type)) {
        throw relayError(
          "invalid_route_provider",
          "route_provider.save only accepts credential-free route providers (originrouter-cloud / remote)",
        );
      }
      if (provider.apiKey || provider.authToken) {
        throw relayError(
          "invalid_route_provider",
          "route_provider.save must not carry plaintext credentials",
        );
      }
      await assertRemoteWriteAllowed({
        stateDir: this.stateDir,
        tier: 1,
        remote,
        sourceDeviceId,
        verifyTrustedPeer: this.verifyTrustedPeer,
        action: "providers.route_provider.save",
        target: name,
      });

      const config = this.readConfig();
      const existing = config.providers?.[name];
      const cleanRoute = buildProviderPayload(provider, {
        name,
        mergedModels: provider.models,
        hasNewKey: false,
        forUpdate: Boolean(existing),
      });
      let next;
      try {
        next = existing
          ? applyProviderUpdate(config, name, cleanRoute)
          : addProvider(config, cleanRoute);
      } catch (err) {
        throw relayError("route_provider_save_failed", err?.message || "Failed to save route provider");
      }
      next = syncRemoteShareProviderSelection(next, name);
      this.writeConfig(next);
      appendControlAudit(this.stateDir, {
        action: "providers.route_provider.save",
        tier: 1,
        remote,
        sourceDeviceId,
        target: name,
        outcome: "ok",
      });
      return { provider: sanitizeProviderForRelay(showProvider(next, name)) };
    }

    throw relayError("unsupported", `unsupported provider action '${action}'`);
  }
}
