// The reasoning levels a model supports.
//
// Three sources, resolved in the order the rest of the CLI resolves things.
//
//   1. What the reader wrote. A model they brought with them is a model the
//      cloud says nothing about: only they know what it takes, and they
//      wrote the levels down when they configured the provider.
//   2. The catalogue. Ours: a model entry in the coding catalogue carries
//      `extra_properties.reasoning.effort_levels`, and the catalogue is
//      where we say what a model can do. It wins over what we know
//      ourselves.
//   3. What we know ourselves. The table below is what Codex's own model
//      catalogue says about the models it knows, kept here so a device that
//      cannot reach the cloud still answers with the model's own levels
//      rather than with the runtime's whole vocabulary.
//
// A model no source knows is a model whose levels we do not know. That is
// not the same as a model with no levels: the caller says what to offer
// when the answer is empty, and the answer is empty only when we truly have
// nothing to say.

import { ensureFreshAccessToken } from "./oauthTokenRefresher.js";
import { effortLevelsForModel, effortLevelsFromList } from "./agentEffort.js";
import { normalizeModelContextWindow, providerModelEntries } from "../config/providerModels.js";
import { loadCodingModelCatalogueWithCache } from "./codingModelCatalogue.js";

// The levels Codex's own catalogue gives the models it ships with.
//
// The list is a copy, and a copy goes stale: a model Codex learns about
// later is a model this table has never heard of. The catalogue is where a
// new model is declared, and the table is the floor under it.
//
// `ultra` is the level above `max`. Codex does not send it to the model —
// it sends the model's multi-agent level and keeps the delegation behaviour
// for itself — so a model that has it is a model whose multi-agent level we
// also know.
const CODEX_MODEL_EFFORT_LEVELS = Object.freeze({
  "gpt-6.3-astra": ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"],
  "gpt-6.2-astra": ["low", "medium", "high", "xhigh", "max", "ultra"],
  "gpt-6-astra": ["low", "medium", "high", "xhigh", "max", "ultra"],
  "gpt-6.1-sol": ["low", "medium", "high", "xhigh", "max", "ultra"],
  "gpt-6.1-terra": ["low", "medium", "high", "xhigh", "max", "ultra"],
  "gpt-6-sol": ["low", "medium", "high", "xhigh", "max", "ultra"],
  "gpt-6-luna": ["low", "medium", "high", "xhigh", "max"],
  "gpt-5.6-sol": ["low", "medium", "high", "xhigh", "max", "ultra"],
  "gpt-5.6-terra": ["low", "medium", "high", "xhigh", "max", "ultra"],
  "gpt-5.6-luna": ["low", "medium", "high", "xhigh", "max"],
  "gpt-daybreak-blue-latest": ["low", "medium", "high", "xhigh", "max", "ultra"],
  "gpt-daybreak-red-latest": ["low", "medium", "high", "xhigh", "max", "ultra"],
  "gpt-5.5": ["low", "medium", "high", "xhigh"],
  "gpt-5.4": ["low", "medium", "high", "xhigh"],
  "gpt-5.4-mini": ["low", "medium", "high", "xhigh"],
  "gpt-5.3-codex": ["low", "medium", "high", "xhigh"],
  "codex-auto-review": ["low", "medium", "high", "xhigh", "max"],
});

// The level a model runs on when nobody has chosen one.
//
// Codex's own catalogue states a default per model, and it is not the same
// for all of them: the frontier models open at `low`, the others at
// `medium`. A session nobody has put on a level runs on this one, so the
// device says it rather than staying quiet.
const CODEX_MODEL_DEFAULT_EFFORT = Object.freeze({
  "gpt-6.3-astra": "low",
  "gpt-6.2-astra": "low",
  "gpt-6-astra": "low",
  "gpt-6.1-sol": "low",
  "gpt-6.1-terra": "low",
  "gpt-6-sol": "medium",
  "gpt-6-luna": "medium",
  "gpt-5.6-sol": "low",
  "gpt-5.6-terra": "medium",
  "gpt-5.6-luna": "medium",
  "gpt-daybreak-blue-latest": "low",
  "gpt-daybreak-red-latest": "medium",
  "gpt-5.5": "medium",
  "gpt-5.4": "medium",
  "gpt-5.4-mini": "medium",
  "gpt-5.3-codex": "medium",
  "codex-auto-review": "medium",
});

// The level Codex sends to the model when the reader picks `ultra`.
//
// `ultra` is not a level the model takes; it is Codex's own way of asking
// for the deepest reasoning *and* the delegation that goes with it. The
// model still sees an ordinary level, and this is the one it sees.
//
// Most models have no multi-agent level of their own; Codex falls back to
// the deepest level the model has. Only the models that say otherwise are
// listed here.
const CODEX_MODEL_MULTI_AGENT_EFFORT = Object.freeze({
  "gpt-6.3-astra": "xhigh",
  "gpt-6.2-astra": "xhigh",
  "gpt-6-astra": "xhigh",
  "gpt-6.1-sol": "xhigh",
  "gpt-6.1-terra": "xhigh",
});

const CODEX_MODEL_PERSISTENT_TURN_BUDGET = Object.freeze({
  "gpt-6.3-astra": Object.freeze({ budget_seconds: 86400, refresh_interval_seconds: 43200 }),
});

// Static fallback table of known model context windows (lowercase keys).
// Keeps offline / timed-out launches from degrading 1M+ models back to 200K.
export const KNOWN_MODEL_CONTEXT_WINDOWS = Object.freeze({
  // Claude
  "claude-opus-5-6": 1_000_000,
  "claude-sonnet-5-6": 1_000_000,
  "claude-opus-5-5": 1_000_000,
  "claude-sonnet-5-5": 1_000_000,
  "claude-haiku-5-5": 1_000_000,
  "claude-opus-5": 1_000_000,
  "claude-sonnet-5": 1_000_000,
  "claude-opus-4-8": 1_000_000,
  "claude-opus-4-7": 1_000_000,
  "claude-opus-4-6": 200_000,
  "claude-sonnet-4-6": 200_000,
  "claude-opus-4-5": 200_000,
  "claude-sonnet-4-5": 200_000,
  "claude-haiku-4-5": 200_000,
  // OpenAI / GPT
  "gpt-6.3-astra": 1_050_000,
  "gpt-6.2-astra": 1_050_000,
  "gpt-6.2-sol": 1_050_000,
  "gpt-6.1-sol": 1_050_000,
  "gpt-6.1-terra": 1_050_000,
  "gpt-6-astra": 1_050_000,
  "gpt-6-sol": 1_050_000,
  "gpt-6-luna": 1_050_000,
  "gpt-5.6-sol": 1_050_000,
  "gpt-5.6-terra": 1_050_000,
  "gpt-5.6-luna": 1_050_000,
  "gpt-5.5": 1_050_000,
  "gpt-4o": 128_000,
  "gpt-4o-mini": 128_000,
  "o3": 200_000,
  "o4-mini": 200_000,
  // Composer
  "composer-2.5": 200_000,
  "composer-2.5-free": 200_000,
  "composer-2.5-fast": 200_000,
  // Grok
  "grok-4.7": 500_000,
  "grok-4.7-free": 500_000,
  "grok-4.7-fast": 500_000,
  "grok-4.6": 500_000,
  "grok-4.6-free": 500_000,
  "grok-4.6-fast": 500_000,
  "grok-4.5": 500_000,
  "grok-4.5-free": 500_000,
  "grok-4.5-fast": 500_000,
  "grok-4.3": 1_000_000,
  "grok-4-fast": 2_000_000,
  "grok-3": 128_000,
  "grok-3-mini": 128_000,
  // DeepSeek
  "deepseek-v4.1-flash": 1_000_000,
  "deepseek-v4.1-flash-free": 1_000_000,
  "deepseek-v4-pro": 1_000_000,
  "deepseek-chat": 128_000,
  "deepseek-reasoner": 128_000,
  // GLM
  "glm-5.4": 1_000_000,
  "glm-5.3": 1_000_000,
  "glm-5.3-flash": 1_000_000,
  "glm-5.2": 1_000_000,
  "glm-5.1": 200_000,
  "glm-5": 200_000,
  "glm-4.7": 200_000,
  "glm-4.6": 200_000,
  "glm-4.5-air": 128_000,
  // MiniMax
  "minimax-m4": 1_000_000,
  "minimax-m3.1-flash": 1_000_000,
  "minimax-m3.1-flash-free": 1_000_000,
  "minimax-m3": 1_000_000,
  // Gemini
  "gemini-4-hydrogen": 1_000_000,
  "gemini-4-hydrogen-free": 1_000_000,
  "gemini-3.8-flash": 1_000_000,
  "gemini-3.8-flash-free": 1_000_000,
  "gemini-3.7-flash": 1_000_000,
  "gemini-3.6-flash": 1_000_000,
  "gemini-3.5-flash": 1_000_000,
  "gemini-3.5-flash-lite": 1_000_000,
  "gemini-3.5-flash-lite-free": 1_000_000,
  "gemini-3.1-pro-preview": 1_000_000,
  "gemini-3.1-flash-lite": 1_000_000,
  "gemini-3-flash-preview": 1_000_000,
  "gemini-2.5-pro": 1_000_000,
  "gemini-2.5-flash": 1_000_000,
  // Kimi / SWE
  "kimi-k2.7-code": 256_000,
  "kimi-k2.6": 256_000,
  "swe-2-1": 1_000_000,
  "swe-2": 1_000_000,
  "swe-2-flash": 1_000_000,
});

export function knownContextWindow(modelId) {
  const id = String(modelId || "").trim().toLowerCase();
  if (!id) return null;
  if (Object.prototype.hasOwnProperty.call(KNOWN_MODEL_CONTEXT_WINDOWS, id)) {
    return KNOWN_MODEL_CONTEXT_WINDOWS[id];
  }
  // Support `<provider>/<model>` strings (e.g. remote-share or CLI --model).
  const slash = id.indexOf("/");
  if (slash > 0 && slash < id.length - 1) {
    const bare = id.slice(slash + 1);
    if (Object.prototype.hasOwnProperty.call(KNOWN_MODEL_CONTEXT_WINDOWS, bare)) {
      return KNOWN_MODEL_CONTEXT_WINDOWS[bare];
    }
  }
  return null;
}

function knownPersistentTurnBudget(modelId) {
  return CODEX_MODEL_PERSISTENT_TURN_BUDGET[modelId] ?? null;
}

// The levels we know about a model, with nothing fetched.
export function knownEffortLevels(modelId) {
  const id = String(modelId || "").trim();
  const levels = CODEX_MODEL_EFFORT_LEVELS[id];
  return levels ? [...levels] : [];
}

// The level a model runs on before anyone chooses one.
export function knownDefaultEffort(modelId) {
  const id = String(modelId || "").trim();
  return CODEX_MODEL_DEFAULT_EFFORT[id] || null;
}

// The level a model actually sees when the reader picks `ultra`.
export function knownMultiAgentEffort(modelId) {
  const id = String(modelId || "").trim();
  return CODEX_MODEL_MULTI_AGENT_EFFORT[id] || null;
}

// The model ids we know the levels of.
export function knownEffortModelIds() {
  return Object.keys(CODEX_MODEL_EFFORT_LEVELS);
}

// The cloud's coding catalogue, as a list of models with their levels.
//
// The catalogue is the agent channel's own list — the one the API serves at
// `/coding/v1/models` and the one the App's model picker reads — so the
// levels the device publishes and the models the App offers come out of one
// list. A failure here is not fatal: the levels we know ourselves are enough
// to answer.
export async function fetchCloudEffortCatalogue({
  stateDir,
  fetchFn = globalThis.fetch,
  env = process.env,
  ensureFreshAccessTokenFn = ensureFreshAccessToken,
  useCache,
} = {}) {
  const catalogue = await loadCodingModelCatalogueWithCache({
    stateDir,
    fetchFn,
    env,
    ensureFreshAccessTokenFn,
    ...(useCache !== undefined ? { useCache } : {}),
  });
  return catalogue.map((model) => ({
    id: model.id,
    name: model.name,
    effortLevels: model.effortLevels,
    ...(model.contextWindow != null ? { contextWindow: model.contextWindow } : {}),
    ...(model.maxOutputTokens != null ? { maxOutputTokens: model.maxOutputTokens } : {}),
    ...(model.persistentTurnBudget ? { persistentTurnBudget: model.persistentTurnBudget } : {}),
  }));
}

export function readerContextWindow(config, modelId, providerName = null) {
  const id = String(modelId || "").trim();
  if (!id) return null;
  const wanted = id.toLowerCase();
  const slash = wanted.indexOf("/");
  const prefixedProvider = slash > 0 ? wanted.slice(0, slash) : null;
  const prefixedModel = slash > 0 && slash < wanted.length - 1 ? wanted.slice(slash + 1) : null;
  const providers = Object.entries(config?.providers || {});
  let fallback = null;
  for (const [name, provider] of providers) {
    const providerMatches = Boolean(
      providerName && (name === providerName || provider?.name === providerName),
    );
    const prefixMatches = Boolean(
      prefixedProvider
      && (name.toLowerCase() === prefixedProvider
        || String(provider?.name || "").toLowerCase() === prefixedProvider),
    );
    for (const entry of providerModelEntries(provider)) {
      const ctx = normalizeModelContextWindow(entry.contextWindow, { strict: false });
      if (ctx == null) continue;
      const entryId = String(entry.id || "").trim().toLowerCase();
      const exactMatch = entryId === wanted;
      const splitMatch = prefixMatches && entryId === prefixedModel;
      if (!exactMatch && !splitMatch) continue;
      if (providerMatches || splitMatch) return ctx;
      if (fallback == null) fallback = ctx;
    }
  }
  return fallback;
}

export function resolveModelContextWindow({
  config = null,
  modelId = null,
  providerName = null,
  catalogue = [],
} = {}) {
  const id = String(modelId || "").trim();
  if (!id) return null;
  // 1. User-declared (or remote-share propagated) context window on provider config.
  const declared = readerContextWindow(config, id, providerName);
  if (declared != null) return declared;
  // 2. Cloud coding catalogue (array or built catalogue).
  const wanted = id.toLowerCase();
  const slash = wanted.indexOf("/");
  const bare = slash > 0 && slash < wanted.length - 1 ? wanted.slice(slash + 1) : null;
  if (catalogue && typeof catalogue.contextWindowFor === "function") {
    const fromBuilt = catalogue.contextWindowFor(id) ?? (bare ? catalogue.contextWindowFor(bare) : null);
    if (fromBuilt != null) return fromBuilt;
  } else if (Array.isArray(catalogue)) {
    for (const item of catalogue) {
      const itemId = String(item?.id || "").trim().toLowerCase();
      if (!itemId) continue;
      if (itemId === wanted || (bare && itemId === bare)) {
        const ctx = normalizeModelContextWindow(
          item?.contextWindow ?? item?.extra_properties?.context_window ?? item?.context_window,
          { strict: false },
        );
        if (ctx != null) return ctx;
      }
    }
  }
  // 3. Static fallback table.
  return knownContextWindow(id);
}

// The levels the reader wrote for a model of their own.
//
// A model the reader brought with them is a model the cloud says nothing
// about: the catalogue lists the OriginRouter models, and this one is not
// one of them. Only the reader knows what it takes — they wrote the levels
// down when they configured the provider — so their words are the answer.
//
// The declaration belongs to a provider, because that is where it was
// written: the same model id can sit under two providers with two different
// answers, and the provider the session runs on is the one that answers.
//
// Null means there is no declaration to read. A declaration the reader
// emptied is the same thing as none: it says "this model does not reason",
// and a model that does not reason is a model we know nothing about, so the
// catalogue and the table below still get their say.
export function readerEffortLevels(config, modelId, providerName = null) {
  const id = String(modelId || "").trim();
  if (!id) return null;
  const wanted = id.toLowerCase();
  const providers = Object.entries(config?.providers || {});
  let fallback = null;
  for (const [name, provider] of providers) {
    for (const entry of providerModelEntries(provider)) {
      // The server resolves a model id without regard to case, so a
      // declaration written as `GLM-5.3-flash` is a declaration about the
      // model the catalogue calls `glm-5.3-flash`.
      if (String(entry.id || "").trim().toLowerCase() !== wanted) continue;
      if (!Array.isArray(entry.effortLevels)) continue;
      // A level no runtime can take is dropped: it would be a row that fails
      // when it is tapped.
      const levels = effortLevelsFromList(entry.effortLevels);
      if (!levels.length) continue;
      if (providerName && (name === providerName || provider?.name === providerName)) {
        return levels;
      }
      if (!fallback) fallback = levels;
    }
  }
  return fallback;
}

// The catalogue the device answers with: what the cloud says, and what we
// know ourselves, in that order.
//
// The cloud's answer is best effort — a device with no login, or a cloud
// that cannot be reached, still answers with the levels it knows.
export async function loadEffortCatalogue({
  stateDir,
  fetchFn = globalThis.fetch,
  env = process.env,
  ensureFreshAccessTokenFn = ensureFreshAccessToken,
  useCache,
} = {}) {
  let cloud = [];
  try {
    cloud = await fetchCloudEffortCatalogue({
      stateDir,
      fetchFn,
      env,
      ensureFreshAccessTokenFn,
      ...(useCache !== undefined ? { useCache } : {}),
    });
  } catch {
    cloud = [];
  }
  const models = new Map();
  for (const id of knownEffortModelIds()) {
    const persistentTurnBudget = knownPersistentTurnBudget(id);
    const contextWindow = knownContextWindow(id);
    models.set(id, {
      id,
      effortLevels: knownEffortLevels(id),
      ...(contextWindow != null ? { contextWindow } : {}),
      ...(persistentTurnBudget ? { persistentTurnBudget } : {}),
    });
  }
  for (const model of cloud) {
    if (!model?.id) continue;
    // The catalogue speaks for itself: a model it lists without levels is a
    // model it says nothing about, and what we knew about it still stands.
    const persistentTurnBudget = model.persistentTurnBudget ?? knownPersistentTurnBudget(model.id);
    const contextWindow = normalizeModelContextWindow(model.contextWindow, { strict: false })
      ?? knownContextWindow(model.id);
    models.set(model.id, {
      id: model.id,
      name: model.name || model.id,
      effortLevels: model.effortLevels?.length
        ? [...model.effortLevels]
        : knownEffortLevels(model.id),
      ...(contextWindow != null ? { contextWindow } : {}),
      ...(persistentTurnBudget ? { persistentTurnBudget } : {}),
    });
  }
  return [...models.values()];
}

export const loadModelCatalogue = loadEffortCatalogue;

// The catalogue the proxy answers a model list from.
//
// Codex keeps no list of its own: the levels a model has are the ones the
// provider's model list says, and this proxy is the provider. So the levels
// the device publishes to the App and the levels Codex reads are the same
// levels, read out of the same catalogue — otherwise the App would offer a
// level Codex silently drops.
//
// The alias belongs in the list too. The session asks for the alias, and a
// model that is not in the list is a model Codex knows nothing about: no
// levels, no `ultra` to resolve, and a level clamped away. The alias carries
// the levels of the concrete model behind it, which is the model the reader
// picked or the device routed to.
export function buildEffortCatalogue({ models = [], aliasModels = [] } = {}) {
  const list = Array.isArray(models) ? models : [];
  const entries = new Map();
  for (const model of list) {
    const id = String(model?.id || "").trim();
    if (!id || entries.has(id)) continue;
    const contextWindow = normalizeModelContextWindow(
      model.contextWindow ?? model.extra_properties?.context_window ?? model.context_window,
      { strict: false },
    ) ?? knownContextWindow(id);
    const info = {
      levels: effortLevelsForModel(id, list),
      default: knownDefaultEffort(id),
      multiAgent: knownMultiAgentEffort(id),
      persistentTurnBudget: model.persistentTurnBudget ?? knownPersistentTurnBudget(id),
      ...(contextWindow != null ? { contextWindow } : {}),
    };
    entries.set(id, info);
    if (!entries.has(id.toLowerCase())) entries.set(id.toLowerCase(), info);
  }
  return {
    models: list,
    aliasModels: Array.isArray(aliasModels) ? aliasModels : [],
    // What a model can do, or null when we know nothing about it.
    levelsFor(modelId) {
      const id = String(modelId || "").trim();
      if (!id) return null;
      return entries.get(id) ?? entries.get(id.toLowerCase()) ?? null;
    },
    contextWindowFor(modelId) {
      const id = String(modelId || "").trim();
      if (!id) return null;
      const entry = entries.get(id) ?? entries.get(id.toLowerCase()) ?? null;
      return entry?.contextWindow ?? knownContextWindow(id);
    },
  };
}
