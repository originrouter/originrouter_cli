import { CODEX_MAIN_ALIAS } from "../config/routes.js";
import { normalizeModelContextWindow } from "../config/providerModels.js";
import { effortLevelsForModel } from "./agentEffort.js";
import { codexAstraPersistentModelMessages } from "./codexAstraPersistentModelMessages.js";
import {
  buildEffortCatalogue,
  knownContextWindow,
  knownEffortLevels,
  readerEffortLevels,
  resolveModelContextWindow,
} from "./modelEffortCatalog.js";

// The levels Codex is told a model has.
//
// Codex keeps no list of its own: the levels a model has are the ones the
// provider's model list says, and this proxy is the provider. An empty list
// is what Codex falls back to when the provider says nothing — and a model
// with no levels has no effort to offer, and no way to resolve `ultra`.
//
// So the levels the device publishes for a model are published here too, and
// the two agree because they come from the same catalogue.
const CODEX_EFFORT_DESCRIPTIONS = Object.freeze({
  none: "No reasoning at all",
  minimal: "The lightest reasoning",
  low: "Faster responses with lighter reasoning",
  medium: "Balances speed and reasoning depth for everyday tasks",
  high: "Greater reasoning depth for complex problems",
  xhigh: "Extra high reasoning depth for complex problems",
  max: "Maximum reasoning depth for the hardest problems",
  ultra: "Maximum reasoning with automatic task delegation",
  persistent: "Persistent mode with extended task budget and automatic wait/resume",
});

export function codexModelInfo(model, levels = [], defaults = {}, {
  concreteModelId = model?.id,
  visibility = "list",
  priority = 0,
} = {}) {
  const slug = String(model?.id || "").trim();
  if (!slug) return null;
  const supported = Array.isArray(levels) ? levels : [];
  const persistentBudget = supported.includes("persistent") ? defaults.persistentTurnBudget : null;
  const contextWindow = normalizeModelContextWindow(
    defaults?.contextWindow
      ?? model?.contextWindow
      ?? model?.extra_properties?.context_window
      ?? model?.context_window,
    { strict: false },
  );
  return {
    slug,
    display_name: typeof model.name === "string" && model.name.trim()
      ? model.name.trim()
      : slug,
    base_instructions: "",
    ...(contextWindow != null ? { context_window: contextWindow } : {}),
    supported_reasoning_levels: supported.map((effort) => ({
      effort,
      description: CODEX_EFFORT_DESCRIPTIONS[effort] || "",
    })),
    ...(supported.includes(defaults.default) ? { default_reasoning_level: defaults.default } : {}),
    ...(supported.includes("ultra") && supported.includes(defaults.multiAgent)
      ? { multi_agent_reasoning_effort: defaults.multiAgent } : {}),
    shell_type: "shell_command",
    visibility,
    supported_in_api: true,
    priority,
    support_verbosity: false,
    truncation_policy: { mode: "bytes", limit: 10000 },
    experimental_supported_tools: persistentBudget ? ["clock"] : [],
    ...(persistentBudget ? {
      model_messages: {
        ...(String(concreteModelId || "").trim().toLowerCase() === "gpt-6.3-astra" ? {
          persistent_instructions: codexAstraPersistentModelMessages.persistent_instructions,
        } : {}),
        persistent_turn_budget: {
          ...codexAstraPersistentModelMessages.persistent_turn_budget,
          ...persistentBudget,
        },
      },
    } : {}),
  };
}

export function buildCodexCatalogPayload({ upstreamModels = [], catalogue = null, aliasEntries = [] } = {}) {
  const models = [];
  const aliasSlugs = new Set();
  const upstreamById = new Map();
  for (const model of upstreamModels) {
    const id = String(model?.id || "").trim();
    if (!id) continue;
    upstreamById.set(id, model);
    if (!upstreamById.has(id.toLowerCase())) upstreamById.set(id.toLowerCase(), model);
  }
  for (const alias of aliasEntries) {
    const slug = String(alias?.slug || "").trim();
    if (!slug || aliasSlugs.has(slug)) continue;
    aliasSlugs.add(slug);
    const concrete = alias.resolveModel?.() || null;
    const info = catalogue?.levelsFor(concrete);
    const upstreamMatch = concrete
      ? (upstreamById.get(concrete) ?? upstreamById.get(String(concrete).toLowerCase()) ?? null)
      : null;
    const contextWindow = info?.contextWindow
      ?? normalizeModelContextWindow(
        upstreamMatch?.contextWindow
          ?? upstreamMatch?.extra_properties?.context_window
          ?? upstreamMatch?.context_window,
        { strict: false },
      )
      ?? catalogue?.contextWindowFor?.(concrete)
      ?? knownContextWindow(concrete);
    const defaults = {
      ...(info || {}),
      ...(contextWindow != null ? { contextWindow } : {}),
    };
    models.push(codexModelInfo({ id: slug, name: slug }, info?.levels, defaults, {
      concreteModelId: concrete,
    }));
  }
  const visibility = aliasSlugs.size ? { visibility: "hide", priority: 100 } : {};
  for (const model of upstreamModels) {
    if (aliasSlugs.has(String(model?.id || "").trim())) continue;
    const info = catalogue?.levelsFor(model?.id);
    const contextWindow = info?.contextWindow
      ?? normalizeModelContextWindow(
        model?.contextWindow
          ?? model?.extra_properties?.context_window
          ?? model?.context_window,
        { strict: false },
      )
      ?? catalogue?.contextWindowFor?.(model?.id)
      ?? knownContextWindow(model?.id);
    const defaults = {
      ...(info || {}),
      ...(contextWindow != null ? { contextWindow } : {}),
    };
    const entry = codexModelInfo(model, info?.levels, defaults, visibility);
    if (entry) models.push(entry);
  }
  return { models };
}

export function codexEffortLevelsForConfig(config, modelId, providerName, fallbackModels = []) {
  const declared = readerEffortLevels(config, modelId, providerName);
  if (declared) return declared;
  const fallback = effortLevelsForModel(modelId, fallbackModels);
  return fallback.length ? fallback : knownEffortLevels(modelId);
}

export function buildRoutedCodexCatalog(config, target, launchAliases = []) {
  const model = target?.model;
  const levels = codexEffortLevelsForConfig(config, model, target?.provider);
  const contextWindow = resolveModelContextWindow({
    config,
    modelId: model,
    providerName: target?.provider,
  });
  const catalogue = model
    ? buildEffortCatalogue({
        models: [{
          id: model,
          effortLevels: levels,
          ...(contextWindow != null ? { contextWindow } : {}),
        }],
      })
    : null;
  return buildCodexCatalogPayload({
    catalogue,
    aliasEntries: [CODEX_MAIN_ALIAS, ...launchAliases].map((slug) => ({ slug, resolveModel: () => model })),
  });
}
