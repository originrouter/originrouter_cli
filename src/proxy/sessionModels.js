// Per-session model overrides.
//
// A session's model is a snapshot, not a pointer: at launch the device's
// current default is resolved once and pinned here as the session's own
// override (seedSessionModelFromDeviceRoute), so a route the device moves to
// later changes only sessions started after it. The device-level route
// (config.routes) remains the resolution floor: when a session has no
// override — one whose default could not be pinned, or one started before
// this — the agent asks the proxy for its alias and the proxy resolves it
// through the rendered route YAML. A session override does not touch routes,
// the proxy process, or the agent's own model string — it only tells the
// compatibility gateway which concrete upstream model to substitute when it
// sees that session's credential on a request.
//
// Why the credential and not a header: Claude Code and Codex already send a
// credential on every request, and the CLI already pins that credential through
// the same settings layer that pins the base URL (CLAUDE_TRANSPORT_ENV_KEYS in
// config/claudeConfig.js). Encoding the session id there costs one env value and
// works for both agents and for the native PTY runtime, with no SDK involvement
// and no per-request state in the agent process.
//
// The file is deliberately separate from config.json: it changes while agents
// run, and the route file is read by many long-lived components.
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";

import { activeAccountStateDir } from "../persistence/accounts.js";
import { defaultModelForSlot } from "../config/deviceDefaults.js";
import { enabledProviderModelEntries } from "../config/providerModels.js";
import { ROUTE_AGENTS, ROUTE_DEFS, aliasesForRoute, fallbackModelsFor, routeProviderForRead } from "../config/routes.js";

export const SESSION_MODELS_SCHEMA = "originrouter-session-models-v1";

// Prefix on the per-session credential. `sk-` keeps Claude Code happy (it
// refuses a credential without it), and the remainder is the lookup key the
// gateway uses. LiteLLM accepts any key here because route mode configures no
// master key — the constant `sk-noop-litellm-passthrough` relies on the same.
const CREDENTIAL_PREFIX = "sk-orlocal-";
const CREDENTIAL_RE = /^sk-orlocal-([A-Za-z0-9_-]{1,64})$/;

// Overrides are pruned oldest-first past this count. Each entry is ~120 bytes;
// the cap exists so the gateway's stat+parse stays flat on a long-lived device,
// not because the data is precious.
const MAX_SESSIONS = 2000;

// The transports with a model-rewrite point — a local gateway in front of the
// agent that substitutes the model on the way out:
//
//   routes              the compatibility gateway in front of LiteLLM
//   originrouter-coding the per-session auth proxy in front of the cloud
//   remote-coding       the relay proxy in front of the remote device
//
// All three work the same way: the agent holds a route alias, and the gateway
// turns that alias into the concrete model this session runs on. The agent
// asks for a name that never changes; what it resolves to can change between
// two turns.
//
// A transport without one of those gateways (the agent talks to Anthropic
// directly) hands the request to an upstream that owns the model string, so
// there is nowhere for an override to take effect.
//
// This is a property of the transport, not of direct-vs-bridge — a
// bridge-connected session on route mode may change its own conversation's
// model, which is exactly what a session-scoped choice means.
const MODEL_REWRITE_SOURCES = Object.freeze([
  "routes",
  "originrouter-coding",
  "remote-coding",
]);

/**
 * Whether this session's model may be changed on this transport.
 *
 * "unsupported" is not an error: the session still reports what it runs on, but
 * the App must not offer a picker whose change the CLI would accept and then
 * never apply.
 */
export function modelControlForTransport(source) {
  return MODEL_REWRITE_SOURCES.includes(String(source || ""))
    ? "supported"
    : "unsupported";
}

/**
 * Whether a run started on this agent's route may be told which model to use.
 *
 * This is the launch-time twin of [modelControlForTransport]: the same answer,
 * asked before a session exists so the App can know whether to offer a model
 * picker at all. It follows the branch tree `buildAgentProviderEnv` walks —
 * the transport is whatever the route's provider type makes it, and the three
 * gateway transports can rewrite a model while `inherited` cannot:
 *
 *   remote        → the relay proxy in front of the remote device
 *   originrouter  → the per-session auth proxy in front of the cloud
 *   proxy         → the compatibility gateway in front of LiteLLM
 *   (no route)    → inherited: the agent talks to its endpoint directly
 *
 * The probes that decide whether a session can *start* (proxy running and its
 * routes hash matching, the relay proxy up) are deliberately not consulted:
 * they say whether the gateway is there right now, not whether this route has
 * a place for an override to live. A route whose gateway is down is a route
 * that cannot start, which is a different sentence.
 */
export function routeModelControl(config, agent) {
  return modelControlForTransport(modelTransportForRoute(config, agent));
}

export function modelTransportForRoute(config, agent) {
  const name = String(agent || "").trim();
  const entry = config?.routes?.[name]?.main;
  const record = entry?.provider ? config?.providers?.[entry.provider] : null;
  const provider = record ? (routeProviderForRead(record) || record) : null;
  if (provider?.type === "remote") return "remote-coding";
  if (provider?.type === "originrouter") return "originrouter-coding";
  if (provider?.type === "proxy") return "routes";
  return "inherited";
}

/**
 * The providers this transport reaches directly, by name.
 *
 * A direct upstream — the OriginRouter cloud, a remote device — serves its
 * own catalogue of model ids, and this device cannot enumerate it: the cloud
 * provider record carries no model list at all, and a remote device's list is
 * a snapshot of what that device offered the last time it was asked. So the
 * upstream is the authority on which ids it accepts, and the device must not
 * refuse an id it has no way to check.
 *
 * Route mode has none of these: every provider it can use is a LiteLLM
 * profile on this device, and those are checked against the local table.
 */
export function directProvidersForTransport(providerResult) {
  const source = String(providerResult?.source || "");
  if (source === "routes" || source === "inherited") return [];
  const name = providerResult?.routes?.main?.provider;
  return name ? [String(name)] : [];
}

export function credentialForSession(sessionId) {
  const id = String(sessionId || "").trim();
  if (!id || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) return null;
  return `${CREDENTIAL_PREFIX}${id}`;
}

export function sessionIdFromCredential(value) {
  const match = CREDENTIAL_RE.exec(String(value || "").trim());
  return match ? match[1] : null;
}

// Both agents put the credential somewhere different on the wire: Claude sends
// `x-api-key`, the OpenAI-compatible side sends `Authorization: Bearer`.
export function sessionIdFromHeaders(headers = {}) {
  const apiKey = headers["x-api-key"];
  const fromApiKey = sessionIdFromCredential(
    Array.isArray(apiKey) ? apiKey[0] : apiKey,
  );
  if (fromApiKey) return fromApiKey;
  const authorization = headers.authorization;
  const raw = Array.isArray(authorization) ? authorization[0] : authorization;
  const match = /^Bearer\s+(\S+)$/i.exec(String(raw || ""));
  return match ? sessionIdFromCredential(match[1]) : null;
}

export function sessionModelsPath(stateDir) {
  return join(activeAccountStateDir(stateDir), "session-models.json");
}

function emptyDocument() {
  return { schema: SESSION_MODELS_SCHEMA, updated_at: null, sessions: {} };
}

// Malformed or missing files degrade to "no overrides", never to an error: a
// corrupt override file must not stop an agent from running on its device
// route.
export function readSessionModels(stateDir) {
  const path = sessionModelsPath(stateDir);
  try {
    if (!existsSync(path)) return emptyDocument();
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    const sessions = parsed && typeof parsed.sessions === "object" && parsed.sessions
      ? parsed.sessions
      : {};
    const clean = {};
    for (const [sessionId, entry] of Object.entries(sessions)) {
      if (!entry || typeof entry !== "object") continue;
      const provider = typeof entry.provider === "string" ? entry.provider.trim() : "";
      const model = typeof entry.model === "string" ? entry.model.trim() : "";
      if (!provider || !model) continue;
      clean[sessionId] = {
        agent: typeof entry.agent === "string" ? entry.agent : "",
        provider,
        model,
        ...(typeof entry.launchProvider === "string" && entry.launchProvider.trim()
          ? { launchProvider: entry.launchProvider.trim() }
          : {}),
        ...(entry.launchAlias === null || typeof entry.launchAlias === "string"
          ? { launchAlias: entry.launchAlias }
          : {}),
        updated_at: typeof entry.updated_at === "string" ? entry.updated_at : null,
      };
    }
    return {
      schema: SESSION_MODELS_SCHEMA,
      updated_at: typeof parsed.updated_at === "string" ? parsed.updated_at : null,
      sessions: clean,
    };
  } catch {
    return emptyDocument();
  }
}

function atomicWrite(path, value) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, path);
  } finally {
    if (existsSync(temporary)) {
      try { unlinkSync(temporary); } catch {}
    }
  }
}

export function writeSessionModels(stateDir, document) {
  const sessions = document?.sessions && typeof document.sessions === "object"
    ? document.sessions
    : {};
  // Session ids are unique per run and nothing deletes them, so the table would
  // grow without bound on a long-lived device. Oldest-first pruning keeps it
  // small enough to stat and parse in the gateway's hot path.
  const entries = Object.entries(sessions);
  if (entries.length > MAX_SESSIONS) {
    entries
      .sort((left, right) => String(left[1]?.updated_at || "")
        .localeCompare(String(right[1]?.updated_at || "")));
    for (const [sessionId] of entries.slice(0, entries.length - MAX_SESSIONS)) {
      delete sessions[sessionId];
    }
  }
  const next = {
    schema: SESSION_MODELS_SCHEMA,
    updated_at: new Date().toISOString(),
    sessions,
  };
  atomicWrite(sessionModelsPath(stateDir), next);
  return next;
}

export function getSessionModel(stateDir, sessionId) {
  const id = String(sessionId || "").trim();
  if (!id) return null;
  return readSessionModels(stateDir).sessions[id] || null;
}

/**
 * The provider record as the proxy sees it, or null when the provider is not
 * one the local proxy fronts.
 *
 * A legacy `type: "anthropic"` record is projected into the proxy shape, so
 * it is renderable; what it does not have is a model list, and that is what
 * stops a session from pointing at it.
 */
function litellmProviderRecord(config, providerName) {
  const record = config?.providers?.[providerName];
  if (!record) return null;
  const projected = routeProviderForRead(record) || record;
  const renderable = projected.type === "litellm"
    || (projected.type === "proxy" && projected.engine === "litellm");
  return renderable ? projected : null;
}

/**
 * Why a target is rejected. The caller turns this into a 400 / a launch warning
 * rather than silently running on the device default — a user who picked a
 * model and got a different one needs to know.
 *
 * `allowedProviders` names the providers this session's transport reaches
 * directly. Those serve their own catalogue, which the device cannot
 * enumerate, so the upstream is the authority: an id the device has never
 * heard of is accepted, and only a provider the device *does* know about but
 * that has no such model enabled is refused. With `directOnly`, providers
 * outside the transport's list are rejected before the LiteLLM lookup.
 */
export function validateSessionModelTarget(config, { provider, model, allowedProviders = [], directOnly = false } = {}) {
  const providerName = String(provider || "").trim();
  const modelId = String(model || "").trim();
  if (!providerName) return { ok: false, reason: "provider_required" };
  if (!modelId) return { ok: false, reason: "model_required" };
  const direct = (Array.isArray(allowedProviders) ? allowedProviders : [])
    .map((name) => String(name || "").trim())
    .filter(Boolean);
  if (directOnly && !direct.includes(providerName)) {
    return { ok: false, reason: "provider_unsupported_for_session" };
  }
  if (direct.includes(providerName)) {
    const record = config?.providers?.[providerName];
    if (!record) return { ok: false, reason: "provider_not_found" };
    // A provider that publishes a model list (a remote device does) is still
    // checked against it: that list is what the device offered, and an id
    // outside it is an id the device will refuse.
    const enabled = enabledProviderModelEntries(record);
    if (enabled.length && !enabled.some((entry) => entry.id === modelId)) {
      return { ok: false, reason: "model_not_enabled" };
    }
    return { ok: true, provider: providerName, model: modelId };
  }
  const projected = litellmProviderRecord(config, providerName);
  if (!projected) {
    const record = config?.providers?.[providerName];
    if (!record) return { ok: false, reason: "provider_not_found" };
    return { ok: false, reason: "provider_not_litellm" };
  }
  const enabled = enabledProviderModelEntries(projected).some((entry) => entry.id === modelId);
  if (!enabled) return { ok: false, reason: "model_not_enabled" };
  return { ok: true, provider: providerName, model: modelId };
}

export function setSessionModel(stateDir, sessionId, { agent, provider, model, launchProvider, launchAlias } = {}) {
  const id = String(sessionId || "").trim();
  if (!id) throw new Error("session id is required");
  const providerName = String(provider || "").trim();
  const modelId = String(model || "").trim();
  if (!providerName || !modelId) throw new Error("provider and model are required");
  const document = readSessionModels(stateDir);
  const previous = document.sessions[id];
  const pinnedProvider = launchProvider || previous?.launchProvider;
  const pinnedAlias = launchAlias === undefined ? previous?.launchAlias : launchAlias;
  document.sessions[id] = {
    agent: String(agent || "").trim(),
    provider: providerName,
    model: modelId,
    ...(pinnedProvider ? { launchProvider: pinnedProvider } : {}),
    ...(pinnedProvider && pinnedAlias !== undefined ? { launchAlias: pinnedAlias } : {}),
    updated_at: new Date().toISOString(),
  };
  return writeSessionModels(stateDir, document);
}

export function clearSessionModel(stateDir, sessionId) {
  const id = String(sessionId || "").trim();
  if (!id) throw new Error("session id is required");
  const document = readSessionModels(stateDir);
  if (!document.sessions[id]) return document;
  delete document.sessions[id];
  return writeSessionModels(stateDir, document);
}

/**
 * Give a session a model of its own by pinning the device's current default.
 *
 * A session is born on the device route's model — as a *snapshot*, not a
 * pointer. The default is resolved once at launch and written as the session's
 * own override, so a route the device moves to later changes only the sessions
 * started after it, never a running or stored one. A stored session that never
 * got a model — one started before sessions carried their own — is pinned on
 * its next start, the same way a new session is.
 *
 * The absent override still resolves to the device route — a session whose
 * default cannot be pinned, or a session-models file from before this, runs on
 * exactly what it ran on before.
 *
 * Only a transport with a model-rewrite point takes a seed: there the gateway
 * resolves the entry, so the pinned model is what the session runs on. On the
 * others the override could never take effect, and writing one would leave a
 * session that claims a model it does not run on.
 *
 * Returns `{ provider, model }` shaped like a session-models entry, or null
 * when the session already has a model of its own, the transport cannot
 * rewrite, or the default cannot be named.
 */
export function seedSessionModelFromDeviceRoute(
  config,
  stateDir,
  sessionId,
  { agent, providerResult } = {},
) {
  const id = String(sessionId || "").trim();
  if (!id || !agent) return null;
  if (getSessionModel(stateDir, id)) return null;
  if (modelControlForTransport(providerResult?.source) !== "supported") {
    return null;
  }
  const provider = providerResult?.provider || null;
  const resolved =
    fallbackModelsFor(agent, providerResult).main ||
    // The bundled default answers only for the cloud, for the same reason the
    // gateway's own chain stops there: a remote or LiteLLM route serves its
    // own models, and naming a cloud one would claim a model the route cannot
    // answer.
    ((!provider?.type || provider.type === "originrouter")
      ? defaultModelForSlot(agent, "main")
      : null);
  if (!resolved) return null;
  const target = resolveLaunchModelTarget(config, {
    agent,
    model: resolved,
    provider: providerResult?.routes?.main?.provider || "",
    allowedProviders: directProvidersForTransport(providerResult),
  });
  if (!target.ok) return null;
  setSessionModel(stateDir, id, {
    agent,
    provider: target.provider,
    model: target.model,
  });
  return { provider: target.provider, model: target.model };
}

/**
 * The provider record and model id a session's usage should be priced against.
 *
 * Without an override this is the device route. With one it is the override's
 * provider — a session that runs on a different provider bills against that
 * provider's price table, not the route's.
 */
export function resolvePricingTarget(config, sessionModel, fallback = {}) {
  if (!sessionModel?.provider || !sessionModel?.model) {
    return { provider: fallback.provider ?? null, model: fallback.model ?? null };
  }
  const record = config?.providers?.[sessionModel.provider];
  const projected = record ? (routeProviderForRead(record) || record) : null;
  return { provider: projected ?? null, model: sessionModel.model };
}

/**
 * Resolve a launch-time `--model` value into an override target.
 *
 * Two accepted shapes:
 *   - `<provider>/<model.id>` — the alias the proxy publishes
 *   - `<model.id>` — resolved against the device route's provider for that
 *     agent, which is what a user typing `--model deepseek-chat` means
 *
 * Returns `{ ok: true, provider, model }` or `{ ok: false, reason }`.
 *
 * `allowedProviders` are the transport's direct upstreams; see
 * `validateSessionModelTarget`.
 */
export function resolveLaunchModelTarget(config, { agent, model, provider, allowedProviders = [], directOnly = false } = {}) {
  const raw = String(model || "").trim();
  if (!raw) return { ok: false, reason: "model_required" };
  const providers = config?.providers || {};
  // Longest first so `open/router` beats a hypothetical provider named `open`.
  const candidates = Object.keys(providers).sort((left, right) => right.length - left.length);
  for (const name of candidates) {
    if (raw.startsWith(`${name}/`)) {
      return validateSessionModelTarget(config, {
        provider: name,
        model: raw.slice(name.length + 1),
        allowedProviders,
        directOnly,
      });
    }
  }
  const fallbackProvider = String(provider || "").trim()
    || deviceRouteProviderFor(config, agent);
  if (!fallbackProvider) return { ok: false, reason: "provider_required" };
  return validateSessionModelTarget(config, {
    provider: fallbackProvider,
    model: raw,
    allowedProviders,
    directOnly,
  });
}

export function resolveSessionModelTarget(config, providerResult, { agent, provider, model }) {
  const allowedProviders = directProvidersForTransport(providerResult);
  const directOnly = providerResult?.source !== "routes";
  return provider
    ? validateSessionModelTarget(config, { provider, model, allowedProviders, directOnly })
    : resolveLaunchModelTarget(config, { agent, model, allowedProviders, directOnly });
}

function deviceRouteProviderFor(config, agent) {
  const entry = config?.routes?.[agent]?.main;
  return typeof entry?.provider === "string" ? entry.provider : "";
}

/**
 * Apply a launch-time `--model` as a session override.
 *
 * Returns `{ applied: true }` when the override was written, and
 * `{ applied: false, reason }` otherwise. Callers must not fall back to handing
 * the raw value to the agent: in route mode the agent holds the route alias, so
 * a concrete id handed straight through would name a model the proxy cannot
 * resolve.
 */
export function applyLaunchSessionModel(config, stateDir, sessionId, {
  agent, model, provider, launchProvider, launchAlias, allowedProviders = [], directOnly = false,
} = {}) {
  if (!String(model || "").trim()) return { applied: false, reason: "model_absent" };
  const target = resolveLaunchModelTarget(config, { agent, model, provider, allowedProviders, directOnly });
  if (!target.ok) return { applied: false, reason: target.reason };
  setSessionModel(stateDir, sessionId, {
    agent,
    provider: target.provider,
    model: target.model,
    launchProvider,
    launchAlias,
  });
  return { applied: true, provider: target.provider, model: target.model };
}

 /**
 * Read the override table once per change instead of once per request.
 *
 * The gateway sits in front of every model call, so a stat + parse per request
 * would be paid on each turn. mtime+size is enough here: writers replace the
 * file atomically through rename(), so a torn read is not possible.
 */
export function createSessionModelReader(stateDir) {
  let cached = null;
  let stamp = "";

  return function current() {
    const path = sessionModelsPath(stateDir);
    let nextStamp = "missing";
    try {
      const info = statSync(path);
      nextStamp = `${info.mtimeMs}:${info.size}`;
    } catch {
      // No file yet (or removed). Same branch as an empty table.
    }
    if (cached && nextStamp === stamp) return cached;
    cached = readSessionModels(stateDir).sessions;
    stamp = nextStamp;
    return cached;
  };
}

export function findPriorConversationSessionModel(stateDir, catalog, { agent, nativeSessionId, conversationId } = {}) {
  const id = conversationId || catalog?.conversationIdForNativeSession?.(agent, nativeSessionId);
  const conversation = id ? catalog?.getConversation?.(id) : null;
  if (!conversation || (agent && conversation.agent_type !== agent)) return null;
  const sessions = readSessionModels(stateDir).sessions;
  for (const run of conversation.runs || []) {
    const entry = run.originrouter_session_id ? sessions[run.originrouter_session_id] : null;
    if (!entry?.model || !entry.provider || (agent && entry.agent && entry.agent !== agent)) continue;
    const { provider, model, launchProvider } = entry;
    return { provider, model, ...(launchProvider ? { launchProvider } : {}) };
  }
  return null;
}

export function validatePriorSessionModel(config, entry, providerResult) {
  if (!entry || modelControlForTransport(providerResult?.source) !== "supported") return null;
  const target = resolveSessionModelTarget(config, providerResult, entry);
  return target.ok ? entry : null;
}

function isLaunchAlias(entry, aliases, slug) {
  if (!entry?.launchProvider || !slug || !Object.hasOwn(aliases, slug)) return false;
  const route = aliases[slug];
  return route?.provider === entry.launchProvider
    && slug === `${route.provider}/${route.upstream_model}`
    // Older wrappers recorded only the launch provider. Their matches are
    // scoped to that provider's rendered model aliases.
    && (entry.launchAlias === undefined || slug === entry.launchAlias);
}

export function launchModelAliases(entry, aliases) {
  if (!entry?.launchProvider || entry.launchAlias === null) return [];
  if (entry.launchAlias) return isLaunchAlias(entry, aliases, entry.launchAlias) ? [entry.launchAlias] : [];
  return Object.keys(aliases).filter((slug) => isLaunchAlias(entry, aliases, slug));
}

/**
 * Build the gateway-side resolver.
 *
 * The route map lists every model the running LiteLLM proxy can serve. When
 * live config is available, also check that the current override is still
 * enabled there. Each request must name a route or the session's launch alias.
 */
export function createSessionModelResolver({
  stateDir,
  knownAliases = () => ({}),
  readConfig = null,
  logger = null,
  readSessionModels = createSessionModelReader(stateDir),
} = {}) {
  const routeAliases = new Map();
  for (const runtime of ROUTE_AGENTS) {
    for (const slot of ROUTE_DEFS[runtime].slots) {
      for (const alias of aliasesForRoute(runtime, slot)) routeAliases.set(alias, { runtime, slot });
    }
  }
  let warned = "";

  return function resolve(headers, document) {
    let sessionId;
    try {
      sessionId = sessionIdFromHeaders(headers);
    } catch {
      return null;
    }
    if (!sessionId) return null;
    const entry = readSessionModels()[sessionId];
    if (!entry?.model) return null;
    const route = routeAliases.get(document?.model);
    const aliases = knownAliases();
    if (route ? entry.agent && entry.agent !== route.runtime : !isLaunchAlias(entry, aliases, document?.model)) {
      return null;
    }
    const config = readConfig?.();
    if (route?.runtime === "claude" && route.slot !== "main") {
      const liveRoutes = config?.routes?.claude;
      const liveSlot = liveRoutes?.[route.slot];
      const renderedSlot = aliases[document.model];
      const explicit = liveRoutes
        ? liveSlot?.model && !liveSlot._fallback
        : renderedSlot?.explicit;
      const provider = liveSlot?.provider || renderedSlot?.provider;
      if (explicit && (!entry.provider || entry.provider === provider)) return null;
    }
    const alias = `${entry.provider}/${entry.model}`;
    if (!Object.hasOwn(aliases, alias) || (config && !validateSessionModelTarget(config, entry).ok)) {
      // The provider was deleted or the model disabled while the session ran.
      // Falling back to the device route is the documented behaviour; say it
      // once per session so the log does not fill up per turn.
      if (warned !== `${sessionId}:${alias}`) {
        warned = `${sessionId}:${alias}`;
        logger?.warn?.(
          `[session-models] ${sessionId} wants '${alias}', which the proxy no longer serves; using the device route`,
        );
      }
      return null;
    }
    return { sessionId, agent: entry.agent || route?.runtime, provider: entry.provider, model: entry.model, alias };
  };
}
