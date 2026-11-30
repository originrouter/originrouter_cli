import { defaultModelForSlot } from "./deviceDefaults.js";
import { enabledProviderModelEntries } from "./providerModels.js";
import {
  getAgentRoutes,
  getAllRoutes,
  hashRoutes,
  replaceAgentRoutes,
  routeProviderForRead,
} from "./routes.js";
import { resolveLaunchModelTarget } from "../proxy/sessionModels.js";

const MANAGED_AGENTS = ["claude", "codex"];

export function managedLaunchProviderAgents(provider) {
  if (provider?.type === "originrouter") return MANAGED_AGENTS;
  if (provider?.type === "proxy" && provider.engine === "litellm" &&
      enabledProviderModelEntries(provider).length) return MANAGED_AGENTS;
  if (provider?.type === "remote" && provider.deviceId &&
      (provider.target || "proxy") === "proxy") return ["codex"];
  return [];
}

function unavailable(message) {
  return Object.assign(new Error(message), { code: "LAUNCH_PROVIDER_UNAVAILABLE" });
}

// Resolves a managed launch against a temporary route for this process.
export function prepareManagedLaunchProvider(config, agent, provider, model, proxy) {
  const providers = config.providers ?? {};
  const record = Object.hasOwn(providers, provider)
    ? routeProviderForRead(providers[provider])
    : null;
  if (!managedLaunchProviderAgents(record).includes(agent)) {
    throw unavailable("The selected provider cannot run this agent on this device.");
  }
  const current = getAgentRoutes(config, agent).main;
  const sameProvider = current?.provider === provider;
  const enabledModels = enabledProviderModelEntries(record);
  const configured = sameProvider ? current.model : null;
  const fallback = record.type === "proxy"
    ? enabledModels.find(entry => entry.id === configured)?.id || enabledModels[0]?.id
    : configured || record.model || enabledModels[0]?.id ||
      (record.type === "originrouter" ? defaultModelForSlot(agent, "main") : "");
  const target = resolveLaunchModelTarget(config, {
    agent,
    model: model || fallback,
    provider,
    allowedProviders: record.type === "proxy" ? [] : [provider],
  });
  if (!target.ok || target.provider !== provider) {
    throw unavailable("The selected provider has no usable model for this launch.");
  }
  const proxyAlias = record.type === "proxy" && !sameProvider
    ? `${provider}/${target.model}`
    : null;
  if (record.type === "proxy" && (
    proxy?.state !== "running" || proxy.mode !== "route" ||
    proxy.routesHash !== hashRoutes(getAllRoutes(config)) ||
    !proxy.modelAliases?.includes(`${provider}/${target.model}`)
  )) {
    throw unavailable("The local proxy is not serving the selected model. Start or refresh it on the target device.");
  }
  let sessionConfig = config;
  if (!sameProvider) {
    try {
      sessionConfig = replaceAgentRoutes(config, agent, {
        main: { provider, model: target.model },
      });
    } catch (error) {
      throw unavailable(error.message);
    }
  }
  return {
    config: sessionConfig,
    model: target.model,
    proxyAlias,
    proxyRoutesHash: proxyAlias ? proxy.routesHash : null,
  };
}
